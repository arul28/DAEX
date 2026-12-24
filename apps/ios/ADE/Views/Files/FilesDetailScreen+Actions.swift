import SwiftUI
import UIKit

// MARK: - Viewer chrome

extension EnvironmentValues {
  /// Opens a file in the Files window's second editor group. Nil wherever
  /// there is no second group to open.
  @Entry var filesOpenToSide: ((String) -> Void)? = nil
}

/// What the wide Files window tells one editor group about its place. The
/// phone's viewer has none.
struct FilesDuoEditorChrome {
  /// Opens the same file in a second group; nil when one is already open.
  var onOpenToSide: (() -> Void)?
  /// Closes this group; nil for the only group.
  var onCloseGroup: (() -> Void)?
  /// Searches the workspace (the viewer is not a text view, so find in file
  /// is the workspace search).
  var onFind: () -> Void
  /// Shows or hides the file tree; nil while two groups hide it.
  var onToggleTree: (() -> Void)?
  var treeVisible: Bool
  /// This group's bar is the Duo's edge bar: the code runs under the rail's
  /// strip, stopping short of the rail.
  var runsUnderRail = false
  /// False for the left of two groups sharing one stack: its controls (close,
  /// changes, ⋯) move into its header capsule so they don't merge into the
  /// right group's bar.
  var declaresToolbar = true
  /// The second group, which keeps its own place in the file.
  var isSide = false

  /// What the viewer draws of all this: which controls are there.
  var slots: [Bool] {
    [onOpenToSide != nil, onCloseGroup != nil, onToggleTree != nil, treeVisible, runsUnderRail, declaresToolbar, isSide]
  }
}

extension FilesDetailPage {
  /// The Changes toggle stays in its slot (the edge bar does not restore a
  /// removed item); greyed, its name says why.
  var changesButtonTitle: String {
    editorModes.count < 2 ? "No changes in this file" : "Changes"
  }

  /// "apps/ios/ADE/Views · Swift · 8 KB"
  var viewerSubtitle: String {
    var parts: [String] = []
    let folder = parentDirectory(of: relativePath)
    parts.append(folder.isEmpty ? workspace.name : folder)
    if let blob {
      parts.append(fileKindLabel(for: blob))
      parts.append(formattedFileSize(blob.size))
    }
    return parts.joined(separator: " · ")
  }

  /// The wide viewer's header: a slim floating glass capsule over the code
  /// with the file's glyph, name and folder. Tapping it lists the folders on
  /// the way to the file; picking one reveals it in the tree.
  @ViewBuilder
  var viewerHeader: some View {
    if let duoChrome, !duoChrome.declaresToolbar {
      HStack(spacing: 8) {
        viewerHeaderCapsule
        Spacer(minLength: 0)
        GlassEffectContainer(spacing: 8) {
          HStack(spacing: 4) {
            Button {
              model.mode = mode == .diff ? .preview : .diff
            } label: {
              Image(systemName: mode == .diff ? "plusminus.circle.fill" : "plusminus.circle")
                .frame(width: 34, height: 34)
            }
            .disabled(editorModes.count < 2)
            .accessibilityLabel(changesButtonTitle)
            ADEMenu {
              viewerMenuContent(duoChrome)
            } label: {
              Image(systemName: "ellipsis")
                .frame(width: 34, height: 34)
            }
            .accessibilityLabel("More")
            if let onCloseGroup = duoChrome.onCloseGroup {
              Button(action: onCloseGroup) {
                Image(systemName: "xmark")
                  .frame(width: 34, height: 34)
              }
              .accessibilityLabel("Close Editor")
            }
          }
          .font(.system(size: 15, weight: .medium))
          .foregroundStyle(ADEColor.accent)
          .padding(.horizontal, 4)
          .glassEffect(.regular.interactive(), in: Capsule(style: .continuous))
        }
      }
    } else if changesInMenu(duoChrome) {
      HStack(spacing: 8) {
        Button {
          if let onBack {
            onBack()
          } else {
            dismissViewer()
          }
        } label: {
          Image(systemName: "chevron.left")
            .font(.system(size: 15, weight: .semibold))
            .frame(width: 34, height: 34)
        }
        .buttonStyle(.glass)
        .buttonBorderShape(.circle)
        .accessibilityLabel("Back")
        viewerHeaderCapsule
        Spacer(minLength: 0)
        ADEMenu {
          viewerMenuContent(duoChrome)
        } label: {
          Image(systemName: "ellipsis")
            .font(.system(size: 15, weight: .medium))
            .frame(width: 34, height: 34)
        }
        .buttonStyle(.glass)
        .buttonBorderShape(.circle)
        .accessibilityLabel("More")
      }
    } else {
      viewerHeaderCapsule
    }
  }

  var viewerHeaderCapsule: some View {
    let folders = filesBreadcrumbItems(relativePath: parentDirectory(of: relativePath), includeCurrentFile: false)
    return ADEMenu {
      Section("Reveal in Files") {
        Button(workspace.name, systemImage: "folder") { navigateToDirectory("") }
        ForEach(folders.reversed(), id: \.path) { folder in
          // The folder's name, with where it sits beneath: a full path wraps.
          Button { navigateToDirectory(folder.path) } label: {
            Label(lastPathComponent(folder.path), systemImage: "folder")
            let parent = parentDirectory(of: folder.path)
            if !parent.isEmpty { Text(parent) }
          }
        }
      }
      Button("Copy Relative Path", systemImage: "doc.on.clipboard") {
        UIPasteboard.general.string = relativePath
      }
    } label: {
      HStack(spacing: 7) {
        Image(systemName: filesGlyph(for: relativePath))
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(ADEColor.textSecondary)
        Text(lastPathComponent(relativePath))
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
          .layoutPriority(1)
        // The folder gives way first (from its start); kind and size stay.
        let folder = parentDirectory(of: relativePath)
        Text(folder.isEmpty ? workspace.name : folder)
          .font(.caption)
          .foregroundStyle(ADEColor.textMuted)
          .lineLimit(1)
          .truncationMode(.head)
        if let blob {
          Text("· \(fileKindLabel(for: blob)) · \(formattedFileSize(blob.size))")
            .font(.caption)
            .foregroundStyle(ADEColor.textMuted)
            .lineLimit(1)
            .fixedSize()
        }
      }
      .padding(.horizontal, 14)
      .frame(height: 34)
      .glassEffect(.regular.interactive(), in: Capsule(style: .continuous))
    }
    .buttonStyle(.plain)
    .accessibilityLabel("\(lastPathComponent(relativePath)), \(viewerSubtitle)")
    .accessibilityHint("Shows the folders on the way to this file")
  }

  /// The viewer's controls in fixed slots (the edge bar does not restore an
  /// item that leaves and comes back): the tree toggle, Search, Changes, and
  /// ⋯ for everything else. Held landscape on the Duo they are the rail's
  /// top; elsewhere the top bar.
  @ToolbarContentBuilder
  func viewerToolbar(_ chrome: FilesDuoEditorChrome?) -> some ToolbarContent {
    if chrome?.declaresToolbar != false, !changesInMenu(chrome) {
      viewerToolbarItems(chrome)
    }
  }

  @ToolbarContentBuilder
  private func viewerToolbarItems(_ chrome: FilesDuoEditorChrome?) -> some ToolbarContent {
    if let chrome {
      // Each slot is fixed for the life of the stack: the window gives a
      // group a new stack whenever its role (and so this list) changes.
      if let onToggleTree = chrome.onToggleTree {
        ToolbarItem(placement: .topBarLeading) {
          Button(action: onToggleTree) {
            Label(chrome.treeVisible ? "Hide Files" : "Show Files", systemImage: "sidebar.left")
          }
        }
      }
      if let onCloseGroup = chrome.onCloseGroup {
        ToolbarItem(placement: .cancellationAction) {
          Button(action: onCloseGroup) {
            Label("Close Editor", systemImage: "xmark")
          }
        }
      }
      ToolbarItem(placement: .primaryAction) {
        Button(action: chrome.onFind) {
          Label("Search", systemImage: "magnifyingglass")
        }
      }
    }
    if !changesInMenu(chrome) {
      ToolbarItem(placement: .primaryAction) {
        Button {
          model.mode = mode == .diff ? .preview : .diff
        } label: {
          Label(changesButtonTitle, systemImage: mode == .diff ? "plusminus.circle.fill" : "plusminus.circle")
        }
        .disabled(editorModes.count < 2)
        .accessibilityValue(mode == .diff ? "On" : "Off")
      }
    }
    ToolbarItem(placement: .primaryAction) {
      ADEMenu {
        viewerMenuContent(chrome)
      } label: {
        Label("More", systemImage: "ellipsis")
      }
    }
  }

  /// A phone held landscape: Changes is a ⋯ item, not a bar button.
  func changesInMenu(_ chrome: FilesDuoEditorChrome?) -> Bool {
    chrome == nil && verticalSizeClass == .compact
  }

  /// Everything in ⋯: how the file reads, sharing, paths and details.
  @ViewBuilder
  func viewerMenuContent(_ chrome: FilesDuoEditorChrome?) -> some View {
    Section {
      if changesInMenu(chrome) {
        Toggle(isOn: Binding(
          get: { mode == .diff },
          set: { model.mode = $0 ? .diff : .preview }
        )) {
          Label(changesButtonTitle, systemImage: "plusminus.circle")
        }
        .disabled(editorModes.count < 2)
      }
      if mode == .preview, isMarkdownFile {
        Picker("Markdown", selection: $model.markdownViewMode) {
          ForEach(FilesMarkdownViewMode.allCases) { option in
            Label(option.title, systemImage: option.systemImage).tag(option)
          }
        }
      }
      if let blob, showsCodeLayoutControl(blob: blob) {
        Toggle(isOn: Binding(
          get: { codeLayoutMode == .wrap },
          set: { model.codeLayoutMode = $0 ? .wrap : .scroll }
        )) {
          Label("Wrap Lines", systemImage: "text.alignleft")
        }
      }
      if mode == .diff, workspace.laneId != nil {
        Picker("Compare", selection: $model.diffMode) {
          ForEach(FilesDiffMode.allCases) { option in
            Label(option.title, systemImage: option.systemImage).tag(option)
          }
        }
      }
    }
    Section {
      if let onOpenToSide = chrome?.onOpenToSide {
        Button("Open to the Side", systemImage: "rectangle.split.2x1", action: onOpenToSide)
      }
      Button {
        startExportAndShareFile()
      } label: {
        Label(isExportingFile ? "Downloading…" : "Download / Share", systemImage: "square.and.arrow.up")
      }
      .disabled(isExportingFile)
      Button("Copy Relative Path", systemImage: "doc.on.clipboard") {
        UIPasteboard.general.string = relativePath
      }
      Button("Copy Full Path", systemImage: "doc.on.doc") {
        UIPasteboard.general.string = fullPath
      }
    }
    Button("Details", systemImage: "info.circle") {
      isDetailsSheetPresented = true
    }
    .disabled(blob == nil)
  }

  @MainActor
  func startExportAndShareFile() {
    guard !isExportingFile else { return }
    exportTask?.cancel()
    exportTask = Task {
      await exportAndShareFile()
    }
  }

  @MainActor
  func exportAndShareFile() async {
    guard !isExportingFile else { return }
    isExportingFile = true
    model.errorMessage = nil
    defer {
      isExportingFile = false
      exportTask = nil
    }
    do {
      let url = try await syncService.downloadFileToTemporaryURL(
        workspaceId: workspace.id,
        path: relativePath
      )
      if Task.isCancelled {
        removeExportTempItem(at: url)
        return
      }
      cleanupExportedFile()
      exportedFileCleanupURL = url
      exportedFileItem = ExportedFileItem(url: url)
    } catch {
      if Task.isCancelled { return }
      // Fallback for older hosts without readFileRange when full text is already loaded.
      if model.hasReadFile, let blob, !blob.isBinary, blob.isPartial != true, blob.contentOmitted != true {
        let name = SyncService.sanitizeExportFileName(relativePath)
        let tempDir = FileManager.default.temporaryDirectory
          .appendingPathComponent("daex-file-export-\(UUID().uuidString)", isDirectory: true)
        if (try? FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)) != nil {
          let fallbackURL = tempDir.appendingPathComponent(name)
          if (try? Data(blob.content.utf8).write(to: fallbackURL)) != nil {
            if Task.isCancelled {
              removeExportTempItem(at: fallbackURL)
              return
            }
            cleanupExportedFile()
            exportedFileCleanupURL = fallbackURL
            exportedFileItem = ExportedFileItem(url: fallbackURL)
            return
          }
          try? FileManager.default.removeItem(at: tempDir)
        }
      }
      model.errorMessage = error.localizedDescription
    }
  }

  private func removeExportTempItem(at url: URL) {
    let parent = url.deletingLastPathComponent()
    if parent.lastPathComponent.hasPrefix("daex-file-export-") {
      try? FileManager.default.removeItem(at: parent)
    } else {
      try? FileManager.default.removeItem(at: url)
    }
  }

  @MainActor
  func cleanupExportedFile() {
    exportedFileItem = nil
    guard let url = exportedFileCleanupURL else { return }
    exportedFileCleanupURL = nil
    removeExportTempItem(at: url)
  }
}
