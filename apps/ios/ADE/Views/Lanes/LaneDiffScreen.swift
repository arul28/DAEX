import SwiftUI

/// One file's diff and what was typed over it. Outlives the view
/// (`ScreenMemory`), so a fold keeps an edit that is not saved yet.
@MainActor
@Observable
final class LaneDiffModel {
  let request: LaneDiffRequest
  @ObservationIgnored private let sync: SyncService
  @ObservationIgnored private let scope: String

  private(set) var diff: FileDiff?
  var editedText = ""
  var side = "modified"
  private(set) var isSaving = false
  var errorMessage: String?
  /// The file changed on the computer while it was being edited here.
  private(set) var fileChanged = false
  /// The file's text that the edit is based on: Save replaces only this one.
  @ObservationIgnored private var baseText = ""
  @ObservationIgnored private var reading: Task<Bool, Never>?

  private init(request: LaneDiffRequest, sync: SyncService, scope: String) {
    self.request = request
    self.sync = sync
    self.scope = scope
    if let known: FileDiff = ScreenMemory.shared.value("lane-diff:\(request.id)", scope: scope) { show(known) }
  }

  static func remembered(_ request: LaneDiffRequest, sync: SyncService) -> LaneDiffModel {
    let key = "lane-diff-page:\(request.id)"
    let scope = sync.screenScope
    if let model: LaneDiffModel = ScreenMemory.shared.value(key, scope: scope) { return model }
    let model = LaneDiffModel(request: request, sync: sync, scope: scope)
    ScreenMemory.shared.store(model, key, scope: scope)
    return model
  }

  /// The file was closed: the next visit starts from the file, not from an
  /// edit that was left unsaved.
  static func forget(_ request: LaneDiffRequest, scope: String) {
    ScreenMemory.shared.remove("lane-diff-page:\(request.id)", scope: scope)
  }

  func show(_ next: FileDiff) {
    let isEdited = diff != nil && editedText != baseText
    let text = next.modified.text
    if diff != next { diff = next }
    // Never over what the person typed.
    if isEdited, editedText != text {
      if text != baseText { fileChanged = true }
    } else {
      if editedText != text { editedText = text }
      if fileChanged { fileChanged = false }
    }
    baseText = text
  }

  /// Drops what was typed for the file as the computer has it now.
  func useComputerVersion() {
    editedText = baseText
    fileChanged = false
  }

  /// The page is on screen, or its computer came or went.
  func linkChanged(_ link: LaneComputerLink) async {
    switch link {
    case .up:
      await read()
    case .coming:
      if diff == nil, errorMessage != nil { errorMessage = nil }
    case .down:
      guard diff == nil, request.path != nil else { return }
      // At launch the dial starts a moment after the first frame.
      try? await Task.sleep(for: .seconds(1))
      guard !Task.isCancelled, diff == nil else { return }
      errorMessage = "Can’t reach this computer right now."
    }
  }

  /// On its own task: a fold takes the page down while it runs, and the page
  /// that follows shows what it read.
  private func read() async {
    if let reading, await reading.value { return }
    guard !Task.isCancelled, !isSaving, let path = request.path else { return }
    if reading == nil { reading = Task { await self.load(path: path) } }
    _ = await reading?.value
  }

  private func load(path: String) async -> Bool {
    defer { reading = nil }
    do {
      show(try await fetch(path: path))
      errorMessage = nil
      return true
    } catch {
      // A link that dropped says nothing about the file, and the page reads
      // again once it is back.
      guard !(error is CancellationError), sync.laneComputerLink(request.laneId) == .up else { return false }
      if diff == nil { ADEHaptics.error() }
      errorMessage = error.localizedDescription
      return false
    }
  }

  private func fetch(path: String) async throws -> FileDiff {
    let loaded = try await sync.fetchFileDiff(
      laneId: request.laneId,
      path: path,
      mode: request.mode,
      compareRef: request.compareRef,
      compareTo: request.compareTo
    )
    ScreenMemory.shared.store(loaded, "lane-diff:\(request.id)", scope: scope)
    return loaded
  }

  func save(path: String) async {
    guard let diff, diff.isBinary != true, diff.modified.isTruncated != true, !isSaving else { return }
    isSaving = true
    defer { isSaving = false }
    _ = await reading?.value
    let text = editedText
    let known = baseText
    do {
      // An agent may have written the file since it was read here.
      let current = try await fetch(path: path)
      show(current)
      errorMessage = nil
      if current.modified.text != text {
        guard current.isBinary != true, current.modified.text == known else {
          if fileChanged { ADEHaptics.warning() }
          return
        }
        try await sync.writeLaneFileText(laneId: request.laneId, path: path, text: text)
        baseText = text
        self.diff?.modified.text = text
      }
    } catch {
      ADEHaptics.error()
      errorMessage = error.localizedDescription
      return
    }
    if fileChanged { fileChanged = false }
    // What the write made of the file: its diff can end up empty.
    if let written = try? await fetch(path: path) { show(written) }
  }
}

/// A changed file of a lane. The outer view turns the service's publishes into
/// the one thing the page draws from them.
struct LaneDiffScreen: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @State private var steady = SteadyViewHolder<LaneDiffContent>()

  let request: LaneDiffRequest
  /// Over the git list of a lane shown beside other columns or in a sheet,
  /// with a back button of its own.
  var inline = false
  /// A page of the phone's Lanes stack: the system's Back closes it.
  var pushed = false
  /// A diff already in hand (fixture screens); skips the read.
  var initialDiff: FileDiff? = nil
  var onClose: (() -> Void)? = nil

  var body: some View {
    let sync = syncPublishes.service
    steady(LaneDiffContent(
      request: request,
      inline: inline,
      pushed: pushed,
      initialDiff: initialDiff,
      onClose: onClose,
      sync: sync,
      link: sync.laneComputerLink(request.laneId),
      canEdit: request.mode == "unstaged"
        && laneAllowsLiveActions(
          laneId: request.laneId,
          workspaceConnectionState: sync.presentedConnectionState,
          workspaceLaneStatus: sync.status(for: .lanes),
          workspaceMachineKey: sync.workspaceMachineKey,
          isFleetMachineLive: { sync.machineFleet?.isLive($0) == true }
        )
    ))
  }
}

/// Reads the file while its page is on screen. A return to the page or to the
/// app reads again: agents write these files.
private struct LaneDiffReads: ViewModifier {
  let link: LaneComputerLink?
  let model: LaneDiffModel
  @Environment(\.tabIsActive) private var tabIsActive
  @Environment(\.scenePhase) private var scenePhase

  func body(content: Content) -> some View {
    let readsFrom = tabIsActive && scenePhase != .background ? link : nil
    content.task(id: readsFrom) {
      if let readsFrom { await model.linkChanged(readsFrom) }
    }
  }
}

private struct LaneDiffContent: View, Equatable {
  @Environment(\.dismiss) private var dismiss
  @Environment(\.duoLayout) private var duoLayout
  @Environment(\.verticalSizeClass) private var verticalSizeClass

  let request: LaneDiffRequest
  let inline: Bool
  let pushed: Bool
  let initialDiff: FileDiff?
  let onClose: (() -> Void)?
  let sync: SyncService
  let link: LaneComputerLink
  let canEdit: Bool
  @State private var model: LaneDiffModel

  init(
    request: LaneDiffRequest,
    inline: Bool,
    pushed: Bool,
    initialDiff: FileDiff?,
    onClose: (() -> Void)?,
    sync: SyncService,
    link: LaneComputerLink,
    canEdit: Bool
  ) {
    self.request = request
    self.inline = inline
    self.pushed = pushed
    self.initialDiff = initialDiff
    self.onClose = onClose
    self.sync = sync
    self.link = link
    self.canEdit = canEdit
    let model = LaneDiffModel.remembered(request, sync: sync)
    if let initialDiff, model.diff == nil { model.show(initialDiff) }
    _model = State(initialValue: model)
  }

  nonisolated static func == (lhs: LaneDiffContent, rhs: LaneDiffContent) -> Bool {
    lhs.request == rhs.request && lhs.inline == rhs.inline && lhs.pushed == rhs.pushed
      && lhs.link == rhs.link && lhs.canEdit == rhs.canEdit
  }

  /// The phone holds only the start of a very large file, so saving it would
  /// cut the rest off.
  private var holdsWholeFile: Bool { model.diff?.modified.isTruncated != true }

  /// The Duo's outer display turns a trailing toolbar item into a rail and
  /// folds its tabs away for it, so there the controls stay in the page.
  private var isShort: Bool { verticalSizeClass == .compact && !duoLayout.isWide }

  var body: some View {
    Group {
      if inline {
        VStack(spacing: 0) {
          controlRow(showsBack: true)
          diffContent
        }
        .adeScreenBackground()
      } else if pushed {
        pushedPage
      } else {
        NavigationStack {
          diffContent
            .adeScreenBackground()
            .adeNavigationGlass()
            .navigationTitle(request.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
              ToolbarItem(placement: .cancellationAction) {
                Button("Done") { dismiss() }
              }
              ToolbarItem(placement: .confirmationAction) { saveButton }
              ToolbarItem(placement: .topBarTrailing) { filesButton }
            }
        }
      }
    }
    .modifier(LaneDiffReads(link: initialDiff == nil ? link : nil, model: model))
  }

  @ViewBuilder
  private var pushedPage: some View {
    if isShort {
      VStack(spacing: 0) {
        controlRow(showsBack: false)
        diffContent
      }
      .adeScreenBackground()
      .navigationTitle("")
      .navigationBarTitleDisplayMode(.inline)
      .navigationBarBackButtonHidden(true)
      .adeInteractiveSwipeBack()
      .toolbar {
        ToolbarItem(placement: .topBarLeading) {
          Button("Back", systemImage: "chevron.left") { onClose?() }
            .accessibilityLabel("Back to changes")
        }
      }
    } else {
      diffContent
        .adeScreenBackground()
        .navigationTitle(request.title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
          ToolbarItem(placement: .topBarTrailing) { filesButton }
          ToolbarItem(placement: .confirmationAction) { saveButton }
        }
    }
  }

  /// Back to the git list, and Save / Files, at the page's top.
  private func controlRow(showsBack: Bool) -> some View {
    HStack(spacing: 10) {
      if showsBack {
        Button {
          onClose?()
        } label: {
          Label("Changes", systemImage: "chevron.left")
            .font(.subheadline.weight(.semibold))
        }
        .buttonStyle(.borderless)
      }
      Spacer(minLength: 8)
      saveButton
        .buttonStyle(.borderless)
      filesButton
        .labelStyle(.iconOnly)
        .buttonStyle(.borderless)
    }
    .padding(.horizontal, 16)
    .frame(height: 44)
  }

  @ViewBuilder
  private var filesButton: some View {
    if request.path != nil {
      Button("Files", systemImage: "folder") { openInFiles() }
        .accessibilityLabel("Open in Files")
    }
  }

  @ViewBuilder
  private var saveButton: some View {
    if request.mode == "unstaged", let path = request.path, model.side == "modified", let diff = model.diff, diff.isBinary != true {
      Button {
        Task { await model.save(path: path) }
      } label: {
        Text("Save")
          .opacity(model.isSaving ? 0 : 1)
          .overlay {
            if model.isSaving { ProgressView().tint(ADEColor.accent) }
          }
      }
      .disabled(model.isSaving || !canEdit || !holdsWholeFile)
      .accessibilityLabel(model.isSaving ? "Saving" : "Save")
    }
  }

  private func openInFiles() {
    guard let path = request.path else { return }
    Task {
      do {
        guard let workspaceId = try await laneFilesWorkspaceId(laneId: request.laneId, sync: sync) else {
          ADEHaptics.error()
          model.errorMessage = "This lane has no files to browse yet."
          return
        }
        sync.requestedFilesNavigation = FilesNavigationRequest(
          workspaceId: workspaceId,
          laneId: request.laneId,
          relativePath: path
        )
        if !inline, !pushed { dismiss() }
      } catch {
        ADEHaptics.error()
        model.errorMessage = error.localizedDescription
      }
    }
  }

  private var diffContent: some View {
      // The file, the side picker, then the text taking the rest of the
      // column (a scroll view around the header split the height in two and
      // left a band of empty space above a short diff).
      VStack(spacing: 0) {
          VStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
              Text(request.title)
                .font(.system(size: 14.5, weight: .semibold))
                .foregroundStyle(ADEColor.textPrimary)
              if let path = request.path {
                Text(path)
                  .font(.adeMono(11.5))
                  .foregroundStyle(ADEColor.textSecondary)
              }
              if let compareRef = request.compareRef, !compareRef.isEmpty {
                LaneInfoRow(label: "Base", value: compareRef, isMonospaced: true)
              }
              if let compareTo = request.compareTo, !compareTo.isEmpty {
                LaneInfoRow(label: "Against", value: compareTo, isMonospaced: true)
              }
            }
            .adeKitCard(padding: 12)

            if let errorMessage = model.errorMessage {
              ADESettingsNotice(message: errorMessage, tone: .crit)
            }

            if model.fileChanged {
              ADESettingsNotice(
                message: "This file changed on the computer while you were editing. Save puts your text in its place.",
                actionTitle: "Use the computer’s version",
                action: { model.useComputerVersion() }
              )
            }

            if model.diff != nil {
              ADEKitSegmented(
                selection: $model.side,
                options: [(value: "original", title: "Original"), (value: "modified", title: "Modified")]
              )
            }
          }
          .padding(EdgeInsets(top: 8, leading: 16, bottom: 12, trailing: 16))

        if let diff = model.diff {
          if diff.isBinary == true {
            HStack(alignment: .top, spacing: 12) {
              Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(ADEColor.warning)
              VStack(alignment: .leading, spacing: 4) {
                Text("Binary diff")
                  .font(.subheadline.weight(.semibold))
                  .foregroundStyle(ADEColor.textPrimary)
                Text("Binary content is view-only on iPhone.")
                  .font(.caption)
                  .foregroundStyle(ADEColor.textSecondary)
              }
              Spacer(minLength: 0)
            }
            .adeKitCard(padding: 14)
            .padding(.horizontal, 16)
          } else {
            VStack(alignment: .leading, spacing: 6) {
              HStack {
                ADEEyebrow(model.side == "original" ? "Original" : "Modified")
                Spacer()
                if request.mode == "unstaged" && model.side == "modified" {
                  Text(!holdsWholeFile ? "Too large to edit here" : canEdit ? "Editable" : "Reconnect to edit")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(canEdit && holdsWholeFile ? ADEColor.textSecondary : ADEColor.textMuted)
                }
              }
              TextEditor(text: Binding(
                get: {
                  model.side == "original" ? diff.original.text : model.editedText
                },
                set: { newValue in
                  model.editedText = newValue
                }
              ))
              .font(.system(.footnote, design: .monospaced))
              .scrollContentBackground(.hidden)
              .padding(12)
              .adeKitCard(padding: nil)
              .disabled(model.side == "original" || !canEdit || !holdsWholeFile)
            }
            .frame(maxHeight: .infinity, alignment: .top)
            .padding(.horizontal, 16)
            .padding(.bottom, 16)
          }
        } else if request.path != nil, model.errorMessage == nil {
          Spacer()
          ProgressView()
            .accessibilityLabel("Loading")
          Spacer()
        } else {
          Spacer(minLength: 0)
        }
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
  }
}

/// The lane's workspace in Files: from the phone's own list, so a tap opens it
/// at once, else asked for.
@MainActor
func laneFilesWorkspaceId(laneId: String, sync: SyncService) async throws -> String? {
  if let known = await sync.cachedFilesWorkspaces().first(where: { $0.laneId == laneId }) { return known.id }
  return try await sync.listWorkspaces().first { $0.laneId == laneId }?.id
}
