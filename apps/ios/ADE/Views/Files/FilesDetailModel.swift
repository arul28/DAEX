import SwiftUI

/// Where a file is open. Each keeps its own place in the file.
enum FilesEditorSlot: String {
  case main
  /// The wide window's second group.
  case side
  /// A chat's tools pane.
  case pane
}

/// Where one open file was left. Not observed: scrolling draws nothing.
@MainActor
final class FilesReadingPlace {
  /// The first line on screen; nil at the top.
  var line: Int?
  /// The first line on screen of each diff, by its id.
  var diffLines: [FilesDiffMode: String] = [:]
  /// How far down the rendered Markdown is, as a share of its height.
  var markdownShare: CGFloat = 0
  /// The asked-for line the page has gone to already.
  var handledFocusLine: Int?

  /// The page opens with `line` a few lines from the top.
  func open(at line: Int?) {
    guard let line, handledFocusLine != line else { return }
    handledFocusLine = line
    self.line = max(1, line - 8)
  }
}

/// One open file: its content, its diffs and its history.
///
/// It outlives the page. A fold, a turn into another layout or a second visit
/// builds the page again, and that one draws the same thing on its first
/// frame. A file opened for the first time draws the copy this phone saved.
@MainActor
final class FilesDetailModel: ObservableObject {
  let workspaceId: String
  let laneId: String?
  let path: String
  private let sync: SyncService
  private(set) var place = FilesReadingPlace()

  @Published private(set) var blob: SyncFileBlob?
  @Published private(set) var image: UIImage?
  /// The picture's bytes are here and being decoded.
  @Published private(set) var isDecodingImage = false
  @Published var errorMessage: String?
  @Published var mode: FilesEditorMode = .preview {
    didSet { readSavedDiff() }
  }
  @Published var markdownViewMode: FilesMarkdownViewMode = .preview
  @Published var diffMode: FilesDiffMode = .unstaged {
    didSet { readSavedDiff() }
  }
  @Published var codeLayoutMode: FilesCodeLayoutMode = .wrap
  /// The last diff read of each kind, so switching between them, or reading
  /// one again, never blanks the page.
  @Published private var diffs: [FilesDiffMode: FilesDiffRenderState] = [:]
  @Published private var diffErrors: [FilesDiffMode: String] = [:]
  @Published private(set) var historyEntries: [GitFileHistoryEntry] = []
  @Published private(set) var historyErrorMessage: String?
  @Published private(set) var hasLoadedHistory = false
  /// `readFile` has returned once, so `blob` is not only the first-frame copy.
  private(set) var hasReadFile = false

  private var lastRead = Date.distantPast
  private var needsHistory = true

  var diff: FilesDiffRenderState? { diffs[diffMode] }
  var diffErrorMessage: String? { diffErrors[diffMode] }

  private var imageCacheKey: String { "files-preview::\(workspaceId)::\(path)" }

  private init(path: String, workspace: FilesWorkspace, sync: SyncService) {
    self.path = path
    workspaceId = workspace.id
    laneId = workspace.laneId
    self.sync = sync
    readSavedCopy()
  }

  // MARK: Kept pages

  /// A page holds a whole file, so only the last few stay; older ones open
  /// from their saved copy.
  private static let shortlist = ScreenMemoryShortlist(limit: 8)

  private static func screen(_ path: String, _ workspaceId: String, _ slot: FilesEditorSlot) -> String {
    "file:\(slot.rawValue):\(workspaceId):\(path)"
  }

  static func kept(_ path: String, workspaceId: String, slot: FilesEditorSlot, scope: String) -> FilesDetailModel? {
    ScreenMemory.shared.value(screen(path, workspaceId, slot), scope: scope)
  }

  /// The file as it was left, or a new page from the saved copy.
  static func opening(
    _ path: String,
    in workspace: FilesWorkspace,
    slot: FilesEditorSlot,
    focusLine: Int?,
    sync: SyncService
  ) -> FilesDetailModel {
    let scope = sync.screenScope
    let model = kept(path, workspaceId: workspace.id, slot: slot, scope: scope)
      ?? FilesDetailModel(path: path, workspace: workspace, sync: sync)
    model.place.open(at: focusLine)
    shortlist.store(model, screen(path, workspace.id, slot), scope: scope)
    return model
  }

  /// The person picked the file again: it opens at the top, as text.
  static func startOver(_ path: String, workspaceId: String, slot: FilesEditorSlot, scope: String) {
    guard let model = kept(path, workspaceId: workspaceId, slot: slot, scope: scope) else { return }
    model.place = FilesReadingPlace()
    model.mode = .preview
    model.diffMode = .unstaged
    model.markdownViewMode = .preview
    model.errorMessage = nil
  }

  /// The first group closed and the second one's file takes its place: it is
  /// the same page, on the same line.
  static func moveSideToMain(_ path: String, workspaceId: String, scope: String) {
    guard let model = kept(path, workspaceId: workspaceId, slot: .side, scope: scope) else { return }
    shortlist.store(model, screen(path, workspaceId, .main), scope: scope)
    // One group's page: the same file opened to the side again is its own.
    ScreenMemory.shared.remove(screen(path, workspaceId, .side), scope: scope)
  }

  // MARK: The first frame

  private var isImage: Bool {
    filesIsImagePreviewable(
      path: path,
      blob: blob ?? SyncFileBlob(path: path, size: 0, encoding: "utf8", isBinary: true, content: "")
    )
  }

  private func readSavedCopy() {
    if isImage, let bytes = ADEImageCache.shared.cachedData(for: imageCacheKey) {
      image = ADEImageCache.shared.peek(imageCacheKey)
      if image == nil { decodeSavedImage() }
      blob = SyncFileBlob(
        path: path, size: bytes.count, encoding: "base64", isBinary: true, content: "", previewKind: "image"
      )
    }
    let workspaceId = self.workspaceId, path = self.path
    // A picture comes from the image cache: decoding its bytes out of the
    // saved JSON is not work for a first frame.
    let wantsContent = !isImage
    guard let (saved, history) = sync.firstFrameRead({
      (
        wantsContent ? $0.fetchFileContentSnapshot(workspaceId: workspaceId, path: path) : nil,
        $0.fetchFileHistorySnapshot(workspaceId: workspaceId, path: path)
      )
    })?.value else { return }
    if let history {
      historyEntries = history
      hasLoadedHistory = true
    }
    if let saved { blob = saved }
  }

  /// A picture not decoded yet in this run of the app shows a moment after
  /// the first frame: decoding a photo would hold up the push.
  private func decodeSavedImage() {
    let key = imageCacheKey
    isDecodingImage = true
    Task {
      let saved = await ADEImageCache.shared.decodedImage(for: key)
      if image == nil { image = saved }
      isDecodingImage = false
    }
  }

  /// The saved diff, in the same frame as the tap that asks for it.
  private func readSavedDiff() {
    guard mode == .diff, laneId != nil, diffs[diffMode] == nil else { return }
    let workspaceId = self.workspaceId, path = self.path, kind = diffMode.rawValue
    if let saved = sync.firstFrameRead({
      $0.fetchFileDiffSnapshot(workspaceId: workspaceId, path: path, mode: kind).map { FilesDiffRenderState(diff: $0) }
    })?.value {
      diffs[diffMode] = saved
    }
  }

  // MARK: Reads

  /// A projection bump re-reads the open file, but not within a few seconds
  /// of the last read: reading a file writes the phone's cache, and that write
  /// bumps the projection again, which re-read the file in a loop (a request
  /// every ~0.7s for as long as a file was open). The same rule covers a page
  /// that a fold built again.
  func refresh(_ link: LaneComputerLink) async {
    switch link {
    case .up:
      if blob != nil, errorMessage == nil, Date().timeIntervalSince(lastRead) < filesDetailQuietInterval {
        // That bump can cancel the read it came from before the history.
        if needsHistory { await loadHistory() }
        return
      }
      await load()
    case .coming:
      // Read when the computer is there: until then a missing file is no error.
      if blob == nil, errorMessage != nil { errorMessage = nil }
      await showSavedCopy()
    case .down:
      await showSavedCopy()
      // The saved copy is all there is to read, and it can be exported.
      if blob != nil { hasReadFile = true }
      guard blob == nil || !hasLoadedHistory else { return }
      // At launch the dial starts a moment after the first frame.
      if blob == nil { try? await Task.sleep(for: .seconds(1)) }
      guard !Task.isCancelled else { return }
      await load()
    }
  }

  /// A copy too large for the first frame still shows before the machine answers.
  private func showSavedCopy() async {
    let workspaceId = self.workspaceId, path = self.path
    guard blob == nil,
      let saved = await sync.readDatabaseOffMain({ $0.fetchFileContentSnapshot(workspaceId: workspaceId, path: path) }),
      blob == nil
    else { return }
    await show(saved)
  }

  func load() async {
    await showSavedCopy()
    do {
      let loaded = try await sync.readFile(workspaceId: workspaceId, path: path)
      // With no link that was the saved copy: the file is read once it is back.
      if sync.laneComputerLink(workspaceId) == .up { lastRead = Date() }
      needsHistory = true
      hasReadFile = true
      await show(loaded)
      if errorMessage != nil { errorMessage = nil }
    } catch {
      // A link that comes back reads again (`refresh`).
      guard !Task.isCancelled, sync.laneComputerLink(workspaceId) != .coming else { return }
      errorMessage = error.localizedDescription
      return
    }
    await loadHistory()
    if mode == .diff { await loadDiff() }
  }

  private func show(_ next: SyncFileBlob) async {
    guard blob != next else { return }
    guard filesIsImagePreviewable(path: path, blob: next), !next.content.isEmpty || next.dataUrl?.isEmpty == false else {
      blob = next
      return
    }
    let key = imageCacheKey
    isDecodingImage = image == nil
    blob = next
    let bytes = await Task.detached(priority: .userInitiated) { filesImageData(from: next) }.value
    if let bytes, bytes != ADEImageCache.shared.cachedData(for: key) {
      ADEImageCache.shared.store(bytes, for: key)
      image = await ADEImageCache.shared.decodedImage(for: key)
    } else if image == nil {
      image = await ADEImageCache.shared.decodedImage(for: key)
    }
    isDecodingImage = false
  }

  private func loadHistory() async {
    guard let laneId else {
      needsHistory = false
      if !hasLoadedHistory { hasLoadedHistory = true }
      return
    }
    do {
      let entries = try await sync.fetchFileHistory(workspaceId: workspaceId, laneId: laneId, path: path, limit: 10)
      if historyEntries != entries { historyEntries = entries }
      historyErrorMessage = nil
    } catch {
      guard !Task.isCancelled else { return }
      // History already on screen stays.
      if !hasLoadedHistory { historyErrorMessage = error.localizedDescription }
    }
    needsHistory = false
    if !hasLoadedHistory { hasLoadedHistory = true }
  }

  /// The diff on screen, when it is opened and when its computer comes or goes.
  func refreshDiff(_ link: LaneComputerLink) async {
    let kind = diffMode
    if link == .coming {
      if diffErrors[kind] != nil { diffErrors[kind] = nil }
      return
    }
    if link == .down, diffs[kind] == nil {
      // At launch the dial starts a moment after the first frame.
      try? await Task.sleep(for: .seconds(1))
      guard !Task.isCancelled else { return }
    }
    await loadDiff()
  }

  func loadDiff() async {
    guard let laneId else { return }
    let kind = diffMode
    do {
      let loaded = try await sync.fetchFileDiff(workspaceId: workspaceId, laneId: laneId, path: path, mode: kind.rawValue)
      if diffs[kind]?.diff != loaded {
        // Comparing two long files is far too slow for the main thread.
        diffs[kind] = await Task.detached(priority: .userInitiated) { FilesDiffRenderState(diff: loaded) }.value
      }
      diffErrors[kind] = nil
    } catch {
      guard !Task.isCancelled, sync.laneComputerLink(workspaceId) != .coming else { return }
      if diffs[kind] == nil { diffErrors[kind] = error.localizedDescription }
    }
  }
}
