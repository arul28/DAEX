import AVFoundation
import OSLog
import CoreMedia
import Foundation

/// Hardware video codec accepted by `H264SampleBufferFeeder`.
enum LiveVideoCodec: Equatable {
  case h264
  case hevc

  static func detect(fromConfigCodec codec: String) -> LiveVideoCodec {
    let lower = codec.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if lower.hasPrefix("hvc1") || lower.hasPrefix("hev1") || lower.hasPrefix("hevc") || lower.hasPrefix("h265") {
      return .hevc
    }
    return .h264
  }
}

/// Annex-B framing in, AVCC/HVCC framing out, for every live H.264 / HEVC picture
/// on the phone (Mac Desktop, Apple simulator, and Android emulator).
///
/// Hosts send H.264 Annex-B access units — start codes in front of every NAL,
/// and SPS/PPS repeated in front of every keyframe. The video renderer wants
/// AVCC: one length prefix per NAL and a parameter-set-bearing
/// `CMVideoFormatDescription`. Everything here is synchronous and testable
/// without a decoder or a socket.
enum H264AnnexB {
  /// Byte ranges of every non-empty NAL unit in an Annex-B buffer without
  /// copying the payload. Handles both 3- and 4-byte start codes and skips
  /// non-zero bytes in 3-byte steps.
  static func nalRanges(in data: Data) -> [Range<Int>] {
    data.withUnsafeBytes { raw in
      let count = raw.count
      guard count >= 3, let base = raw.bindMemory(to: UInt8.self).baseAddress else { return [] }
      var ranges: [Range<Int>] = []
      ranges.reserveCapacity(4)
      var unitStart: Int?
      var index = 0
      while index + 2 < count {
        if base[index] == 0 && base[index + 1] == 0 && base[index + 2] == 1 {
          var codeStart = index
          if codeStart > 0 && base[codeStart - 1] == 0 {
            codeStart -= 1
          }
          if let start = unitStart, start < codeStart {
            ranges.append(start..<codeStart)
          }
          unitStart = index + 3
          index += 3
        } else if base[index + 2] > 1 {
          index += 3
        } else {
          index += 1
        }
      }
      if let start = unitStart, start < count {
        ranges.append(start..<count)
      }
      return ranges
    }
  }

  /// Splits an Annex-B byte stream into NAL units, accepting both 3- and
  /// 4-byte start codes.
  ///
  /// A 4-byte code's leading zero belongs to the code, not to the NAL before
  /// it, so it is trimmed; leaving it on an SPS or PPS is the kind of stray
  /// byte a hardware decoder can reject outright.
  static func nalUnits(in data: Data) -> [[UInt8]] {
    let ranges = nalRanges(in: data)
    guard !ranges.isEmpty else { return [] }
    return data.withUnsafeBytes { raw in
      guard let base = raw.bindMemory(to: UInt8.self).baseAddress else { return [] }
      return ranges.map { range in
        Array(UnsafeBufferPointer(start: base.advanced(by: range.lowerBound), count: range.count))
      }
    }
  }

  /// The `nal_unit_type` from a NAL unit's first byte.
  static func nalUnitType(_ unit: [UInt8]) -> UInt8? {
    unit.first.map { $0 & 0x1F }
  }

  static let nalTypeIdr: UInt8 = 5
  static let nalTypeSps: UInt8 = 7
  static let nalTypePps: UInt8 = 8
  static let nalTypeAccessUnitDelimiter: UInt8 = 9
  static let nalTypeFiller: UInt8 = 12

  /// The first SPS and PPS in an access unit, when the host repeated them in
  /// front of a keyframe.
  static func parameterSets(in units: [[UInt8]]) -> (sps: [UInt8], pps: [UInt8])? {
    guard
      let sps = units.first(where: { nalUnitType($0) == nalTypeSps }),
      let pps = units.first(where: { nalUnitType($0) == nalTypePps })
    else { return nil }
    return (sps, pps)
  }

  /// Rewrites an Annex-B access unit as AVCC: every NAL prefixed with its
  /// big-endian 32-bit length.
  ///
  /// The decoder form (the default) leaves out the parameter sets, because
  /// they travel in the format description — leaving them in is how a stream
  /// decodes to nothing on some devices and fine on others — and access unit
  /// delimiters and filler, which carry nothing a decoder needs and which
  /// some decoders reject inside a sample.
  static func avccAccessUnit(
    fromAnnexB data: Data,
    excludingParameterSets: Bool = true
  ) -> Data {
    avccAccessUnit(from: nalUnits(in: data), excludingParameterSets: excludingParameterSets)
  }

  static func avccAccessUnit(from units: [[UInt8]], excludingParameterSets: Bool = true) -> Data {
    var output = Data()
    for unit in units {
      if excludingParameterSets, let type = nalUnitType(unit),
         type == nalTypeSps || type == nalTypePps
         || type == nalTypeAccessUnitDelimiter || type == nalTypeFiller {
        continue
      }
      var length = UInt32(unit.count).bigEndian
      withUnsafeBytes(of: &length) { output.append(contentsOf: $0) }
      output.append(contentsOf: unit)
    }
    return output
  }

  /// Builds the H.264 format description VideoToolbox decodes against.
  static func formatDescription(sps: [UInt8], pps: [UInt8]) -> CMVideoFormatDescription? {
    guard !sps.isEmpty, !pps.isEmpty else { return nil }
    var format: CMVideoFormatDescription?
    sps.withUnsafeBufferPointer { spsBuffer in
      pps.withUnsafeBufferPointer { ppsBuffer in
        guard
          let spsBase = spsBuffer.baseAddress,
          let ppsBase = ppsBuffer.baseAddress
        else { return }
        let pointers: [UnsafePointer<UInt8>] = [spsBase, ppsBase]
        let sizes: [Int] = [spsBuffer.count, ppsBuffer.count]
        let status = CMVideoFormatDescriptionCreateFromH264ParameterSets(
          allocator: kCFAllocatorDefault,
          parameterSetCount: pointers.count,
          parameterSetPointers: pointers,
          parameterSetSizes: sizes,
          nalUnitHeaderLength: 4,
          formatDescriptionOut: &format
        )
        if status != noErr { format = nil }
      }
    }
    return format
  }

  // MARK: - HEVC (H.265)

  /// HEVC `nal_unit_type` is bits 1..6 of the first NAL header byte.
  static func hevcNalUnitType(_ unit: [UInt8]) -> UInt8? {
    unit.first.map { ($0 >> 1) & 0x3F }
  }

  static let hevcNalTypeVps: UInt8 = 32
  static let hevcNalTypeSps: UInt8 = 33
  static let hevcNalTypePps: UInt8 = 34
  static let hevcNalTypeAud: UInt8 = 35
  static let hevcNalTypeFiller: UInt8 = 38

  /// First VPS, SPS, and PPS carried inline on an HEVC keyframe.
  static func hevcParameterSets(in units: [[UInt8]]) -> (vps: [UInt8], sps: [UInt8], pps: [UInt8])? {
    guard
      let vps = units.first(where: { hevcNalUnitType($0) == hevcNalTypeVps }),
      let sps = units.first(where: { hevcNalUnitType($0) == hevcNalTypeSps }),
      let pps = units.first(where: { hevcNalUnitType($0) == hevcNalTypePps })
    else { return nil }
    return (vps, sps, pps)
  }

  /// Rewrites an Annex-B HEVC access unit as length-prefixed HVCC, stripping
  /// inline VPS/SPS/PPS/AUD/filler NALs that travel in the format description.
  static func hvccAccessUnit(from units: [[UInt8]], excludingParameterSets: Bool = true) -> Data {
    var output = Data()
    for unit in units {
      if excludingParameterSets, let type = hevcNalUnitType(unit),
         type == hevcNalTypeVps || type == hevcNalTypeSps || type == hevcNalTypePps
         || type == hevcNalTypeAud || type == hevcNalTypeFiller {
        continue
      }
      var length = UInt32(unit.count).bigEndian
      withUnsafeBytes(of: &length) { output.append(contentsOf: $0) }
      output.append(contentsOf: unit)
    }
    return output
  }

  /// Single-pass Annex-B -> AVCC/HVCC length-prefixed framing directly from
  /// scanned byte ranges, avoiding per-NAL `[UInt8]` heap copies on every frame.
  static func lengthPrefixedAccessUnit(
    from data: Data,
    ranges: [Range<Int>],
    codec: LiveVideoCodec,
    excludingParameterSets: Bool = true
  ) -> Data {
    guard !ranges.isEmpty else { return Data() }
    return data.withUnsafeBytes { raw in
      guard let base = raw.bindMemory(to: UInt8.self).baseAddress else { return Data() }
      var totalLength = 0
      for range in ranges {
        if excludingParameterSets, shouldSkipInAccessUnit(firstByte: base[range.lowerBound], codec: codec) {
          continue
        }
        totalLength += 4 + range.count
      }
      guard totalLength > 0 else { return Data() }
      var output = Data(capacity: totalLength)
      for range in ranges {
        if excludingParameterSets, shouldSkipInAccessUnit(firstByte: base[range.lowerBound], codec: codec) {
          continue
        }
        var length = UInt32(range.count).bigEndian
        withUnsafeBytes(of: &length) { output.append(contentsOf: $0) }
        output.append(base.advanced(by: range.lowerBound), count: range.count)
      }
      return output
    }
  }

  private static func shouldSkipInAccessUnit(firstByte: UInt8, codec: LiveVideoCodec) -> Bool {
    switch codec {
    case .h264:
      let type = firstByte & 0x1F
      return type == nalTypeSps || type == nalTypePps || type == nalTypeAccessUnitDelimiter || type == nalTypeFiller
    case .hevc:
      let type = (firstByte >> 1) & 0x3F
      return type == hevcNalTypeVps || type == hevcNalTypeSps || type == hevcNalTypePps
        || type == hevcNalTypeAud || type == hevcNalTypeFiller
    }
  }

  /// First SPS/PPS slices found in `ranges` without allocating on P-frames.
  static func parameterSets(in data: Data, ranges: [Range<Int>]) -> (sps: [UInt8], pps: [UInt8])? {
    data.withUnsafeBytes { raw in
      guard let base = raw.bindMemory(to: UInt8.self).baseAddress else { return nil }
      var spsRange: Range<Int>?
      var ppsRange: Range<Int>?
      for range in ranges {
        let type = base[range.lowerBound] & 0x1F
        if type == nalTypeSps, spsRange == nil { spsRange = range }
        else if type == nalTypePps, ppsRange == nil { ppsRange = range }
        if spsRange != nil && ppsRange != nil { break }
      }
      guard let spsRange, let ppsRange else { return nil }
      let sps = Array(UnsafeBufferPointer(start: base.advanced(by: spsRange.lowerBound), count: spsRange.count))
      let pps = Array(UnsafeBufferPointer(start: base.advanced(by: ppsRange.lowerBound), count: ppsRange.count))
      return (sps, pps)
    }
  }

  /// First VPS/SPS/PPS slices found in `ranges` without allocating on P-frames.
  static func hevcParameterSets(in data: Data, ranges: [Range<Int>]) -> (vps: [UInt8], sps: [UInt8], pps: [UInt8])? {
    data.withUnsafeBytes { raw in
      guard let base = raw.bindMemory(to: UInt8.self).baseAddress else { return nil }
      var vpsRange: Range<Int>?
      var spsRange: Range<Int>?
      var ppsRange: Range<Int>?
      for range in ranges {
        let type = (base[range.lowerBound] >> 1) & 0x3F
        if type == hevcNalTypeVps, vpsRange == nil { vpsRange = range }
        else if type == hevcNalTypeSps, spsRange == nil { spsRange = range }
        else if type == hevcNalTypePps, ppsRange == nil { ppsRange = range }
        if vpsRange != nil && spsRange != nil && ppsRange != nil { break }
      }
      guard let vpsRange, let spsRange, let ppsRange else { return nil }
      let vps = Array(UnsafeBufferPointer(start: base.advanced(by: vpsRange.lowerBound), count: vpsRange.count))
      let sps = Array(UnsafeBufferPointer(start: base.advanced(by: spsRange.lowerBound), count: spsRange.count))
      let pps = Array(UnsafeBufferPointer(start: base.advanced(by: ppsRange.lowerBound), count: ppsRange.count))
      return (vps, sps, pps)
    }
  }

  /// Builds the HEVC format description VideoToolbox decodes against.
  static func hevcFormatDescription(vps: [UInt8], sps: [UInt8], pps: [UInt8]) -> CMVideoFormatDescription? {
    guard !vps.isEmpty, !sps.isEmpty, !pps.isEmpty else { return nil }
    var format: CMVideoFormatDescription?
    vps.withUnsafeBufferPointer { vpsBuffer in
      sps.withUnsafeBufferPointer { spsBuffer in
        pps.withUnsafeBufferPointer { ppsBuffer in
          guard
            let vpsBase = vpsBuffer.baseAddress,
            let spsBase = spsBuffer.baseAddress,
            let ppsBase = ppsBuffer.baseAddress
          else { return }
          let pointers: [UnsafePointer<UInt8>] = [vpsBase, spsBase, ppsBase]
          let sizes: [Int] = [vpsBuffer.count, spsBuffer.count, ppsBuffer.count]
          let status = CMVideoFormatDescriptionCreateFromHEVCParameterSets(
            allocator: kCFAllocatorDefault,
            parameterSetCount: pointers.count,
            parameterSetPointers: pointers,
            parameterSetSizes: sizes,
            nalUnitHeaderLength: 4,
            extensions: nil,
            formatDescriptionOut: &format
          )
          if status != noErr { format = nil }
        }
      }
    }
    return format
  }
}

/// The per-sample attachment dictionary the renderer actually reads.
///
/// The renderer consults the sample-attachments array, not the buffer-level
/// attachments `CMSetAttachment` writes. Two keys matter here:
/// `DisplayImmediately` makes a sample present without a control timebase —
/// these streams have none, so without it the renderer holds every frame
/// forever while the caller's "has a frame" still flips and the placeholder
/// disappears over black — and `NotSync` marks a P-frame as a delta frame, so
/// the renderer does not treat a mid-GOP picture as a sync sample. Keyframes
/// need no `NotSync` entry: an absent key means sync.
enum H264SampleAttachments {
  static func apply(to sampleBuffer: CMSampleBuffer, keyframe: Bool) {
    guard
      let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: true),
      CFArrayGetCount(attachments) > 0
    else { return }
    let dictionary = unsafeBitCast(
      CFArrayGetValueAtIndex(attachments, 0),
      to: CFMutableDictionary.self
    )
    CFDictionarySetValue(
      dictionary,
      Unmanaged.passUnretained(kCMSampleAttachmentKey_DisplayImmediately).toOpaque(),
      Unmanaged.passUnretained(kCFBooleanTrue).toOpaque()
    )
    if !keyframe {
      CFDictionarySetValue(
        dictionary,
        Unmanaged.passUnretained(kCMSampleAttachmentKey_NotSync).toOpaque(),
        Unmanaged.passUnretained(kCFBooleanTrue).toOpaque()
      )
    }
  }
}

/// Decides which access units may reach the decoder.
///
/// After a flush, a format change or a decode error the decoder has no
/// reference picture, so only a keyframe may restart it. A pushed stream also
/// carries sequence numbers: the host may skip frames under backpressure and
/// the contract says it always resumes at a keyframe, so once a sequence
/// number jumps, every P-frame until the next keyframe references a picture
/// the decoder never saw. Handing those to VideoToolbox paints corruption that
/// outlives the drop. The desktop renderer carries the same state machine in
/// `h264FrameGate.ts`.
struct H264FrameGate {
  private(set) var lastSeq: Int?
  private(set) var awaitingKeyframe = true

  /// A transport without sequence numbers passes none, and only the keyframe
  /// wait applies.
  mutating func shouldDeliver(keyframe: Bool, seq: Int? = nil) -> Bool {
    if let seq {
      if let lastSeq, seq > lastSeq + 1 {
        awaitingKeyframe = true
      }
      lastSeq = seq
    }
    if awaitingKeyframe {
      guard keyframe else { return false }
      awaitingKeyframe = false
    }
    return true
  }

  /// Whether a unit could reach the decoder now, without counting it.
  func wouldDeliver(keyframe: Bool) -> Bool {
    keyframe || !awaitingKeyframe
  }

  mutating func requireKeyframe() {
    awaitingKeyframe = true
  }

  mutating func reset() {
    lastSeq = nil
    awaitingKeyframe = true
  }
}

/// Feeds Annex-B access units into an `AVSampleBufferDisplayLayer`'s video
/// renderer: the one decoder path behind the Mac Desktop live view and the
/// Apple device viewer.
///
/// The display layer rather than a raw `VTDecompressionSession`: the phone
/// only ever displays these streams, never samples them, so the layer's own
/// hardware decode path is both less code and one fewer buffer copy per frame.
/// The format description is rebuilt whenever the SPS or PPS bytes change,
/// which is what makes a mid-stream rotation or resize on the Mac survive
/// without a reconnect.
///
/// Not tied to an actor, and not thread-safe: every call goes to ONE serial
/// queue, chosen by the owner. The live viewers use a `.userInteractive` queue
/// of their own, so a busy main thread never holds a frame back. The renderer
/// accepts samples from any thread; only the layer's place in the view tree
/// belongs to the main thread, and nothing here touches that.
final class H264SampleBufferFeeder: @unchecked Sendable {
  enum Outcome: Equatable {
    /// A sample reached the renderer.
    case enqueued
    /// Nothing to decode yet: no layer, no format, parameter sets only, or a
    /// P-frame the gate is holding.
    case held
    /// The renderer had failed or asked for a flush. It was flushed and its
    /// picture removed, and the feeder now waits for a keyframe.
    case recovering
  }

  /// One access unit, scanned into NAL byte ranges. Reading it changes nothing,
  /// so the owner can look at the picture size before the frame is shown.
  struct Unit {
    fileprivate let annexB: Data
    fileprivate let ranges: [Range<Int>]
    let keyframe: Bool
    fileprivate let seq: Int?
    fileprivate let format: ParameterSets?
    /// The picture's size, when this unit carries parameter sets.
    var pixelSize: CGSize? { format?.pixelSize }
  }

  fileprivate struct ParameterSets {
    let sets: [[UInt8]]
    let description: CMVideoFormatDescription
    var pixelSize: CGSize {
      let dimensions = CMVideoFormatDescriptionGetDimensions(description)
      return CGSize(width: CGFloat(dimensions.width), height: CGFloat(dimensions.height))
    }
  }

  /// The decoder cannot continue without a keyframe: it failed, a sample could
  /// not be built, or a P-frame arrived with nothing to refer to. Called on the
  /// feeding queue, once per such unit; the owner limits how often it asks.
  var onNeedsKeyframe: (() -> Void)?
  /// Keeps the last clean picture up while a failed decoder waits for its
  /// keyframe. For an owner that asks for that keyframe at once.
  var keepsPictureWhileRecovering = false

  private weak var layer: AVSampleBufferDisplayLayer?
  private(set) var codec: LiveVideoCodec = .h264
  /// The format in use, with the parameter sets that made it.
  private var format: ParameterSets?
  var presentedSize: CGSize? { format?.pixelSize }
  private var gate = H264FrameGate()

  /// Switches codec (e.g. H.264 <-> HEVC on a stream `config` record) without
  /// wiping the currently displayed frame until the next keyframe arrives.
  func setCodec(_ next: LiveVideoCodec) {
    guard next != codec else { return }
    codec = next
    format = nil
    layer?.sampleBufferRenderer.flush(removingDisplayedImage: false, completionHandler: nil)
    gate.requireKeyframe()
  }

  /// Feeds `layer` from now on. A different layer has no decoder state, so the
  /// picture restarts at the next keyframe.
  func attach(_ layer: AVSampleBufferDisplayLayer) {
    guard self.layer !== layer else { return }
    self.layer = layer
    gate.requireKeyframe()
  }

  func reportPlayback() {
    guard #available(iOS 17.4, *), let renderer = layer?.sampleBufferRenderer else { return }
    renderer.loadVideoPerformanceMetrics { metrics in
      guard let metrics else { return }
      let logger = Logger(subsystem: Bundle.main.bundleIdentifier ?? "DAEX", category: "DesktopTiming")
      logger.info("renderer frames=\(metrics.totalNumberOfFrames) dropped=\(metrics.numberOfDroppedFrames) corrupted=\(metrics.numberOfCorruptedFrames)")
    }
  }

  /// Stops feeding `layer` and empties it.
  func detach(_ layer: AVSampleBufferDisplayLayer) {
    guard self.layer === layer else { return }
    layer.sampleBufferRenderer.flush(removingDisplayedImage: true, completionHandler: nil)
    self.layer = nil
  }

  /// Forgets the stream — format, parameter sets, gate — and optionally removes
  /// the displayed picture (passing `false` lets soft stall recovery keep the
  /// last clean frame visible while redialing).
  func reset(removingDisplayedImage: Bool = true) {
    format = nil
    gate.reset()
    layer?.sampleBufferRenderer.flush(removingDisplayedImage: removingDisplayedImage, completionHandler: nil)
  }

  /// Decodes one Annex-B access unit. `seq` is the host's sequence number
  /// when the transport carries one.
  @discardableResult
  func feed(annexB: Data, keyframe: Bool, seq: Int? = nil) -> Outcome {
    feed(read(annexB: annexB, keyframe: keyframe, seq: seq))
  }

  /// Splits one access unit and reads the format it carries, if any. The
  /// decoder does not see it until `feed(_:)`.
  func read(annexB: Data, keyframe: Bool, seq: Int? = nil) -> Unit {
    let ranges = H264AnnexB.nalRanges(in: annexB)
    return Unit(annexB: annexB, ranges: ranges, keyframe: keyframe, seq: seq, format: readFormat(in: annexB, ranges: ranges))
  }

  /// Whether `unit` could be shown now: false for a P-frame that the gate holds.
  func wouldDeliver(_ unit: Unit) -> Bool {
    gate.wouldDeliver(keyframe: unit.keyframe)
  }

  @discardableResult
  func feed(_ unit: Unit) -> Outcome {
    guard !unit.ranges.isEmpty else { return .held }
    if let next = unit.format, next.sets != format?.sets { use(next) }
    guard let renderer = layer?.sampleBufferRenderer else { return .held }

    var recovering = false
    if renderer.status == .failed || renderer.requiresFlushToResumeDecoding {
      // The decoder lost its references: the renderer refuses every further
      // sample until it is flushed, so a decode error must not be sticky.
      // Restart at the next keyframe, and (unless the owner asks for one at
      // once) stop showing a picture that no longer decodes.
      renderer.flush(removingDisplayedImage: !keepsPictureWhileRecovering, completionHandler: nil)
      gate.requireKeyframe()
      recovering = true
    }
    // Nothing can be decoded before a keyframe has carried the parameter
    // sets. Holding these units is correct, not a failure: a host sends a
    // keyframe to a reader that attaches.
    guard let description = format?.description else {
      onNeedsKeyframe?()
      return recovering ? .recovering : .held
    }
    // Before the gate: parameter sets alone must not count as the keyframe
    // that reopens it.
    let accessUnit = H264AnnexB.lengthPrefixedAccessUnit(from: unit.annexB, ranges: unit.ranges, codec: codec)
    guard !accessUnit.isEmpty else {
      if recovering { onNeedsKeyframe?() }
      return recovering ? .recovering : .held
    }
    guard gate.shouldDeliver(keyframe: unit.keyframe, seq: unit.seq) else {
      onNeedsKeyframe?()
      return recovering ? .recovering : .held
    }
    guard let sample = Self.makeSampleBuffer(accessUnit: accessUnit, format: description, keyframe: unit.keyframe) else {
      // A frame that never reached the decoder breaks the reference chain
      // just like a skipped one.
      gate.requireKeyframe()
      onNeedsKeyframe?()
      return .held
    }
    renderer.enqueue(sample)
    return .enqueued
  }

  /// The parameter sets in a unit, with their format. The current one comes
  /// back when the bytes did not change, so a repeated set costs no rebuild.
  private func readFormat(in data: Data, ranges: [Range<Int>]) -> ParameterSets? {
    switch codec {
    case .h264:
      guard let found = H264AnnexB.parameterSets(in: data, ranges: ranges) else { return nil }
      let sets = [found.sps, found.pps]
      if let format, format.sets == sets { return format }
      return H264AnnexB.formatDescription(sps: found.sps, pps: found.pps)
        .map { ParameterSets(sets: sets, description: $0) }
    case .hevc:
      guard let found = H264AnnexB.hevcParameterSets(in: data, ranges: ranges) else { return nil }
      let sets = [found.vps, found.sps, found.pps]
      if let format, format.sets == sets { return format }
      return H264AnnexB.hevcFormatDescription(vps: found.vps, sps: found.sps, pps: found.pps)
        .map { ParameterSets(sets: sets, description: $0) }
    }
  }

  private func use(_ next: ParameterSets) {
    format = next
    // A new resolution or profile invalidates every queued sample, or the
    // renderer keeps decoding against the sets it was built with and shows a
    // torn picture. The old picture stays up: the keyframe that carried the
    // new sets replaces it in the same call.
    layer?.sampleBufferRenderer.flush(removingDisplayedImage: false, completionHandler: nil)
    gate.requireKeyframe()
  }

  private static func makeSampleBuffer(
    accessUnit: Data,
    format: CMVideoFormatDescription,
    keyframe: Bool
  ) -> CMSampleBuffer? {
    var blockBuffer: CMBlockBuffer?
    let blockStatus = CMBlockBufferCreateWithMemoryBlock(
      allocator: kCFAllocatorDefault,
      memoryBlock: nil,
      blockLength: accessUnit.count,
      blockAllocator: kCFAllocatorDefault,
      customBlockSource: nil,
      offsetToData: 0,
      dataLength: accessUnit.count,
      flags: 0,
      blockBufferOut: &blockBuffer
    )
    guard blockStatus == kCMBlockBufferNoErr, let blockBuffer else { return nil }
    let copyStatus = accessUnit.withUnsafeBytes { raw -> OSStatus in
      guard let base = raw.baseAddress else { return -1 }
      return CMBlockBufferReplaceDataBytes(
        with: base,
        blockBuffer: blockBuffer,
        offsetIntoDestination: 0,
        dataLength: accessUnit.count
      )
    }
    guard copyStatus == kCMBlockBufferNoErr else { return nil }

    var sampleBuffer: CMSampleBuffer?
    var sampleSize = accessUnit.count
    // No timing: a live stream with no control timebase, so every sample is
    // displayed the moment it decodes (see `H264SampleAttachments`). Inventing
    // presentation times here would make the renderer queue and then drift
    // behind the screen it is mirroring.
    var timing = CMSampleTimingInfo(
      duration: .invalid,
      presentationTimeStamp: .invalid,
      decodeTimeStamp: .invalid
    )
    let sampleStatus = CMSampleBufferCreateReady(
      allocator: kCFAllocatorDefault,
      dataBuffer: blockBuffer,
      formatDescription: format,
      sampleCount: 1,
      sampleTimingEntryCount: 1,
      sampleTimingArray: &timing,
      sampleSizeEntryCount: 1,
      sampleSizeArray: &sampleSize,
      sampleBufferOut: &sampleBuffer
    )
    guard sampleStatus == noErr, let sampleBuffer else { return nil }
    // Per-sample attachments, not `CMSetAttachment`: the renderer reads the
    // sample dictionary, so a buffer-level write is invisible to it.
    H264SampleAttachments.apply(to: sampleBuffer, keyframe: keyframe)
    return sampleBuffer
  }
}
