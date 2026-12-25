import SwiftUI

// The parts of a lane's Git page around `LaneDetailGitActionsPane`.

/// What the lane changed since its base, as last read.
struct LaneBranchState: Equatable {
  var changes: BranchDiffChanges?
  var error: String?
}

/// The Git page's shape while its first read runs: the same sections and row
/// heights, so the real rows land where these are.
struct LaneGitPlaceholder: View {
  var body: some View {
    List {
      Section("Sync") {
        row("Push", systemImage: "arrow.up", value: "Up to date")
        row("More git actions", systemImage: "ellipsis.circle", value: "")
      }
      Section("Changes") {
        Text("No uncommitted changes").font(.subheadline)
      }
      Section("History") {
        ForEach(0..<6, id: \.self) { index in
          VStack(alignment: .leading, spacing: 3) {
            Text(index.isMultiple(of: 2) ? "A commit in this lane's history" : "Another commit of this lane")
              .font(.subheadline)
            Text("0000000 a person yesterday")
              .font(.caption)
          }
        }
      }
    }
    .scrollIndicators(.hidden)
    .listStyle(.insetGrouped)
    .scrollContentBackground(.hidden)
    .background(ADEColor.pageBackground)
    .listSectionSpacing(.compact)
    .contentMargins(.top, 4, for: .scrollContent)
    .duoInsetGroupedMargins()
    .redacted(reason: .placeholder)
    .allowsHitTesting(false)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("Loading the lane")
  }

  private func row(_ title: String, systemImage: String, value: String) -> some View {
    LabeledContent {
      Text(value)
    } label: {
      Label(title, systemImage: systemImage)
    }
    .font(.subheadline)
  }
}

/// A rebase or merge that stopped on conflicts.
struct LaneConflictCard: View {
  let conflict: GitConflictState
  let canAct: Bool
  let busyAction: String?
  let onContinue: () -> Void
  let onAbort: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 10) {
        Image(systemName: "exclamationmark.triangle.fill")
          .foregroundStyle(ADEColor.danger)
        Text(conflict.kind == "merge" ? "Merge conflict" : "Rebase conflict")
          .font(.system(size: 14, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
        Spacer()
      }

      Text("\(conflict.conflictedFiles.count) conflicted file\(conflict.conflictedFiles.count == 1 ? "" : "s")")
        .font(.caption)
        .foregroundStyle(ADEColor.textSecondary)

      ForEach(conflict.conflictedFiles, id: \.self) { path in
        Text(path)
          .font(.system(.caption, design: .monospaced))
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(1)
          .truncationMode(.middle)
          .frame(maxWidth: .infinity, alignment: .leading)
      }

      ViewThatFits(in: .horizontal) {
        HStack(spacing: 12) { buttons }
        VStack(spacing: 10) { buttons }
      }
    }
    .adeKitCard(padding: 14)
  }

  @ViewBuilder
  private var buttons: some View {
    Button(action: onContinue) {
      label("Continue", systemImage: "play.fill", isBusy: busyAction == "continue")
    }
    .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true))
    .disabled(!canAct || !conflict.canContinue)
    Button(action: onAbort) {
      label("Abort", systemImage: "xmark.circle", isBusy: busyAction == "abort")
    }
    .buttonStyle(ADEKitButtonStyle(tone: .crit, wide: true))
    .disabled(!canAct || !conflict.canAbort)
  }

  private func label(_ title: String, systemImage: String, isBusy: Bool) -> some View {
    Label(title, systemImage: systemImage)
      .opacity(isBusy ? 0 : 1)
      .overlay { if isBusy { ProgressView().controlSize(.small) } }
  }
}

/// A commit's files. It opens with the tap and says for itself that it is
/// reading; a file opens on top of the list, so Back returns to the list.
struct LaneCommitFilesSheet: View {
  let laneId: String
  let commit: GitCommitSummary
  let model: LaneDetailModel

  @Environment(\.dismiss) private var dismiss
  @State private var openFile: LaneDiffRequest?
  @State private var problem: String?
  @State private var attempt = 0

  var body: some View {
    NavigationStack {
      Group {
        if let files = model.commitFiles[commit.sha] {
          if files.isEmpty {
            ADEEmptyStateView(symbol: "doc", title: "No file changes", message: "This commit changed no files.")
          } else {
            List(files, id: \.self) { path in
              Button {
                openFile = LaneDiffRequest(
                  laneId: laneId,
                  path: path,
                  mode: "commit",
                  compareRef: commit.sha,
                  compareTo: nil,
                  title: (path as NSString).lastPathComponent
                )
              } label: {
                Text(path)
                  .font(.system(.subheadline, design: .monospaced))
                  .foregroundStyle(ADEColor.textPrimary)
                  .frame(maxWidth: .infinity, alignment: .leading)
                  .contentShape(Rectangle())
              }
            }
            .scrollIndicators(.hidden)
          }
        } else if let problem {
          ADEEmptyStateView(
            symbol: "exclamationmark.triangle.fill",
            title: "Couldn’t read the commit",
            message: problem
          ) {
            Button("Retry") { attempt += 1 }
              .buttonStyle(ADEKitButtonStyle(prominent: true))
          }
        } else {
          ProgressView()
            .accessibilityLabel("Loading files")
        }
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .navigationTitle(commit.subject)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Done") { dismiss() }
        }
      }
      .navigationDestination(item: $openFile) { request in
        LaneDiffScreen(request: request, pushed: true) { openFile = nil }
      }
    }
    .presentationDetents([.medium, .large])
    .task(id: attempt) {
      problem = nil
      do {
        try await model.readCommitFiles(sha: commit.sha)
      } catch {
        guard !Task.isCancelled else { return }
        problem = SyncUserFacingError.message(for: error)
      }
    }
  }
}

/// GitHub refused the computer's sign-in: what it said and the way to fix it.
struct LaneGitHubAuthSheet: View {
  let message: String
  let onConnected: @MainActor () async -> Void

  @Environment(\.dismiss) private var dismiss

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 12) {
          ADESettingsNotice(message: message, tone: .crit)
          GitHubAuthRecoveryControls(onConnected: {
            dismiss()
            await onConnected()
          })
          .padding(.horizontal, 4)
        }
        .padding(16)
      }
      .navigationTitle("GitHub sign-in")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Done") { dismiss() }
        }
      }
    }
    .presentationDetents([.medium])
  }
}
