import os
import SwiftUI

private let laneShareGitTabLog = Logger(subsystem: "com.ade.ios", category: "laneShareGuestTools")

// MARK: - Git

struct LaneShareGuestGitTab: View {
  @State private var loading = false
  @State private var errorText: String?

  private var store: LaneShareGuestStore { .shared }

  var body: some View {
    List {
      if let pr = store.lanePr {
        Section {
          Group {
            if let url = Self.safeWebURL(pr.githubUrl) {
              Link(destination: url) { prRow(pr) }
            } else {
              prRow(pr)
            }
          }
          .adeSettingsListRow()
        } header: {
          ADESettingsHeader("Pull request")
        }
      }
      if let changes = store.gitChanges, !(changes.staged.isEmpty && changes.unstaged.isEmpty) {
        if !changes.staged.isEmpty {
          Section {
            files(changes.staged, mode: "staged")
          } header: {
            ADESettingsHeader("Staged")
          }
        }
        if !changes.unstaged.isEmpty {
          Section {
            files(changes.unstaged, mode: "unstaged")
          } header: {
            ADESettingsHeader("Unstaged")
          }
        }
      }
      if let branch = store.branchChanges, !branch.files.isEmpty {
        Section {
          files(branch.files, mode: "branch")
        } header: {
          ADESettingsHeader(title: "Against \(branch.baseRef)", inList: true, trailing: {
            LaneShareGuestDiffCount(additions: branch.additions, deletions: branch.deletions)
          })
        }
      }
      if !store.recentCommits.isEmpty {
        Section {
          ForEach(store.recentCommits.prefix(20)) { commit in
            HStack(alignment: .firstTextBaseline, spacing: 10) {
              Text(commit.shortSha)
                .font(.system(size: 11.5, weight: .medium, design: .monospaced))
                .foregroundStyle(ADEColor.textSecondary)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(RoundedRectangle(cornerRadius: 5, style: .continuous).fill(ADEColor.textPrimary.opacity(0.06)))
              VStack(alignment: .leading, spacing: 2) {
                Text(commit.subject)
                  .font(.system(size: 14.5))
                  .foregroundStyle(ADEColor.textPrimary)
                  .lineLimit(2)
                Text(commit.authorName)
                  .font(.system(size: 12))
                  .foregroundStyle(ADEColor.textSecondary)
              }
            }
            .adeSettingsListRow()
          }
        } header: {
          ADESettingsHeader("Recent commits")
        }
      }
      if loading && isEmpty {
        HStack { Spacer(); ProgressView(); Spacer() }
          .listRowBackground(Color.clear)
      } else if !loading && isEmpty && errorText == nil {
        Text("No changes yet.")
          .font(.system(size: 14))
          .foregroundStyle(ADEColor.textSecondary)
          .adeSettingsListRow()
      }
      if let errorText {
        Text(errorText)
          .font(.footnote)
          .foregroundStyle(ADEColor.warningText)
      }
    }
    .adeSettingsList()
    .task { await load() }
    .refreshable { await load() }
  }

  private var isEmpty: Bool {
    (store.gitChanges.map { $0.staged.isEmpty && $0.unstaged.isEmpty } ?? true)
      && (store.branchChanges?.files.isEmpty ?? true)
      && store.recentCommits.isEmpty
      && store.lanePr == nil
  }

  private static func safeWebURL(_ raw: String) -> URL? {
    guard let url = URL(string: raw),
          let scheme = url.scheme?.lowercased(),
          scheme == "https" || scheme == "http" else {
      return nil
    }
    return url
  }

  private func prRow(_ pr: PrSummary) -> some View {
    HStack(spacing: 12) {
      Image(systemName: "arrow.triangle.pull")
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(ADEColor.accent)
        .frame(width: 32, height: 32)
        .background(Circle().fill(ADEColor.accent.opacity(0.12)))
      VStack(alignment: .leading, spacing: 4) {
        Text(verbatim: "#\(pr.githubPrNumber) \(pr.title)")
          .font(.system(size: 14.5, weight: .medium))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(2)
        HStack(spacing: 6) {
          Text(pr.state.capitalized)
            .font(.system(size: 11.5, weight: .semibold))
            .foregroundStyle(ADEColor.textSecondary)
            .padding(.horizontal, 8)
            .padding(.vertical, 3.5)
            .background(Capsule().fill(ADEColor.textPrimary.opacity(0.06)))
            .fixedSize()
          if pr.checksStatus != "none" {
            Text("Checks \(pr.checksStatus)")
              .font(.system(size: 12))
              .foregroundStyle(ADEColor.textSecondary)
          }
        }
      }
    }
  }

  private func files(_ list: [FileChange], mode: String) -> some View {
    ForEach(list) { file in
      NavigationLink {
        LaneShareGuestPatchView(path: file.path, mode: mode, kind: file.kind)
      } label: {
        HStack(spacing: 10) {
          Text(laneShareGuestChangeLetter(file.kind))
            .font(.system(size: 10.5, weight: .bold, design: .monospaced))
            .foregroundStyle(laneShareGuestChangeColor(file.kind))
            .frame(width: 20, height: 20)
            .background(RoundedRectangle(cornerRadius: 5, style: .continuous).fill(laneShareGuestChangeColor(file.kind).opacity(0.12)))
          VStack(alignment: .leading, spacing: 1) {
            Text((file.path as NSString).lastPathComponent)
              .font(.system(size: 14, weight: .medium))
              .foregroundStyle(ADEColor.textPrimary)
              .lineLimit(1)
            let folder = (file.path as NSString).deletingLastPathComponent
            if !folder.isEmpty {
              Text(folder)
                .font(.system(size: 11.5, design: .monospaced))
                .foregroundStyle(ADEColor.textMuted)
                .lineLimit(1)
                .truncationMode(.head)
            }
          }
          Spacer(minLength: 0)
          if let add = file.additions, let del = file.deletions {
            LaneShareGuestDiffCount(additions: add, deletions: del)
          }
        }
      }
      .adeSettingsListRow()
    }
  }

  private func load() async {
    loading = true
    errorText = nil
    defer { loading = false }
    let rights = store.rights
    let canDiff = rights?.tool("diff") == true
    let canGit = rights?.tool("git") == true
    let canPr = rights?.tool("pr") == true
    var firstError: String?

    if canDiff {
      do {
        try await store.loadGitChanges()
      } catch {
        laneShareGitTabLog.warning("loadGitChanges failed: \(error.localizedDescription, privacy: .public)")
        firstError = firstError ?? laneShareGuestProblemFromError(error).message
      }
      do {
        try await store.loadBranchChanges()
      } catch {
        laneShareGitTabLog.warning("loadBranchChanges failed: \(error.localizedDescription, privacy: .public)")
        firstError = firstError ?? laneShareGuestProblemFromError(error).message
      }
    }
    if canGit {
      do {
        try await store.loadRecentCommits(limit: 20)
      } catch {
        laneShareGitTabLog.warning("loadRecentCommits failed: \(error.localizedDescription, privacy: .public)")
        firstError = firstError ?? laneShareGuestProblemFromError(error).message
      }
    }
    if canPr {
      do {
        try await store.loadPullRequest()
      } catch {
        laneShareGitTabLog.warning("loadPullRequest failed: \(error.localizedDescription, privacy: .public)")
        firstError = firstError ?? laneShareGuestProblemFromError(error).message
      }
    }
    errorText = firstError
  }
}

/// "+12 −3", each side in its colour.
private struct LaneShareGuestDiffCount: View {
  let additions: Int
  let deletions: Int

  var body: some View {
    HStack(spacing: 5) {
      Text("+\(additions)")
        .foregroundStyle(ADEColor.successText)
      Text("−\(deletions)")
        .foregroundStyle(ADEColor.dangerText)
    }
    .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("\(additions) added, \(deletions) removed")
  }
}

private func laneShareGuestChangeLetter(_ kind: String) -> String {
  switch kind {
  case "added", "create", "untracked", "??": return "A"
  case "deleted", "delete": return "D"
  case "renamed": return "R"
  default: return "M"
  }
}

private func laneShareGuestChangeColor(_ kind: String) -> Color {
  switch kind {
  case "added", "create", "untracked", "??": return ADEColor.success
  case "deleted", "delete": return ADEColor.danger
  default: return ADEColor.warning
  }
}

/// One file's unified diff, colored by line.
private struct LaneShareGuestPatchView: View {
  private static let maxDisplayedLines = 4_000

  let path: String
  let mode: String
  let kind: String
  @State private var filePatch: LaneShareGuestFilePatch?
  @State private var isBinary = false
  @State private var errorText: String?

  private var store: LaneShareGuestStore { .shared }
  private var isUntracked: Bool { kind == "untracked" || kind == "??" }

  var body: some View {
    Group {
      if isBinary {
        Text("Binary file cannot be displayed as text.")
          .foregroundStyle(ADEColor.textMuted)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
      } else if let filePatch {
        if filePatch.patch.isEmpty {
          Text("No text changes.")
            .foregroundStyle(ADEColor.textMuted)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
          let allLines = filePatch.patch.split(separator: "\n", omittingEmptySubsequences: false)
          let locallyTruncated = allLines.count > Self.maxDisplayedLines
          let displayedLines = locallyTruncated ? Array(allLines.prefix(Self.maxDisplayedLines)) : Array(allLines)
          let isTruncated = filePatch.isTruncated || locallyTruncated
          ScrollView([.vertical, .horizontal]) {
            LazyVStack(alignment: .leading, spacing: 0) {
              ForEach(Array(displayedLines.enumerated()), id: \.offset) { _, line in
                let hunk = line.hasPrefix("@@")
                Text(line.isEmpty ? " " : String(line))
                  .font(.system(size: 11.5, weight: hunk ? .semibold : .regular, design: .monospaced))
                  .foregroundStyle(color(for: line))
                  .padding(.leading, 14)
                  .padding(.trailing, 12)
                  .padding(.vertical, hunk ? 4 : 0.5)
                  .frame(maxWidth: .infinity, alignment: .leading)
                  .background(background(for: line))
                  .overlay(alignment: .leading) {
                    Rectangle()
                      .fill(edge(for: line))
                      .frame(width: 2.5)
                  }
                  .padding(.top, hunk ? 6 : 0)
              }
              if isTruncated {
                let caption = filePatch.isTruncated
                  ? "Showing first \(displayedLines.count) lines of patch (truncated by host)."
                  : "Showing first \(displayedLines.count) of \(allLines.count) lines of patch."
                Text(caption)
                  .font(.footnote)
                  .foregroundStyle(ADEColor.textSecondary)
                  .padding(.horizontal, 14)
                  .padding(.top, 10)
                  .padding(.bottom, 4)
              }
            }
            .padding(.vertical, 8)
            .textSelection(.enabled)
          }
          .background(ADEColor.recessedBackground)
        }
      } else if let errorText {
        Text(errorText)
          .foregroundStyle(ADEColor.warningText)
          .padding()
      } else {
        ProgressView()
      }
    }
    .background(ADEColor.pageBackground)
    .navigationTitle((path as NSString).lastPathComponent)
    .navigationBarTitleDisplayMode(.inline)
    .task {
      do {
        if isUntracked {
          let diff = try await store.loadFileDiff(path: path, mode: mode)
          if diff.isBinary == true {
            isBinary = true
          } else {
            filePatch = Self.formatUntrackedPatch(path: path, diff: diff)
          }
        } else {
          filePatch = try await store.loadFilePatch(path: path, mode: mode)
        }
      } catch {
        errorText = laneShareGuestProblemFromError(error).message
      }
    }
  }

  private static func formatUntrackedPatch(path: String, diff: FileDiff) -> LaneShareGuestFilePatch {
    let truncated = diff.modified.isTruncated == true
    guard diff.modified.exists, !diff.modified.text.isEmpty else {
      return LaneShareGuestFilePatch(patch: "", isTruncated: truncated)
    }
    var rawLines = diff.modified.text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
    if rawLines.last?.isEmpty == true, rawLines.count > 1 {
      rawLines.removeLast()
    }
    var out: [String] = [
      "--- /dev/null",
      "+++ b/\(path)",
      "@@ -0,0 +1,\(rawLines.count) @@",
    ]
    out.reserveCapacity(rawLines.count + 3)
    for line in rawLines {
      out.append("+\(line)")
    }
    return LaneShareGuestFilePatch(patch: out.joined(separator: "\n"), isTruncated: truncated)
  }

  private func color(for line: Substring) -> Color {
    if line.hasPrefix("+++") || line.hasPrefix("---") { return ADEColor.textSecondary }
    if line.hasPrefix("+") { return ADEColor.successText }
    if line.hasPrefix("-") { return ADEColor.dangerText }
    if line.hasPrefix("@@") { return ADEColor.accentText }
    return ADEColor.textPrimary
  }

  private func background(for line: Substring) -> Color {
    if line.hasPrefix("+++") || line.hasPrefix("---") { return .clear }
    if line.hasPrefix("+") { return ADEColor.success.opacity(0.10) }
    if line.hasPrefix("-") { return ADEColor.danger.opacity(0.09) }
    if line.hasPrefix("@@") { return ADEColor.accent.opacity(0.08) }
    return .clear
  }

  /// A slim rule on the leading edge of added and removed lines.
  private func edge(for line: Substring) -> Color {
    if line.hasPrefix("+++") || line.hasPrefix("---") { return .clear }
    if line.hasPrefix("+") { return ADEColor.success.opacity(0.7) }
    if line.hasPrefix("-") { return ADEColor.danger.opacity(0.7) }
    return .clear
  }
}
