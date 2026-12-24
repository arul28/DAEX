import SwiftUI
import UIKit

struct ExportedFileItem: Identifiable {
  let id = UUID()
  let url: URL
}

/// One open file. This outer view hears every sync publish and does no more
/// than note what the page needs from it; the page itself is drawn again only
/// when that, or the file's own content, changed.
struct FilesDetailScreen: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private let workspace: FilesWorkspace
  private let focusLine: Int?
  private let transitionNamespace: Namespace.ID?
  private let onBack: (() -> Void)?
  private let navigateToDirectory: (String) -> Void
  private let duoChrome: FilesDuoEditorChrome?
  private let computerIsOff: Bool
  @StateObject private var model: FilesDetailModel

  /// `computerIsOff`: the file is on another computer, and that one is off.
  init(
    workspace: FilesWorkspace,
    relativePath: String,
    focusLine: Int?,
    transitionNamespace: Namespace.ID?,
    onBack: (() -> Void)? = nil,
    navigateToDirectory: @escaping (String) -> Void,
    duoChrome: FilesDuoEditorChrome? = nil,
    slot: FilesEditorSlot = .main,
    computerIsOff: Bool = false
  ) {
    self.workspace = workspace
    self.focusLine = focusLine
    self.transitionNamespace = transitionNamespace
    self.onBack = onBack
    self.navigateToDirectory = navigateToDirectory
    self.duoChrome = duoChrome
    self.computerIsOff = computerIsOff
    _model = StateObject(wrappedValue: FilesDetailModel.opening(
      relativePath,
      in: workspace,
      slot: duoChrome?.isSide == true ? .side : slot,
      focusLine: focusLine,
      sync: SyncMenuSafePublisher.shared.service
    ))
  }

  private struct FileRead: Equatable {
    let revision: Int
    /// The workspace's computer: the file is read again when it is back.
    let link: LaneComputerLink
  }

  private struct DiffRead: Equatable {
    let mode: FilesDiffMode
    let link: LaneComputerLink
  }

  @State private var steady = SteadyViewHolder<FilesDetailPage>()

  var body: some View {
    let syncService = syncPublishes.service
    let link = syncService.laneComputerLink(workspace.id)
    steady(FilesDetailPage(
      syncService: syncService,
      model: model,
      workspace: workspace,
      focusLine: focusLine,
      transitionNamespace: transitionNamespace,
      onBack: onBack,
      navigateToDirectory: navigateToDirectory,
      duoChrome: duoChrome,
      computerIsOff: computerIsOff
    ))
    // What the file is read for is no part of the page, which draws none of it.
    .activeTabTask(id: FileRead(revision: syncService.filesProjectionRevision, link: link)) { read in
      await model.refresh(read.link)
    }
    // Only while a diff is on screen.
    .activeTabTask(id: model.mode == .diff ? DiffRead(mode: model.diffMode, link: link) : nil) { read in
      await model.refreshDiff(read.link)
    }
  }
}

struct FilesDetailPage: View, Equatable {
  /// Not observed: the body draws nothing from it.
  let syncService: SyncService
  @ObservedObject var model: FilesDetailModel
  /// Held landscape on a phone (the Duo's closed display included) the
  /// rail has little height: Changes moves into ⋯ so the tabs keep room.
  @Environment(\.verticalSizeClass) var verticalSizeClass
  @State var dismissViewer = SteadyDismiss()

  let workspace: FilesWorkspace
  let focusLine: Int?
  let transitionNamespace: Namespace.ID?
  let onBack: (() -> Void)?
  let navigateToDirectory: (String) -> Void
  /// Set by the Duo's Files window: the viewer's controls move into the system
  /// toolbar (the edge bar held landscape) and the breadcrumb becomes the
  /// subtitle. Nil keeps the phone's in-content strip.
  let duoChrome: FilesDuoEditorChrome?
  /// Says so above the file, and shows no load error under it.
  let computerIsOff: Bool

  nonisolated static func == (lhs: FilesDetailPage, rhs: FilesDetailPage) -> Bool {
    // The closures only act: they do the same thing for the same file.
    lhs.workspace == rhs.workspace
      && lhs.focusLine == rhs.focusLine
      && lhs.transitionNamespace == rhs.transitionNamespace
      && (lhs.onBack == nil) == (rhs.onBack == nil)
      && lhs.duoChrome?.slots == rhs.duoChrome?.slots
      && lhs.computerIsOff == rhs.computerIsOff
  }

  @State var isDetailsSheetPresented = false
  @State var exportedFileItem: ExportedFileItem? = nil
  @State var exportedFileCleanupURL: URL? = nil
  @State var isExportingFile = false
  @State var exportTask: Task<Void, Never>? = nil
  /// The trailing safe area the edge bar reserves (wide, held landscape).
  @State var railInset: CGFloat = 0

  var relativePath: String { model.path }
  var blob: SyncFileBlob? { model.blob }
  var mode: FilesEditorMode { model.mode }
  var markdownViewMode: FilesMarkdownViewMode { model.markdownViewMode }
  var diffMode: FilesDiffMode { model.diffMode }
  var codeLayoutMode: FilesCodeLayoutMode { model.codeLayoutMode }

  private var metadata: FilesFileMetadata? {
    guard let blob, model.hasLoadedHistory else { return nil }
    let latest = model.historyEntries.first
    return FilesFileMetadata(
      sizeText: formattedFileSize(blob.size),
      languageLabel: fileKindLabel(for: blob),
      lastCommitTitle: latest?.subject,
      lastCommitDateText: relativeDateDescription(from: latest?.authoredAt)
    )
  }

  var language: FilesLanguage {
    FilesLanguage.detect(languageId: blob?.languageId, filePath: relativePath)
  }

  var editorModes: [FilesEditorMode] {
    filesEditorModes(laneId: workspace.laneId)
  }

  var historyFallback: FilesSectionFallback? {
    filesHistoryFallback(laneId: workspace.laneId, entries: model.historyEntries, errorMessage: model.historyErrorMessage)
  }

  var isMarkdownFile: Bool {
    guard let blob else { return false }
    return filesIsMarkdown(blob: blob, path: relativePath)
  }

  var fullPath: String {
    filesFullPath(rootPath: workspace.rootPath, relativePath: relativePath)
  }

  /// Under the Duo's edge bar the code reaches the screen edge and stops
  /// short of the rail by the bar's own width.
  private var trailingMargin: CGFloat? {
    guard duoChrome?.runsUnderRail == true else { return nil }
    return railInset
  }

  var body: some View {
    Group {
      if let blob {
        filesContentHero(blob: blob)
          .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
      } else if model.errorMessage == nil, !computerIsOff {
        ADECardSkeleton(rows: 4)
          .padding(16)
        Spacer(minLength: 0)
      } else {
        Spacer(minLength: 0)
      }
    }
    .fills(dismissViewer)
    .adeScreenBackground()
    .adeNavigationGlass()
    .adeRootTabBarHidden()
    .adeAnalyticsScreen(.fileDetail)
    // The file's name is the floating capsule over the code on every
    // display (the wide window's design), not the bar's title.
    .navigationTitle("")
    .navigationBarTitleDisplayMode(.inline)
    .toolbar { viewerToolbar(duoChrome) }
    // Held landscape on a phone, back and ⋯ ride the file's header row: the
    // closed display's rail folds its five tabs to one under two top items.
    .toolbar(changesInMenu(duoChrome) ? .hidden : .automatic, for: .navigationBar)
    .safeAreaInset(edge: .top, spacing: 0) {
      VStack(alignment: .leading, spacing: 6) {
        // The file's name floats over the code in a slim glass capsule (the
        // bar beside or above it is the edge bar or the stack's top bar).
        viewerHeader
          .padding(.horizontal, 12)
          .padding(.top, 6)
        if computerIsOff {
          FilesMachineOfflineBanner()
            .padding(.horizontal, 16)
            .background(ADEColor.pageBackground.opacity(0.94))
        }
        // With a copy on screen it is a failed export, not the load.
        if let errorMessage = model.errorMessage, !computerIsOff || blob != nil {
          FilesCompactBanner(
            symbol: "exclamationmark.triangle.fill",
            tint: ADEColor.danger,
            title: errorMessage,
            actionTitle: "Retry",
            onAction: { Task { await model.load() } }
          )
          .padding(.horizontal, 16)
          .background(ADEColor.pageBackground.opacity(0.94))
        }
      }
      .padding(.bottom, 4)
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .environment(\.filesViewerTrailingMargin, trailingMargin)
    .onGeometryChange(for: CGFloat.self) { proxy in
      proxy.safeAreaInsets.trailing
    } action: { inset in
      if railInset != inset { railInset = inset }
    }
    .adeNavigationZoomTransition(id: transitionNamespace == nil ? nil : filesTransitionId(kind: "container", workspaceId: workspace.id, path: relativePath), in: transitionNamespace)
    .sheet(isPresented: $isDetailsSheetPresented) {
      FilesDetailsSheet(
        relativePath: relativePath,
        fullPath: fullPath,
        blob: blob,
        metadata: metadata,
        language: language,
        historyEntries: model.historyEntries,
        historyFallback: historyFallback,
        hasLoadedHistory: model.hasLoadedHistory,
        isLaneBacked: workspace.laneId != nil
      )
      .presentationDetents([.medium, .large])
      .presentationDragIndicator(.visible)
      .environmentObject(syncService)
    }
    .sheet(item: $exportedFileItem, onDismiss: cleanupExportedFile) { item in
      WorkActivityViewController(items: [item.url])
    }
    .onDisappear {
      exportTask?.cancel()
      exportTask = nil
      cleanupExportedFile()
    }
  }

  func showsCodeLayoutControl(blob: SyncFileBlob) -> Bool {
    switch mode {
    case .preview:
      if isMarkdownFile {
        return markdownViewMode == .source
      }
      return !blob.isBinary && !filesIsMarkdown(blob: blob, path: relativePath)
    case .diff:
      return workspace.laneId != nil
    }
  }

  func fileKindLabel(for blob: SyncFileBlob) -> String {
    if filesIsImagePreviewable(path: relativePath, blob: blob) {
      return "Image"
    }
    if let binaryKind = filesBinaryKind(path: relativePath, mimeType: blob.mimeType) {
      return binaryKind.label
    }
    if blob.isBinary {
      return "Binary"
    }
    return language.displayName
  }

  @ViewBuilder
  private func filesContentHero(blob: SyncFileBlob) -> some View {
    switch mode {
    case .preview:
      filesPreviewContent(blob: blob)
    case .diff:
      filesDiffContent(blob: blob)
    }
  }

  @ViewBuilder
  private func filesPreviewContent(blob: SyncFileBlob) -> some View {
    if let limit = filesOmittedPreviewLimit(blob: blob) {
      FilesContentFallback(
        symbol: "doc.text.magnifyingglass",
        title: limit.title,
        message: limit.message
      )
      .padding(16)
    } else if filesIsImagePreviewable(path: relativePath, blob: blob) {
      FilesImagePreview(image: model.image, isDecoding: model.isDecodingImage)
    } else if blob.isBinary {
      let binaryKind = filesBinaryKind(path: relativePath, mimeType: blob.mimeType)
      FilesContentFallback(
        symbol: binaryKind?.symbol ?? "doc.fill",
        title: binaryKind.map { "\($0.label) file" } ?? "Binary file",
        message: "iPhone cannot preview this binary inline. Use \(Brand.name) on the machine to preview it or open it with a local tool."
      )
      .padding(16)
    } else {
      if let limit = filesPartialPreviewLimit(blob: blob, focusLine: focusLine) {
        // Takes precedence over the generic size cap: "we only got the start"
        // is the honest reason, and it is the one that explains a line number
        // that goes nowhere. The start that did load still shows under it.
        if let focusLine, focusLine > filesPartialPreviewLineCount(blob.content) {
          FilesContentFallback(
            symbol: "doc.text.magnifyingglass",
            title: limit.title,
            message: limit.message
          )
          .padding(16)
        } else {
          VStack(spacing: 0) {
            FilesCompactBanner(
              symbol: "doc.text.magnifyingglass",
              tint: ADEColor.warning,
              title: "\(limit.title). Open it in \(Brand.name) on your machine to read the rest.",
              actionTitle: nil,
              onAction: nil
            )
            .padding(.horizontal, 16)
            .padding(.bottom, 6)
            SyntaxHighlightedCodeView(
              text: filesPartialPreviewPrefix(blob.content),
              language: language,
              focusLine: focusLine,
              place: model.place,
              layoutMode: codeLayoutMode,
              fillsContainer: true
            )
          }
        }
      } else if let limit = filesTextPreviewLimit(blob: blob) {
        FilesContentFallback(
          symbol: "doc.text.magnifyingglass",
          title: limit.title,
          message: limit.message
        )
        .padding(16)
      } else if filesIsMarkdown(blob: blob, path: relativePath) {
        if markdownViewMode == .source {
          SyntaxHighlightedCodeView(
            text: blob.content,
            language: .markdown,
            focusLine: focusLine,
            place: model.place,
            layoutMode: codeLayoutMode,
            fillsContainer: true
          )
        } else {
          FilesMarkdownPreview(text: filesStripYamlFrontmatter(blob.content), place: model.place, fillsContainer: true)
        }
      } else {
        SyntaxHighlightedCodeView(
          text: blob.content,
          language: language,
          focusLine: focusLine,
          place: model.place,
          layoutMode: codeLayoutMode,
          fillsContainer: true
        )
      }
    }
  }

  @ViewBuilder
  private func filesDiffContent(blob _: SyncFileBlob) -> some View {
    if workspace.laneId == nil {
      FilesContentFallback(
        symbol: "arrow.left.arrow.right",
        title: "Diff needs a lane",
        message: "Open this file from a lane-backed workspace to compare working tree or staged changes."
      )
      .padding(16)
    } else if computerIsOff, model.diff == nil {
      Color.clear
    } else if let diffErrorMessage = model.diffErrorMessage {
      FilesCompactBanner(
        symbol: "exclamationmark.triangle.fill",
        tint: ADEColor.danger,
        title: diffErrorMessage,
        actionTitle: "Retry",
        onAction: { Task { await model.loadDiff() } }
      )
      .padding(16)
    } else if let diffRenderState = model.diff, diffRenderState.diff.isBinary == true {
      FilesContentFallback(
        symbol: "doc.badge.gearshape",
        title: "Binary diff",
        message: "The machine reported a binary diff that cannot be rendered inline."
      )
      .padding(16)
    } else if let diffRenderState = model.diff, !diffRenderState.hasVisibleChanges {
      FilesContentFallback(
        symbol: "checkmark.circle",
        title: "No \(diffMode.title.lowercased()) changes",
        message: "This file matches the selected \(diffMode.title.lowercased()) diff scope."
      )
      .padding(16)
    } else if let diffRenderState = model.diff, let limit = diffRenderState.previewLimit {
      FilesContentFallback(
        symbol: "arrow.left.arrow.right",
        title: limit.title,
        message: limit.message
      )
      .padding(16)
    } else if let diffRenderState = model.diff {
      FilesInlineDiffView(
        diffMode: diffMode,
        place: model.place,
        lines: diffRenderState.inlineLines,
        language: FilesLanguage.detect(languageId: diffRenderState.diff.language, filePath: relativePath),
        layoutMode: codeLayoutMode,
        fillsContainer: true
      )
      .id(diffMode)
    } else {
      ADECardSkeleton(rows: 5)
        .padding(16)
    }
  }
}

private struct FilesImagePreview: View {
  let image: UIImage?
  let isDecoding: Bool

  var body: some View {
    if let image {
      ZoomableImageView(image: image, fillsContainer: true)
    } else if isDecoding {
      // A moment: the bytes are here.
      Color.clear
    } else {
      FilesContentFallback(
        symbol: "photo",
        title: "Image preview pending",
        message: "The machine returned metadata only. Reconnect to stream the full bytes."
      )
      .padding(16)
    }
  }
}
