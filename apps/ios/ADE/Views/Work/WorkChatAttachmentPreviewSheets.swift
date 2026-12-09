import AVFoundation
import AVKit
import PDFKit
import QuickLook
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// In-thread preview for the attachments an image viewer cannot open: PDFs and
/// other documents through QuickLook, videos through `VideoPlayer`.
///
/// Both need a *file URL*, not bytes in memory, so everything here funnels
/// through one materializer that either uses the local staged bytes (the
/// composer already has them) or pulls the host copy in bounded chunks
/// (`chat.getAttachmentChunk`) into a temp file. The chunked read is the only
/// route that works for these: `chat.getImageDataUrl` sniffs for an image MIME
/// and rejects a PDF outright.

/// QuickLook wrapped for SwiftUI. `QLPreviewController` owns its own navigation
/// chrome, so it is presented bare in a sheet.
struct WorkQuickLookPreview: UIViewControllerRepresentable {
  let url: URL

  func makeCoordinator() -> Coordinator { Coordinator(url: url) }

  func makeUIViewController(context: Context) -> QLPreviewController {
    let controller = QLPreviewController()
    controller.dataSource = context.coordinator
    return controller
  }

  func updateUIViewController(_ controller: QLPreviewController, context: Context) {
    context.coordinator.url = url
    controller.reloadData()
  }

  final class Coordinator: NSObject, QLPreviewControllerDataSource {
    var url: URL

    init(url: URL) {
      self.url = url
    }

    func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }

    func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem {
      url as QLPreviewItem
    }
  }
}

/// Where a preview's bytes come from.
enum WorkChatAttachmentPreviewSource: Equatable {
  /// The composer already holds these bytes (just-staged file or video).
  case localBytes(Data)
  /// The host holds them; pull with `chat.getAttachmentChunk`.
  case hostPath(String)
}

struct WorkChatAttachmentPreviewRequest: Identifiable, Equatable {
  let id = UUID()
  var filename: String
  var kind: WorkChatInputAttachmentKind
  var source: WorkChatAttachmentPreviewSource
  var chatSessionId: String?

  static func == (lhs: Self, rhs: Self) -> Bool { lhs.id == rhs.id }
}

/// Temp files for preview, scoped to one directory so the whole set can be
/// dropped at once. Bounded by reusing a deterministic name per host path: a
/// second preview of the same PDF re-reads the file already on disk.
enum WorkChatAttachmentPreviewFiles {
  private static var directory: URL {
    let base = FileManager.default.temporaryDirectory
      .appendingPathComponent("ade-attachment-previews", isDirectory: true)
    try? FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
    return base
  }

  static func url(forName name: String) -> URL {
    directory.appendingPathComponent(name)
  }

  /// Sanitized so a host-supplied basename cannot contribute a path fragment.
  static func safeName(for filename: String, discriminator: String) -> String {
    let base = (filename as NSString).lastPathComponent
    let ext = (base as NSString).pathExtension
    let token = String(discriminator.unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) }.prefix(24))
    let stem = token.isEmpty ? UUID().uuidString : token
    return ext.isEmpty ? stem : "\(stem).\(ext)"
  }

  /// Identity of every preview sheet currently on screen. A materialized URL is
  /// live for exactly as long as one of them is: `QLPreviewController` and
  /// `AVPlayer` both read the file lazily, long after the sheet's `task`
  /// returned, so the file can only be dropped once none are presented.
  ///
  /// A set keyed by the sheet's own token rather than a counter because SwiftUI
  /// is free to repeat `onAppear`/`onDisappear` for the same sheet: inserting
  /// and removing the same token twice is a no-op, where a counter would drift
  /// and either leak the temp directory forever or drop it under a live player.
  @MainActor private static var presentedTokens: Set<UUID> = []

  /// A preview sheet appeared. Balanced by `endPresenting(token:)`.
  @MainActor
  static func beginPresenting(token: UUID) {
    presentedTokens.insert(token)
  }

  /// A preview sheet tore down. Drops every materialized preview once the last
  /// one is gone — a full copy of every previewed attachment, 40 MB videos
  /// included, otherwise sits in `tmp` until iOS decides to reclaim it.
  @MainActor
  static func endPresenting(token: UUID) {
    presentedTokens.remove(token)
    guard presentedTokens.isEmpty else { return }
    try? FileManager.default.removeItem(at: directory)
  }

  /// Launch-time sweep. Anything left behind by a previous process — a sheet
  /// that was on screen when the app was killed, a `.part` from an interrupted
  /// download — has no owner in this one.
  ///
  /// Runs in `ADEApp.init`, on the main thread, so it only renames the
  /// directory there (one metadata write) and deletes the renamed copy in the
  /// background: removing a cache of previewed videos file by file was part of
  /// a multi-second freeze at launch (ADE-IOS-1B). The background pass also
  /// removes a renamed copy that an earlier, killed process left behind.
  static func sweepAtLaunch() {
    let current = directory
    let parent = current.deletingLastPathComponent()
    let sweepPrefix = "\(current.lastPathComponent).sweep-"
    do {
      try FileManager.default.moveItem(at: current, to: parent.appendingPathComponent("\(sweepPrefix)\(UUID().uuidString)", isDirectory: true))
    } catch {
      // The folder was just made, so this is a real file-system failure. The
      // old previews stay; the pass below still clears earlier renamed copies.
      CrashReporting.breadcrumb("launch", message: "attachment preview sweep could not rename", data: ["error": (error as NSError).domain + " \((error as NSError).code)"])
    }
    DispatchQueue.global(qos: .utility).async {
      let names = (try? FileManager.default.contentsOfDirectory(atPath: parent.path)) ?? []
      for name in names where name.hasPrefix(sweepPrefix) {
        try? FileManager.default.removeItem(at: parent.appendingPathComponent(name, isDirectory: true))
      }
    }
  }
}

/// Pulls a staged attachment to a temp file in bounded slices. Returns the file
/// URL a `QLPreviewController` or an `AVPlayer` can open.
@MainActor
func workChatMaterializeAttachmentForPreview(
  _ request: WorkChatAttachmentPreviewRequest,
  syncService: SyncService
) async throws -> URL {
  switch request.source {
  case .localBytes(let data):
    let url = WorkChatAttachmentPreviewFiles.url(
      forName: WorkChatAttachmentPreviewFiles.safeName(
        for: request.filename,
        discriminator: request.id.uuidString
      )
    )
    try data.write(to: url, options: .atomic)
    return url
  case .hostPath(let path):
    let url = WorkChatAttachmentPreviewFiles.url(
      forName: WorkChatAttachmentPreviewFiles.safeName(
        for: path,
        // Deterministic, so "same bytes, same name" actually holds across
        // launches. `hashValue` is seeded per process, which made the reuse
        // below fire only within one launch while the files piled up anyway.
        discriminator: workStableFileToken(path)
      )
    )
    // Same bytes, same name: a re-open of a preview already fetched costs
    // nothing rather than re-downloading a 40 MB video. Only a file that
    // reached its final name is complete — see the `.part` staging below.
    if FileManager.default.fileExists(atPath: url.path) { return url }
    // Download into `<name>.part` and move it into place only once the host
    // reports EOF. Writing straight to the final name meant any mid-stream
    // failure — a dropped relay, a cancelled task, a throwing chunk — left a
    // TRUNCATED file that the `fileExists` check above would then serve
    // forever: a PDF that will not open, with no way for the user to force a
    // refetch. Same `.part`-then-rename rule the host side uses.
    // Unique per attempt. A deterministic `<name>.part` is shared by every
    // concurrent or retried fetch of the same host path — two sheets opened on
    // one PDF, or a retry racing a cancelled task — so one attempt's
    // `removeItem`/`createFile` truncates the other's in-flight handle and the
    // survivor publishes interleaved bytes under the final name.
    let partURL = url.appendingPathExtension("\(UUID().uuidString).part")
    FileManager.default.createFile(atPath: partURL.path, contents: nil)
    do {
      let handle = try FileHandle(forWritingTo: partURL)
      defer { try? handle.close() }
      var offset = 0
      while true {
        let chunk = try await syncService.chatAttachmentChunk(
          path: path,
          offset: offset,
          length: nil,
          chatSessionId: request.chatSessionId
        )
        if let data = Data(base64Encoded: chunk.base64), !data.isEmpty {
          try handle.write(contentsOf: data)
        }
        offset = chunk.offset + chunk.byteLength
        if chunk.eof || chunk.byteLength == 0 { break }
        if offset >= chunk.totalBytes { break }
        try Task.checkCancellation()
      }
      try handle.close()
    } catch {
      try? FileManager.default.removeItem(at: partURL)
      throw error
    }
    do {
      try FileManager.default.moveItem(at: partURL, to: url)
    } catch {
      try? FileManager.default.removeItem(at: partURL)
      // Another attempt published the same bytes first. The destination only
      // ever appears under a completed download, so losing the race is a
      // success: serve what is already there rather than failing the sheet.
      guard !FileManager.default.fileExists(atPath: url.path) else { return url }
      throw error
    }
    return url
  }
}

/// The sheet itself: fetch, then hand off to QuickLook or `VideoPlayer`.
struct WorkChatAttachmentPreviewSheet: View {
  let request: WorkChatAttachmentPreviewRequest

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @Environment(\.dismiss) private var dismiss
  @State private var fileURL: URL?
  @State private var failure: String?
  /// Built once, when the file lands. Constructing it inside `body` handed
  /// `VideoPlayer` a NEW player on every re-evaluation — playback restarted
  /// from zero and each discarded player kept its `AVURLAsset` alive.
  @State private var player: AVPlayer?
  /// Identity of *this* sheet for the presentation registry. Stable for the
  /// lifetime of the view, independent of which request it is showing.
  @State private var presentationToken = UUID()

  var body: some View {
    NavigationStack {
      Group {
        if let fileURL {
          if request.kind == .video {
            if let player {
              VideoPlayer(player: player)
                .adeReplayMasked()
                .ignoresSafeArea(edges: .bottom)
            } else {
              ProgressView()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
          } else {
            WorkQuickLookPreview(url: fileURL)
              .adeReplayMasked()
              .ignoresSafeArea(edges: .bottom)
          }
        } else if let failure {
          VStack(spacing: 10) {
            Image(systemName: "doc.badge.exclamationmark")
              .font(.system(size: 34, weight: .semibold))
              .foregroundStyle(ADEColor.warning)
            Text(failure)
              .font(.body)
              .foregroundStyle(ADEColor.textSecondary)
              .multilineTextAlignment(.center)
          }
          .padding(24)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
          ProgressView("Loading \(request.kind == .video ? "video" : "file")…")
            .foregroundStyle(ADEColor.textSecondary)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
      }
      .background(ADEColor.pageBackground.ignoresSafeArea())
      .navigationTitle(request.filename)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarLeading) {
          Button("Done") { dismiss() }
        }
      }
    }
    .onAppear { WorkChatAttachmentPreviewFiles.beginPresenting(token: presentationToken) }
    .onDisappear { WorkChatAttachmentPreviewFiles.endPresenting(token: presentationToken) }
    .task(id: request.id) {
      do {
        let url = try await workChatMaterializeAttachmentForPreview(request, syncService: syncService)
        fileURL = url
        player = request.kind == .video ? AVPlayer(url: url) : nil
      } catch is CancellationError {
        return
      } catch {
        failure = "This attachment could not be opened. \(error.localizedDescription)"
      }
    }
  }
}

// MARK: - Composer media tiles

/// The staged attachments the composer draws a picture of instead of a glyph:
/// a poster frame, a waveform, or a PDF's first page. Text and code files are
/// not media and keep their plain chip.
enum WorkChatMediaTileKind: Equatable, Sendable {
  case video
  case audio
  case pdf

  var glyph: String {
    switch self {
    case .video: return "play.rectangle"
    case .audio: return "waveform"
    case .pdf: return "doc.richtext"
    }
  }

  var spokenName: String {
    switch self {
    case .video: return "Video"
    case .audio: return "Audio"
    case .pdf: return "PDF"
    }
  }
}

private let workChatMediaVideoExtensions: Set<String> = ["mp4", "mov", "m4v", "webm"]
private let workChatMediaAudioExtensions: Set<String> = [
  "mp3", "m4a", "m4b", "aac", "wav", "aif", "aiff", "aifc", "caf", "flac", "ogg", "oga", "opus",
]

/// Nil for images (they have their own tile) and for anything that is not
/// audio, video or PDF.
func workChatMediaTileKind(for attachment: WorkChatInputAttachment) -> WorkChatMediaTileKind? {
  guard attachment.kind != .image else { return nil }
  let ext = (attachment.filename as NSString).pathExtension.lowercased()
  let mime = attachment.mimeType.lowercased()
  if attachment.kind == .video || workChatMediaVideoExtensions.contains(ext) || mime.hasPrefix("video/") {
    return .video
  }
  if ext == "pdf" || mime == "application/pdf" { return .pdf }
  if workChatMediaAudioExtensions.contains(ext) || mime.hasPrefix("audio/") { return .audio }
  return nil
}

/// What a media tile could be made of. Every field is optional: a tile draws
/// whatever was read and falls back to glyph + name for the rest.
struct WorkChatMediaThumbnail: Sendable {
  /// Video poster frame or PDF page 1.
  var image: UIImage?
  /// Waveform bars, 0...1.
  var peaks: [Float]?
  var duration: Double?
  var pageCount: Int?
}

/// Decodes tile pictures off the main actor. Nothing is cached: a tile asks
/// when it appears and drops the result when it goes away.
enum WorkChatMediaThumbnailMaker {
  static let waveformBarCount = 24
  /// Above this an audio file gets a plain tile: reading every sample of a
  /// long recording for 24 bars is not worth the battery.
  static let waveformMaxBytes = 25 * 1024 * 1024

  /// Cancelling the calling task cancels the decode.
  static func make(
    kind: WorkChatMediaTileKind,
    data: Data,
    filename: String,
    mimeType: String,
    maxPixels: CGFloat
  ) async -> WorkChatMediaThumbnail? {
    let work = Task.detached(priority: .utility) { () -> WorkChatMediaThumbnail? in
      switch kind {
      case .pdf:
        return pdf(data: data, maxPixels: maxPixels)
      case .video, .audio:
        // AVFoundation reads from a URL, not from bytes in memory. The file
        // lives only while this decode runs; it is not a cache.
        guard let url = writeScratchFile(data, filename: filename, mimeType: mimeType) else { return nil }
        defer { try? FileManager.default.removeItem(at: url) }
        if kind == .video {
          return await video(url: url, maxPixels: maxPixels)
        }
        return await audio(url: url, byteCount: data.count)
      }
    }
    return await withTaskCancellationHandler {
      await work.value
    } onCancel: {
      work.cancel()
    }
  }

  private static func pdf(data: Data, maxPixels: CGFloat) -> WorkChatMediaThumbnail? {
    guard let document = PDFDocument(data: data),
          !document.isLocked,
          document.pageCount > 0,
          let page = document.page(at: 0) else { return nil }
    let image = page.thumbnail(of: CGSize(width: maxPixels, height: maxPixels), for: .mediaBox)
    return WorkChatMediaThumbnail(image: image, pageCount: document.pageCount)
  }

  private static func video(url: URL, maxPixels: CGFloat) async -> WorkChatMediaThumbnail? {
    let asset = AVURLAsset(url: url)
    let duration = await loadDuration(asset)
    guard !Task.isCancelled else { return nil }
    let generator = AVAssetImageGenerator(asset: asset)
    generator.appliesPreferredTrackTransform = true
    generator.maximumSize = CGSize(width: maxPixels, height: maxPixels)
    // Any frame near the target will do; an exact seek decodes from the
    // previous keyframe for nothing.
    let tolerance = CMTime(seconds: 0.5, preferredTimescale: 600)
    generator.requestedTimeToleranceBefore = tolerance
    generator.requestedTimeToleranceAfter = tolerance
    // About a second in (or 10% of a short clip), past a fade-in's black frame.
    let seconds = duration.map { min(1, $0 * 0.1) } ?? 0
    let poster = try? await generator.image(at: CMTime(seconds: seconds, preferredTimescale: 600)).image
    guard poster != nil || duration != nil else { return nil }
    return WorkChatMediaThumbnail(image: poster.map { UIImage(cgImage: $0) }, duration: duration)
  }

  private static func audio(url: URL, byteCount: Int) async -> WorkChatMediaThumbnail? {
    let asset = AVURLAsset(url: url)
    let duration = await loadDuration(asset)
    guard !Task.isCancelled else { return nil }
    let peaks = byteCount <= waveformMaxBytes ? await waveformPeaks(asset) : nil
    guard peaks != nil || duration != nil else { return nil }
    return WorkChatMediaThumbnail(peaks: peaks, duration: duration)
  }

  private static func loadDuration(_ asset: AVURLAsset) async -> Double? {
    guard let time = try? await asset.load(.duration) else { return nil }
    let seconds = CMTimeGetSeconds(time)
    return seconds.isFinite && seconds > 0 ? seconds : nil
  }

  /// Peak per bar from 8 kHz mono 16-bit PCM — the reader resamples, so a
  /// 48 kHz stereo file costs a twelfth of its own sample count here.
  private static func waveformPeaks(_ asset: AVURLAsset) async -> [Float]? {
    guard let track = try? await asset.loadTracks(withMediaType: .audio).first,
          let reader = try? AVAssetReader(asset: asset) else { return nil }
    let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
      AVFormatIDKey: kAudioFormatLinearPCM,
      AVLinearPCMBitDepthKey: 16,
      AVLinearPCMIsFloatKey: false,
      AVLinearPCMIsBigEndianKey: false,
      AVLinearPCMIsNonInterleaved: false,
      AVNumberOfChannelsKey: 1,
      AVSampleRateKey: 8_000,
    ])
    output.alwaysCopiesSampleData = false
    guard reader.canAdd(output) else { return nil }
    reader.add(output)
    guard reader.startReading() else { return nil }

    // 50 ms windows, then bucketed into bars once the length is known.
    let window = 400
    var windowPeaks: [Float] = []
    var currentPeak: Int32 = 0
    var inWindow = 0
    var samples: [Int16] = []
    while let buffer = output.copyNextSampleBuffer() {
      if Task.isCancelled {
        reader.cancelReading()
        return nil
      }
      guard let block = CMSampleBufferGetDataBuffer(buffer) else { continue }
      let count = CMBlockBufferGetDataLength(block) / MemoryLayout<Int16>.size
      guard count > 0 else { continue }
      if samples.count < count { samples = [Int16](repeating: 0, count: count) }
      let status = samples.withUnsafeMutableBytes { raw -> OSStatus in
        guard let base = raw.baseAddress else { return kCMBlockBufferBadPointerParameterErr }
        return CMBlockBufferCopyDataBytes(
          block,
          atOffset: 0,
          dataLength: count * MemoryLayout<Int16>.size,
          destination: base
        )
      }
      guard status == kCMBlockBufferNoErr else { continue }
      for index in 0..<count {
        let magnitude = abs(Int32(samples[index]))
        if magnitude > currentPeak { currentPeak = magnitude }
        inWindow += 1
        if inWindow == window {
          windowPeaks.append(Float(currentPeak) / 32_768)
          currentPeak = 0
          inWindow = 0
        }
      }
    }
    if inWindow > 0 { windowPeaks.append(Float(currentPeak) / 32_768) }
    guard reader.status == .completed, !windowPeaks.isEmpty else { return nil }

    let total = windowPeaks.count
    let bars = (0..<waveformBarCount).map { bar -> Float in
      let start = min(total - 1, bar * total / waveformBarCount)
      let end = max(start + 1, min(total, (bar + 1) * total / waveformBarCount))
      return windowPeaks[start..<end].max() ?? 0
    }
    // Scaled to the loudest bar so a quiet recording still has a shape; a
    // silent one is a flat line rather than nothing.
    let loudest = bars.max() ?? 0
    let floor: Float = 0.08
    guard loudest > 0.001 else { return Array(repeating: floor, count: waveformBarCount) }
    return bars.map { max(floor, $0 / loudest) }
  }

  /// A uniquely named copy in `tmp` with an extension AVFoundation can sniff.
  /// The extension comes from a user- or host-supplied name, so only short
  /// alphanumeric ones are kept; otherwise it is derived from the MIME type.
  private static func writeScratchFile(_ data: Data, filename: String, mimeType: String) -> URL? {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("ade-attachment-thumbs", isDirectory: true)
    do {
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    } catch {
      return nil
    }
    removeStaleScratchFiles(in: directory)
    var ext = (filename as NSString).pathExtension.lowercased()
    let isSafe = !ext.isEmpty && ext.count <= 8 && ext.unicodeScalars.allSatisfy { CharacterSet.alphanumerics.contains($0) }
    if !isSafe {
      ext = UTType(mimeType: mimeType)?.preferredFilenameExtension ?? ""
    }
    let name = ext.isEmpty ? UUID().uuidString : "\(UUID().uuidString).\(ext)"
    let url = directory.appendingPathComponent(name)
    do {
      try data.write(to: url)
      return url
    } catch {
      return nil
    }
  }

  /// A copy left by a decode the app was killed during. A live decode's copy
  /// is minutes old at most, so an hour-old one belongs to no decode.
  private static func removeStaleScratchFiles(in directory: URL) {
    let fileManager = FileManager.default
    guard let entries = try? fileManager.contentsOfDirectory(
      at: directory,
      includingPropertiesForKeys: [.contentModificationDateKey]
    ) else { return }
    let cutoff = Date().addingTimeInterval(-3600)
    for entry in entries {
      let modified = (try? entry.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate
      if let modified, modified < cutoff {
        try? fileManager.removeItem(at: entry)
      }
    }
  }
}

/// `m:ss`, or `h:mm:ss` from an hour up.
func workChatMediaClock(_ seconds: Double) -> String {
  let total = max(0, Int(seconds.rounded()))
  let hours = total / 3600
  let minutes = (total % 3600) / 60
  let secs = total % 60
  if hours > 0 { return String(format: "%d:%02d:%02d", hours, minutes, secs) }
  return String(format: "%d:%02d", minutes, secs)
}

/// "Audio, standup.m4a, 3 minutes, 12 seconds".
func workChatMediaTileAccessibilityLabel(
  kind: WorkChatMediaTileKind,
  filename: String,
  thumbnail: WorkChatMediaThumbnail?,
  byteCount: Int?
) -> String {
  var parts = [kind.spokenName, filename]
  if let pages = thumbnail?.pageCount {
    parts.append(pages == 1 ? "1 page" : "\(pages) pages")
  } else if let duration = thumbnail?.duration {
    let formatter = DateComponentsFormatter()
    formatter.unitsStyle = .full
    formatter.allowedUnits = duration >= 3600 ? [.hour, .minute, .second] : [.minute, .second]
    if let spoken = formatter.string(from: duration.rounded()) { parts.append(spoken) }
  } else if let byteCount, byteCount > 0 {
    parts.append(ByteCountFormatter.string(fromByteCount: Int64(byteCount), countStyle: .file))
  }
  return parts.joined(separator: ", ")
}

/// The picture inside a composer media tile. Stateless: the tray's tile owns
/// the thumbnail (and its lifetime) so it can also speak the duration.
struct WorkChatMediaTileFace: View {
  let kind: WorkChatMediaTileKind
  let filename: String
  let byteCount: Int?
  let thumbnail: WorkChatMediaThumbnail?
  let side: CGFloat

  var body: some View {
    content
      .frame(width: side, height: side)
  }

  @ViewBuilder
  private var content: some View {
    switch kind {
    case .video:
      if let image = thumbnail?.image {
        ZStack(alignment: .bottomLeading) {
          Image(uiImage: image)
            .resizable()
            .scaledToFill()
            .frame(width: side, height: side)
            .clipped()
          badge {
            HStack(spacing: 1.5) {
              Image(systemName: "play.fill")
                .font(.system(size: 6, weight: .bold))
              if let duration = thumbnail?.duration {
                Text(workChatMediaClock(duration))
              }
            }
          }
        }
      } else {
        fallback
      }
    case .pdf:
      if let image = thumbnail?.image {
        ZStack(alignment: .bottomTrailing) {
          Color.white
          Image(uiImage: image)
            .resizable()
            .scaledToFill()
            .frame(width: side, height: side, alignment: .top)
            .clipped()
          if let pages = thumbnail?.pageCount {
            badge { Text("\(pages) pp") }
          }
        }
      } else {
        fallback
      }
    case .audio:
      if let peaks = thumbnail?.peaks {
        VStack(spacing: 3) {
          WorkChatWaveformBars(peaks: peaks)
            .frame(height: 18)
            .padding(.horizontal, 5)
          if let duration = thumbnail?.duration {
            Text(workChatMediaClock(duration))
              .font(.system(size: 8, weight: .semibold).monospacedDigit())
              .foregroundStyle(ADEColor.textSecondary)
              .lineLimit(1)
          }
        }
      } else {
        fallback
      }
    }
  }

  /// Glyph, name, and the duration if one was read, else the size. Also what
  /// shows while the picture is still being made, so nothing flashes.
  private var fallback: some View {
    VStack(spacing: 1) {
      Image(systemName: kind.glyph)
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(ADEColor.textSecondary)
      Text(filename)
        .font(.system(size: 7, weight: .semibold))
        .foregroundStyle(ADEColor.textPrimary)
        .lineLimit(1)
        .truncationMode(.middle)
      if let caption {
        Text(caption)
          .font(.system(size: 7, weight: .medium).monospacedDigit())
          .foregroundStyle(ADEColor.textMuted)
          .lineLimit(1)
      }
    }
    .padding(.horizontal, 3)
  }

  private var caption: String? {
    if let duration = thumbnail?.duration { return workChatMediaClock(duration) }
    guard let byteCount, byteCount > 0 else { return nil }
    return ByteCountFormatter.string(fromByteCount: Int64(byteCount), countStyle: .file)
  }

  private func badge<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
    content()
      .font(.system(size: 8, weight: .bold).monospacedDigit())
      .foregroundStyle(Color.white)
      .lineLimit(1)
      .padding(.horizontal, 3)
      .padding(.vertical, 1.5)
      .background(Color.black.opacity(0.62), in: Capsule())
      .padding(3)
  }
}

/// Centered vertical bars, one per peak.
private struct WorkChatWaveformBars: View {
  let peaks: [Float]

  var body: some View {
    Canvas { context, size in
      guard !peaks.isEmpty else { return }
      let slot = size.width / CGFloat(peaks.count)
      let barWidth = max(0.75, slot * 0.62)
      for (index, peak) in peaks.enumerated() {
        let height = max(1, size.height * CGFloat(peak))
        let rect = CGRect(
          x: CGFloat(index) * slot + (slot - barWidth) / 2,
          y: (size.height - height) / 2,
          width: barWidth,
          height: height
        )
        context.fill(Path(roundedRect: rect, cornerRadius: barWidth / 2), with: .color(ADEColor.accent))
      }
    }
    .accessibilityHidden(true)
  }
}
