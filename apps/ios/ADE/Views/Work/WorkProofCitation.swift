import SwiftUI
import UIKit

// MARK: - Proof inside the answer

/// What an answer's proof citations read: the chat's proof, the bytes loaded
/// so far, and the loader. Nil on surfaces with no chat (previews, the PR
/// wizard); a citation there says it cannot show the proof.
struct WorkProofCitationContext {
  let artifactsById: [String: ComputerUseArtifactSummary]
  /// Finds a cited id the chat's own list does not hold (another chat's proof
  /// in the same project). Nil where there is no database to ask.
  var lookup: ((String) -> ComputerUseArtifactSummary?)? = nil
  let content: [String: WorkLoadedArtifactContent]
  let load: WorkArtifactLoader
  /// Asks the chat's host about a cited id the list does not hold (filed after
  /// the list was read, or by another chat). The chat asks once per id.
  var resolveMissing: (@MainActor (String) async -> Void)? = nil
  /// The picture the chat's ADE Cloud computer saved for a cited id (a still
  /// for a video), from the account with no wake, awake or not. `fresh` asks
  /// again past a kept "none". Answers nil for a chat on any other machine.
  var savedProof: (@MainActor (String, Bool) async -> CloudSavedChatProof?)? = nil
  /// The copy one of the chat's helpers saved, once the chat's own places have
  /// none: a Lead cites its helper's picture. Account reads, no wake. `fresh`
  /// as in `savedProof`.
  var helperProof: (@MainActor (String, Bool) async -> CloudSavedChatProof?)? = nil
  /// Wakes the chat's own computer: a saved video's "Wake to play".
  var wakeComputer: (@MainActor () async -> Void)? = nil
  /// The chat's link reads connected. A citation asks the account again when
  /// this turns false (the computer went to sleep, having saved its pictures).
  var linkLive = false
  /// The chat's proof boxes (`WorkProofBoxes`).
  var boxes: WorkProofBoxes? = nil
  /// Error from the last proof list refresh, when present.
  var metadataError: String? = nil
  /// Per-id failure from `resolveMissing` (distinguishes a failed/offline
  /// lookup from an authoritative "not found" answer from the owning machine).
  var missingErrors: [String: String] = [:]
  /// Owning machine + project/bot + chat for scoping proof media caches and
  /// rebinding citation loads across ownership transitions.
  var ownerKey: WorkChatProofOwnerKey? = nil
  /// Bumped when connectivity, capabilities, or ownership recover so failed
  /// citations automatically re-resolve.
  var retryGeneration: Int = 0
}

// MARK: - The room a picture takes

extension WorkLoadedArtifactContent {
  var pictureSize: CGSize? {
    if case .image(let image) = self { return image.size }
    return nil
  }
}

/// The shape (width over height) of the proof pictures this phone has shown, so
/// a chat opened again gives each one its room before its bytes are read.
@MainActor
enum WorkProofShapes {
  private static let defaultsKey = "ade.work.proofShapes.v1"
  private static let limit = 300

  private struct Entry: Codable {
    let id: String
    let aspect: Double
  }

  /// Oldest first. Nil until the first read.
  private static var loaded: [Entry]?
  private static var entries: [Entry] {
    if let loaded { return loaded }
    let stored = UserDefaults.standard.data(forKey: defaultsKey)
      .flatMap { try? JSONDecoder().decode([Entry].self, from: $0) } ?? []
    loaded = stored
    return stored
  }

  static func aspect(of artifactId: String) -> CGFloat? {
    entries.last { $0.id == artifactId }.map { CGFloat($0.aspect) }
  }

  static func remember(_ size: CGSize, for artifactId: String) {
    guard let aspect = ratio(size), entries.last(where: { $0.id == artifactId })?.aspect != Double(aspect) else { return }
    let next = entries.filter { $0.id != artifactId } + [Entry(id: artifactId, aspect: Double(aspect))]
    loaded = Array(next.suffix(limit))
    if let data = try? JSONEncoder().encode(loaded) { UserDefaults.standard.set(data, forKey: defaultsKey) }
  }

  /// Sign-out: the ids name an account's proof.
  static func removeAll() {
    loaded = []
    UserDefaults.standard.removeObject(forKey: defaultsKey)
    WorkChatProofMetadataCache.shared.removeAll()
    WorkProofOwners.shared.removeAll()
    WorkProofCitationView.clearSavedImageCache()
  }

  nonisolated static func ratio(_ size: CGSize) -> CGFloat? {
    size.width > 0 && size.height > 0 ? size.width / size.height : nil
  }
}

/// The shape of each proof picture's box in one chat, settled when its row
/// first asks and kept while the chat is on screen. A picture nobody has seen
/// here yet gets a common shape and fits inside it, so the text under it stays
/// where it is; from the next opening on, the box has the picture's own shape.
@MainActor
final class WorkProofBoxes {
  private var settled: [String: CGFloat?] = [:]

  /// Nil: not known when the row first drew.
  func aspect(of artifactId: String, loaded: CGSize?) -> CGFloat? {
    if let known = settled[artifactId] { return known }
    let aspect = loaded.flatMap(WorkProofShapes.ratio) ?? WorkProofShapes.aspect(of: artifactId)
    settled[artifactId] = .some(aspect)
    return aspect
  }

  func viewClosed() {
    settled = settled.filter { $0.value != nil }
  }
}

/// Gives a proof's picture, its spinner and its failure the same room.
private struct WorkProofBoxLayout: Layout {
  let aspect: CGFloat
  let maxHeight: CGFloat

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    let widest = maxHeight * aspect
    let offered = proposal.width.flatMap { $0.isFinite ? max(0, $0) : nil } ?? widest
    let width = min(offered, widest)
    return CGSize(width: width, height: width / aspect)
  }

  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    for subview in subviews { subview.place(at: bounds.origin, proposal: ProposedViewSize(bounds.size)) }
  }
}

private struct WorkProofCitationEnvironmentKey: EnvironmentKey {
  static let defaultValue: WorkProofCitationContext? = nil
}

extension EnvironmentValues {
  var workProofCitations: WorkProofCitationContext? {
    get { self[WorkProofCitationEnvironmentKey.self] }
    set { self[WorkProofCitationEnvironmentKey.self] = newValue }
  }
}

/// `![caption](ade-proof://<id>)` in an answer: the picture or the video at a
/// readable size, the caption under it, and where it came from.
struct WorkProofCitationView: View {
  let artifactId: String
  let caption: String
  var compact = false

  @Environment(\.workProofCitations) private var citations
  @State private var viewerOpen = false
  /// A saved picture with no proof record here, open full screen from its own bytes.
  @State private var savedViewerOpen = false
  @State private var seekRequest: Double?
  /// The chapters stay behind their toggle until the person opens them.
  @State private var chaptersOpen = false
  /// What the chat's resting computer saved for this id, once asked, and its
  /// picture.
  @State private var saved: CloudSavedChatProof?
  @State private var savedImage: UIImage?
  @State private var savedOwnerKey: WorkChatProofOwnerKey?
  /// `saved` is a helper's copy: it says nothing of the chat's own computer.
  @State private var savedByHelper = false
  @State private var waking = false
  @State private var retrying = false
  /// True once `resolveMissing` has run to completion for the current id
  /// without turning up the artifact, preventing a warning flash while the
  /// host fetch is still in flight.
  @State private var resolvedMissingAttempt = false

  private var mediaMaxHeight: CGFloat { compact ? 220 : 360 }

  var body: some View {
    let ownerNamespace = workProofMediaOwnerNamespace(citations?.ownerKey) ?? ""
    Group {
    if let citations, let artifact = citations.artifactsById[artifactId] ?? citations.lookup?(artifactId) {
      // Read before (this chat was open a moment ago): drawn in the first frame.
      let content = citations.content[artifactId] ?? Self.keptPicture(artifact, ownerKey: citations.ownerKey)
      let failed = Self.isError(content)
      // A cloud chat's saved picture is the picture: shown first, awake or
      // not, so it never wakes the computer. A video plays only from it.
      // A helper's video plays from the helper, whatever the chat's own computer does.
      let savedFirst = saved.map { $0.source == .image || (!citations.linkLive && !savedByHelper) } ?? false
      VStack(alignment: .leading, spacing: 6) {
        Group {
          // The computer can't send it (asleep, deleted), or the account copy answers first.
          // It stays up while a retry of the live proof loads.
          if savedFirst || failed || content == nil, let saved {
            savedMedia(saved, artifact: artifact, label: captionText(artifact), liveFailed: failed, onOpen: { viewerOpen = true }) { await citations.load(artifact, .retry) }
          } else {
            media(artifact: artifact, content: content, load: citations.load)
          }
        }
        .task(id: "\(artifactId)|\(artifact.uri)|\(artifact.createdAt)|\(ownerNamespace)|\(citations.retryGeneration)") {
          // The account first; only a proof it has no picture for (or a video) is asked of the computer.
          await askSaved()
          if saved?.source != .image { await citations.load(artifact, .preview) }
        }
        .task(id: "\(artifactId)|\(ownerNamespace)|\(failed)|\(content == nil)|\(citations.linkLive)|\(citations.retryGeneration)") {
          guard failed || (!citations.linkLive && content == nil) else { return }
          await askSaved(fresh: true)
          if saved == nil, !Task.isCancelled { await askHelpers() }
          await retrySavedProof()
        }
        .onChange(of: citations.linkLive) { wasLive, isLive in
          guard !wasLive, isLive, failed, saved?.source != .image else { return }
          Task { await citations.load(artifact, .retry) }
        }
        captionRows(artifact)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .onChange(of: content?.pictureSize, initial: true) { _, size in
        if let size { WorkProofShapes.remember(size, for: artifactId) }
      }
      .fullScreenCover(isPresented: $viewerOpen) {
        // A saved picture opens from its own bytes: the viewer never asks the computer for it.
        if let saved, saved.source == .image, let savedImage {
          WorkProofViewer(
            artifacts: [artifact],
            artifactContent: citations.content.merging([artifact.id: .image(savedImage)]) { _, kept in kept },
            initialArtifactId: artifact.id,
            onLoadArtifact: { _, _ in }
          )
        } else {
          WorkProofViewer(
            artifacts: [artifact],
            artifactContent: citations.content,
            initialArtifactId: artifact.id,
            onLoadArtifact: citations.load
          )
        }
      }
    } else {
      Group {
        if let saved {
          VStack(alignment: .leading, spacing: 6) {
            // Once awake, the chat's host is asked for the proof again; found, the live view loads it.
            savedMedia(saved, artifact: nil, label: caption.isEmpty ? (saved.source == .video ? "Video proof" : "Proof") : caption, onOpen: { savedViewerOpen = true }) {
              await citations?.resolveMissing?(artifactId)
            }
            if !caption.isEmpty {
              Text(caption)
                .font(.footnote)
                .foregroundStyle(ADEColor.textSecondary)
            }
          }
          .frame(maxWidth: .infinity, alignment: .leading)
        } else if citations?.resolveMissing != nil && (!resolvedMissingAttempt || retrying) {
          // The room the picture will take, and the line its caption will.
          VStack(alignment: .leading, spacing: 6) {
            box(nil) { spinner }
            Text(caption.isEmpty ? " " : caption)
              .font(.footnote)
              .foregroundStyle(ADEColor.textSecondary)
          }
          .frame(maxWidth: .infinity, alignment: .leading)
          .accessibilityElement(children: .ignore)
          .accessibilityLabel(caption.isEmpty ? "Loading proof" : "Loading \(caption)")
        } else if citations?.resolveMissing != nil {
          HStack(alignment: .center, spacing: 10) {
            Image(systemName: "exclamationmark.triangle")
              .foregroundStyle(ADEColor.warning)
              .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
              Text(caption.isEmpty ? "Couldn’t load proof" : "Couldn’t load \"\(caption)\"")
                .font(.footnote.weight(.medium))
                .foregroundStyle(ADEColor.textPrimary)
              Text(citationFailureMessage ?? "The computer hasn’t returned this proof yet.")
                .font(.caption)
                .foregroundStyle(ADEColor.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if let resolve = citations?.resolveMissing {
              Button("Retry") {
                retrying = true
                Task {
                  await askSaved(fresh: true)
                  if saved == nil || (saved?.source == .video && citations?.linkLive == true) {
                    await resolve(artifactId)
                  }
                  if saved == nil, !Task.isCancelled { await askHelpers(fresh: true) }
                  retrying = false
                }
              }
              .font(.footnote.weight(.semibold))
              .buttonStyle(.bordered)
              .controlSize(.regular)
              .frame(minHeight: 44)
              .disabled(retrying)
              .adeInspectable("Work.Proof.Citation.Retry")
            }
          }
          .padding(10)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(ADEColor.recessedBackground.opacity(0.6), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
          .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
              .strokeBorder(ADEColor.border.opacity(0.3))
          )
          .adeInspectable("Work.Proof.Citation.RetryCard")
        } else {
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: "exclamationmark.triangle")
              .foregroundStyle(ADEColor.warning)
            Text(caption.isEmpty ? "Proof unavailable here" : "Proof unavailable here · \(caption)")
              .font(.footnote)
              .foregroundStyle(ADEColor.textSecondary)
          }
          .padding(10)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(ADEColor.recessedBackground.opacity(0.6), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
      }
      .fullScreenCover(isPresented: $savedViewerOpen) {
        if let savedImage {
          ZStack(alignment: .topTrailing) {
            Color.black.ignoresSafeArea()
            WorkProofZoomableImage(image: savedImage).ignoresSafeArea()
            Button { savedViewerOpen = false } label: {
              Image(systemName: "xmark.circle.fill")
                .font(.title2)
                .foregroundStyle(.white.opacity(0.85))
                .padding()
            }
            .accessibilityLabel("Close")
          }
        }
      }
      .task(id: "\(artifactId)|\(ownerNamespace)|\(citations?.linkLive ?? false)|\(citations?.retryGeneration ?? 0)") {
        resolvedMissingAttempt = false
        await askSaved(fresh: citations?.linkLive == false)
        // A saved picture needs nothing more; a video plays only from an awake
        // computer: the chat's own, or a helper's that is connected.
        if saved == nil || (saved?.source == .video && (savedByHelper || citations?.linkLive == true)) {
          await citations?.resolveMissing?(artifactId)
        }
        // Found by the host, this view is gone and its task cancelled.
        if saved == nil, !Task.isCancelled { await askHelpers() }
        guard !Task.isCancelled else { return }
        resolvedMissingAttempt = true
        await retrySavedProof()
      }
    }
    }
    .onChange(of: citations?.ownerKey) { oldOwner, newOwner in
      guard oldOwner != newOwner else { return }
      saved = nil
      savedImage = nil
      savedByHelper = false
      savedOwnerKey = newOwner
    }
  }

  // Metadata can arrive before the picture. Personal helpers save to the
  // parent and Cloud helpers to their own copy, so recheck both while visible.
  private func retrySavedProof() async {
    guard citations?.savedProof != nil || citations?.helperProof != nil else { return }
    for wait in [15, 60] where saved == nil {
      guard (try? await Task.sleep(for: .seconds(wait))) != nil, saved == nil else { return }
      await askSaved(fresh: true)
      if saved == nil, !Task.isCancelled { await askHelpers(fresh: true) }
    }
  }

  private static func isError(_ content: WorkLoadedArtifactContent?) -> Bool {
    if case .error = content { return true }
    return false
  }

  private static func keptPicture(
    _ artifact: ComputerUseArtifactSummary,
    ownerKey: WorkChatProofOwnerKey?
  ) -> WorkLoadedArtifactContent? {
    guard !workArtifactIsVideo(artifact) else { return nil }
    return workKeptProofImage(workProofImageCacheKey(artifact, ownerKey: ownerKey)).map { .image($0) }
  }

  // MARK: Room

  /// The one box every state of a proof draws in, so nothing under it moves
  /// from the spinner to the picture, or to a failure.
  private func box<Content: View>(
    _ artifact: ComputerUseArtifactSummary?,
    isVideo: Bool = false,
    @ViewBuilder content: () -> Content
  ) -> some View {
    let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
    return WorkProofBoxLayout(
      aspect: isVideo || artifact.map(workArtifactIsVideo) == true ? 16.0 / 10.0 : pictureAspect,
      maxHeight: mediaMaxHeight
    ) {
      content()
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ADEColor.recessedBackground.opacity(0.6))
        .clipShape(shape)
        .overlay(shape.strokeBorder(ADEColor.border.opacity(0.3)))
    }
  }

  private var pictureAspect: CGFloat {
    let loaded = citations?.content[artifactId]?.pictureSize ?? savedImage?.size
    let aspect: CGFloat?
    if let boxes = citations?.boxes {
      aspect = boxes.aspect(of: artifactId, loaded: loaded)
    } else {
      aspect = loaded.flatMap(WorkProofShapes.ratio)
    }
    // Room for a wide screenshot and for a phone's, before either is known.
    return aspect ?? (compact ? 1 : 4.0 / 3.0)
  }

  private var spinner: some View {
    ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
  }

  private func picture(_ image: UIImage) -> some View {
    Image(uiImage: image)
      .resizable()
      .scaledToFit()
  }

  // MARK: Saved by the chat's computer

  /// Asks the account for the saved copy until it has one; nil (not a cloud chat, nothing saved) leaves the view as it was.
  private func askSaved(fresh: Bool = false) async {
    let ownerKey = citations?.ownerKey
    if savedOwnerKey != ownerKey {
      saved = nil
      savedImage = nil
      savedByHelper = false
      savedOwnerKey = ownerKey
    }
    guard saved == nil, let ask = citations?.savedProof else { return }
    if let found = await ask(artifactId, fresh) { await show(found, byHelper: false, ownerKey: ownerKey) }
  }

  /// The same, of the copies the chat's helpers saved.
  private func askHelpers(fresh: Bool = false) async {
    let ownerKey = citations?.ownerKey
    guard let found = await citations?.helperProof?(artifactId, fresh) else { return }
    await show(found, byHelper: true, ownerKey: ownerKey)
  }

  private func show(_ found: CloudSavedChatProof, byHelper: Bool, ownerKey: WorkChatProofOwnerKey?) async {
    guard let image = await Self.savedPicture(found, artifactId: artifactId, ownerKey: ownerKey),
          !Task.isCancelled,
          citations?.ownerKey == ownerKey
    else { return }
    savedOwnerKey = ownerKey
    savedImage = image
    savedByHelper = byHelper
    saved = found
    if found.source == .image { WorkProofShapes.remember(image.size, for: artifactId) }
  }

  private static let savedImageCache: NSCache<NSString, UIImage> = {
    let cache = NSCache<NSString, UIImage>()
    cache.countLimit = 48
    cache.totalCostLimit = 32 * 1024 * 1024
    return cache
  }()

  private static var savedImageWipes = 0

  static func clearSavedImageCache() {
    savedImageWipes += 1
    savedImageCache.removeAllObjects()
  }

  /// Decoded off the main thread. New bytes for an id come with another size.
  private static func savedPicture(
    _ proof: CloudSavedChatProof,
    artifactId: String,
    ownerKey: WorkChatProofOwnerKey?
  ) async -> UIImage? {
    let ownerPrefix = workProofMediaOwnerNamespace(ownerKey).map { "\($0):" } ?? ""
    let key = "\(ownerPrefix)\(artifactId):\(proof.data.count)" as NSString
    if let cached = savedImageCache.object(forKey: key) { return cached }
    let wipesAtStart = savedImageWipes
    // The account can leave during the decode: its picture is not kept or shown.
    guard let image = await workDecodedProofImageOffMain(proof.data), savedImageWipes == wipesAtStart else { return nil }
    let cost = max(1, Int(image.size.width * image.size.height * image.scale * image.scale) * 4)
    savedImageCache.setObject(image, forKey: key, cost: cost)
    return image
  }

  /// The saved picture where the live proof would be. A video shows its
  /// still with "Wake to play"; the video itself plays only from the computer.
  @ViewBuilder
  private func savedMedia(
    _ proof: CloudSavedChatProof,
    artifact: ComputerUseArtifactSummary?,
    label: String,
    liveFailed: Bool = false,
    onOpen: (() -> Void)? = nil,
    retry: @escaping @MainActor () async -> Void
  ) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      if let image = savedImage {
        box(artifact, isVideo: proof.source == .video) {
          ZStack {
            if proof.source == .image, let onOpen {
              Button(action: onOpen) { picture(image) }
                .buttonStyle(.plain)
                .accessibilityLabel(label)
                .accessibilityHint("Opens the proof full screen")
            } else {
              picture(image)
                .accessibilityLabel(label)
            }
            if proof.source == .video, !savedByHelper, let wake = citations?.wakeComputer {
              Button {
                waking = true
                Task {
                  await wake()
                  await retry()
                  waking = false
                }
              } label: {
                Label(waking ? "Waking…" : "Wake to play", systemImage: waking ? "hourglass" : "play.fill")
                  .font(.footnote.weight(.semibold))
              }
              .buttonStyle(.borderedProminent)
              .disabled(waking)
            }
          }
        }
      }
      if savedByHelper {
        if proof.source == .video {
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text("A still from the video. The video is on the computer of the chat that made it.")
              .font(.caption2)
              .foregroundStyle(ADEColor.textMuted)
            if liveFailed {
              Spacer(minLength: 8)
              retryButton(retry)
            }
          }
        }
      } else if !(citations?.linkLive ?? false) {
        // An awake computer's picture shown from the account needs no note: it is
        // the same picture, and there is nothing to retry.
        HStack(alignment: .firstTextBaseline, spacing: 8) {
          Text(proof.source == .video ? "A still from the video, saved while its computer rests." : "Saved copy, shown while its computer rests.")
            .font(.caption2)
            .foregroundStyle(ADEColor.textMuted)
          Spacer(minLength: 8)
          retryButton(retry)
        }
      }
    }
  }

  /// Asks for the live proof again; the saved copy stays until it comes.
  private func retryButton(_ retry: @escaping @MainActor () async -> Void) -> some View {
    Button(retrying ? "Retrying…" : "Retry") {
      retrying = true
      Task {
        await retry()
        retrying = false
      }
    }
    .font(.caption2.weight(.semibold))
    .buttonStyle(.borderless)
    .disabled(retrying || waking)
  }

  private var citationFailureMessage: String? {
    guard let citations else { return nil }
    if let specific = citations.missingErrors[artifactId]?.trimmingCharacters(in: .whitespacesAndNewlines),
       !specific.isEmpty {
      return specific
    }
    if let listError = citations.metadataError?.trimmingCharacters(in: .whitespacesAndNewlines),
       !listError.isEmpty {
      return listError
    }
    if citations.resolveMissing != nil, !citations.linkLive {
      return "Can’t reach the computer to load this proof."
    }
    return nil
  }

  @ViewBuilder
  private func media(
    artifact: ComputerUseArtifactSummary,
    content: WorkLoadedArtifactContent?,
    load: @escaping WorkArtifactLoader
  ) -> some View {
    switch content {
    case .image(let image):
      box(artifact) {
        Button {
          viewerOpen = true
        } label: {
          picture(image)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(captionText(artifact))
        .accessibilityHint("Opens the proof full screen")
      }
    case .video(let url), .remoteURL(let url):
      box(artifact, isVideo: true) {
        WorkArtifactInlineVideoView(url: url, seek: $seekRequest) { viewerOpen = true }
      }
    case .videoOnDemand(let sizeBytes):
      box(artifact, isVideo: true) {
        WorkArtifactPlayPlaceholder(
          sizeBytes: sizeBytes,
          tint: ADEColor.textSecondary,
          onPlay: { Task { await load(artifact, .play) } }
        )
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color.black.opacity(0.85))
      }
    case .text:
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        textProofLine("This proof is text.")
        Button("Read") { viewerOpen = true }
          .font(.footnote.weight(.semibold))
          .buttonStyle(.borderless)
      }
    case .error(let message):
      if drawsPicture(artifact) {
        box(artifact) {
          VStack(spacing: 4) {
            Image(systemName: "exclamationmark.triangle")
              .foregroundStyle(ADEColor.warning)
            Text(message)
              .font(.footnote)
              .foregroundStyle(ADEColor.textSecondary)
              .multilineTextAlignment(.center)
              .minimumScaleFactor(0.7)
            retryButton(artifact, load: load)
          }
          .padding(8)
        }
      } else {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
          textProofLine(message)
          retryButton(artifact, load: load)
        }
      }
    case .none:
      if drawsPicture(artifact) {
        box(artifact) { spinner }
      } else {
        textProofLine("Loading proof…")
      }
    }
  }

  /// Any other proof is a line of text here, before and after it loads.
  private func drawsPicture(_ artifact: ComputerUseArtifactSummary) -> Bool {
    workArtifactIsImage(artifact) || workArtifactIsVideo(artifact)
  }

  private func textProofLine(_ text: String) -> some View {
    Text(text)
      .font(.footnote)
      .foregroundStyle(ADEColor.textSecondary)
      .frame(maxWidth: .infinity, alignment: .leading)
  }

  private func retryButton(_ artifact: ComputerUseArtifactSummary, load: @escaping WorkArtifactLoader) -> some View {
    Button("Retry") { Task { await load(artifact, .retry) } }
      .font(.footnote.weight(.semibold))
      .buttonStyle(.borderless)
  }

  private func captionText(_ artifact: ComputerUseArtifactSummary) -> String {
    if !caption.isEmpty { return caption }
    let description = artifact.description?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return description.isEmpty ? WorkProofRowModel(artifact: artifact).title : description
  }

  @ViewBuilder
  private func captionRows(_ artifact: ComputerUseArtifactSummary) -> some View {
    let chapters = workDemoChapters(artifact.metadataJson)
    HStack(alignment: .firstTextBaseline, spacing: 8) {
      Text(captionText(artifact))
        .font(.footnote)
        .foregroundStyle(ADEColor.textSecondary)
        .frame(maxWidth: .infinity, alignment: .leading)
      // One chapter has nowhere to jump to.
      if chapters.count > 1 {
        Button {
          withAnimation(.easeOut(duration: 0.15)) { chaptersOpen.toggle() }
        } label: {
          HStack(spacing: 3) {
            Text("Chapters · \(chapters.count)")
            Image(systemName: "chevron.down")
              .imageScale(.small)
              .rotationEffect(.degrees(chaptersOpen ? 180 : 0))
          }
          .font(.caption2)
          .foregroundStyle(ADEColor.textSecondary.opacity(0.75))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(chaptersOpen ? "Hide chapters" : "Show \(chapters.count) chapters")
      }
    }
    if chapters.count > 1, chaptersOpen {
      WorkDemoChaptersRow(chapters: chapters) { seekRequest = $0 }
    }
    // The one provenance fact worth a line in an answer: a video older than the request.
    if let older = workProofProvenanceLines(artifact.metadataJson).older {
      Text(older)
        .font(.caption2)
        .foregroundStyle(ADEColor.warning)
    }
  }
}

/// A ```proof-compare block: before and after, side by side.
struct WorkProofCompareView: View {
  let compare: WorkProofCompare

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .top, spacing: 8) {
        side("Before", compare.before)
        side("After", compare.after)
      }
      if !compare.caption.isEmpty {
        Text(compare.caption)
          .font(.footnote)
          .foregroundStyle(ADEColor.textPrimary)
      }
    }
  }

  private func side(_ title: String, _ entry: WorkProofCompareSide) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(title.uppercased())
        .font(.caption2.weight(.semibold))
        .foregroundStyle(ADEColor.textMuted)
      WorkProofCitationView(artifactId: entry.artifactId, caption: entry.label, compact: true)
        .id(entry.artifactId)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }
}
