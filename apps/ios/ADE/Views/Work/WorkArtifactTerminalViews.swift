import Combine
import SwiftUI
import UIKit
import AVKit

final class WorkArtifactVideoPlayerModel: ObservableObject {
  let player: AVPlayer
  @Published private(set) var isPlaying = false
  private var playingObservation: NSKeyValueObservation?
  private var endObserver: NSObjectProtocol?

  init(url: URL) {
    player = AVPlayer(url: url)
    playingObservation = player.observe(\.timeControlStatus, options: [.initial, .new]) { [weak self] player, _ in
      let playing = player.timeControlStatus != .paused
      DispatchQueue.main.async { self?.isPlaying = playing }
    }
    // A video that played to the end starts over on the next play.
    endObserver = NotificationCenter.default.addObserver(
      forName: .AVPlayerItemDidPlayToEndTime,
      object: nil,
      queue: .main
    ) { [weak self] note in
      guard let self, (note.object as? AVPlayerItem) === self.player.currentItem else { return }
      self.player.seek(to: .zero)
    }
  }

  deinit {
    if let endObserver { NotificationCenter.default.removeObserver(endObserver) }
  }

  /// Sets `isPlaying` itself so the tap redraws at once; the observer only
  /// catches changes the player makes on its own (the end of the video).
  func togglePlayback() {
    if isPlaying { player.pause() } else { player.play() }
    isPlaying.toggle()
  }

  func update(url: URL) {
    if let currentURL = (player.currentItem?.asset as? AVURLAsset)?.url, currentURL == url {
      return
    }
    player.replaceCurrentItem(with: AVPlayerItem(url: url))
  }
}

private extension View {
  /// Keeps `model` on `url`, and plays from a chapter start set in `seek`, then clears it.
  func followsVideo(url: URL, seek: Binding<Double?>?, model: WorkArtifactVideoPlayerModel) -> some View {
    onChange(of: url) { _, newValue in
      model.update(url: newValue)
    }
    // Initial too: a chapter picked before the player appeared is still waiting.
    .onChange(of: seek?.wrappedValue, initial: true) { _, requested in
      guard let requested else { return }
      model.player.seek(to: CMTime(seconds: requested, preferredTimescale: 600))
      model.player.play()
      seek?.wrappedValue = nil
    }
  }
}

/// AVKit's player, for full-screen proof pages. Never put it in a transcript
/// row: see `WorkArtifactInlineVideoView`.
struct WorkArtifactVideoPlayerView: View {
  let url: URL
  /// A chapter's start, in seconds: set it and the player seeks there, plays,
  /// and clears it.
  var seek: Binding<Double?>?
  @StateObject var model: WorkArtifactVideoPlayerModel

  init(url: URL, seek: Binding<Double?>? = nil) {
    self.url = url
    self.seek = seek
    _model = StateObject(wrappedValue: WorkArtifactVideoPlayerModel(url: url))
  }

  var body: some View {
    VideoPlayer(player: model.player)
      .adeReplayMasked()
      .followsVideo(url: url, seek: seek, model: model)
  }
}

/// A video inside an answer. A transcript row is a `UIHostingConfiguration`
/// cell, and such a cell cannot host a view controller: AVKit's `VideoPlayer`
/// there draws SwiftUI's yellow "unsupported view" box instead of the video.
/// This is a bare `AVPlayerLayer` with a play button; Expand opens the
/// full-screen viewer, which has AVKit's controls.
struct WorkArtifactInlineVideoView: View {
  let url: URL
  /// A chapter's start, in seconds: set it and the player seeks there, plays,
  /// and clears it.
  var seek: Binding<Double?>?
  let onExpand: () -> Void
  @StateObject private var model: WorkArtifactVideoPlayerModel

  init(url: URL, seek: Binding<Double?>? = nil, onExpand: @escaping () -> Void) {
    self.url = url
    self.seek = seek
    self.onExpand = onExpand
    _model = StateObject(wrappedValue: WorkArtifactVideoPlayerModel(url: url))
  }

  var body: some View {
    WorkPlayerLayerView(player: model.player)
      .adeReplayMasked()
      .background(Color.black)
      .overlay {
        if !model.isPlaying {
          Image(systemName: "play.fill")
            .font(.system(size: 22, weight: .semibold))
            .foregroundStyle(.white)
            .frame(width: 56, height: 56)
            .background(Color.black.opacity(0.55), in: Circle())
            .allowsHitTesting(false)
        }
      }
      .contentShape(Rectangle())
      .onTapGesture { model.togglePlayback() }
      .accessibilityElement()
      .accessibilityLabel(model.isPlaying ? "Pause video" : "Play video")
      .accessibilityAddTraits(.isButton)
      .accessibilityAction { model.togglePlayback() }
      .overlay(alignment: .topTrailing) {
        Button {
          model.player.pause()
          onExpand()
        } label: {
          Image(systemName: "arrow.up.left.and.arrow.down.right")
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(.white)
            .frame(width: 32, height: 32)
            .background(Color.black.opacity(0.55), in: Circle())
        }
        .buttonStyle(.plain)
        .padding(8)
        .accessibilityLabel("Open the video full screen")
      }
      .followsVideo(url: url, seek: seek, model: model)
      // A row scrolled away (or reused for another) stops its sound.
      .onDisappear { model.player.pause() }
  }
}

private struct WorkPlayerLayerView: UIViewRepresentable {
  let player: AVPlayer

  final class LayerView: UIView {
    override class var layerClass: AnyClass { AVPlayerLayer.self }
    var playerLayer: AVPlayerLayer { layer as! AVPlayerLayer }
  }

  func makeUIView(context: Context) -> LayerView {
    let view = LayerView()
    view.playerLayer.videoGravity = .resizeAspect
    view.playerLayer.player = player
    return view
  }

  func updateUIView(_ view: LayerView, context: Context) {
    if view.playerLayer.player !== player { view.playerLayer.player = player }
  }
}

/// One step caption of a demo video (`metadata.demo.steps`): where it starts
/// in the video, and what the agent called the step.
struct WorkDemoChapter: Equatable {
  let seconds: Double
  let text: String
}

/// The chapters a filed demo lists, or none. The desktop's `readDemoChapters`
/// reads the same field the same way.
func workDemoChapters(_ metadataJson: String?) -> [WorkDemoChapter] {
  guard
    let data = metadataJson?.data(using: .utf8),
    let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
    let demo = root["demo"] as? [String: Any],
    let steps = demo["steps"] as? [[String: Any]]
  else { return [] }
  return steps.compactMap { step in
    guard
      let seconds = (step["t"] as? NSNumber)?.doubleValue, seconds.isFinite, seconds >= 0,
      let text = (step["text"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty
    else { return nil }
    return WorkDemoChapter(seconds: seconds, text: text)
  }
}

/// A demo's step captions as a row of chapters under its player. A tap seeks
/// the video to the step and plays it.
struct WorkDemoChaptersRow: View {
  let chapters: [WorkDemoChapter]
  let onSelect: (Double) -> Void

  var body: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 6) {
        ForEach(Array(chapters.enumerated()), id: \.offset) { _, chapter in
          Button {
            onSelect(chapter.seconds)
          } label: {
            HStack(spacing: 5) {
              Text(Self.clock(chapter.seconds))
                .monospacedDigit()
                .foregroundStyle(ADEColor.textSecondary)
              Text(chapter.text)
                .lineLimit(1)
            }
            .font(.caption)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(ADEColor.recessedBackground.opacity(0.6), in: Capsule())
          }
          .buttonStyle(.plain)
          .accessibilityLabel("Play from \(chapter.text)")
        }
      }
    }
  }

  private static func clock(_ seconds: Double) -> String {
    let whole = max(0, Int(seconds.rounded(.down)))
    return String(format: "%d:%02d", whole / 60, whole % 60)
  }
}

/// A stored video that is not on the phone yet: a play button and its size.
/// Tapping starts the download; the caller swaps in the player when it lands.
struct WorkArtifactPlayPlaceholder: View {
  let sizeBytes: Int
  let tint: Color
  let onPlay: () -> Void
  @State private var started = false

  var body: some View {
    Button {
      guard !started else { return }
      started = true
      onPlay()
    } label: {
      VStack(spacing: 8) {
        if started {
          ProgressView()
            .tint(tint)
        } else {
          Image(systemName: "play.circle.fill")
            .font(.system(size: 34, weight: .semibold))
        }
        Text(started ? "Downloading \(workArtifactSizeLabel(sizeBytes))…" : "Play · \(workArtifactSizeLabel(sizeBytes))")
          .font(.subheadline)
      }
      .foregroundStyle(tint)
      .frame(minWidth: 44, minHeight: 44)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(started)
    .accessibilityLabel(started ? "Downloading video" : "Play video, \(workArtifactSizeLabel(sizeBytes))")
  }
}

/// Single-image fullscreen viewer used by the inline transcript artifact card.
/// Shares the Proof viewer's zoom surface so pinch, pan, and double-tap behave
/// identically wherever proof is opened.
struct WorkFullscreenImageView: View {
  @Environment(\.dismiss) var dismiss
  let image: WorkFullscreenImage

  var body: some View {
    NavigationStack {
      // Fitted inside the safe area: the bar's controls (and, held landscape
      // on the Duo, the edge bar) never sit over the picture.
      WorkProofZoomableImage(image: image.image)
        .accessibilityLabel(image.title)
        .workMediaViewerChrome(
          caption: image.title,
          detail: nil,
          onDone: { dismiss() }
        ) {
          ShareLink(
            item: Image(uiImage: image.image),
            preview: SharePreview(image.title, image: Image(uiImage: image.image))
          )
        }
    }
  }
}

extension View {
  /// The full-screen media viewer's chrome, shared by the transcript image
  /// viewer and the Proof viewer: black on every edge, Done at the top-left
  /// (kept in the top row, never moved into an edge bar), Share as a plain
  /// bar item (the Duo's edge bar held landscape), and the caption readable at
  /// the bottom on its own glass, clear of the picture's controls.
  func workMediaViewerChrome<Share: View>(
    caption: String,
    detail: String?,
    onDone: @escaping () -> Void,
    @ViewBuilder share: () -> Share
  ) -> some View {
    modifier(WorkMediaViewerChrome(caption: caption, detail: detail, onDone: onDone, share: share()))
  }
}

private struct WorkMediaViewerChrome<Share: View>: ViewModifier {
  let caption: String
  let detail: String?
  let onDone: () -> Void
  let share: Share

  func body(content: Content) -> some View {
    content
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .safeAreaInset(edge: .bottom, spacing: 0) { captionBar }
      .background(Color.black.ignoresSafeArea())
      .toolbarBackground(.hidden, for: .navigationBar)
      .navigationTitle(caption)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar(removing: .title)
      .toolbarColorScheme(.dark, for: .navigationBar)
      .preferredColorScheme(.dark)
      .modifier(WorkMediaViewerBar(onDone: onDone, share: share))
  }

  private var captionBar: some View {
    VStack(spacing: 1) {
      Text(caption)
        .font(.subheadline.weight(.semibold))
        .foregroundStyle(Color.white)
        .lineLimit(2)
        .multilineTextAlignment(.center)
      if let detail {
        Text(detail)
          .font(.caption)
          .foregroundStyle(Color.white.opacity(0.7))
      }
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 8)
    .glassEffect(.regular, in: Capsule(style: .continuous))
    .padding(.horizontal, 24)
    .padding(.top, 8)
    .padding(.bottom, 10)
    .accessibilityElement(children: .combine)
  }
}

private struct WorkMediaViewerBar<Share: View>: ViewModifier {
  let onDone: () -> Void
  let share: Share

  func body(content: Content) -> some View {
    #if compiler(>=6.4) && !ADE_IOS_SDK_27_0
    if #available(iOS 27.1, *) {
      content.toolbar {
        ToolbarItem(placement: .topBarLeading) { doneButton }
          .axisBehavior(.horizontalOnly)
        ToolbarItem(placement: .topBarTrailing) { share }
      }
    } else {
      content.toolbar {
        ToolbarItem(placement: .topBarLeading) { doneButton }
        ToolbarItem(placement: .topBarTrailing) { share }
      }
    }
    #else
    content.toolbar {
      ToolbarItem(placement: .topBarLeading) { doneButton }
      ToolbarItem(placement: .topBarTrailing) { share }
    }
    #endif
  }

  private var doneButton: some View {
    Button("Done", action: onDone)
      .fontWeight(.semibold)
  }
}

struct WorkArtifactShareItem: Identifiable {
  let id = UUID()
  let items: [Any]
}

struct WorkActivityViewController: UIViewControllerRepresentable {
  let items: [Any]

  func makeUIViewController(context: Context) -> UIActivityViewController {
    UIActivityViewController(activityItems: items, applicationActivities: nil)
  }

  func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}

func workArtifactIsImage(_ artifact: ComputerUseArtifactSummary) -> Bool {
  artifact.artifactKind == "screenshot" || artifact.mimeType?.lowercased().hasPrefix("image/") == true
}

func workArtifactIsVideo(_ artifact: ComputerUseArtifactSummary) -> Bool {
  artifact.artifactKind == "video_recording" || artifact.mimeType?.lowercased().hasPrefix("video/") == true
}

func workArtifactKindLabel(_ kind: String) -> String {
  kind
    .replacingOccurrences(of: "_", with: " ")
    .split(separator: " ")
    .map { $0.capitalized }
    .joined(separator: " ")
}
