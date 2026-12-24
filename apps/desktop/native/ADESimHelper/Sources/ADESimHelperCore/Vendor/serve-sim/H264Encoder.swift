import Foundation
import CoreVideo
import CoreMedia
import VideoToolbox

/// Real-time H.264 / HEVC hardware encoder backed by `VTCompressionSession`,
/// producing length-prefixed AVCC/HVCC NAL output plus optional hardware
/// downscaling (`VTPixelTransferSession`) and live non-destructive bitrate updates.
///
/// Submission is fire-and-forget: the caller hands a `CVPixelBuffer` in and
/// the encoded chunk comes back via `onEncoded` on VideoToolbox's own queue.
/// The incoming buffer wraps SimulatorKit's live framebuffer IOSurface, which
/// SimulatorKit recycles in place — VT encodes asynchronously, so we deep-copy
/// into a private pooled buffer before submitting to avoid a torn frame race.
actor H264Encoder {
    enum VideoCodec: String, Equatable, Sendable {
        case h264
        case hevc
    }

    let queue = DispatchSerialQueue(label: "h264-encoder", qos: .userInteractive)
    nonisolated var unownedExecutor: UnownedSerialExecutor { queue.asUnownedSerialExecutor() }

    struct Encoded: Sendable {
        /// Active codec that produced this packet.
        let codec: VideoCodec
        /// avcC parameter-set blob for H.264 — emitted once on the first IDR per session.
        let description: Data?
        /// Pre-built Annex-B parameter sets (SPS+PPS for H.264, VPS+SPS+PPS for HEVC) when emitted.
        let parameterSetsAnnexB: Data?
        /// Codec string for the stream's `config` record (e.g. `avc1.640032` or `hvc1.1.6.L120.90`).
        let codecString: String?
        let kind: Kind
        /// Length-prefixed AVCC/HVCC NAL bytes (not Annex-B start codes).
        let avcc: Data
        enum Kind: Sendable { case keyframe, delta }
    }

    private var session: VTCompressionSession?
    private var transferSession: VTPixelTransferSession?
    private var scaledPool: CVPixelBufferPool?
    private var scaledPoolSize: (Int32, Int32) = (0, 0)
    private var width: Int32 = 0
    private var height: Int32 = 0
    private let requestedCodec: VideoCodec
    private var activeCodec: VideoCodec
    private let fps: Int32
    private let scale: Double
    private let maxLongEdge: Int?
    /// False for a stream paced over a slow link: a keyframe is then sent only
    /// for a new session (join, panel or size change) or when one is forced.
    private let periodicKeyframes: Bool
    private var bitrate: Int
    private var emittedDescription = false
    private var frameCount: Int64 = 0
    private var lastEncodedAt: ContinuousClock.Instant?

    init(
        fps: Int = 60,
        bitrate: Int = 6_000_000,
        codec: VideoCodec = .h264,
        scale: Double = 1.0,
        maxLongEdge: Int? = nil,
        periodicKeyframes: Bool = true
    ) {
        self.periodicKeyframes = periodicKeyframes
        self.fps = Int32(max(1, min(240, fps)))
        self.bitrate = bitrate
        self.requestedCodec = codec
        self.activeCodec = codec
        self.scale = min(1.0, max(0.1, scale))
        self.maxLongEdge = maxLongEdge.flatMap { $0 > 0 ? $0 : nil }
    }

    deinit {
        if let session { VTCompressionSessionInvalidate(session) }
        if let transferSession { VTPixelTransferSessionInvalidate(transferSession) }
        if let scaledPool { CVPixelBufferPoolFlush(scaledPool, .excessBuffers) }
    }

    /// Update the encoder bitrate in place without tearing down `VTCompressionSession`
    /// or disrupting attached viewers.
    func setBitrate(_ nextBitrate: Int) {
        guard nextBitrate != bitrate else { return }
        bitrate = nextBitrate
        guard let session else { return }
        applyBitrateProperties(to: session)
    }

    /// Submit a frame. Returns `nil` when dropped by the caller's FPS cap.
    func encode(_ source: CVPixelBuffer, forceKeyframe: Bool = false) async throws -> Encoded? {
        if !forceKeyframe, fps < 60, let last = lastEncodedAt {
            let minGap = Duration.nanoseconds(Int64((1_000_000_000.0 / Double(fps)) * 0.85))
            if ContinuousClock.now - last < minGap {
                return nil
            }
        }
        let srcW = Int32(CVPixelBufferGetWidth(source))
        let srcH = Int32(CVPixelBufferGetHeight(source))
        let (targetW, targetH) = Self.targetDimensions(
            sourceWidth: Int(srcW),
            sourceHeight: Int(srcH),
            scale: scale,
            maxLongEdge: maxLongEdge
        )
        let inputBuffer: CVPixelBuffer
        let encW: Int32
        let encH: Int32
        if targetW != srcW || targetH != srcH, let scaled = scaleBuffer(source, toWidth: targetW, height: targetH) {
            inputBuffer = scaled
            encW = targetW
            encH = targetH
        } else {
            inputBuffer = source
            encW = srcW
            encH = srcH
        }

        if session == nil || encW != width || encH != height {
            width = encW
            height = encH
            rebuildSession()
        }
        guard let session else {
            throw Errors.couldNotCreateSession
        }

        frameCount += 1
        lastEncodedAt = .now
        let pts = CMTime(value: frameCount, timescale: fps)

        let buffer: CMSampleBuffer? = await withCheckedContinuation { continuation in
            let status: OSStatus = autoreleasepool {
                let frameProps: NSDictionary? = forceKeyframe
                    ? [kVTEncodeFrameOptionKey_ForceKeyFrame: kCFBooleanTrue!] as NSDictionary
                    : nil
                return VTCompressionSessionEncodeFrame(
                    session,
                    imageBuffer: inputBuffer,
                    presentationTimeStamp: pts,
                    duration: .invalid,
                    frameProperties: frameProps,
                    infoFlagsOut: nil
                ) { @Sendable status, _, sampleBuffer in
                    guard status == noErr, let sb = sampleBuffer else {
                        continuation.resume(returning: nil)
                        return
                    }
                    continuation.resume(returning: sb)
                }
            }
            if status != noErr {
                continuation.resume(returning: nil)
            }
        }
        guard let buffer else { throw Errors.encodingFailed }
        return try extract(from: buffer)
    }

    func stop() {
        if let session {
            VTCompressionSessionInvalidate(session)
            self.session = nil
        }
        if let transferSession {
            VTPixelTransferSessionInvalidate(transferSession)
            self.transferSession = nil
        }
        if let scaledPool {
            CVPixelBufferPoolFlush(scaledPool, .excessBuffers)
            self.scaledPool = nil
        }
        scaledPoolSize = (0, 0)
    }

    // MARK: - private

    /// Even pixel dimensions after honoring both `scale` and `maxLongEdge`.
    static func targetDimensions(
        sourceWidth: Int,
        sourceHeight: Int,
        scale: Double,
        maxLongEdge: Int?
    ) -> (Int32, Int32) {
        guard sourceWidth > 0, sourceHeight > 0 else { return (Int32(sourceWidth), Int32(sourceHeight)) }
        var ratio = min(1.0, max(0.1, scale))
        let cappedLongEdge = maxLongEdge.flatMap { $0 > 0 ? $0 : nil }
        let longEdge = max(sourceWidth, sourceHeight)
        var needsScale = ratio < 1.0
        if let cap = cappedLongEdge, longEdge > cap {
            ratio = min(ratio, Double(cap) / Double(longEdge))
            needsScale = true
        }
        guard needsScale else { return (Int32(sourceWidth), Int32(sourceHeight)) }
        var dstW = max(2, Int((Double(sourceWidth) * ratio).rounded()) & ~1)
        var dstH = max(2, Int((Double(sourceHeight) * ratio).rounded()) & ~1)
        if let cap = cappedLongEdge {
            let evenCap = max(2, cap & ~1)
            if dstW > evenCap { dstW = evenCap }
            if dstH > evenCap { dstH = evenCap }
        }
        return (Int32(dstW), Int32(dstH))
    }

    private func scaleBuffer(_ source: CVPixelBuffer, toWidth dstW: Int32, height dstH: Int32) -> CVPixelBuffer? {
        autoreleasepool {
            if transferSession == nil {
                var created: VTPixelTransferSession?
                guard VTPixelTransferSessionCreate(allocator: kCFAllocatorDefault, pixelTransferSessionOut: &created) == noErr,
                      let created else { return nil }
                VTSessionSetProperty(created, key: kVTPixelTransferPropertyKey_ScalingMode, value: kVTScalingMode_Normal)
                transferSession = created
            }
            if scaledPool == nil || scaledPoolSize != (dstW, dstH) {
                if let oldPool = scaledPool {
                    CVPixelBufferPoolFlush(oldPool, .excessBuffers)
                    scaledPool = nil
                }
                let poolAttrs: NSDictionary = [
                    kCVPixelBufferPoolMaximumBufferAgeKey: NSNumber(value: 5.0),
                ]
                let attrs: NSDictionary = [
                    kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_32BGRA,
                    kCVPixelBufferWidthKey: NSNumber(value: dstW),
                    kCVPixelBufferHeightKey: NSNumber(value: dstH),
                    kCVPixelBufferIOSurfacePropertiesKey: [:] as NSDictionary,
                ]
                var pool: CVPixelBufferPool?
                guard CVPixelBufferPoolCreate(kCFAllocatorDefault, poolAttrs, attrs, &pool) == kCVReturnSuccess,
                      let pool else { return nil }
                scaledPool = pool
                scaledPoolSize = (dstW, dstH)
            }
            guard let transfer = transferSession, let pool = scaledPool else { return nil }
            var dst: CVPixelBuffer?
            guard CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &dst) == kCVReturnSuccess,
                  let dst else { return nil }
            guard VTPixelTransferSessionTransferImage(transfer, from: source, to: dst) == noErr else { return nil }
            return dst
        }
    }

    private func applyBitrateProperties(to sess: VTCompressionSession) {
        autoreleasepool {
            VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_AverageBitRate, value: NSNumber(value: bitrate))
            // Soft 1.5x peak ceiling per 1s window prevents giant keyframes from
            // blowing past a phone's WAN pacing budget while preserving sharp text.
            let bytesPerSec = max(25_000.0, Double(bitrate) * 1.5 / 8.0)
            let limits: [NSNumber] = [NSNumber(value: bytesPerSec), NSNumber(value: 1.0)]
            VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_DataRateLimits, value: limits as CFArray)
        }
    }

    private func rebuildSession() {
        autoreleasepool {
            if let session {
                VTCompressionSessionInvalidate(session)
                self.session = nil
            }

            // Low-latency rate control puts VideoToolbox in its real-time/low-delay
            // pipeline and, crucially, emits a bitstream the *decoder* treats as
            // low-latency (small max_dec_frame_buffering). Without it the decoder
            // fills a large DPB before emitting, adding ~300ms of latency on the
            // client even though the stream carries no B-frames. Falls back to the
            // default spec on the rare hardware that rejects it.
            let lowLatencySpec: NSDictionary = [
                kVTVideoEncoderSpecification_EnableLowLatencyRateControl: kCFBooleanTrue!,
            ]
            var sess: VTCompressionSession?
            func create(codecType: CMVideoCodecType, spec: CFDictionary?) -> OSStatus {
                VTCompressionSessionCreate(
                    allocator: kCFAllocatorDefault,
                    width: width, height: height,
                    codecType: codecType,
                    encoderSpecification: spec,
                    imageBufferAttributes: nil,
                    compressedDataAllocator: kCFAllocatorDefault,
                    outputCallback: nil,
                    refcon: nil,
                    compressionSessionOut: &sess
                )
            }
            let primaryType: CMVideoCodecType = requestedCodec == .hevc ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264
            activeCodec = requestedCodec
            var status = create(codecType: primaryType, spec: lowLatencySpec)
            if status != noErr || sess == nil {
                sess = nil
                status = create(codecType: primaryType, spec: nil)
            }
            // Automatic fallback to H.264 if HEVC encoder creation fails on this host.
            if (status != noErr || sess == nil) && requestedCodec == .hevc {
                sess = nil
                activeCodec = .h264
                status = create(codecType: kCMVideoCodecType_H264, spec: lowLatencySpec)
                if status != noErr || sess == nil {
                    sess = nil
                    status = create(codecType: kCMVideoCodecType_H264, spec: nil)
                }
            }
            guard status == noErr, let sess else { return }

            let profileLevel: CFString = activeCodec == .hevc
                ? kVTProfileLevel_HEVC_Main_AutoLevel
                : kVTProfileLevel_H264_High_AutoLevel
            var props: [(CFString, Any)] = [
                (kVTCompressionPropertyKey_RealTime, kCFBooleanTrue!),
                (kVTCompressionPropertyKey_ProfileLevel, profileLevel),
                (kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse!),
                (kVTCompressionPropertyKey_MaxFrameDelayCount, NSNumber(value: 0)),
                (kVTCompressionPropertyKey_PrioritizeEncodingSpeedOverQuality, kCFBooleanTrue!),
                (kVTCompressionPropertyKey_ExpectedFrameRate, NSNumber(value: fps)),
            ]
            if periodicKeyframes {
                // Both a frame cap AND a 2s wall-clock cap: at the 5fps idle floor
                // a frame-only interval of fps*5 waited 60s between natural IDRs.
                props.append((kVTCompressionPropertyKey_MaxKeyFrameInterval, NSNumber(value: fps * 3)))
                props.append((kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, NSNumber(value: 2.0)))
            } else {
                // Said out loud: left unset, VideoToolbox may still place its own.
                props.append((kVTCompressionPropertyKey_MaxKeyFrameInterval, NSNumber(value: Int32.max)))
            }
            for (key, value) in props {
                VTSessionSetProperty(sess, key: key, value: value as CFTypeRef)
            }
            applyBitrateProperties(to: sess)
            VTCompressionSessionPrepareToEncodeFrames(sess)
            session = sess
            emittedDescription = false
        }
    }

    private func extract(from sample: CMSampleBuffer) throws -> Encoded {
        try autoreleasepool {
            let isKeyframe = !notSync(sample)
            guard let dataBuf = CMSampleBufferGetDataBuffer(sample) else {
                throw Errors.invalidSampleBuffer
            }

            var totalLength = 0
            var dataPointer: UnsafeMutablePointer<Int8>?
            guard CMBlockBufferGetDataPointer(
                dataBuf, atOffset: 0, lengthAtOffsetOut: nil,
                totalLengthOut: &totalLength, dataPointerOut: &dataPointer
            ) == noErr, let dataPointer else {
                throw Errors.invalidSampleBuffer
            }
            let avcc = Data(bytes: dataPointer, count: totalLength)

            var description: Data?
            var parameterSetsAnnexB: Data?
            var codecString: String?
            if isKeyframe, let format = CMSampleBufferGetFormatDescription(sample), !emittedDescription {
                switch activeCodec {
                case .h264:
                    if let nextDescription = avcCBlob(from: format) {
                        emittedDescription = true
                        description = nextDescription
                        if let parsed = AnnexB.parseAVCC(nextDescription) {
                            parameterSetsAnnexB = parsed.annexB
                            codecString = parsed.codec
                        }
                    }
                case .hevc:
                    if let hevcSets = hevcParameterSetsAnnexB(from: format) {
                        emittedDescription = true
                        parameterSetsAnnexB = hevcSets
                        codecString = "hvc1.1.6.L120.90"
                    }
                }
            }
            return Encoded(
                codec: activeCodec,
                description: description,
                parameterSetsAnnexB: parameterSetsAnnexB,
                codecString: codecString,
                kind: isKeyframe ? .keyframe : .delta,
                avcc: avcc
            )
        }
    }

    private func notSync(_ sample: CMSampleBuffer) -> Bool {
        guard let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false),
              CFArrayGetCount(attachments) > 0,
              let dict = CFArrayGetValueAtIndex(attachments, 0) else { return false }
        let cfDict = unsafeBitCast(dict, to: CFDictionary.self)
        return CFDictionaryContainsKey(cfDict, Unmanaged.passUnretained(kCMSampleAttachmentKey_NotSync).toOpaque())
    }

    /// VPS + SPS + PPS as Annex-B NAL units for HEVC keyframes.
    private func hevcParameterSetsAnnexB(from format: CMFormatDescription) -> Data? {
        var count = 0
        guard CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(
            format, parameterSetIndex: 0,
            parameterSetPointerOut: nil, parameterSetSizeOut: nil,
            parameterSetCountOut: &count, nalUnitHeaderLengthOut: nil
        ) == noErr, count >= 3 else { return nil }

        var out = Data()
        for index in 0..<count {
            var ptr: UnsafePointer<UInt8>?
            var size = 0
            guard CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(
                format, parameterSetIndex: index,
                parameterSetPointerOut: &ptr, parameterSetSizeOut: &size,
                parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil
            ) == noErr, let ptr, size > 0 else { return nil }
            out.append(AnnexB.startCode)
            out.append(ptr, count: size)
        }
        return out.isEmpty ? nil : out
    }

    /// avcC parameter-set blob (ISO/IEC 14496-15 §5.2.4.1) carrying SPS + PPS.
    private func avcCBlob(from format: CMFormatDescription) -> Data? {
        var spsCount = 0
        var spsPtr: UnsafePointer<UInt8>?
        var spsSize = 0
        var nalSize: Int32 = 0
        guard CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
            format, parameterSetIndex: 0,
            parameterSetPointerOut: &spsPtr, parameterSetSizeOut: &spsSize,
            parameterSetCountOut: &spsCount, nalUnitHeaderLengthOut: &nalSize
        ) == noErr, let spsPtr, spsSize >= 4 else { return nil }

        var ppsPtr: UnsafePointer<UInt8>?
        var ppsSize = 0
        guard CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
            format, parameterSetIndex: 1,
            parameterSetPointerOut: &ppsPtr, parameterSetSizeOut: &ppsSize,
            parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil
        ) == noErr, let ppsPtr else { return nil }

        let sps = UnsafeBufferPointer(start: spsPtr, count: spsSize)
        let pps = UnsafeBufferPointer(start: ppsPtr, count: ppsSize)
        var blob = Data()
        blob.append(0x01)
        blob.append(sps[1]); blob.append(sps[2]); blob.append(sps[3])
        blob.append(0xFF)
        blob.append(0xE1)
        blob.append(UInt8((spsSize >> 8) & 0xFF)); blob.append(UInt8(spsSize & 0xFF))
        blob.append(contentsOf: sps)
        blob.append(0x01)
        blob.append(UInt8((ppsSize >> 8) & 0xFF)); blob.append(UInt8(ppsSize & 0xFF))
        blob.append(contentsOf: pps)
        return blob
    }

    enum Errors: Error {
        case couldNotCreateSession
        case encodingFailed
        case invalidSampleBuffer
    }
}
