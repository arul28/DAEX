import SwiftUI
import UIKit

/// The host accepts chat.archive, chat.unarchive and chat.delete for these rows.
func isWorkAgentSession(_ session: TerminalSessionSummary) -> Bool {
  isChatSession(session) || terminalIsAgentCli(session)
}

extension WorkRootListScreen {
  var bulkSelectedSessions: [TerminalSessionSummary] {
    mergedSessions.filter { selectedSessionIds.contains($0.id) }
  }

  /// The selected agent sessions, each with where it is as the person asks.
  func bulkTargets(where matches: (TerminalSessionSummary) -> Bool = { _ in true }) -> [WorkSessionTarget] {
    bulkSelectedSessions.filter { isWorkAgentSession($0) && matches($0) }
      .map { WorkSessionTarget(session: $0, place: syncService.place(ofRow: $0)) }
  }

  var bulkSelectedRunningCount: Int {
    bulkSelectedSessions.filter { session in
      isStoppableRuntimeSession(session, summary: chatSummaries[session.id])
    }.count
  }

  func confirmBulkDelete() {
    let targets = bulkTargets()
    bulkDeleteTargets = targets
    // If a computer disappears after the question opens, the account must
    // refuse to delete its last copy until the person confirms again.
    bulkPermanentDeleteIds = Set(targets.compactMap {
      syncService.cloudSessionRest(for: $0.session) == .deleted ? $0.id : nil
    })
    bulkDeleteConfirmPresented = true
  }

  var bulkDeleteMessage: String {
    var base = "This removes the saved session history from \(Brand.name)."
    if !bulkPermanentDeleteIds.isEmpty {
      base += " For sessions whose cloud computer was deleted, this permanently deletes the only saved copy. This can’t be undone."
    }
    let threads = bulkDeleteTargets.compactMap { leadDeletePlan(for: $0.session, at: $0.place)?.threadCount }.reduce(0, +)
    guard threads > 0 else { return base }
    return "\(base) The \(threads) chat\(threads == 1 ? "" : "s") your selected Leads manage go too."
  }

  var bulkSelectedDeletableCount: Int {
    bulkSelectedSessions.filter(isWorkAgentSession).count
  }

  var bulkSelectedArchivableCount: Int {
    let archived = archivedSessionIds
    return bulkSelectedSessions.filter { isWorkAgentSession($0) && !archived.contains($0.id) }.count
  }

  var bulkSelectedRestorableCount: Int {
    let archived = archivedSessionIds
    return bulkSelectedSessions.filter { isWorkAgentSession($0) && archived.contains($0.id) }.count
  }

  func startSelection(_ session: TerminalSessionSummary) {
    ADEHaptics.medium()
    withAnimation(.snappy) {
      isSelecting = true
      selectedSessionIds.insert(session.id)
    }
  }

  func toggleSelection(_ session: TerminalSessionSummary) {
    withAnimation(.snappy) {
      if selectedSessionIds.contains(session.id) {
        selectedSessionIds.remove(session.id)
      } else {
        selectedSessionIds.insert(session.id)
      }
    }
    if selectedSessionIds.isEmpty {
      withAnimation(.snappy) { isSelecting = false }
    }
  }

  func setArchiveMarks(_ targets: [WorkSessionTarget], archived: Bool) {
    var marks = WorkArchiveMark.marks(in: archivedSessionIdsStorage)
    for target in targets {
      if archived {
        marks.insert(WorkArchiveMark(sessionId: target.id, place: target.place))
      } else {
        marks = marks.filter { !$0.isFor(target.id, at: target.place) }
      }
    }
    archivedSessionIdsStorage = WorkArchiveMark.storage(marks)
  }

  @MainActor
  func applyArchivedSessionOverride(_ targets: [WorkSessionTarget], archived: Bool) {
    guard !targets.isEmpty else { return }
    setArchiveMarks(targets, archived: archived)

    let archivedAt = archived ? workDateFormatter.string(from: Date()) : nil
    // The summaries are the open project's.
    let openPlace = syncService.openProjectPlace
    for target in targets where target.place.isSame(as: openPlace) {
      guard var summary = chatSummaries[target.id] else { continue }
      summary.archivedAt = archivedAt
      chatSummaries[target.id] = summary
    }
    syncService.cacheChatSummaries(chatSummaries)
  }

  func exitSelectionMode() {
    withAnimation(.snappy) {
      isSelecting = false
      selectedSessionIds.removeAll()
    }
  }

  @MainActor
  func performBulkStopRuntime() async {
    let targets = bulkSelectedSessions.filter { session in
      isStoppableRuntimeSession(session, summary: chatSummaries[session.id])
    }
    guard !targets.isEmpty else { return }
    bulkBusy = true
    defer { bulkBusy = false }
    var failed = 0
    await withTaskGroup(of: Bool.self) { group in
      for session in targets {
        group.addTask {
          do {
            try await syncService.stopWorkRuntime(sessionId: session.id)
            return true
          } catch {
            return false
          }
        }
      }
      for await success in group where !success {
        failed += 1
      }
    }
    await reload(refreshRemote: true)
    if failed > 0 {
      actionErrorMessage = "Stop failed for \(failed) selected runtime\(failed == 1 ? "" : "s")."
    }
    exitSelectionMode()
  }

  @MainActor
  func performBulkArchive() async {
    let archived = archivedSessionIds
    let targets = bulkTargets { !archived.contains($0.id) }
    guard !targets.isEmpty else { return }
    bulkBusy = true
    defer { bulkBusy = false }
    var failed = 0
    var succeededIds = Set<String>()
    await withTaskGroup(of: (String, Bool).self) { group in
      for target in targets {
        group.addTask {
          do {
            try await syncService.archiveChatSession(sessionId: target.id, at: target.place)
            return (target.id, true)
          } catch {
            return (target.id, false)
          }
        }
      }
      for await (sessionId, success) in group {
        if success {
          succeededIds.insert(sessionId)
        } else {
          failed += 1
        }
      }
    }
    if !succeededIds.isEmpty {
      applyArchivedSessionOverride(targets.filter { succeededIds.contains($0.id) }, archived: true)
    }
    await reload(refreshRemote: true)
    if failed > 0 {
      actionErrorMessage = "Archive failed for \(failed) session\(failed == 1 ? "" : "s")."
    }
    exitSelectionMode()
  }

  @MainActor
  func performBulkRestore() async {
    let archived = archivedSessionIds
    let targets = bulkTargets { archived.contains($0.id) }
    guard !targets.isEmpty else { return }
    bulkBusy = true
    defer { bulkBusy = false }
    var failed = 0
    var succeededIds = Set<String>()
    await withTaskGroup(of: (String, Bool).self) { group in
      for target in targets {
        group.addTask {
          do {
            try await syncService.unarchiveChatSession(sessionId: target.id, at: target.place)
            return (target.id, true)
          } catch {
            return (target.id, false)
          }
        }
      }
      for await (sessionId, success) in group {
        if success {
          succeededIds.insert(sessionId)
        } else {
          failed += 1
        }
      }
    }
    if !succeededIds.isEmpty {
      applyArchivedSessionOverride(targets.filter { succeededIds.contains($0.id) }, archived: false)
    }
    await reload(refreshRemote: true)
    if failed > 0 {
      actionErrorMessage = "Restore failed for \(failed) session\(failed == 1 ? "" : "s")."
    }
    exitSelectionMode()
  }

  @MainActor
  func performBulkDelete() async {
    let targets = bulkDeleteTargets
    let permanentIds = bulkPermanentDeleteIds
    bulkDeleteTargets = []
    bulkPermanentDeleteIds = []
    guard !targets.isEmpty else { return }
    bulkBusy = true
    defer { bulkBusy = false }
    var failed = 0
    var succeededIds = Set<String>()
    await withTaskGroup(of: (String, Bool).self) { group in
      for target in targets {
        group.addTask {
          do {
            try await syncService.deleteChatSession(sessionId: target.id, at: target.place, permanent: permanentIds.contains(target.id))
            return (target.id, true)
          } catch {
            return (target.id, false)
          }
        }
      }
      for await (sessionId, success) in group {
        if success {
          succeededIds.insert(sessionId)
        } else {
          failed += 1
        }
      }
    }
    if !succeededIds.isEmpty {
      applyArchivedSessionOverride(targets.filter { succeededIds.contains($0.id) }, archived: false)
    }
    await reload(refreshRemote: true)
    if failed > 0 {
      actionErrorMessage = "Delete failed for \(failed) session\(failed == 1 ? "" : "s")."
    }
    exitSelectionMode()
  }

  func performBulkExport() {
    let targets = bulkSelectedSessions
    guard !targets.isEmpty else { return }
    let markdown = formatWorkSessionBundleMarkdown(
      sessions: targets,
      chatSummaries: chatSummaries,
      archivedSessionIds: archivedSessionIds
    )
    let stamp = ISO8601DateFormatter().string(from: Date()).replacingOccurrences(of: ":", with: "-")
    let fileURL = FileManager.default.temporaryDirectory
      .appendingPathComponent("ade-sessions-\(stamp).md")
    do {
      try markdown.write(to: fileURL, atomically: true, encoding: .utf8)
      bulkExportShare = WorkArtifactShareItem(items: [fileURL])
    } catch {
      actionErrorMessage = "Export failed: \(error.localizedDescription)"
    }
  }
}

func formatWorkSessionBundleMarkdown(
  sessions: [TerminalSessionSummary],
  chatSummaries: [String: AgentChatSessionSummary],
  archivedSessionIds: Set<String>
) -> String {
  var lines: [String] = []
  lines.append("# \(Brand.name) session bundle")
  lines.append("")
  lines.append("Exported: \(ISO8601DateFormatter().string(from: Date()))")
  lines.append("Sessions: \(sessions.count)")
  lines.append("")
  lines.append("---")
  lines.append("")
  for session in sessions {
    let kind = isChatSession(session) ? "Chat" : "Terminal"
    let title = workMarkdownLine(session.title).isEmpty ? session.id : workMarkdownLine(session.title)
    let laneLabel = workMarkdownLine(session.laneName).isEmpty ? workMarkdownLine(session.laneId) : workMarkdownLine(session.laneName)
    let status = normalizedWorkChatSessionStatus(session: session, summary: chatSummaries[session.id])
    let isArchived = archivedSessionIds.contains(session.id)
    lines.append("## \(title)")
    lines.append("")
    lines.append("- **Kind:** \(kind)")
    lines.append("- **Session ID:** `\(session.id)`")
    lines.append("- **Lane:** \(laneLabel)")
    lines.append("- **Status:** \(status)\(isArchived ? " (archived)" : "")")
    lines.append("- **Started:** \(workMarkdownLine(session.startedAt))")
    if let ended = session.endedAt {
      lines.append("- **Ended:** \(workMarkdownLine(ended))")
    }
    if let toolType = session.toolType {
      lines.append("- **Tool:** \(workMarkdownLine(toolType))")
    }
    if let goal = session.goal, !goal.isEmpty {
      lines.append("")
      lines.append("**Goal:** \(workMarkdownLine(goal))")
    }
    lines.append("")
    lines.append("---")
    lines.append("")
  }
  return lines.joined(separator: "\n")
}

private func workMarkdownLine(_ value: String) -> String {
  value
    .components(separatedBy: .whitespacesAndNewlines)
    .filter { !$0.isEmpty }
    .joined(separator: " ")
}
