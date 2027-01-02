import SwiftUI
import UIKit
import AVKit

/// Compact collapsible row for a Lead's quiet background wake activity (`metadata.leadInternal == true`).
struct WorkLeadInternalActivityRow: View {
  let text: String
  let role: String
  @State private var expanded = false

  private var summaryLine: String {
    let first = text
      .split(whereSeparator: \.isNewline)
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .first(where: { !$0.isEmpty }) ?? ""
    if first.isEmpty {
      return role == "user" ? "Lead background wake" : "Lead internal note"
    }
    return String(first.prefix(96))
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Button {
        expanded.toggle()
      } label: {
        HStack(spacing: 6) {
          Image(systemName: "sparkles")
            .font(.system(size: 10, weight: .semibold))
            .foregroundStyle(ADEColor.textMuted)
          Text(expanded ? "Lead background activity" : summaryLine)
            .font(.caption)
            .foregroundStyle(ADEColor.textMuted)
            .lineLimit(1)
            .truncationMode(.tail)
          Spacer(minLength: 4)
          Image(systemName: expanded ? "chevron.down" : "chevron.right")
            .font(.system(size: 9, weight: .semibold))
            .foregroundStyle(ADEColor.textMuted)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(ADEColor.cardBackground.opacity(0.45), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
      }
      .buttonStyle(.plain)

      if expanded {
        Text(text.trimmingCharacters(in: .whitespacesAndNewlines))
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .padding(.horizontal, 10)
          .padding(.bottom, 6)
          .frame(maxWidth: .infinity, alignment: .leading)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }
}

/// Tool results longer than this threshold collapse to the first N characters
/// with a "Show all (N chars)" toggle so the transcript stays scannable.
/// Matches the desktop `TOOL_RESULT_TRUNCATE_LIMIT` in
/// apps/desktop/src/renderer/components/chat/AgentChatMessageList.tsx:802.
let workToolResultTruncateLimit = 500

extension View {
  /// A solid card plane with a single pixel rim. Only active or actionable
  /// cards need the extra leading mark.
  func workTranscriptSurface(stripe: Color? = nil, radius: CGFloat = ADEKit.radius) -> some View {
    let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
    return frame(maxWidth: .infinity, alignment: .leading)
      .background(ADEKit.surface, in: shape)
      .overlay(ADEKitRim(shape: shape, tint: stripe))
      .overlay(alignment: .leading) {
        if let stripe {
          Capsule()
            .fill(stripe)
            .frame(width: 3)
            .padding(.vertical, 10)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
      }
  }
}

private extension WorkToolCardStatus {
  var transcriptTint: Color {
    switch self {
    case .running: ADEColor.workingText
    case .completed: ADEColor.successText
    case .failed: ADEColor.dangerText
    }
  }

  var transcriptLabel: String {
    switch self {
    case .running: "Running"
    case .completed: "Done"
    case .failed: "Failed"
    }
  }
}

private extension ColorToken {
  var transcriptText: Color {
    switch self {
    case .accent: ADEColor.accentText
    case .success: ADEColor.successText
    case .warning: ADEColor.warningText
    case .danger: ADEColor.dangerText
    case .secondary: ADEColor.textSecondary
    }
  }
}

/// The tail activity indicator owns live animation. Transcript marks stay still.
struct WorkToolStatusGlyph: View {
  let status: WorkToolCardStatus

  var body: some View {
    Image(systemName: icon(for: status))
      .font(.caption.weight(.semibold))
      .foregroundStyle(status.transcriptTint)
  }
}

/// The one row a finished turn's intermediate work folds into (desktop
/// `TurnFoldRow`): a plain inline caption, no box —
/// `Worked for 4m 12s · 🔧 18 tools · ± 3 files · 🤖 2 subagents · $ 5 jobs (1 failed) · 🌐 4 sources ›  ▣ 2 proof ›`.
/// Opening it reveals the folded rows below in their original order and a
/// `🔧 18 tools ›  ± 3 files changed ›` line whose toggles open the turn's
/// tools or files list inline, as on desktop.
struct WorkTurnFoldRow: View {
  let model: WorkTurnFoldModel
  var work: WorkTurnWorkDisclosure = .none
  var onToggleWork: (WorkTurnWorkSection) -> Void = { _ in }
  var onToggleWorkItem: (String) -> Void = { _ in }
  /// Opens the proof drawer narrowed to the turn's proof.
  var onOpenProof: (() -> Void)? = nil
  let onToggle: () -> Void

  private struct Count: Identifiable {
    let id: String
    let icon: String
    let iconTint: Color
    let text: String
    var tone: Color? = nil
    /// The "·" before this count. False only for the first count when the head
    /// is suppressed (a restart notice already says the turn stopped).
    var separator: Bool = true
  }

  private var counts: [Count] {
    var result: [Count] = []
    if model.toolCount > 0 {
      result.append(Count(id: "tools", icon: "wrench.fill", iconTint: ADEColor.workingText, text: workPluralCount(model.toolCount, "tool")))
    }
    if model.fileCount > 0 {
      result.append(Count(id: "files", icon: "plusminus", iconTint: ADEColor.successText, text: workPluralCount(model.fileCount, "file")))
    }
    if model.subagentCount > 0 {
      result.append(Count(id: "subagents", icon: "cpu", iconTint: ADEColor.accentText, text: workPluralCount(model.subagentCount, "subagent")))
    }
    if model.jobCount > 0 {
      let failed = model.failedJobCount > 0
      result.append(Count(
        id: "jobs",
        icon: "terminal",
        iconTint: failed ? ADEColor.dangerText : ADEColor.warningText,
        text: model.jobLabel,
        tone: failed ? ADEColor.dangerText : nil
      ))
    }
    if model.sourceCount > 0 {
      result.append(Count(id: "sources", icon: "globe", iconTint: ADEColor.syntaxLink, text: workPluralCount(model.sourceCount, "source")))
    }
    if model.head.isEmpty, !result.isEmpty { result[0].separator = false }
    return result
  }

  private var showsWorkLine: Bool {
    model.isExpanded && work.hasToggles
  }

  private var hasCounts: Bool {
    model.toolCount > 0 || model.fileCount > 0 || model.subagentCount > 0
      || model.jobCount > 0 || model.sourceCount > 0
  }

  /// The head to draw: empty when a restart notice already says the turn
  /// stopped, but never empty with no count to carry the row (desktop
  /// `TurnFoldRow`'s fallback).
  private var displayHead: String {
    if !model.head.isEmpty { return model.head }
    return hasCounts ? "" : "Interrupted"
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      // One line at every width: the counts truncate, the proof link never does.
      HStack(spacing: 6) {
        Button(action: onToggle) {
          HStack(spacing: 5) {
            if !displayHead.isEmpty {
              Text(displayHead).layoutPriority(1)
            }
            ForEach(counts) { count in
              HStack(spacing: 3) {
                if count.separator {
                  Text("·").foregroundStyle(ADEColor.textMuted.opacity(0.5))
                }
                Image(systemName: count.icon)
                  .font(.system(size: 8, weight: .bold))
                  .foregroundStyle(count.iconTint)
                Text(count.text)
                  .foregroundStyle(count.tone ?? ADEColor.textMuted)
              }
            }
            Image(systemName: model.isExpanded ? "chevron.down" : "chevron.right")
              .font(.system(size: 7, weight: .bold))
          }
          .font(.caption.monospacedDigit())
          .foregroundStyle(ADEColor.textMuted)
          .lineLimit(1)
          .truncationMode(.tail)
          .frame(minHeight: 44)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(model.label)
        .accessibilityHint(model.isExpanded ? "Hides the work from this turn." : "Shows the work from this turn.")
        .layoutPriority(1)
        WorkProofCountLink(count: model.proofArtifactIds.count, compact: true, onOpen: onOpenProof)
        // The rest of the line still opens the fold.
        Color.clear
          .frame(maxWidth: .infinity, minHeight: 44)
          .contentShape(Rectangle())
          .onTapGesture(perform: onToggle)
          .accessibilityHidden(true)
      }
      if showsWorkLine {
        WorkTurnWorkToggles(disclosure: work, onToggle: onToggleWork)
          .padding(.leading, 4)
        if work.open != nil {
          WorkTurnWorkInlineDetails(disclosure: work, onToggleItem: onToggleWorkItem)
            .padding(.leading, 4)
        }
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }
}

struct WorkBackgroundJobLineView: View {
  let job: WorkBackgroundJobModel

  private var statusText: String {
    let status = job.status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if status == "running" { return "running" }
    let outcome = ["failed", "error"].contains(status) ? "failed" : "done"
    return "\(outcome) · \(job.durationLabel)"
  }

  private var tint: Color {
    switch job.status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "running": ADEColor.workingText
    case "failed", "error": ADEColor.dangerText
    default: ADEColor.successText
    }
  }

  var body: some View {
    HStack(spacing: 8) {
      Image(systemName: "terminal")
        .font(.system(size: 11, weight: .semibold))
        .foregroundStyle(tint)
        .frame(width: 16)
      Text(job.title)
        .font(.caption.monospaced().weight(.medium))
        .foregroundStyle(ADEColor.textSecondary)
        .lineLimit(1)
        .truncationMode(.middle)
      Spacer(minLength: 6)
      Text(statusText)
        .font(.caption2.weight(.medium).monospacedDigit())
        .foregroundStyle(tint)
        .lineLimit(1)
    }
    .padding(.horizontal, 10)
    .frame(minHeight: 34)
    .background(ADEColor.cardBackground.opacity(0.24), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
    .accessibilityElement(children: .combine)
    .accessibilityLabel("Background job \(job.title), \(statusText).")
  }
}

struct WorkBackgroundJobRunView: View {
  let model: WorkBackgroundJobRunModel
  let isExpanded: Bool
  let onToggle: () -> Void

  private var doneCount: Int { max(0, model.jobs.count - model.runningCount - model.failedCount) }

  private var chips: [WorkCollapsedStatusChip] {
    var result: [WorkCollapsedStatusChip] = []
    if model.runningCount > 0 {
      result.append(WorkCollapsedStatusChip(id: "running", label: "\(model.runningCount) running", tone: .accent, accessibilityText: "\(model.runningCount) running"))
    }
    if doneCount > 0 {
      result.append(WorkCollapsedStatusChip(id: "done", label: "\(doneCount) done", tone: .success, accessibilityText: "\(doneCount) done"))
    }
    if model.failedCount > 0 {
      result.append(WorkCollapsedStatusChip(id: "failed", label: "\(model.failedCount) failed", tone: .warning, accessibilityText: "\(model.failedCount) failed"))
    }
    return result
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      WorkCollapsedCardRow(
        systemImage: "terminal",
        glyphTint: ADEColor.textSecondary,
        summary: "\(model.jobs.count) background job\(model.jobs.count == 1 ? "" : "s")",
        chips: chips,
        accessibilityText: "\(model.jobs.count) background jobs. \(chips.map(\.accessibilityText).joined(separator: ", ")).",
        onToggle: onToggle
      )
      if isExpanded {
        VStack(spacing: 4) {
          ForEach(model.jobs) { job in
            WorkBackgroundJobLineView(job: job)
          }
        }
        .padding(.leading, 12)
        .padding(.bottom, 6)
      }
    }
  }
}

struct WorkScheduledWorkLineView: View {
  let snapshot: WorkScheduledWorkSnapshot

  private var status: String { snapshot.status.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "_", with: " ").lowercased() }
  private var kindLabel: String {
    switch snapshot.kind.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "cron": "Cron"
    case "loop": "Loop"
    case "wakeup": "Wakeup"
    default: "Scheduled work"
    }
  }
  private var tint: Color {
    switch status {
    case "running", "fired": ADEColor.workingText
    case "failed", "cancelled", "error": ADEColor.dangerText
    default: ADEColor.textMuted
    }
  }

  var body: some View {
    HStack(spacing: 8) {
      Image(systemName: snapshot.kind.lowercased() == "cron" ? "calendar.badge.clock" : "clock.arrow.circlepath")
        .font(.system(size: 11, weight: .semibold))
        .foregroundStyle(tint)
        .frame(width: 16)
      Text("\(kindLabel) · \(snapshot.title)")
        .font(.caption.weight(.medium))
        .foregroundStyle(ADEColor.textSecondary)
        .lineLimit(1)
        .truncationMode(.tail)
      Spacer(minLength: 6)
      Text(status)
        .font(.caption2.weight(.medium))
        .foregroundStyle(tint)
        .lineLimit(1)
    }
    .padding(.horizontal, 10)
    .frame(minHeight: 34)
    .background(ADEColor.cardBackground.opacity(0.24), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
    .accessibilityElement(children: .combine)
    .accessibilityLabel("\(kindLabel), \(snapshot.title), \(status).")
  }
}

/// Flat reference chip (file / PR link) used inside expanded tool and event
/// cards. Replaces the former liquid-glass `.buttonStyle(.glass)` chips — a
/// plain tinted fill + hairline border keeps the transcript de-glassed while
/// still reading as a tappable affordance.
struct WorkReferenceChip: View {
  let label: String
  let systemImage: String
  let tint: Color
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      Label(label, systemImage: systemImage)
        .font(.caption.weight(.semibold))
        .foregroundStyle(tint)
        .lineLimit(1)
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(tint.opacity(0.10), in: Capsule(style: .continuous))
        .frame(minWidth: 44, minHeight: 44)
        .contentShape(Rectangle())
    }
    .buttonStyle(ADEPressableCardStyle())
  }
}

private struct WorkWebSearchSource: Identifiable {
  let id: String
  let label: String
  let title: String?
  let url: URL
}

struct WorkToolCardView: View, @MainActor Equatable {
  static func == (lhs: WorkToolCardView, rhs: WorkToolCardView) -> Bool {
    lhs.toolCard == rhs.toolCard && lhs.isExpanded == rhs.isExpanded
      && (lhs.onRunInBackground == nil) == (rhs.onRunInBackground == nil)
      && lhs.teamBoardSessionId == rhs.teamBoardSessionId
  }

  let toolCard: WorkToolCardModel
  let isExpanded: Bool
  let onToggle: () -> Void
  let onOpenFile: (String) -> Void
  let onOpenPr: (Int) -> Void
  /// `chat.backgroundCommand`: set only for a Claude chat whose machine takes it.
  var onRunInBackground: (@MainActor (String) async -> Void)? = nil
  /// The chat whose team this call starts: the first such call in the chat
  /// (`firstTeamStartToolCardId`) offers its team board. Nil for every other call.
  var teamBoardSessionId: String? = nil

  @Environment(\.openURL) private var openURL
  @State private var resultExpanded = false

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      Button(action: onToggle) {
        Group {
          if isExpanded {
            expandedHeader
          } else {
            collapsedHeader
          }
        }
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .contentShape(Rectangle())
      }
      .buttonStyle(ADEPressableCardStyle())

      if let onRunInBackground, workCanRunInBackground(toolCard) {
        WorkRunInBackgroundButton(itemId: toolCard.id, action: onRunInBackground)
      }

      if let teamBoardSessionId {
        WorkTeamStartButton(sessionId: teamBoardSessionId)
      }

      if isExpanded {
        VStack(alignment: .leading, spacing: 10) {
          // Extract once, only after expansion. This can join a very large result.
          let references = workToolCardNavigationTargets(toolCard)
          if !references.filePaths.isEmpty || !references.pullRequestNumbers.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
              Text("Linked references")
                .font(.caption.weight(.semibold))
                .foregroundStyle(ADEColor.textMuted)
              ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                  ForEach(references.filePaths.prefix(3), id: \.self) { path in
                    WorkReferenceChip(
                      label: workReferenceLabel(for: path),
                      systemImage: "doc.text",
                      tint: ADEColor.textSecondary,
                      action: { onOpenFile(path) }
                    )
                    .accessibilityLabel("Open file \(path) in Files")
                  }

                  ForEach(references.pullRequestNumbers.prefix(3), id: \.self) { number in
                    WorkReferenceChip(
                      label: "PR #\(number)",
                      systemImage: "arrow.triangle.pull",
                      tint: ADEColor.accentText,
                      action: { onOpenPr(number) }
                    )
                    .accessibilityLabel("Open PR number \(number)")
                  }
                }
              }
            }
          }

          let webSources = workWebSearchSources(from: toolCard.webSearchActions, results: toolCard.webSearchResults)
          if !webSources.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
              Text("Sources")
                .font(.caption.weight(.semibold))
                .foregroundStyle(ADEColor.textMuted)
              ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                  ForEach(webSources) { source in
                    WorkReferenceChip(
                      label: source.label,
                      systemImage: "safari",
                      tint: ADEColor.workingText,
                      action: { if !workOpenGitHubLink(source.url) { openURL(source.url) } }
                    )
                    .accessibilityLabel("Open \(source.title ?? source.label)")
                  }
                }
              }
            }
          }

          if let argsText = toolCard.argsText, !argsText.isEmpty {
            WorkStructuredOutputBlock(title: "Arguments", text: workMaskShellCommandArgsText(tool: toolCard.toolName, argsText: argsText))
          }
          if let resultText = toolCard.resultText, !resultText.isEmpty {
            if let remoteResultBytes = toolCard.remoteResultBytes,
               let sessionId = toolCard.sessionId {
              WorkRemoteToolResultAffordance(
                toolName: toolDisplayName(toolCard.toolName),
                itemId: toolCard.id,
                sessionId: sessionId,
                resultText: resultText,
                remoteResultBytes: remoteResultBytes,
                eventSequence: toolCard.resultSequence,
                // The result envelope's own timestamp: `completedAt` is set
                // from it on the same pass that stamps `resultSequence`, so
                // the pair always names one generation.
                eventTimestamp: toolCard.completedAt,
                sourceOffset: toolCard.resultSourceOffset
              )
            } else {
              let result = workToolResultBlockText(resultText, expanded: resultExpanded)
              // The block displays a slice; Copy and the viewer get the whole
              // result.
              WorkStructuredOutputBlock(title: "Result", text: result.displayed, copyText: result.copy)
              toolResultAffordances(
                resultText: result.copy,
                displayedText: result.displayed,
                didTruncate: result.didTruncate
              )
            }
          }
        }
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, isExpanded ? 10 : 2)
    .workTranscriptSurface(stripe: toolCard.status == .completed ? nil : toolCard.status.transcriptTint)
    .accessibilityElement(children: .combine)
    .accessibilityLabel("\(toolDisplayName(toolCard.toolName)), \(toolCard.status.rawValue)")
    .adeInspectable(
      "Work.Chat.ToolCard",
      metadata: [
        "toolCardId": toolCard.id,
        "toolName": toolCard.toolName,
        "status": toolCard.status.rawValue
      ]
    )
    .workCollapsedCardPeek(enabled: !isExpanded && (toolCard.resultText?.isEmpty == false || toolCard.argsText?.isEmpty == false), onExpand: onToggle) {
      WorkStructuredOutputBlock(title: "Result", text: peekText ?? "")
    }
  }

  /// What a long press on the collapsed row shows: the result if there is one,
  /// otherwise the arguments that produced it.
  private var peekText: String? {
    if let result = toolCard.resultText, !result.isEmpty { return result }
    if let args = toolCard.argsText, !args.isEmpty { return workMaskShellCommandArgsText(tool: toolCard.toolName, argsText: args) }
    return nil
  }

  /// Hybrid ladder under the result box: one expansion in place, then the
  /// full-screen viewer. A second in-place step would only add text the box
  /// clips away.
  @ViewBuilder
  private func toolResultAffordances(
    resultText: String,
    displayedText: String,
    didTruncate: Bool
  ) -> some View {
    let affordance = workTruncatedOutputAffordance(
      isTruncated: didTruncate,
      hasExpandedInPlace: resultExpanded,
      isClipped: workOutputBoxOverflows(
        displayedText,
        lineCapacity: workStructuredOutputBoxLineCapacity,
        columnCapacity: workStructuredOutputBoxColumnCapacity
      )
    )
    HStack(spacing: 12) {
      switch affordance {
      case .none:
        EmptyView()
      case .showMore:
        Button {
          resultExpanded = true
        } label: {
          Text("Show all (\(workToolResultByteLabel(resultText)))")
            .font(.caption.weight(.semibold))
            .foregroundStyle(ADEColor.accentText)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Show full tool result")
      case .openFullOutput:
        WorkOpenFullOutputButton(
          title: toolDisplayName(toolCard.toolName),
          subtitle: "Result",
          text: resultText,
          label: "Open full output",
          prominent: true
        )
      }

      if resultExpanded {
        Button {
          resultExpanded = false
        } label: {
          Text("Collapse")
            .font(.caption.weight(.semibold))
            .foregroundStyle(ADEColor.textSecondary)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Collapse tool result")
      }

      Spacer(minLength: 0)
    }
  }

  /// Keep the result excerpt subordinate to the tool name at narrow widths.
  private var collapsedHeader: some View {
    HStack(spacing: 10) {
      WorkToolStatusGlyph(status: toolCard.status)
      Text(toolDisplayName(toolCard.toolName).lowercased())
        .font(.caption.monospaced().weight(.semibold))
        .foregroundStyle(ADEColor.textPrimary)
        .lineLimit(1)
        .truncationMode(.middle)
        .layoutPriority(1)
      if let preview = workToolResultPreview(toolCard.resultText, limit: 256) {
        Text("·")
          .font(.caption2)
          .foregroundStyle(ADEColor.textMuted)
        Text(preview)
          .font(.caption.monospaced())
          .foregroundStyle(ADEColor.textMuted)
          .lineLimit(1)
          .truncationMode(.tail)
      }
      Spacer(minLength: 4)
      Image(systemName: "chevron.down")
        .font(.system(size: 10, weight: .semibold))
        .foregroundStyle(ADEColor.textMuted)
    }
  }

  private var expandedHeader: some View {
    HStack(spacing: 10) {
      VStack(alignment: .leading, spacing: 6) {
        Text(toolDisplayName(toolCard.toolName))
          .font(.footnote.monospaced().weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
        HStack(spacing: 8) {
          WorkTag(text: toolCard.status.transcriptLabel, icon: icon(for: toolCard.status), tint: toolCard.status.transcriptTint)
          Text(formattedSessionDuration(startedAt: toolCard.startedAt, endedAt: toolCard.completedAt))
            .font(.caption.monospacedDigit())
            .foregroundStyle(ADEColor.textSecondary)
        }
      }
      Spacer(minLength: 4)
      Image(systemName: "chevron.up")
        .font(.caption.weight(.semibold))
        .foregroundStyle(ADEColor.textMuted)
    }
  }
}

private func workWebSearchSources(
  from actions: [CodexWebSearchAction]?,
  results: [CodexWebSearchResult]? = nil
) -> [WorkWebSearchSource] {
  var seen = Set<String>()
  var sources: [WorkWebSearchSource] = []
  // Actions render first (existing order/appearance); result hits merge in
  // afterwards, deduped by url so an openPage action and its result don't
  // double up. Cap and chip styling are unchanged.
  let fromActions = (actions ?? []).lazy.map { (url: $0.url, title: $0.title) }
  let fromResults = (results ?? []).lazy.map { (url: $0.url, title: $0.title) }
  func append(_ hit: (url: String?, title: String?)) {
    guard let rawURL = hit.url?.trimmingCharacters(in: .whitespacesAndNewlines),
          !rawURL.isEmpty,
          let url = URL(string: rawURL),
          let scheme = url.scheme?.lowercased(),
          scheme == "http" || scheme == "https",
          seen.insert(rawURL).inserted
    else {
      return
    }
    sources.append(WorkWebSearchSource(
      id: rawURL,
      label: workWebSearchSourceLabel(for: url, title: hit.title),
      title: hit.title,
      url: url
    ))
  }
  for hit in fromActions {
    append(hit)
    if sources.count == 4 { return sources }
  }
  for hit in fromResults {
    append(hit)
    if sources.count == 4 { break }
  }
  return sources
}

private func workWebSearchSourceLabel(for url: URL, title: String?) -> String {
  if let host = url.host, !host.isEmpty {
    if !host.hasPrefix("www.") { return host }
    if host.count > 4 { return String(host.dropFirst(4)) }
  }
  let trimmedTitle = title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  if !trimmedTitle.isEmpty {
    return trimmedTitle
  }
  return "Open"
}

/// Minimal "Tool calls (N)" panel — flat desktop parity. No card chrome: just a
/// tappable header row and an indented member list when expanded.
/// A running Claude Bash/PowerShell call that Claude did not already start in
/// the background: the calls `chat.backgroundCommand` can move.
func workCanRunInBackground(_ card: WorkToolCardModel) -> Bool {
  guard card.status == .running, card.parentItemId == nil,
        card.toolName == "Bash" || card.toolName == "PowerShell" else { return false }
  // Read the arguments as JSON, so spacing or line breaks cannot hide the flag.
  if let data = card.argsText?.data(using: .utf8),
     let args = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
     args["run_in_background"] as? Bool == true {
    return false
  }
  return true
}

/// Desktop's "Run in background" (`ChatCommandBackgroundAction`): shown after
/// the command has run for 2 s, so quick commands never flash it.
struct WorkRunInBackgroundButton: View {
  let itemId: String
  let action: @MainActor (String) async -> Void
  @State private var revealed = false
  @State private var moving = false

  var body: some View {
    Group {
      if revealed {
        Button {
          guard !moving else { return }
          moving = true
          Task { @MainActor in
            await action(itemId)
            moving = false
          }
        } label: {
          Label(moving ? "Moving…" : "Run in background", systemImage: "arrow.down.right.circle")
            .font(.caption.weight(.semibold))
            .foregroundStyle(ADEColor.accentText)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(moving)
        .accessibilityLabel("Run this command in the background")
      } else {
        // SwiftUI starts no task on a view with nothing in it: this keeps the
        // reveal timer alive until the button shows.
        Color.clear.frame(height: 0)
      }
    }
    .task(id: itemId) {
      guard !revealed else { return }
      try? await Task.sleep(nanoseconds: 2_000_000_000)
      if !Task.isCancelled { revealed = true }
    }
  }
}

struct WorkToolCallsPanelView: View {
  let group: WorkToolGroupModel
  let isExpanded: Bool
  let onToggle: () -> Void
  /// Member expansion comes from the session's central set, so an opened call
  /// survives recycling and is swept when its turn ends.
  var expandedMemberIds: Set<String> = []
  var onToggleMember: (String) -> Void = { _ in }
  /// False when a turn-line toggle already names the list (it expands inline
  /// under that toggle, the way desktop `ChatTurnWorkSummary` does).
  var showsHeader = true
  /// `chat.backgroundCommand`: set only for a Claude chat whose machine takes it.
  var onRunInBackground: (@MainActor (String) async -> Void)? = nil

  /// The newest member the action can move. A folded cluster offers it on its
  /// header, since its rows are not drawn.
  private var backgroundableCard: WorkToolCardModel? {
    guard onRunInBackground != nil else { return nil }
    for member in group.members.reversed() {
      if case .tool(let card) = member, workCanRunInBackground(card) { return card }
    }
    return nil
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      if showsHeader { header }
      if !isExpanded, let card = backgroundableCard, let onRunInBackground {
        WorkRunInBackgroundButton(itemId: card.id, action: onRunInBackground)
          .id(card.id)
      }
      if isExpanded {
        VStack(alignment: .leading, spacing: 2) {
          ForEach(group.members) { member in
            memberRow(member)
          }
        }
        .padding(.leading, showsHeader ? 16 : 0)
        .padding(.top, showsHeader ? 6 : 0)
      }
    }
    .accessibilityElement(children: .contain)
    .accessibilityLabel("Tool calls cluster, \(group.count) calls, \(isExpanded ? "expanded" : "collapsed")")
  }

  /// Compact centered summary with the full-width button retaining its hit area.
  private var header: some View {
    Button(action: onToggle) {
      HStack(alignment: .center, spacing: 6) {
        Image(systemName: "wrench.and.screwdriver")
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(ADEColor.textMuted)
          .frame(width: 16)
        Text("Tool calls")
          .font(.caption.weight(.medium))
          .foregroundStyle(ADEColor.textMuted)
        Text("\(group.count)")
          .font(.caption.weight(.medium).monospacedDigit())
          .foregroundStyle(ADEColor.textMuted)
        Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
          .font(.system(size: 10, weight: .semibold))
          .foregroundStyle(ADEColor.textMuted)
      }
      .padding(.vertical, 2)
      .frame(maxWidth: .infinity, minHeight: 44, alignment: .center)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .workCollapsedCardPeek(enabled: !isExpanded, onExpand: onToggle) {
      collapsedPeekBody
    }
  }

  /// Long-press peek for the collapsed cluster: the calls it would reveal,
  /// without moving the transcript.
  private var collapsedPeekBody: some View {
    VStack(alignment: .leading, spacing: 6) {
      ForEach(group.members) { member in
        HStack(alignment: .firstTextBaseline, spacing: 8) {
          WorkToolStatusGlyph(status: member.status)
          Text(memberSlug(member))
            .font(.caption.monospaced().weight(.semibold))
            .foregroundStyle(rowVerbColor(member.status))
          if let target = memberTarget(member), !target.isEmpty {
            Text(target)
              .font(.caption.monospaced())
              .foregroundStyle(ADEColor.textMuted)
              .lineLimit(1)
              .truncationMode(.middle)
          }
          Spacer(minLength: 4)
        }
      }
    }
  }

  @ViewBuilder
  private func memberRow(_ member: WorkToolGroupMember) -> some View {
    let memberId = member.id
    let expanded = expandedMemberIds.contains(memberId)
    let target = memberTarget(member)

    Button {
      onToggleMember(memberId)
    } label: {
      VStack(alignment: .leading, spacing: 4) {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
          WorkToolStatusGlyph(status: member.status)
          Text(memberSlug(member))
            .font(.caption.monospaced().weight(.semibold))
            .foregroundStyle(rowVerbColor(member.status))
          if let target, !target.isEmpty {
            Text(target)
              .font(.caption.monospaced())
              .foregroundStyle(ADEColor.textMuted)
              .lineLimit(1)
              .truncationMode(.middle)
          }
          Spacer(minLength: 0)
        }
        if expanded, let detail = memberDetail(member) {
          ScrollView {
            Text(detail)
              .frame(maxWidth: .infinity, alignment: .leading)
              .font(.system(.caption, design: .monospaced))
              .foregroundStyle(ADEColor.textSecondary)
              .textSelection(.enabled)
          }
          .frame(maxHeight: 220)
          .padding(.leading, 17)
          .padding(.top, 4)
        }
      }
      .padding(.vertical, 6)
      .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    if case .tool(let card) = member, let onRunInBackground, workCanRunInBackground(card) {
      WorkRunInBackgroundButton(itemId: card.id, action: onRunInBackground)
        .padding(.leading, 17)
    }
  }

  // MARK: – Member helpers

  /// Mono "kind-slug" shown beside the status glyph — the lowercased tool name
  /// (`read`, `shell`, `edit`) rather than a prose verb, matching the desktop
  /// work-log row which leads with the raw tool kind.
  private func memberSlug(_ member: WorkToolGroupMember) -> String {
    switch member {
    case .tool(let card):
      return toolDisplayName(card.toolName).lowercased()
    case .command:
      return "shell"
    case .fileChange(let card):
      switch card.kind.lowercased() {
      case "create": return "create"
      case "delete": return "delete"
      default: return "edit"
      }
    }
  }

  private func memberTarget(_ member: WorkToolGroupMember) -> String? {
    switch member {
    case .tool(let card):
      return workToolArgPreview(toolName: card.toolName, argsText: card.argsText)
        ?? workToolResultPreview(card.resultText, limit: 256)
    case .command(let card):
      guard !card.command.isEmpty else { return nil }
      return workSummarizeInlineText(workRedactCommandLine(card.command), maxChars: 140)
    case .fileChange(let card):
      return workReferenceLabel(for: card.path)
    }
  }

  private func memberDetail(_ member: WorkToolGroupMember) -> String? {
    switch member {
    case .tool(let card):
      if let result = card.resultText, !result.isEmpty {
        let trimmed = result.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed == "{}" || trimmed == "[]" {
          return workToolArgPreview(toolName: card.toolName, argsText: card.argsText)
        }
        return result
      }
      if let preview = workToolArgPreview(toolName: card.toolName, argsText: card.argsText) {
        return preview
      }
      if let args = card.argsText, !args.isEmpty { return workMaskShellCommandArgsText(tool: card.toolName, argsText: args) }
      return nil
    case .command(let card):
      let output = card.output.trimmingCharacters(in: .whitespacesAndNewlines)
      return output.isEmpty ? nil : card.output
    case .fileChange(let card):
      return card.diff.isEmpty ? nil : card.diff
    }
  }

  private func rowVerbColor(_ status: WorkToolCardStatus) -> Color {
    switch status {
    case .failed: return ADEColor.dangerText
    case .running: return ADEColor.workingText
    case .completed: return ADEColor.textMuted
    }
  }
}

struct WorkTurnActivitySheet: View {
  let group: WorkToolGroupModel?
  let files: WorkChangedFilesGroupModel?
  @State private var expanded = true
  @State private var filesExpanded = true
  @State private var expandedMemberIds: Set<String> = []
  @State private var expandedFileIds: Set<String> = []

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 16) {
          if let group {
            WorkToolCallsPanelView(
              group: group,
              isExpanded: expanded,
              onToggle: { withAnimation(.easeInOut(duration: 0.18)) { expanded.toggle() } },
              expandedMemberIds: expandedMemberIds,
              onToggleMember: { memberId in
                if expandedMemberIds.contains(memberId) {
                  expandedMemberIds.remove(memberId)
                } else {
                  expandedMemberIds.insert(memberId)
                }
              }
            )
          }
          if let files {
            WorkChangedFilesPanelView(
              group: files,
              isExpanded: filesExpanded,
              onToggle: { withAnimation(.easeInOut(duration: 0.18)) { filesExpanded.toggle() } },
              expandedFileIds: expandedFileIds,
              onToggleFile: { fileId in
                if expandedFileIds.contains(fileId) {
                  expandedFileIds.remove(fileId)
                } else {
                  expandedFileIds.insert(fileId)
                }
              },
              onUndo: nil
            )
          }
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 16)
      }
      .background(ADEColor.pageBackground)
      .navigationTitle("Turn activity")
      .navigationBarTitleDisplayMode(.inline)
    }
  }
}

/// Minimal "Files changed (N)" panel — flat desktop/tool-calls parity. Collapsed
/// by default; tap to reveal one row per file; tap a row for the full diff.
struct WorkChangedFilesPanelView: View {
  let group: WorkChangedFilesGroupModel
  let isExpanded: Bool
  let onToggle: () -> Void
  /// Per-file expansion comes from the session's central set (see
  /// `WorkCardExpansionState`), not from view state that dies on recycle.
  var expandedFileIds: Set<String> = []
  var onToggleFile: (String) -> Void = { _ in }
  let onUndo: (() -> Void)?
  /// See `WorkToolCallsPanelView.showsHeader`.
  var showsHeader = true

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      if showsHeader { header }
      if isExpanded {
        VStack(alignment: .leading, spacing: 0) {
          ForEach(group.files) { file in
            fileRow(file)
          }
        }
        .padding(.leading, showsHeader ? 16 : 0)
        .padding(.top, showsHeader ? 6 : 0)
      }
    }
    .accessibilityElement(children: .contain)
    .accessibilityLabel("Files changed cluster, \(group.count) files, \(isExpanded ? "expanded" : "collapsed")")
  }

  private var header: some View {
    HStack(alignment: .center, spacing: 6) {
      Button(action: onToggle) {
        HStack(alignment: .center, spacing: 6) {
          Image(systemName: "doc.on.doc")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(ADEColor.textMuted)
            .frame(width: 16)
          Text("Files changed")
            .font(.caption.weight(.medium))
            .foregroundStyle(ADEColor.textMuted)
          Text("\(group.count)")
            .font(.caption.weight(.medium).monospacedDigit())
            .foregroundStyle(ADEColor.textMuted)
          Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
            .font(.system(size: 10, weight: .semibold))
            .foregroundStyle(ADEColor.textMuted)
        }
        .padding(.vertical, 2)
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .center)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .workCollapsedCardPeek(enabled: !isExpanded, onExpand: onToggle) {
        collapsedPeekBody
      }
      if isExpanded, let onUndo {
        Button(action: onUndo) {
          HStack(spacing: 4) {
            Image(systemName: "arrow.uturn.backward")
              .font(.system(size: 10, weight: .semibold))
            Text("Undo")
              .font(.caption.weight(.semibold))
          }
          .foregroundStyle(ADEColor.textSecondary)
          .frame(minWidth: 44, minHeight: 44)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
      }
    }
  }

  /// Long-press peek for the collapsed cluster: the file list it would reveal,
  /// without moving the transcript.
  private var collapsedPeekBody: some View {
    VStack(alignment: .leading, spacing: 6) {
      ForEach(group.files) { file in
        HStack(spacing: 8) {
          Text(fileExtBadge(file.path))
            .font(.system(size: 9, weight: .heavy, design: .monospaced))
            .foregroundStyle(ADEColor.textMuted)
          Text(file.path)
            .font(.caption.monospaced())
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(1)
            .truncationMode(.middle)
          Spacer(minLength: 4)
        }
      }
    }
  }

  @ViewBuilder
  private func fileRow(_ file: WorkChangedFileEntry) -> some View {
    let expanded = expandedFileIds.contains(file.id)
    Button {
      onToggleFile(file.id)
    } label: {
      HStack(spacing: 8) {
        WorkFileExtensionTag(text: fileExtBadge(file.path))
        Text(file.path)
          .font(.caption.monospaced())
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
          .truncationMode(.middle)
        Spacer(minLength: 0)
        if let kindLabel = fileKindLabel(file.kind) {
          let deleted = ["delete", "remove"].contains(file.kind.lowercased())
          Text(kindLabel)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(deleted ? ADEColor.dangerText : ADEColor.textSecondary)
        }
        if file.additions > 0 {
          Text("+\(file.additions)")
            .font(.caption.monospacedDigit())
            .foregroundStyle(ADEColor.successText)
        }
        if file.deletions > 0 {
          Text("−\(file.deletions)")
            .font(.caption.monospacedDigit())
            .foregroundStyle(ADEColor.dangerText)
        }
        Image(systemName: expanded ? "chevron.up" : "chevron.down")
          .font(.caption2.weight(.semibold))
          .foregroundStyle(ADEColor.textMuted)
      }
      .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
      .contentShape(Rectangle())
    }
    .buttonStyle(ADEPressableCardStyle())
    if expanded {
      if file.diff.isEmpty {
        Text("No diff payload available.")
          .font(.caption.monospaced())
          .foregroundStyle(ADEColor.textMuted)
      } else {
        WorkInlineDiffPreview(path: file.path, diff: file.diff)
          .padding(.bottom, 8)
      }
    }
  }

  private func fileExtBadge(_ path: String) -> String {
    let basename = (path as NSString).lastPathComponent
    if let dot = basename.lastIndex(of: ".") {
      let ext = String(basename[basename.index(after: dot)...]).uppercased()
      if !ext.isEmpty && ext.count <= 4 { return ext }
    }
    return "FILE"
  }

  /// Past-tense kind label for non-modify changes — "Created" / "Deleted".
  /// Returns nil for plain edits so modify rows stay clean.
  private func fileKindLabel(_ kind: String) -> String? {
    switch kind.lowercased() {
    case "create", "add": return "Created"
    case "delete", "remove": return "Deleted"
    case "rename": return "Renamed"
    default: return nil
    }
  }
}

private struct WorkFileExtensionTag: View {
  let text: String

  var body: some View {
    Text(text)
      .font(.caption2.monospaced().weight(.semibold))
      .foregroundStyle(ADEColor.textSecondary)
      .lineLimit(1)
      .padding(.horizontal, 6)
      .padding(.vertical, 3)
      .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
  }
}

/// A collapsed row only needs the start of the first nonempty line. Don't
/// split a whole log or hand a single huge JSON line to the text layout engine.
func workToolResultPreview(_ text: String?, limit: Int? = nil) -> String? {
  guard let text, let start = text.firstIndex(where: { !$0.isWhitespace }) else { return nil }
  let excerpt = limit.map { text[start...].prefix($0) } ?? text[start...]
  let line = excerpt.prefix { !$0.isNewline }
  return line.trimmingCharacters(in: .whitespacesAndNewlines)
}

/// File paths and PR numbers mentioned by a tool call. Extracted from the
/// concatenation of its arguments and result, so it is only ever asked for by an
/// expanded card.
func workToolCardNavigationTargets(_ card: WorkToolCardModel) -> WorkNavigationTargets {
  extractWorkNavigationTargets(
    from: [card.argsText, card.resultText].compactMap { $0 }.joined(separator: "\n")
  )
}

/// Returns the text to render in the result block, plus whether it was
/// actually truncated. `expanded == true` always returns the full text.
func workToolResultTruncate(_ text: String, expanded: Bool) -> (text: String, didTruncate: Bool) {
  // Stop as soon as the character limit is reached, including for multibyte text.
  guard !expanded, text.utf8.count > workToolResultTruncateLimit,
        let end = text.index(text.startIndex, offsetBy: workToolResultTruncateLimit, limitedBy: text.endIndex),
        end < text.endIndex else {
    return (text, didTruncate: false)
  }
  return (String(text[..<end]) + "…", didTruncate: true)
}

/// What the result box shows versus what Copy and the viewer hand over.
///
/// These are deliberately two different strings: the box displays a bounded
/// slice so a 200KB result cannot stall the transcript, but a clipboard that
/// silently held a 500-character preview of the output was a data-loss bug
/// wearing a Copy button.
func workToolResultBlockText(
  _ resultText: String,
  expanded: Bool
) -> (displayed: String, copy: String, didTruncate: Bool) {
  let truncated = workToolResultTruncate(resultText, expanded: expanded)
  return (displayed: truncated.text, copy: resultText, didTruncate: truncated.didTruncate)
}

/// Short "N chars" label used in the "Show all" affordance. Uses the raw
/// character count — this is display copy, not a byte-precise measurement.
/// Size label for a result this device has not downloaded, so it is measured
/// in the host's bytes rather than in characters this device does not have.
func workToolResultRemoteByteLabel(_ bytes: Int) -> String {
  if bytes < 1_024 { return "\(bytes) bytes" }
  if bytes < 1_024 * 1_024 { return String(format: "%.1f KB", Double(bytes) / 1_024.0) }
  return String(format: "%.1f MB", Double(bytes) / (1_024.0 * 1_024.0))
}

func workToolResultByteLabel(_ text: String) -> String {
  let count = text.count
  if count < 1000 { return "\(count) chars" }
  let rounded = Double(count) / 1000.0
  return String(format: "%.1fk chars", rounded)
}

struct WorkStructuredOutputBlock: View {
  let title: String
  let text: String
  /// Authoritative text for Copy and the viewer. Defaults to what is displayed;
  /// call sites that show a truncated slice pass the whole thing, so the
  /// clipboard is never a preview of the output.
  var copyText: String? = nil

  private var fullText: String { copyText ?? text }

  private var isClipped: Bool {
    fullText.utf8.count > text.utf8.count
      || workOutputBoxOverflows(
        text,
        lineCapacity: workStructuredOutputBoxLineCapacity,
        columnCapacity: workStructuredOutputBoxColumnCapacity
      )
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      let clipped = isClipped
      WorkOutputBlockHeader(title: title, copyText: fullText, showsOpen: clipped)
      // Clipped, not scrollable. A vertical scroll view nested inside the
      // transcript's own vertical scroll view competes for every drag that
      // starts on it, and it only ever clipped: there was no way to reach past
      // its 180pt from inside the box anyway. What is cut off is reached
      // through the full-screen viewer — from the header, or by tapping here.
      Text(text)
        .frame(maxWidth: .infinity, alignment: .leading)
        .font(.system(.caption, design: .monospaced))
        .foregroundStyle(ADEColor.textPrimary)
        .textSelection(.enabled)
        .frame(maxHeight: 180, alignment: .top)
        .clipped()
        .padding(10)
        .background(ADEColor.recessedBackground, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .workOpensFullOutput(clipped, title: title, text: fullText)
    }
  }
}

struct WorkANSIOutputBlock: View {
  let title: String
  let text: String

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      WorkOutputBlockHeader(
        title: title,
        copyText: text,
        showsOpen: workOutputBoxOverflows(
          text,
          lineCapacity: workStructuredOutputBoxLineCapacity,
          columnCapacity: nil
        )
      )
      ScrollView([.horizontal, .vertical]) {
        Text(ansiAttributedString(text))
          .frame(maxWidth: .infinity, alignment: .leading)
          .font(.system(.caption, design: .monospaced))
          .textSelection(.enabled)
      }
      .frame(maxHeight: 200)
      .padding(10)
      .background(ADEColor.recessedBackground, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }
  }
}

struct WorkOutputBlockHeader: View {
  let title: String
  /// Always the whole output, never the slice the box happens to be showing.
  let copyText: String
  /// Set when the box clips its content: the header then offers the viewer
  /// beside Copy.
  var showsOpen = false
  var viewerKind: WorkOutputViewerRequest.Kind = .text
  var viewerSubtitle: String? = nil
  @State var copied = false

  var body: some View {
    HStack(spacing: 6) {
      Text(title)
        .font(.caption.monospaced().weight(.semibold))
        .foregroundStyle(ADEColor.textSecondary)
        .lineLimit(2)
        .truncationMode(.middle)
      Spacer(minLength: 0)
      if showsOpen {
        WorkOpenFullOutputButton(
          title: title,
          subtitle: viewerSubtitle,
          text: copyText,
          kind: viewerKind
        )
      }
      Button {
        UIPasteboard.general.string = copyText
        copied = true
        Task { @MainActor in
          try? await Task.sleep(nanoseconds: 1_400_000_000)
          copied = false
        }
      } label: {
        HStack(spacing: 4) {
          Image(systemName: copied ? "checkmark" : "doc.on.doc")
          Text(copied ? "Copied" : "Copy")
        }
        .font(.caption.weight(.semibold))
        .foregroundStyle(copied ? ADEColor.successText : ADEColor.accentText)
        .frame(minWidth: 44, minHeight: 44)
        .contentShape(Rectangle())
      }
      .buttonStyle(ADEPressableCardStyle())
      .accessibilityLabel(copied ? "Copied to clipboard" : "Copy \(title.lowercased())")
    }
  }
}

/// Copy control for the diff boxes, which carry no header row of their own.
struct WorkDiffCopyButton: View {
  let diff: String
  let label: String
  @State private var copied = false

  var body: some View {
    Button {
      UIPasteboard.general.string = diff
      copied = true
      Task { @MainActor in
        try? await Task.sleep(nanoseconds: 1_400_000_000)
        copied = false
      }
    } label: {
      HStack(spacing: 4) {
        Image(systemName: copied ? "checkmark" : "doc.on.doc")
        Text(copied ? "Copied" : "Copy")
      }
      .font(.caption.weight(.semibold))
      .foregroundStyle(copied ? ADEColor.successText : ADEColor.accentText)
      .frame(minWidth: 44, minHeight: 44)
      .contentShape(Rectangle())
    }
    .buttonStyle(ADEPressableCardStyle())
    .accessibilityLabel(copied ? "Copied to clipboard" : "Copy diff for \(label)")
  }
}

struct WorkCommandCardView: View, Equatable {
  /// Row-level gate: the card only redraws when its model or its expansion
  /// changes. Expansion lives in the session's central set, not in `@State`, so
  /// it has to be part of the compare.
  nonisolated static func == (lhs: WorkCommandCardView, rhs: WorkCommandCardView) -> Bool {
    lhs.card == rhs.card && lhs.isExpanded == rhs.isExpanded
  }

  let card: WorkCommandCardModel
  let isExpanded: Bool
  let onToggle: () -> Void

  var body: some View {
    let command = workRedactCommandLine(card.command)
    let tint = card.status.transcriptTint
    VStack(alignment: .leading, spacing: 6) {
      Button(action: onToggle) {
        VStack(alignment: .leading, spacing: 8) {
          HStack(spacing: 8) {
            Label("Command", systemImage: "terminal")
              .font(.footnote.monospaced().weight(.semibold))
              .foregroundStyle(ADEColor.textPrimary)
            Spacer(minLength: 0)
            Text(relativeTimestamp(card.timestamp))
              .font(.caption2.monospacedDigit())
              .foregroundStyle(ADEColor.textMuted)
            Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
              .font(.caption.weight(.semibold))
              .foregroundStyle(ADEColor.textSecondary)
          }
          Text(command)
            .font(.footnote.monospaced())
            .foregroundStyle(ADEColor.textPrimary)
            .textSelection(.enabled)
            .multilineTextAlignment(.leading)
          if !isExpanded, let preview = workToolResultPreview(card.output, limit: 256) {
            Text(preview)
              .font(.caption.monospaced())
              .foregroundStyle(ADEColor.textSecondary)
              .lineLimit(1)
          }
          if !card.cwd.isEmpty {
            Label(card.cwd, systemImage: "folder")
              .font(.caption.monospaced())
              .foregroundStyle(ADEColor.textSecondary)
              .lineLimit(1)
              .truncationMode(.middle)
          }
          WorkPillWrapLayout(spacing: 6, lineSpacing: 4, wrapsBeforeCutting: true) {
            WorkTag(text: card.status.transcriptLabel, icon: icon(for: card.status), tint: tint)
            if let exitCode = card.exitCode {
              WorkTag(text: "Exit \(exitCode)", icon: exitCode == 0 ? "checkmark.circle" : "xmark.circle", tint: exitCode == 0 ? ADEColor.successText : ADEColor.dangerText)
            }
            if let durationMs = card.durationMs {
              WorkTag(text: formattedDuration(milliseconds: durationMs), icon: "clock", tint: ADEColor.textSecondary)
            }
          }
        }
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .contentShape(Rectangle())
      }
      .buttonStyle(ADEPressableCardStyle())

      if isExpanded && !card.output.isEmpty {
        WorkANSIOutputBlock(title: "Output", text: card.output)
      }
    }
    .padding(12)
    .workTranscriptSurface(stripe: card.status == .completed ? nil : tint)
    .accessibilityElement(children: .combine)
    .accessibilityLabel("Command, \(card.status.rawValue). Tap to \(isExpanded ? "collapse" : "expand") output.")
    .workCollapsedCardPeek(enabled: !isExpanded && !card.output.isEmpty, onExpand: onToggle) {
      WorkANSIOutputBlock(title: command, text: card.output)
    }
  }
}

struct WorkDiffOutputBlock: View {
  let title: String
  let diff: String

  var body: some View {
    let clipped = workOutputBoxOverflows(diff, lineCapacity: workDiffOutputBoxLineCapacity, columnCapacity: nil)
    VStack(alignment: .leading, spacing: 0) {
      WorkOutputBlockHeader(title: title, copyText: diff, showsOpen: clipped, viewerKind: .diff)
      WorkDiffLines(diff: diff, capacity: workDiffOutputBoxLineCapacity, height: 220, linePadding: 2)
        .workOpensFullOutput(clipped, title: title, text: diff, kind: .diff)
    }
  }
}

struct WorkInlineDiffPreview: View {
  var path: String? = nil
  let diff: String
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  private var viewerTitle: String {
    guard let path, !path.isEmpty else { return "Diff" }
    return (path as NSString).lastPathComponent
  }

  var body: some View {
    let title = viewerTitle
    let clipped = dynamicTypeSize.isAccessibilitySize
      || workOutputBoxOverflows(diff, lineCapacity: workInlineDiffPreviewLineCapacity, columnCapacity: nil)
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 8) {
        Text("Diff")
          .font(.caption.monospaced().weight(.semibold))
          .foregroundStyle(ADEColor.textSecondary)
        Spacer(minLength: 0)
        if clipped {
          WorkOpenFullOutputButton(title: title, subtitle: path, text: diff, kind: .diff)
        }
        WorkDiffCopyButton(diff: diff, label: title)
      }
      WorkDiffLines(diff: diff, capacity: workInlineDiffPreviewLineCapacity, height: 320, linePadding: 0)
        .workOpensFullOutput(clipped, title: title, subtitle: path, text: diff, kind: .diff)
    }
  }
}

private struct WorkDiffLines: View {
  let diff: String
  let capacity: Int
  let height: CGFloat
  let linePadding: CGFloat
  @Environment(\.workOutputViewer) private var viewer
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  var body: some View {
    // The last slice holds the unseen suffix without copying it. A standalone
    // activity sheet without a viewer — or accessibility text sizes where even
    // short diffs exceed `height` — still needs vertical scrolling.
    let allowsVerticalScroll = viewer == nil || dynamicTypeSize.isAccessibilitySize
    let limit = viewer == nil ? Int.max : capacity
    let lines = diff.split(maxSplits: limit, omittingEmptySubsequences: false) {
      $0 == "\n" || $0 == "\r\n"
    }.prefix(limit)
    ScrollView(allowsVerticalScroll ? [.horizontal, .vertical] : .horizontal) {
      LazyVStack(alignment: .leading, spacing: 1) {
        ForEach(lines.indices, id: \.self) { index in
          let line = String(lines[index])
          Text(line.isEmpty ? " " : line)
            .font(.caption.monospaced())
            .foregroundStyle(line.hasPrefix("@@") ? ADEColor.syntaxKeyword : diffLineColor(for: line))
            .padding(.horizontal, 8)
            .padding(.vertical, linePadding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(diffLineBackground(for: line))
        }
      }
    }
    .frame(maxWidth: .infinity, maxHeight: height, alignment: .topLeading)
    .clipped()
    .padding(.vertical, 8)
    .background(ADEColor.recessedBackground, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
  }
}

struct WorkFileChangeCardView: View, Equatable {
  nonisolated static func == (lhs: WorkFileChangeCardView, rhs: WorkFileChangeCardView) -> Bool {
    lhs.card == rhs.card && lhs.isExpanded == rhs.isExpanded
  }

  let card: WorkFileChangeCardModel
  let isExpanded: Bool
  let onToggle: () -> Void
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    // One pass for both labels and VoiceOver. A shortened diff has no
    // trustworthy counts, even for a deletion that would otherwise show -0.
    let hasDiff = card.diff.contains { !$0.isWhitespace }
    let showsChangeCounts = !workDiffWasShortened(card.diff)
    let diffStats = showsChangeCounts ? aggregateDiffStats(card.diff) : (additions: 0, deletions: 0)
    let changeCountDescription = showsChangeCounts
      ? "\(diffStats.additions) additions, \(diffStats.deletions) deletions"
      : "Change counts unavailable, diff was shortened"
    VStack(alignment: .leading, spacing: 0) {
      Button {
        guard hasDiff else { return }
        withAnimation(reduceMotion ? nil : .snappy) {
          onToggle()
        }
      } label: {
        HStack(spacing: 8) {
          Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
            .font(.caption2.weight(.bold))
            .foregroundStyle(ADEColor.textMuted)
            .frame(width: 10)

          if card.status != .completed {
            WorkToolStatusGlyph(status: card.status)
          }
          WorkFileExtensionTag(text: fileExtensionBadge)

          Text(card.path)
            .font(.caption.monospaced())
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
            .truncationMode(.middle)
            .textSelection(.enabled)

          Spacer(minLength: 6)

          if showsChangeCounts, diffStats.additions > 0 {
            Text("+\(diffStats.additions)")
              .font(.caption.monospaced())
              .foregroundStyle(ADEColor.successText)
          }
          if showsChangeCounts, diffStats.deletions > 0 || card.kind.lowercased() == "delete" {
            Text("-\(diffStats.deletions)")
              .font(.caption.monospaced())
              .foregroundStyle(ADEColor.dangerText)
          }
        }
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .contentShape(Rectangle())
      }
      .buttonStyle(ADEPressableCardStyle())
      .disabled(!hasDiff)

      if isExpanded {
        if hasDiff {
          WorkInlineDiffPreview(path: card.path, diff: card.diff)
        } else {
          Text("No diff payload available.")
            .font(.caption.monospaced())
            .foregroundStyle(ADEColor.textMuted)
            .padding(.leading, 18)
        }
      }
    }
    .padding(.horizontal, 12)
    .padding(.bottom, isExpanded ? 12 : 0)
    .workTranscriptSurface(stripe: card.status == .completed ? nil : card.status.transcriptTint)
    .accessibilityElement(children: .combine)
    .accessibilityLabel("File change, \(card.path), \(changeCountDescription). \(hasDiff ? "Tap to \(isExpanded ? "collapse" : "expand") diff." : "No diff payload available.")")
    .workCollapsedCardPeek(enabled: !isExpanded && hasDiff, onExpand: onToggle) {
      WorkInlineDiffPreview(path: card.path, diff: card.diff)
    }
  }

  private var fileExtensionBadge: String {
    let basename = (card.path as NSString).lastPathComponent
    let ext = (basename as NSString).pathExtension.uppercased()
    return ext.isEmpty || ext.count > 4 ? "FILE" : ext
  }
}

/// A refusal can outlive the account's allowance or consent. Show only choices still offered here.
private struct WorkFreeModelRecoveryChoices: View {
  let reset: String
  let version: String?
  let onSelect: (String) -> Void
  @ObservedObject private var account = AccountCloudStore.shared

  private var choices: [WorkAdeFreeModel] {
    guard let free = account.account?.freeModels, free.granted, workDaexFreeModelsRunNow(free) else { return [] }
    return workAdeFreeModels.filter {
      free.lists($0.id) && workDaexFreeModelSkipsBar($0.id, free: free) && workComputerRunsAdeFreeModel($0.id, version: version)
    }
  }

  private func instruction(for models: [WorkAdeFreeModel]) -> String {
    guard !models.isEmpty else { return reset }
    let makers = Set(models.map(\.maker))
    let names: String
    if makers == [.deepseek, .zai] { names = "DeepSeek or GLM" }
    else if makers == [.deepseek] { names = "DeepSeek" }
    else if makers == [.zai] { names = "GLM" }
    else { names = "an unlimited model" }
    return "\(reset) Keep coding right now with \(names):"
  }

  var body: some View {
    let models = choices
    VStack(alignment: .leading, spacing: 8) {
      Text(instruction(for: models))
        .font(.footnote)
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.top, 3)
      if !models.isEmpty {
        let shape = RoundedRectangle(cornerRadius: 11, style: .continuous)
        VStack(alignment: .leading, spacing: 0) {
          ForEach(Array(models.enumerated()), id: \.element.id) { index, model in
            if index > 0 {
              Rectangle()
                .fill(ADEKit.rule)
                .frame(height: 0.75)
                .padding(.leading, 46)
                .accessibilityHidden(true)
            }
            Button {
              ADEHaptics.light()
              onSelect(model.id)
            } label: {
              let logo = model.maker.logoKey
              HStack(spacing: 10) {
                WorkProviderBareLogo(
                  provider: logo,
                  fallbackSymbol: providerIcon(logo),
                  tint: providerTint(logo),
                  size: 16
                )
                .frame(width: 28, height: 28)
                .background(ADEKit.surface, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(ADEKit.edge, lineWidth: 0.5))
                Text(model.displayName)
                  .font(.subheadline.weight(.medium))
                  .foregroundStyle(ADEColor.textPrimary)
                  .lineLimit(1)
                  .minimumScaleFactor(0.9)
                Spacer(minLength: 4)
                WorkFreeModelUsage(cost: model.cost, unlimited: true)
                Image(systemName: "chevron.right")
                  .font(.system(size: 10.5, weight: .semibold))
                  .foregroundStyle(ADEColor.textMuted)
                  .accessibilityHidden(true)
              }
              .padding(.horizontal, 10)
              .padding(.vertical, 8)
              .frame(minHeight: 44)
              .contentShape(Rectangle())
            }
            .buttonStyle(ADEKitRowButtonStyle())
          }
        }
        .background(ADEColor.pageBackground.opacity(0.72), in: shape)
        .clipShape(shape)
        .overlay(shape.strokeBorder(ADEKit.edge, lineWidth: 0.75))
      }
    }
    .task {
      // Refresh cached Free Models eligibility when the daily-limit recovery card appears.
      SyncMenuSafePublisher.shared.service.refreshCloudServerIfStale(force: true)
    }
  }
}

/// A failed turn in the thread (desktop `TurnFailureCard`). A plain failure is
/// one quiet line, no box: the amber glyph and the title make it hard to miss,
/// Retry and Details are text buttons, and what went wrong waits behind
/// Details. One the person has to act on first is a neutral card: whose failure
/// it is as a mark, a short title, one sentence, and the way out as the filled
/// button. Amber is only the dot on the mark.
struct WorkTurnErrorBlockView: View, Equatable {
  nonisolated static func == (lhs: WorkTurnErrorBlockView, rhs: WorkTurnErrorBlockView) -> Bool {
    lhs.card == rhs.card
      && lhs.provider == rhs.provider
      && lhs.fallbackModelLabel == rhs.fallbackModelLabel
      && lhs.detailsExpanded == rhs.detailsExpanded
      && lhs.retryDisabled == rhs.retryDisabled
      && lhs.canRetry == rhs.canRetry
      && lhs.canSwitchModel == rhs.canSwitchModel
      && lhs.freeModelVersion == rhs.freeModelVersion
      && lhs.canSelectFreeModel == rhs.canSelectFreeModel
      && lhs.canPickProvider == rhs.canPickProvider
      && lhs.canTurnAdsOn == rhs.canTurnAdsOn
      && lhs.canUseZen == rhs.canUseZen
      && lhs.canSignIn == rhs.canSignIn
  }

  let card: WorkEventCardModel
  var provider: String? = nil
  var fallbackModelLabel: String? = nil
  /// Controlled expansion state (from `WorkCardExpansionState`) so expanding
  /// `Details ▸` invalidates the transcript collection-view cell height cleanly.
  /// Nil falls back to local `@State` for standalone previews.
  var detailsExpanded: Bool? = nil
  var onToggleDetails: (() -> Void)? = nil
  var retryDisabled: Bool = false
  var onRetry: (() -> Void)? = nil
  var onSwitchModel: (() -> Void)? = nil
  var onPickProvider: ((String) -> Void)?
  var freeModelVersion: String?
  var onSelectFreeModel: ((String) -> Void)?
  /// Ads are off for the account (`WorkAdeFreeHeldRefusal.consent`): the question, then this message again.
  var onTurnAdsOn: (() -> Void)?
  var onUseZen: (() -> Void)?
  @State private var showsCloudPlans = false
  var onSignIn: (() -> Void)? = nil
  var onConnectGitHub: (() -> Void)? = nil

  let canRetry: Bool
  let canSwitchModel: Bool
  let canSelectFreeModel: Bool
  let canPickProvider: Bool
  let canTurnAdsOn: Bool
  let canUseZen: Bool
  let canSignIn: Bool

  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  @State private var localDetailsExpanded = false

  init(
    card: WorkEventCardModel,
    provider: String? = nil,
    fallbackModelLabel: String? = nil,
    detailsExpanded: Bool? = nil,
    onToggleDetails: (() -> Void)? = nil,
    retryDisabled: Bool = false,
    onRetry: (() -> Void)? = nil,
    onSwitchModel: (() -> Void)? = nil,
    onPickProvider: ((String) -> Void)? = nil,
    freeModelVersion: String? = nil,
    onSelectFreeModel: ((String) -> Void)? = nil,
    onTurnAdsOn: (() -> Void)? = nil,
    onUseZen: (() -> Void)? = nil,
    onSignIn: (() -> Void)? = nil,
    onConnectGitHub: (() -> Void)? = nil
  ) {
    self.card = card
    self.provider = provider
    self.fallbackModelLabel = fallbackModelLabel
    self.detailsExpanded = detailsExpanded
    self.onToggleDetails = onToggleDetails
    self.retryDisabled = retryDisabled
    self.onRetry = onRetry
    self.onSwitchModel = onSwitchModel
    self.onPickProvider = onPickProvider
    self.freeModelVersion = freeModelVersion
    self.onSelectFreeModel = onSelectFreeModel
    self.onTurnAdsOn = onTurnAdsOn
    self.onUseZen = onUseZen
    self.onSignIn = onSignIn
    self.onConnectGitHub = onConnectGitHub
    self.canRetry = onRetry != nil
    self.canSwitchModel = onSwitchModel != nil
    self.canSelectFreeModel = onSelectFreeModel != nil
    self.canPickProvider = onPickProvider != nil
    self.canTurnAdsOn = onTurnAdsOn != nil
    self.canUseZen = onUseZen != nil
    self.canSignIn = onSignIn != nil
  }

  private var isDetailsOpen: Bool {
    detailsExpanded ?? localDetailsExpanded
  }

  private var resolvedCategory: String {
    card.errorCategory ?? card.metadata.first?.replacingOccurrences(of: " ", with: "_") ?? "unknown"
  }

  private var friendlyContent: WorkFriendlyTurnErrorContent {
    workFriendlyTurnErrorContent(
      body: card.body ?? workUnfinishedTurnFallbackBody,
      technicalDetail: card.technicalDetail,
      category: resolvedCategory
    )
  }

  private var authAction: WorkTurnErrorAuthAction? {
    if resolvedCategory == "model_unavailable" { return nil }
    if card.offersGitHubConnect { return canSignIn ? .signIn : .connectGitHub }
    return workTurnErrorAuthAction(
      title: card.title,
      body: card.body ?? "",
      technicalDetail: card.technicalDetail,
      category: resolvedCategory
    )
  }

  /// Refused for ads that have been turned on since, or in a chat now on another model.
  private var adsWereOff: Bool { card.freeModelRefusal == .consent && !canTurnAdsOn }

  private var displayTitle: String {
    if adsWereOff { return "Ads were off" }
    return workTurnErrorDisplayTitle(
      card.title,
      // GitHub isn't broken there, only not connected: the card's own title stands.
      authAction: card.offersGitHubConnect ? nil : authAction,
      body: card.body,
      technicalDetail: card.technicalDetail
    )
  }

  private var headerMeta: String? {
    workTurnErrorHeaderMeta(
      modelLabel: card.turnModelLabel ?? fallbackModelLabel,
      durationLabel: card.turnDurationLabel
    )
  }

  private func specificHostNextAction(summary: String) -> String? {
    guard let raw = card.nextAction?.trimmingCharacters(in: .whitespacesAndNewlines),
          !raw.isEmpty
    else { return nil }
    let lower = raw.lowercased()
    if lower == "retry, or switch model." || lower == "retry or switch model." {
      return nil
    }
    if lower == summary.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
      return nil
    }
    return raw
  }

  /// The next step, for a failure the person has to do something about first.
  /// Every other failure keeps its words behind Details.
  private var instruction: String? {
    guard authAction != nil || card.offersModelSwitch || resolvedCategory == "auth" else { return nil }
    if adsWereOff { return "\(Brand.name) Free Models need ads, so this message got no answer." }
    let summary = friendlyContent.summary
    return [summary, specificHostNextAction(summary: summary)].compactMap { $0 }.joined(separator: " ")
  }

  private var details: String {
    let content = friendlyContent
    var parts: [String] = []
    let words: [String?] = instruction == nil ? [content.summary, specificHostNextAction(summary: content.summary)] : []
    for case let part? in words + [content.technicalDetails] where !part.isEmpty && !parts.contains(part) {
      parts.append(part)
    }
    return parts.joined(separator: "\n\n")
  }

  /// Matches desktop `ModelUnavailableCard` when a provider rejects the chosen model.
  private var isModelUnavailableCard: Bool {
    resolvedCategory == "model_unavailable" && card.freeModelRefusal == nil && (canSwitchModel || card.offersModelSwitch)
  }

  /// The failure has its own way out here (connect, sign in, another model): it gets the card.
  private var isCard: Bool {
    instruction != nil && (authAction != nil || card.offersModelSwitch)
  }

  var body: some View {
    Group {
      if isModelUnavailableCard {
        modelUnavailableCard
      } else if isCard {
        actionCard
      } else {
        line
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .accessibilityElement(children: .contain)
    .accessibilityLabel(displayTitle)
    .accessibilityIdentifier("Work.TurnError.Block")
    .task(id: offersAdsOn || card.freeModelRefusal != .consent) {
      // Refused, though this app's copy of the account may still say yes: read it again.
      guard card.freeModelRefusal == .consent, !offersAdsOn else { return }
      SyncMenuSafePublisher.shared.service.refreshCloudServerIfStale(force: true)
    }
  }

  /// Branded model-recovery card matching desktop `ModelUnavailableCard`:
  /// provider banner with logo + name + Details toggle, calm recovery body,
  /// leading Retry and trailing prominent Choose model CTA.
  private var modelUnavailableCard: some View {
    let providerKey = (provider ?? card.turnProvider)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let hasProvider = providerKey.map { !$0.isEmpty } ?? false
    let brandId = hasProvider ? providerKey! : "unknown"
    let brand = SettingsProviderBrand.of(brandId)
    let heading = hasProvider ? workProviderSignInLabel(brandId) : "Model access"
    let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)

    return VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 10) {
        if hasProvider {
          ADEBrandTile(brand: .provider(brandId), size: 28)
        } else {
          ADESettingsIconTile(symbol: "cpu", tint: .slate, size: 28)
        }
        Text(heading)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(brand.ink)
          .lineLimit(1)
          .truncationMode(.tail)
        Spacer(minLength: 8)
        if !details.isEmpty {
          Button {
            ADEHaptics.light()
            toggleDetails()
          } label: {
            HStack(spacing: 4) {
              Text("Details")
                .font(.caption.weight(.semibold))
              Image(systemName: isDetailsOpen ? "chevron.up" : "chevron.down")
                .font(.system(size: 10, weight: .bold))
            }
            .foregroundStyle(brand.ink.opacity(0.92))
            .padding(.horizontal, 8)
            .frame(minHeight: 32)
            .contentShape(Rectangle().inset(by: -6))
          }
          .buttonStyle(.plain)
          .accessibilityIdentifier("Work.TurnError.DetailsToggle")
          .accessibilityLabel(isDetailsOpen ? "Hide details" : "Show details")
        }
      }
      .padding(.horizontal, 14)
      .padding(.vertical, 11)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background { SettingsProviderBannerBackground(brand: brand) }

      VStack(alignment: .leading, spacing: 10) {
        VStack(alignment: .leading, spacing: 4) {
          HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(displayTitle)
              .font(.subheadline.weight(.semibold))
              .foregroundStyle(ADEColor.textPrimary)
              .fixedSize(horizontal: false, vertical: true)
            failureCount
          }
          if let instruction, !instruction.isEmpty {
            Text(instruction)
              .font(.footnote)
              .foregroundStyle(ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
          }
        }

        if isDetailsOpen, !details.isEmpty {
          VStack(alignment: .leading, spacing: 6) {
            metaLine
            detailsText
          }
        }

        modelUnavailableFooter(brand: brand)
          .padding(.top, 2)
      }
      .padding(.horizontal, 14)
      .padding(.vertical, 12)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(ADEKit.surface)
    }
    .clipShape(shape)
    .overlay(ADEKitRim(shape: shape))
    .accessibilityIdentifier("Work.TurnError.ModelUnavailableCard")
  }

  @ViewBuilder
  private func modelUnavailableFooter(brand: SettingsProviderBrand) -> some View {
    let layout = dynamicTypeSize.isAccessibilitySize
      ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
      : AnyLayout(HStackLayout(spacing: 10))
    layout {
      if let onRetry {
        Button {
          ADEHaptics.light()
          onRetry()
        } label: {
          HStack(spacing: 5) {
            Image(systemName: "arrow.clockwise")
              .font(.system(size: 12, weight: .semibold))
            Text("Retry")
              .font(.footnote.weight(.medium))
          }
          .foregroundStyle(ADEColor.textSecondary)
          .frame(minHeight: 36)
          .contentShape(Rectangle().inset(by: -4))
        }
        .buttonStyle(.plain)
        .disabled(retryDisabled)
        .opacity(retryDisabled ? 0.45 : 1)
        .accessibilityIdentifier("Work.TurnError.Retry")
      }
      if !dynamicTypeSize.isAccessibilitySize {
        Spacer(minLength: 8)
      }
      if let onSwitchModel {
        let primaryFill: Color = brand.neutral
          ? ADEColor.textPrimary
          : (brand.lightBanner ? settingsProviderHexColor(brand.side) : brand.accent)
        let primaryInk: Color = brand.neutral ? ADEColor.pageBackground : .white
        Button {
          ADEHaptics.light()
          onSwitchModel()
        } label: {
          HStack(spacing: 6) {
            Image(systemName: "arrow.left.arrow.right")
              .font(.system(size: 12, weight: .bold))
            Text("Choose model")
              .font(.system(size: 13.5, weight: .semibold))
          }
          .foregroundStyle(primaryInk)
          .padding(.horizontal, 14)
          .frame(minHeight: 36)
          .background(primaryFill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(retryDisabled)
        .opacity(retryDisabled ? 0.45 : 1)
        .accessibilityIdentifier("Work.TurnError.SwitchModel")
      }
    }
  }

  private func toggleDetails() {
    if let onToggleDetails {
      onToggleDetails()
    } else {
      withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.2)) {
        localDetailsExpanded.toggle()
      }
    }
  }

  private var actionCard: some View {
    let usesWideBody = card.freeModelRefusal == .modelDayOver
    return VStack(alignment: .leading, spacing: 0) {
      HStack(alignment: .top, spacing: 12) {
        if !dynamicTypeSize.isAccessibilitySize { markWell }
        VStack(alignment: .leading, spacing: 0) {
          HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(displayTitle)
              .font(.subheadline.weight(.semibold))
              .foregroundStyle(ADEColor.textPrimary)
              .fixedSize(horizontal: false, vertical: true)
            failureCount
          }
          if !usesWideBody {
            if let instruction {
              WorkTurnErrorInstructionText(
                fallback: instruction,
                isFreeModelsLocked: card.freeModelRefusal == .locked,
                isGitHubRefusal: card.freeModelRefusal == .connectGitHub || card.freeModelRefusal == .networkLimit
              )
              .padding(.top, 3)
            }
            cardButtons
              .padding(.top, 11)
            if authAction == .connectGitHub {
              WorkTurnErrorGitHubFeedbackRow()
                .padding(.top, 8)
            }
            if isDetailsOpen, !details.isEmpty {
              VStack(alignment: .leading, spacing: 6) {
                metaLine
                detailsText
              }
              .padding(.top, 10)
            }
          } else if let instruction, !(canSwitchModel && onSelectFreeModel != nil) {
            Text(instruction)
              .font(.footnote)
              .foregroundStyle(ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
              .padding(.top, 3)
          }
        }
      }
      if usesWideBody {
        if let instruction, canSwitchModel, let onSelectFreeModel {
          WorkFreeModelRecoveryChoices(reset: instruction, version: freeModelVersion, onSelect: onSelectFreeModel)
            .padding(.top, 6)
        }
        if let onPickProvider {
          providerChoices(onPickProvider)
        }
        cardButtons
          .padding(.top, 12)
        if isDetailsOpen, !details.isEmpty {
          VStack(alignment: .leading, spacing: 6) {
            metaLine
            detailsText
          }
          .padding(.top, 10)
        }
      }
    }
    .adeKitCard()
  }

  /// Whose failure it is: GitHub, the free model's maker, or DAEX Free Models.
  private var markWell: some View {
    ADEKitMarkWell(dot: .warn) {
      if authAction == .connectGitHub {
        ADEProviderMark(assetName: "ProviderGitHub", size: 19)
      } else if resolvedCategory == "model_unavailable" {
        Image(systemName: "arrow.triangle.2.circlepath").foregroundStyle(ADEColor.textSecondary)
      } else if let makerKey {
        WorkProviderBareLogo(provider: makerKey, fallbackSymbol: providerIcon(makerKey), tint: ADEColor.textSecondary, size: 19)
      } else {
        Image(systemName: card.offersModelSwitch ? "gift.fill" : "person.crop.circle")
          .font(.system(size: 16, weight: .medium))
          .foregroundStyle(card.offersModelSwitch ? ADEColor.accentText : ADEColor.textSecondary)
      }
    }
  }

  /// The mark the held model wears in the picker (gift icon when all DAEX Free Models are paused/locked).
  private var makerKey: String? {
    guard card.offersModelSwitch,
          card.freeModelRefusal != .noAdsAll,
          card.freeModelRefusal != .noCards,
          card.freeModelRefusal != .locked,
          card.freeModelRefusal != .tooLarge,
          let label = card.turnModelLabel ?? fallbackModelLabel else { return nil }
    return workAdeFreeModels.first { $0.displayName == label }?.maker.logoKey
  }

  private func providerChoices(_ pick: @escaping (String) -> Void) -> some View {
    let providers: [(name: String, key: String)] = [
      ("Claude", "claude"),
      ("Codex", "codex"),
      ("Antigravity", "antigravity"),
      ("Copilot", "copilot"),
    ]
    return VStack(alignment: .leading, spacing: 8) {
      ADEEyebrow("Use your own provider")
      WorkPillWrapLayout(spacing: 7, lineSpacing: 7, wrapsBeforeCutting: true) {
        ForEach(providers, id: \.key) { item in
          Button {
            ADEHaptics.light()
            pick(item.key)
          } label: {
            HStack(spacing: 6) {
              WorkProviderBareLogo(
                provider: item.key,
                fallbackSymbol: providerIcon(item.key),
                tint: providerTint(item.key),
                size: 14
              )
              Text(item.name)
                .font(.footnote.weight(.medium))
                .foregroundStyle(ADEColor.textPrimary)
            }
            .padding(.horizontal, 10)
            .frame(minHeight: 34)
            .adeKitPill()
          }
          .buttonStyle(.plain)
          .accessibilityIdentifier("Work.TurnError.Provider.\(item.name)")
          .accessibilityHint("Choose a \(item.name) model")
        }
        Button {
          ADEHaptics.light()
          if let url = URL(string: "ade://settings/agents.providers") { DeepLinkRouter.shared.handle(url) }
        } label: {
          HStack(spacing: 4) {
            Image(systemName: "plus")
              .font(.system(size: 11, weight: .semibold))
            Text("More")
              .font(.footnote.weight(.medium))
          }
          .foregroundStyle(ADEColor.textSecondary)
          .padding(.horizontal, 10)
          .frame(minHeight: 34)
          .adeKitPill()
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("Work.TurnError.MoreProviders")
        .accessibilityHint("Manage providers in Settings")
      }
    }
    .padding(.top, 12)
  }

  private var cardButtons: some View {
    WorkPillWrapLayout(spacing: 12, lineSpacing: 4, wrapsBeforeCutting: true) {
      switch authAction {
      case .connectGitHub:
        WorkTurnErrorConnectGitHubButton(
          customAction: onConnectGitHub,
          isFreeModelsLocked: card.freeModelRefusal == .locked
        )
      case .signIn:
        if let onSignIn {
          pill("Sign in", identifier: "Work.TurnError.SignIn", prominent: true, action: onSignIn)
        }
      case nil:
        EmptyView()
      }
      if card.freeModelRefusal == .planRequired {
        pill("View plans", identifier: "Work.TurnError.Plans", prominent: true) { showsCloudPlans = true }
          .sheet(isPresented: $showsCloudPlans) {
            CloudPaneSheet(syncService: SyncMenuSafePublisher.shared.service)
          }
      }
      if offersAdsOn {
        if let onTurnAdsOn {
          pill("Turn ads on", identifier: "Work.TurnError.TurnAdsOn", prominent: true, disabled: retryDisabled, action: onTurnAdsOn)
        }
        if let onUseZen {
          pill("Use OpenCode Zen", identifier: "Work.TurnError.UseZen", prominent: false, disabled: retryDisabled, action: onUseZen)
        }
      } else if card.offersModelSwitch, let onSwitchModel {
        pill(
          resolvedCategory == "model_unavailable" ? "Choose model" : (card.freeModelRefusal == .modelDayOver ? "Change model" : "Switch model"),
          identifier: "Work.TurnError.SwitchModel",
          prominent: authAction == nil && card.freeModelRefusal != .planRequired,
          action: onSwitchModel
        )
      }
      HStack(spacing: 16) {
        if offersAdsOn {
          if let onSwitchModel {
            link("Other models", identifier: "Work.TurnError.SwitchModel", disabled: retryDisabled, action: onSwitchModel)
          }
        } else if !hidesRetryForRefusal, let onRetry {
          link(card.freeModelRefusal == .noAdsAll ? "Try again" : "Retry", identifier: "Work.TurnError.Retry", disabled: retryDisabled, action: onRetry)
        }
        if !details.isEmpty { detailsLink }
      }
    }
  }

  /// Terminal refusals where retrying the same request cannot succeed.
  private var hidesRetryForRefusal: Bool {
    if card.freeModelRefusal == .tooLarge { return true }
    if card.freeModelRefusal == .other {
      let combined = [card.body ?? "", card.technicalDetail ?? ""].joined(separator: " ")
      return combined.range(
        of: "free_models_(too_large|country|off|unknown_model)|account_blocked|turned off for this account|suspended",
        options: [.regularExpression, .caseInsensitive]
      ) != nil
    }
    return false
  }

  /// Turn ads on replaces Retry: a retry alone would stop on the same refusal.
  private var offersAdsOn: Bool { card.freeModelRefusal == .consent && canTurnAdsOn }

  private func pill(_ title: String, identifier: String, prominent: Bool, disabled: Bool = false, action: @escaping () -> Void) -> some View {
    Button(title) {
      ADEHaptics.light()
      action()
    }
    .buttonStyle(ADEKitButtonStyle(prominent: prominent, adaptive: dynamicTypeSize.isAccessibilitySize))
    .disabled(disabled)
    .accessibilityIdentifier(identifier)
  }

  private var line: some View {
    VStack(alignment: .leading, spacing: 0) {
      headline
      VStack(alignment: .leading, spacing: 0) {
        if dynamicTypeSize.isAccessibilitySize { metaLine }
        if let instruction {
          Text(instruction)
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.top, 2)
        }
        links
        if isDetailsOpen, !details.isEmpty {
          detailsText
            .padding(.bottom, 4)
        }
      }
      .padding(.leading, 20)
    }
  }

  private var detailsText: some View {
    Text(details)
      .font(.system(.caption2, design: .monospaced))
      .foregroundStyle(ADEColor.textSecondary)
      .textSelection(.enabled)
      .fixedSize(horizontal: false, vertical: true)
      .padding(.leading, 10)
      .overlay(alignment: .leading) {
        Rectangle().fill(ADEColor.border.opacity(0.6)).frame(width: 1)
      }
      .transition(.opacity)
      .accessibilityIdentifier("Work.TurnError.TechnicalDetails")
  }

  @ViewBuilder
  private var failureCount: some View {
    if card.failureCount > 1 {
      Text("×\(card.failureCount)")
        .font(.footnote.monospacedDigit())
        .foregroundStyle(ADEColor.textMuted)
        .fixedSize()
        .accessibilityLabel("\(card.failureCount) times")
    }
  }

  private var headline: some View {
    HStack(alignment: .firstTextBaseline, spacing: 6) {
      Image(systemName: card.icon.isEmpty ? "exclamationmark.circle.fill" : card.icon)
        .font(.system(size: 12, weight: .semibold))
        .foregroundStyle(ADEColor.warning)
        .frame(width: 14)
        .accessibilityHidden(true)
      Text(displayTitle)
        .font(.footnote.weight(.medium))
        .foregroundStyle(ADEColor.textPrimary)
        .fixedSize(horizontal: false, vertical: true)
      failureCount
      Spacer(minLength: 8)
      if !dynamicTypeSize.isAccessibilitySize { metaLine }
    }
  }

  /// Model and time: beside the title, or under it at the largest type sizes.
  @ViewBuilder
  private var metaLine: some View {
    if let headerMeta {
      Text(headerMeta)
        .font(.caption2.monospacedDigit())
        .foregroundStyle(ADEColor.textMuted)
        .lineLimit(1)
        .truncationMode(.tail)
        .layoutPriority(-1)
        .accessibilityIdentifier("Work.TurnError.Meta")
    }
  }

  private var links: some View {
    WorkPillWrapLayout(spacing: 16, lineSpacing: 0, wrapsBeforeCutting: true) {
      // Only where another model is a way out, as on the desktop: a limit.
      if resolvedCategory == "rate_limit", let onSwitchModel {
        link("Switch model", identifier: "Work.TurnError.SwitchModel", action: onSwitchModel)
      }
      if let onRetry {
        link("Retry", identifier: "Work.TurnError.Retry", disabled: retryDisabled, action: onRetry)
      }
      if !details.isEmpty { detailsLink }
    }
  }

  private var detailsLink: some View {
    link(isDetailsOpen ? "Hide details" : "Details", identifier: "Work.TurnError.DetailsToggle") {
      if let onToggleDetails {
        onToggleDetails()
      } else {
        withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.2)) {
          localDetailsExpanded.toggle()
        }
      }
    }
  }

  /// A quiet text button. It takes taps a little outside its words, so it is
  /// 44 points tall.
  private func link(
    _ title: String,
    identifier: String,
    disabled: Bool = false,
    action: @escaping () -> Void
  ) -> some View {
    Button {
      ADEHaptics.light()
      action()
    } label: {
      Text(title)
        .font(.footnote.weight(.medium))
        .foregroundStyle(ADEColor.textSecondary)
        .lineLimit(dynamicTypeSize.isAccessibilitySize ? 2 : 1)
        .frame(minHeight: 36)
        .contentShape(Rectangle().inset(by: -4))
    }
    .buttonStyle(.plain)
    .disabled(disabled)
    .opacity(disabled ? 0.45 : 1)
    .accessibilityIdentifier(identifier)
  }
}

private struct WorkTurnErrorInstructionText: View {
  let fallback: String
  let isFreeModelsLocked: Bool
  let isGitHubRefusal: Bool
  @ObservedObject private var cloudStore = AccountCloudStore.shared

  private var resolvedText: String {
    if isFreeModelsLocked, let lock = cloudStore.account?.freeModels?.locked {
      return lock.reason == CloudFreeModelsLock.checking
        ? "Checking your GitHub account. \(Brand.name) Free Models unlock once that's done."
        : lock.reasonLine
    }
    if isGitHubRefusal,
       let gh = cloudStore.account?.freePlan?.github,
       let rawLogin = gh.githubLogin?.trimmingCharacters(in: .whitespacesAndNewlines),
       !rawLogin.isEmpty,
       let oldEnoughAt = gh.oldEnoughAt {
      let atLogin = "@\(rawLogin.replacingOccurrences(of: "^@", with: "", options: .regularExpression))"
      if !fallback.contains(atLogin) {
        return "\(fallback) \(atLogin) is old enough on \(cloudDate(oldEnoughAt))."
      }
    }
    return fallback
  }

  var body: some View {
    Text(resolvedText)
      .font(.footnote)
      .foregroundStyle(ADEColor.textSecondary)
      .fixedSize(horizontal: false, vertical: true)
  }
}

/// Isolated GitHub connect pill so non-GitHub error blocks never observe
/// `GitHubAccountConnection.shared`.
private struct WorkTurnErrorConnectGitHubButton: View {
  var customAction: (() -> Void)? = nil
  var isFreeModelsLocked: Bool = false
  @ObservedObject private var github = GitHubAccountConnection.shared
  @ObservedObject private var cloudStore = AccountCloudStore.shared
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  private var shouldSwitch: Bool {
    guard let account = cloudStore.account else { return false }
    if account.hasSwitchableGitHubHold { return true }
    let lockReason = account.freeModels?.locked?.reason
    if lockReason == CloudFreeModelsLock.used || lockReason == CloudFreeModelsLock.tooNew { return true }
    if let gh = account.freePlan?.github,
       let login = gh.githubLogin?.trimmingCharacters(in: .whitespacesAndNewlines),
       !login.isEmpty,
       gh.oldEnoughAt != nil {
      return true
    }
    return false
  }

  private var isCheckingFreeModelsLock: Bool {
    isFreeModelsLocked
      && cloudStore.account?.freeModels?.locked?.reason == CloudFreeModelsLock.checking
      && !shouldSwitch
      && github.state.isConnected
  }

  var body: some View {
    Button {
      ADEHaptics.light()
      if isCheckingFreeModelsLock {
        Task { @MainActor in
          await SyncMenuSafePublisher.shared.service.refreshCloudServerInstances()
        }
      } else if let customAction {
        customAction()
      } else {
        Task { @MainActor in
          if shouldSwitch {
            await github.switchAccount()
          } else {
            await github.connect()
          }
          if github.state.isConnected {
            await SyncMenuSafePublisher.shared.service.refreshCloudServerInstances()
          }
        }
      }
    } label: {
      HStack(spacing: 6) {
        if github.connecting {
          ProgressView()
            .controlSize(.mini)
            .tint(.white)
        } else if isCheckingFreeModelsLock {
          Image(systemName: "arrow.clockwise")
            .font(.system(size: 13, weight: .semibold))
            .accessibilityHidden(true)
        } else {
          Image("ProviderGitHub").renderingMode(.template).resizable().scaledToFit()
            .frame(width: 14, height: 14)
            .accessibilityHidden(true)
        }
        Text(
          isCheckingFreeModelsLock
            ? "Check again"
            : (github.connecting ? (shouldSwitch ? "Switching…" : "Connecting…") : (shouldSwitch ? "Switch GitHub account" : "Connect GitHub"))
        )
      }
    }
    .buttonStyle(ADEKitButtonStyle(prominent: true, adaptive: dynamicTypeSize.isAccessibilitySize))
    .disabled(github.connecting)
    .accessibilityIdentifier("Work.TurnError.ConnectGitHub")
  }
}

/// Surfaces OAuth errors and the direct sign-in fallback below the GitHub
/// connect pill without forcing non-GitHub error blocks to observe GitHub state.
private struct WorkTurnErrorGitHubFeedbackRow: View {
  @ObservedObject private var github = GitHubAccountConnection.shared

  var body: some View {
    if github.offersSignInInstead || github.problem != nil {
      VStack(alignment: .leading, spacing: 6) {
        GitHubSignInInsteadButton {
          await SyncMenuSafePublisher.shared.service.refreshCloudServerInstances()
        }
        if let problem = github.problem {
          Text(problem)
            .font(.caption)
            .foregroundStyle(ADEColor.dangerText)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
    }
  }
}

struct WorkEventCardView: View, Equatable {
  nonisolated static func == (lhs: WorkEventCardView, rhs: WorkEventCardView) -> Bool {
    lhs.card == rhs.card
      && lhs.canSwitchModel == rhs.canSwitchModel
  }

  let card: WorkEventCardModel
  var onOpenFile: ((String) -> Void)? = nil
  var onOpenPr: ((Int) -> Void)? = nil
  var onCompact: (() -> Void)? = nil
  /// Opens the chat's model picker; nil where its model can't change.
  var onSwitchModel: (() -> Void)? = nil
  let canSwitchModel: Bool

  init(
    card: WorkEventCardModel,
    onOpenFile: ((String) -> Void)? = nil,
    onOpenPr: ((Int) -> Void)? = nil,
    onCompact: (() -> Void)? = nil,
    onSwitchModel: (() -> Void)? = nil
  ) {
    self.card = card
    self.onOpenFile = onOpenFile
    self.onOpenPr = onOpenPr
    self.onCompact = onCompact
    self.onSwitchModel = card.offersModelSwitch ? onSwitchModel : nil
    canSwitchModel = self.onSwitchModel != nil
  }

  var navigationTargets: WorkNavigationTargets? {
    guard card.kind == "completionReport" else { return nil }
    let blob = ([card.body] + card.bullets).compactMap { $0 }.joined(separator: "\n")
    let targets = extractWorkNavigationTargets(from: blob)
    if targets.filePaths.isEmpty && targets.pullRequestNumbers.isEmpty {
      return nil
    }
    return targets
  }

  var body: some View {
    if card.kind == "contextCompact" {
      WorkContextCompactDivider(summary: card.body, isInProgress: card.isInProgress, startedAt: card.timestamp, onRetry: onCompact)
    } else if card.kind == "conversationReset" {
      WorkConversationResetDivider()
    } else if card.kind == "status" {
      statusRibbonBody
    } else if isRibbonKind(card.kind) {
      ribbonBody
    } else {
      defaultBody
    }
  }

  /// Status/activity/notice/todo/auto-approval events carry almost no content
  /// but used to render as full cards — that's what made the mobile timeline
  /// feel like a stack of boxes. Collapse them into a single-line ribbon that
  /// reads like prose.
  private func isRibbonKind(_ kind: String) -> Bool {
    switch kind {
    case "status", "activity", "activityBundle", "notice", "todo", "autoApproval",
         "pendingInputResolved", "webSearch", "promptSuggestion",
         "toolUseSummary":
      return true
    default:
      return false
    }
  }

  private var ribbonBody: some View {
    // The restart line names its clock time, as on the desktop, and has room
    // for its whole sentence; so does a model fallback's.
    let restart = card.kind == "notice" && workIsRestartInterruptedNotice(card.title)
    let wholeSentence = restart || card.noticeKind == AgentChatNoticeKind.modelFallback.rawValue
    return HStack(alignment: wholeSentence ? .firstTextBaseline : .center, spacing: 8) {
      Image(systemName: card.icon)
        .font(.caption.weight(.semibold))
        .foregroundStyle(card.tint.color)
        .frame(width: 18, height: 18, alignment: .leading)
      Text(ribbonText)
        .font(.caption)
        .foregroundStyle(ADEColor.textSecondary)
        .lineLimit(wholeSentence ? nil : 2)
        .fixedSize(horizontal: false, vertical: wholeSentence)
      Spacer(minLength: 8)
      Text(restart ? (workParsedDate(card.timestamp).map(workUsageLimitClockLabel) ?? relativeTimestamp(card.timestamp)) : relativeTimestamp(card.timestamp))
        .font(.caption2)
        .monospacedDigit()
        .foregroundStyle(ADEColor.textMuted)
        .fixedSize()
    }
    // No surface, so no leading inset: the glyph starts on the thread's own
    // text edge (it sat ~10pt+ in from the messages around it).
    .padding(.trailing, 10)
    .padding(.vertical, 6)
    .frame(maxWidth: .infinity, alignment: .leading)
    .accessibilityElement(children: .combine)
    .accessibilityLabel([card.title, card.body].compactMap { $0 }.joined(separator: ". "))
  }

  private var statusRibbonBody: some View {
    let normalized = card.metadata.first?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
    let isFailure = normalized == "failed"
    let isInterrupted = normalized == "interrupted"
    let tint = isFailure ? ADEColor.dangerText : (isInterrupted ? ADEColor.warningText : ADEColor.textSecondary)

    return HStack(alignment: .center, spacing: 8) {
      Image(systemName: isFailure ? "xmark.circle.fill" : "pause.circle.fill")
        .font(.system(size: 11, weight: .bold))
      Text(normalized.isEmpty ? ribbonText.adeSentenceCased : normalized.adeSentenceCased)
        .font(.caption2.monospaced().weight(.medium))
      if let body = card.body?.trimmingCharacters(in: .whitespacesAndNewlines), !body.isEmpty {
        Text(body)
          .font(.caption2)
          .foregroundStyle(ADEColor.textMuted)
          .lineLimit(1)
      }
      Spacer(minLength: 8)
      Text(relativeTimestamp(card.timestamp))
        .font(.caption2)
        .foregroundStyle(ADEColor.textMuted)
    }
    .foregroundStyle(tint)
    .padding(.horizontal, 10)
    .padding(.vertical, 6)
    .background(tint.opacity(isFailure || isInterrupted ? 0.05 : 0.0), in: Capsule(style: .continuous))
    .overlay(
      Capsule(style: .continuous)
        .stroke(tint.opacity(isFailure || isInterrupted ? 0.14 : 0.0), lineWidth: 1)
    )
    .frame(maxWidth: .infinity, alignment: .leading)
    .accessibilityElement(children: .combine)
    .accessibilityLabel([card.title, card.body].compactMap { $0 }.joined(separator: ". "))
  }

  private var ribbonText: String {
    // Prefer the actual event text over the generic "Turn status" title so
    // the ribbon reads "Started" / "Completed" / "Session ready" instead of
    // leaking our UI kind name into the document.
    if let body = card.body?.trimmingCharacters(in: .whitespacesAndNewlines), !body.isEmpty {
      if let first = card.metadata.first, !first.isEmpty {
        return "\(first) · \(body)"
      }
      return body
    }
    if let first = card.metadata.first, !first.isEmpty {
      return "\(card.title) · \(first)"
    }
    return card.title
  }

  private var defaultBody: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(alignment: .top, spacing: 10) {
        Image(systemName: card.icon)
          .foregroundStyle(card.tint.color)
          .frame(width: 28, height: 28)
          .background(card.tint.color.opacity(0.14), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        VStack(alignment: .leading, spacing: 4) {
          Text(card.title)
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
          if !card.metadata.isEmpty {
            Text(card.metadata.joined(separator: " · "))
              .font(.caption2)
              .foregroundStyle(ADEColor.textMuted)
          }
        }
        Spacer(minLength: 8)
        Text(relativeTimestamp(card.timestamp))
          .font(.caption2)
          .foregroundStyle(ADEColor.textMuted)
      }

      if let body = card.body, !body.isEmpty {
        Text(body)
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .frame(maxWidth: .infinity, alignment: .leading)
      }

      if !card.bullets.isEmpty {
        VStack(alignment: .leading, spacing: 6) {
          ForEach(Array(card.bullets.enumerated()), id: \.offset) { _, bullet in
            HStack(alignment: .top, spacing: 8) {
              Text("•")
                .foregroundStyle(card.tint.color)
              Text(bullet)
                .font(.caption)
                .foregroundStyle(ADEColor.textPrimary)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
          }
        }
      }

      if let navigationTargets {
        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 8) {
            ForEach(navigationTargets.filePaths.prefix(6), id: \.self) { path in
              WorkReferenceChip(
                label: workReferenceLabel(for: path),
                systemImage: "doc.text",
                tint: ADEColor.textSecondary,
                action: { onOpenFile?(path) }
              )
              .disabled(onOpenFile == nil)
              .accessibilityLabel("Open file \(path)")
            }
            ForEach(navigationTargets.pullRequestNumbers.prefix(6), id: \.self) { number in
              WorkReferenceChip(
                label: "PR #\(number)",
                systemImage: "arrow.triangle.pull",
                tint: ADEColor.accentText,
                action: { onOpenPr?(number) }
              )
              .disabled(onOpenPr == nil)
              .accessibilityLabel("Open pull request \(number)")
            }
          }
        }
      }
    }
    .adeKitCard(padding: 12)
    .accessibilityElement(children: .combine)
    .accessibilityLabel([card.title, card.body, card.bullets.joined(separator: ", ")].compactMap { $0 }.joined(separator: ". "))
  }
}

/// Turn-health labels: `AGENT_CARD_LABELS` in
/// `apps/desktop/src/shared/agentCard.ts` (docs/features/chat/agent-cards.md).
extension WorkAgentCardLabels {
  static func healthRestart(_ agent: String) -> String { "Restart \(agent)" }
  static let healthKeepWaiting = "Keep waiting"
  static let healthNudge = "Send nudge"
  static let healthNudging = "Nudging…"
  static let healthRetry = "Retry same server"
  static let healthRetrying = "Retrying…"
  static let healthResume = "Resume"
  static let healthResuming = "Resuming…"
  static func healthSlowHeadline(_ agent: String) -> String { "\(agent) is slow to answer" }
  static func healthQuietHeadline(_ agent: String) -> String { "\(agent) has gone quiet" }
  static func healthWaitingApprovalHeadline(_ agent: String) -> String { "\(agent) is waiting for approval" }
  static func healthWaitingInputHeadline(_ agent: String) -> String { "\(agent) is waiting for your input" }
  static func resumeStoppedHeadline(_ agent: String) -> String { "\(agent) stopped mid-turn" }
  static func resumeFailedHeadline(_ agent: String) -> String { "\(agent)'s turn failed" }
  static func resumeWorkerExitHeadline(_ agent: String) -> String { "\(agent) quit mid-turn" }
  static let resumeDetail = "Resume picks the turn up from its last saved step."
  static let healthRestartShort = "Restart"
  static func healthNoReplyShort(_ minutes: Int) -> String { "No reply for \(minutes) min" }
  static func healthQuietShort(_ minutes: Int) -> String { "Quiet for \(minutes) min" }
  static func healthNotRespondingShort(_ minutes: Int) -> String { "Not responding for \(minutes) min" }
  static let healthStuckWaitingShort = "Stuck waiting on a card that never came"
  static func healthRetryingSilentShort(_ agent: String) -> String { "Stopped responding. \(agent) is retrying" }
  static func healthRetryingErrorShort(_ agent: String) -> String { "Could not answer. \(agent) is retrying" }
  static let healthNoReplyNoTime = "No reply"
  static let healthQuietNoTime = "Gone quiet"
  static let healthNotRespondingNoTime = "Not responding"
  static let resumeStoppedShort = "Stopped mid-turn"
  static let resumeFailedShort = "Turn failed"
  static let resumeWorkerExitShort = "Quit mid-turn"
}

/// The turn-health card on the agent card frame (desktop `TurnHealthCard`):
/// the quiet card (Restart / Keep waiting, Codex's nudge and retry), "Still
/// waiting on you", and Resume for an interrupted turn (`turn_resumable`). The
/// buttons are the host's actions for the card and nothing else. A tap shows
/// at once (the button spins with its in-progress words, the others disable);
/// the chat's own progress (`turn_recovery`, attached to the card by the
/// timeline) keeps it busy on every device, and a failure stays on the card.
struct WorkTurnHealthCardView: View {
  let card: WorkEventCardModel
  let sessionId: String
  let enabled: Bool
  var hostTurnId: String? = nil
  var hostProvider: String? = nil
  /// The chat's model ("Claude Haiku 5.5"); the provider's name when unknown.
  var modelLabel: String? = nil
  let onRecover: (@MainActor (String, String, String) async throws -> String)?

  @State private var pendingAction: String?
  @State private var errorMessage: String?
  @State private var moreOpen = false
  @State private var retiredReading: String?
  private var reading: String { card.recoveryContext?.detectedAt ?? card.timestamp }
  private var retired: Bool { retiredReading == reading }
  @Environment(\.colorScheme) private var colorScheme

  private var isResume: Bool { card.recoveryContext?.resumableReason != nil }
  /// Keep the provider colour legible on both themes.
  private var primaryFill: (fill: Color, label: Color) {
    ADEColor.readableAccentFill(ADEColor.providerChatAccent(for: provider), dark: colorScheme == .dark)
  }

  private var providerName: String {
    guard card.recoveryContext?.providerNeutral == true else { return "Codex" }
    return workChatSurfaceProviderName(card.recoveryContext?.provider)
  }

  private var provider: String? {
    card.recoveryContext?.providerNeutral == true ? card.recoveryContext?.provider : "codex"
  }

  private var title: String {
    if card.recoveryMirrored { return "Child chat · \(providerName)" }
    let label = modelLabel?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return label.isEmpty ? providerName : label
  }

  /// The tapped action, or the one the host says is under way.
  private var busyAction: String? {
    if let pendingAction { return pendingAction }
    guard let receipt = card.recoveryReceipt, receipt.state == "recovering" else { return nil }
    return workLegacyRecoveryAction(receipt.action) ?? receipt.action
  }

  /// Offered by the host, plus the one under way (the host withdraws a
  /// Resume offer the moment the resume takes the chat).
  private func offered(_ action: String) -> Bool {
    if retired || card.recoveryMirrored { return false }
    if busyAction == action { return true }
    // A quiet card whose turn ended (a failed restart may have stopped it):
    // its actions no longer apply; a failure still says why.
    if !isResume {
      guard !card.recoveryTurnEnded, hostProvider == provider else { return false }
      // A current start beats an older summary. The host fills a missing start.
      guard card.recoveryTurnStarted || (hostTurnId != nil && hostTurnId == card.recoveryTurnId) else { return false }
    }
    return card.recoveryOptions.contains(action)
  }

  /// In the row, secondary first and the main button last.
  private var rowActions: [String] { ["wait", "restart_resume_thread", "resume_turn"].filter(offered) }
  /// Codex's nudge and same-server retry, behind More.
  private var moreActions: [String] { ["steer", "interrupt_retry_same_thread"].filter(offered) }

  private var failureText: String? {
    if retired { return nil }
    if let errorMessage { return errorMessage }
    guard let receipt = card.recoveryReceipt, receipt.state == "failed" else { return nil }
    return receipt.message ?? "\(providerName) recovery failed"
  }

  private var canRecover: Bool {
    enabled
      && onRecover != nil
      && !sessionId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      && !(card.recoveryTurnId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
  }

  /// What happened, in a few words (desktop `turnHealthSummary`).
  private var summary: String {
    if retired { return "This turn ended" }
    if card.recoveryMirrored { return "Check the child chat" }
    if isResume {
      switch card.recoveryContext?.resumableReason {
      case "failed": return WorkAgentCardLabels.resumeFailedShort
      case "worker_exit": return WorkAgentCardLabels.resumeWorkerExitShort
      default: return WorkAgentCardLabels.resumeStoppedShort
      }
    }
    let reason = card.recoveryContext?.reason
    // Said only when the provider's own record shows it. DAEX retries nothing.
    if let cause = card.recoveryContext?.providerRetryCause, !card.recoveryTurnEnded, reason != "waiting_on_approval", reason != "waiting_on_input" {
      return cause == "silent"
        ? WorkAgentCardLabels.healthRetryingSilentShort(providerName)
        : WorkAgentCardLabels.healthRetryingErrorShort(providerName)
    }
    switch reason {
    case "waiting_on_approval", "waiting_on_input": return WorkAgentCardLabels.healthStuckWaitingShort
    case "runtime_state_unknown", "app_server_state_unknown":
      return silentMinutes.map(WorkAgentCardLabels.healthNotRespondingShort) ?? WorkAgentCardLabels.healthNotRespondingNoTime
    case "no_progress":
      return silentMinutes.map(WorkAgentCardLabels.healthQuietShort) ?? WorkAgentCardLabels.healthQuietNoTime
    default:
      return silentMinutes.map(WorkAgentCardLabels.healthNoReplyShort) ?? WorkAgentCardLabels.healthNoReplyNoTime
    }
  }

  /// Nil when the event carries no timing (older Codex events): the summary then says no number.
  private var silentMinutes: Int? {
    guard let context = card.recoveryContext,
          let detected = context.detectedAt.flatMap(workActivityTimestamp),
          let last = context.lastProgressAt.flatMap(workActivityTimestamp) else { return nil }
    return max(1, Int((detected.timeIntervalSince(last) / 60).rounded()))
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 10) {
          identity(wraps: false)
          Spacer(minLength: 12)
          HStack(spacing: 8) {
            moreButton
            ForEach(rowActions, id: \.self) { actionButton($0) }
          }
        }
        // Too narrow for one row: the buttons share the width under the text.
        VStack(alignment: .leading, spacing: 10) {
          identity(wraps: true)
          sharedWidth(rowActions) { moreButton }
        }
      }
      if (moreOpen || moreActions.contains(busyAction ?? "")) && !moreActions.isEmpty {
        sharedWidth(moreActions) { EmptyView() }
      }
      if let failureText {
        Text(failureText)
          .font(.caption)
          .foregroundStyle(ADEColor.dangerText)
          .fixedSize(horizontal: false, vertical: true)
          .padding(.leading, 28)
      }
      if !rowActions.isEmpty || !moreActions.isEmpty, !canRecover {
        Text(enabled ? "Update or reconnect the paired machine to use these actions." : "Reconnect to the paired machine to use these actions.")
          .font(.caption2)
          .foregroundStyle(ADEColor.textMuted)
          .padding(.leading, 28)
      }
    }
    .padding(.vertical, 9)
    .padding(.leading, 12)
    .padding(.trailing, 9)
    .workTranscriptSurface(stripe: failureText == nil ? ADEColor.warningText : ADEColor.dangerText)
    .accessibilityElement(children: .contain)
    .accessibilityLabel("\(title): \(summary)")
  }

  /// `wraps`: under it there is room for more lines (very large text).
  private func identity(wraps: Bool) -> some View {
    HStack(spacing: 10) {
      WorkProviderBareLogo(
        provider: provider,
        fallbackSymbol: providerIcon(provider ?? ""),
        tint: ADEColor.providerChatAccent(for: provider),
        size: 18
      )
      .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 1) {
        Text(title)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(wraps ? nil : 1)
        Text(summary)
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(wraps ? nil : 1)
      }
      .fixedSize(horizontal: false, vertical: wraps)
    }
  }

  /// The buttons side by side at one width, or one under the other when their
  /// words don't fit (very large text).
  private func sharedWidth(_ actions: [String], @ViewBuilder more: () -> some View) -> some View {
    let extra = more()
    return ViewThatFits(in: .horizontal) {
      HStack(spacing: 8) {
        extra
        ForEach(actions, id: \.self) { actionButton($0, fill: true) }
      }
      VStack(alignment: .leading, spacing: 8) {
        ForEach(actions, id: \.self) { actionButton($0, fill: true, wraps: true) }
        extra
      }
    }
    .padding(.leading, 28)
  }

  @ViewBuilder private var moreButton: some View {
    if !moreActions.isEmpty {
      Button {
        moreOpen.toggle()
      } label: {
        Image(systemName: "ellipsis")
          .font(.footnote.weight(.semibold))
          .foregroundStyle(ADEColor.textSecondary)
          .frame(width: 44, height: 44)
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .disabled(!canRecover || busyAction != nil)
      .accessibilityLabel("More actions")
    }
  }

  private func labels(for action: String) -> (label: String, busy: String) {
    switch action {
    case "resume_turn": return (WorkAgentCardLabels.healthResume, WorkAgentCardLabels.healthResuming)
    case "restart_resume_thread": return (WorkAgentCardLabels.healthRestartShort, WorkAgentCardLabels.restarting)
    case "steer": return (WorkAgentCardLabels.healthNudge, WorkAgentCardLabels.healthNudging)
    case "interrupt_retry_same_thread": return (WorkAgentCardLabels.healthRetry, WorkAgentCardLabels.healthRetrying)
    default: return (WorkAgentCardLabels.healthKeepWaiting, WorkAgentCardLabels.healthKeepWaiting)
    }
  }

  private func actionButton(_ action: String, fill: Bool = false, wraps: Bool = false) -> some View {
    let primary = action == "resume_turn" || action == "restart_resume_thread"
    let busy = busyAction == action
    let text = labels(for: action)
    return Button {
      Task { await recover(action) }
    } label: {
      HStack(spacing: 5) {
        if busy {
          ProgressView().controlSize(.mini).tint(primary ? primaryFill.label : ADEColor.textSecondary)
        }
        // Never shortened: a row whose words don't fit gives way to the next layout.
        Text(busy ? text.busy : text.label)
          .font(.footnote.weight(.semibold))
          .lineLimit(wraps ? nil : 1)
          .fixedSize(horizontal: !wraps, vertical: true)
      }
      .foregroundStyle(primary ? primaryFill.label : ADEColor.textPrimary)
      .padding(.horizontal, 13)
      .padding(.vertical, wraps ? 8 : 0)
      .frame(maxWidth: fill ? .infinity : nil, minHeight: 44)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .background(
      primary ? primaryFill.fill : Color.clear,
      in: RoundedRectangle(cornerRadius: 9, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 9, style: .continuous)
        .stroke(primary ? Color.clear : ADEColor.glassBorder, lineWidth: 1)
    )
    .opacity(!canRecover || (busyAction != nil && !busy) ? 0.5 : 1)
    .disabled(!canRecover || busyAction != nil)
    .accessibilityLabel(text.label)
  }

  @MainActor
  private func recover(_ action: String) async {
    guard canRecover, offered(action),
          busyAction == nil,
          let turnId = card.recoveryTurnId,
          let onRecover else { return }
    pendingAction = action
    errorMessage = nil
    defer { pendingAction = nil }
    do {
      _ = try await onRecover(sessionId, turnId, action)
    } catch {
      let message = error.localizedDescription
      if message.contains("stale_turn") || message.contains("This stalled Codex turn is no longer active.")
        || message.contains("turn is no longer running.") || message.hasSuffix("turn can no longer be resumed.")
        || message.contains("This recovery turn does not belong to the active chat session.")
        || message.contains("This turn belongs to a previous provider.") {
        retiredReading = reading
        return
      }
      ADEHaptics.error()
      errorMessage = error.localizedDescription
    }
  }
}

/// The chat's model for a turn-health card, when the card is about this
/// chat's provider; nil (the card shows the provider's name) otherwise, as for
/// a subagent's card mirrored into its parent.
func workTurnHealthModelLabel(card: WorkEventCardModel, chat: WorkChatSummaryRenderContext, sessionId: String) -> String? {
  // A subagent's card mirrored into this chat names its own chat's session.
  if let owner = card.recoverySessionId?.trimmingCharacters(in: .whitespacesAndNewlines),
     !owner.isEmpty, owner != sessionId {
    return nil
  }
  let context = card.recoveryContext
  let cardProvider = (context?.providerNeutral == true ? context?.provider : "codex") ?? ""
  guard !chat.model.isEmpty,
        cardProvider.lowercased() == chat.provider.lowercased() else { return nil }
  return workKnownModelDisplayName(chat.modelId ?? chat.model) ?? workKnownModelDisplayName(chat.model) ?? shortModelLabel(chat.model)
}

/// The quiet card's button labels. One card for every provider: Restart names
/// the chat's provider (a legacy Codex-only card passes none).
func workQuietTurnActionLabel(for action: String, providerName: String = "Codex") -> String? {
  switch action {
  case "wait": return WorkAgentCardLabels.healthKeepWaiting
  case "steer": return WorkAgentCardLabels.healthNudge
  case "interrupt_retry_same_thread": return WorkAgentCardLabels.healthRetry
  case "restart_resume_thread": return WorkAgentCardLabels.healthRestart(providerName)
  case "resume_turn": return WorkAgentCardLabels.healthResume
  default: return nil
  }
}

func workCodexRecoveryPrimaryOptions(_ options: [String]) -> [String] {
  ["resume_turn", "restart_resume_thread", "wait"].filter(options.contains)
}

func workCodexRecoveryMoreOptions(_ options: [String]) -> [String] {
  ["steer", "interrupt_retry_same_thread"].filter(options.contains)
}

struct WorkTurnDiagnosticsDisclosureView: View {
  let card: WorkEventCardModel
  let isExpanded: Bool
  let onToggle: () -> Void

  private var summary: String {
    var parts: [String] = []
    if !card.diagnosticWarnings.isEmpty {
      let count = card.diagnosticWarnings.count
      parts.append("\(count) warning\(count == 1 ? "" : "s")")
    }
    if card.diagnosticModerationChecks > 0 {
      parts.append("Safety checked")
    }
    if !card.diagnosticIntegrationFailures.isEmpty {
      let count = card.diagnosticIntegrationFailures.count
      parts.append("\(count) optional integration\(count == 1 ? "" : "s") unavailable")
    }
    return parts.isEmpty ? "No notable diagnostics" : parts.joined(separator: " · ")
  }

  var body: some View {
    DisclosureGroup(
      // `onToggle` flips, so only forward a value that actually disagrees with
      // what we are already showing — SwiftUI re-sends the current value on
      // some layout passes, and a blind toggle there would snap the group shut.
      isExpanded: Binding(
        get: { isExpanded },
        set: { wantsExpanded in
          guard wantsExpanded != isExpanded else { return }
          onToggle()
        }
      )
    ) {
      VStack(alignment: .leading, spacing: 8) {
        // The full sentence the collapsed line has to truncate. `.fixedSize`
        // lets it wrap to as many lines as it needs; this is the one place a
        // startup warning is readable in full.
        ForEach(Array(card.diagnosticWarnings.enumerated()), id: \.offset) { _, warning in
          VStack(alignment: .leading, spacing: 2) {
            Label(warning.title, systemImage: warning.icon)
              .font(.caption.weight(.semibold))
              .foregroundStyle(ADEColor.warningText)
            Text(warning.message)
              .font(.caption2)
              .foregroundStyle(ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
          }
        }

        if card.diagnosticModerationChecks > 0 {
          Label(
            card.diagnosticModerationChecks == 1
              ? "Safety check completed"
              : "\(card.diagnosticModerationChecks) safety checks completed",
            systemImage: "checkmark.shield"
          )
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
        }

        ForEach(card.diagnosticIntegrationFailures, id: \.self) { failure in
          VStack(alignment: .leading, spacing: 2) {
            Label("\(failure.integration) unavailable for this turn", systemImage: "puzzlepiece.extension")
              .font(.caption)
              .foregroundStyle(ADEColor.textSecondary)
            if let message = failure.message?.trimmingCharacters(in: .whitespacesAndNewlines),
               !message.isEmpty {
              Text(message)
                .font(.caption2)
                .foregroundStyle(ADEColor.textMuted)
            }
          }
        }
      }
      .padding(.top, 4)
      .padding(.leading, 2)
    } label: {
      // Deliberately not a card: one small line in the thread, the way the
      // desktop folds receipts into its work summary. The expanded body below
      // carries the full text; this row is only the pointer to it.
      HStack(spacing: 6) {
        Image(systemName: card.icon)
          .font(.caption2.weight(.semibold))
          .foregroundStyle(card.tint == .warning ? ADEColor.warningText : ADEColor.textMuted)
        Text(summary)
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(1)
          .truncationMode(.tail)
      }
      .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
      .contentShape(Rectangle())
    }
    .padding(.horizontal, 2)
    .accessibilityElement(children: .contain)
    .accessibilityLabel("Turn details. \(summary)")
    .accessibilityHint(isExpanded ? "Double tap to collapse details." : "Double tap to show safety and integration details.")
  }
}

/// Resolved / historical structured-question card shown in the transcript once
/// a question is no longer pending. Collapses to a single compact row — status
/// icon plus a one-line summary ("Answered · {choice}", a quoted typed answer,
/// "Declined", or a question count) — mirroring Claude Code's resolved rows;
/// the full option list only exists on the pending card.
struct WorkResolvedQuestionCard: View {
  let card: WorkEventCardModel
  var fallbackProvider: String? = nil

  private var model: WorkPendingQuestionModel? { card.questionModel }

  private var resolvedProvider: String? {
    if let source = model?.source?.trimmingCharacters(in: .whitespacesAndNewlines), !source.isEmpty {
      return source
    }
    return fallbackProvider
  }

  private var resolution: String? {
    guard let trimmed = card.resolution?.trimmingCharacters(in: .whitespacesAndNewlines),
          !trimmed.isEmpty else { return nil }
    return trimmed
  }

  private var isDeclined: Bool {
    switch (resolution ?? "").lowercased() {
    case "declined", "rejected", "cancelled", "canceled", "replaced", "timed_out": return true
    default: return false
    }
  }

  /// The option the user picked, matched by value or label against the
  /// resolution word. Nil when the resolution is a plain status ("accepted"),
  /// a freeform/typed answer, a decline, or a secure-response question (a
  /// secret answer must never surface, even as a matched option label).
  private var chosenOption: WorkPendingQuestionOption? {
    guard let model, !isDeclined, let normalized = resolution?.lowercased() else { return nil }
    for question in model.questions where !question.isSecret {
      if let match = question.options.first(where: { isSelected($0, normalized: normalized) }) {
        return match
      }
    }
    return nil
  }

  private var isMultiQuestion: Bool {
    (model?.questions.count ?? 0) > 1
  }

  /// Any question in the set requested a secret. When true the resolution is
  /// never echoed — the answer could restate the secret value.
  private var isSecretResolution: Bool {
    model?.questions.contains(where: { $0.isSecret }) ?? false
  }

  /// Plain status words carry no user-authored content worth echoing; a typed
  /// freeform answer is anything else.
  private func isPlainStatus(_ value: String) -> Bool {
    switch value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "accepted", "answered", "declined", "rejected", "cancelled", "canceled", "replaced", "timed_out", "resolved", "ok", "done":
      return true
    default:
      return false
    }
  }

  private var collapsedIcon: String {
    isDeclined ? "xmark.circle" : "checkmark.circle.fill"
  }

  private var collapsedTint: Color {
    isDeclined ? ADEColor.textSecondary : ADEColor.successText
  }

  /// One-line summary mirroring Claude Code's resolved-question row: the chosen
  /// option, a truncated typed answer, a decline, or a bare count for multiple
  /// questions. Secret answers collapse to "Answered" and are never echoed.
  private func collapsedText(chosenOption: WorkPendingQuestionOption?) -> String {
    if isDeclined {
      return pendingInputResolutionLabel(for: (resolution ?? "declined").lowercased())
    }
    if isMultiQuestion {
      let count = model?.questions.count ?? 0
      return "\(count) questions answered"
    }
    if let chosen = chosenOption {
      return "Answered · \(chosen.label)"
    }
    if isSecretResolution {
      return "Answered"
    }
    // Only echo a typed answer when the question model is present and known
    // non-secret; without the model we can't rule out a secret, so stay mute.
    if let resolution, model != nil, !isPlainStatus(resolution) {
      return "Answered · \u{201C}\(resolution)\u{201D}"
    }
    return "Answered"
  }

  var body: some View {
    let chosen = chosenOption
    HStack(spacing: 8) {
      Image(systemName: collapsedIcon)
        .font(.system(size: 14, weight: .semibold))
        .foregroundStyle(collapsedTint)
      Text(collapsedText(chosenOption: chosen))
        .font(.footnote.weight(.medium))
        .foregroundStyle(ADEColor.textPrimary)
        .lineLimit(1)
        .truncationMode(.tail)
      Spacer(minLength: 8)
      Text(relativeTimestamp(card.timestamp))
        .font(.caption2)
        .foregroundStyle(ADEColor.textMuted)
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 9)
    .workTranscriptSurface(radius: 12)
    .accessibilityElement(children: .combine)
    .accessibilityLabel(accessibilityText(chosenOption: chosen))
  }

  private func isSelected(_ option: WorkPendingQuestionOption, normalized: String) -> Bool {
    if normalized == option.value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
      return true
    }
    return normalized == option.label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  }

  private func accessibilityText(chosenOption: WorkPendingQuestionOption?) -> String {
    var parts: [String] = ["\(workChatSurfaceProviderName(resolvedProvider)) asked."]
    if let model {
      for question in model.questions where !question.question.isEmpty {
        parts.append(question.isSecret ? "Secure response requested." : question.question)
      }
    } else if let body = card.body {
      parts.append(body)
    }
    if let chosen = chosenOption {
      parts.append("Answered \(chosen.label).")
    } else if let resolution {
      parts.append(pendingInputResolutionLabel(for: resolution.lowercased()) + ".")
    }
    return parts.joined(separator: " ")
  }
}

/// Resolved / historical plan-approval card. Mirrors the plan-ready composer
/// badge instead of dumping the plan markdown into per-line bullets: provider
/// logo + "{Provider} · Plan", the plan title, a short markdown preview, and a
/// "View full plan" affordance that presents the same `WorkPlanFullScreenView`
/// sheet the live badge uses. Shows the approve/reject outcome inline.
struct WorkResolvedPlanCard: View {
  let card: WorkEventCardModel
  var fallbackProvider: String? = nil

  @State private var planExpanded = false

  private var plan: WorkPendingPlanApprovalModel? { card.planApprovalModel }

  private var resolvedProvider: String? {
    workPlanResolvedProvider(source: plan?.source ?? "", fallbackProvider: fallbackProvider)
  }

  private var accent: Color { ADEColor.providerChatAccent(for: resolvedProvider) }

  private var resolution: String? {
    guard let trimmed = card.resolution?.trimmingCharacters(in: .whitespacesAndNewlines),
          !trimmed.isEmpty else { return nil }
    return trimmed
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      header

      if let plan {
        if !plan.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          Text(plan.title)
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
            .frame(maxWidth: .infinity, alignment: .leading)
        }

        WorkMarkdownRenderer(markdown: planPreviewText(plan.planText))
          .frame(maxWidth: .infinity, alignment: .leading)

        HStack(spacing: 8) {
          Button {
            planExpanded = true
          } label: {
            HStack(spacing: 4) {
              Image(systemName: "arrow.down.left.and.arrow.up.right")
                .font(.system(size: 9, weight: .bold))
              Text("View full plan")
                .font(.caption.weight(.semibold))
            }
            .foregroundStyle(ADEColor.accentText)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
          }
          .buttonStyle(ADEPressableCardStyle())
          .accessibilityLabel("View full plan")

          Spacer(minLength: 8)

          resolutionPill
        }
      } else if let body = card.body, !body.isEmpty {
        Text(body)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .frame(maxWidth: .infinity, alignment: .leading)
        resolutionPill
      }
    }
    .adeKitCard()
    .sheet(isPresented: $planExpanded) {
      if let plan {
        WorkPlanFullScreenView(plan: plan, fallbackProvider: fallbackProvider)
          .presentationDetents([.large])
          .presentationDragIndicator(.visible)
      }
    }
    .accessibilityElement(children: .combine)
    .accessibilityLabel(accessibilityText)
  }

  private var header: some View {
    HStack(spacing: 8) {
      WorkProviderBareLogo(
        provider: resolvedProvider,
        fallbackSymbol: providerIcon(resolvedProvider ?? ""),
        tint: accent,
        size: 16
      )
      Text("\(workChatSurfaceProviderName(resolvedProvider)) · Plan")
        .font(.caption.weight(.semibold))
        .foregroundStyle(ADEColor.textSecondary)
      Spacer(minLength: 8)
      Image(systemName: "list.bullet.clipboard")
        .font(.system(size: 12, weight: .semibold))
        .foregroundStyle(ADEColor.textMuted)
    }
  }

  @ViewBuilder
  private var resolutionPill: some View {
    if let resolution {
      let key = resolution.lowercased()
      let tint = pendingInputResolutionTint(for: key).transcriptText
      HStack(spacing: 5) {
        Image(systemName: pendingInputResolutionIcon(for: key))
          .font(.system(size: 11, weight: .semibold))
        Text(planResolutionLabel(key))
          .font(.caption2.weight(.semibold))
      }
      .foregroundStyle(tint)
      .padding(.horizontal, 8)
      .padding(.vertical, 4)
      .background(tint.opacity(0.10), in: Capsule(style: .continuous))
    }
  }

  /// Plan approvals read as "Approved" / "Rejected" rather than the generic
  /// "Accepted" / "Declined" the shared resolution mapping produces.
  private func planResolutionLabel(_ key: String) -> String {
    switch key {
    case "accepted": return "Approved"
    case "declined", "rejected": return "Rejected"
    default: return pendingInputResolutionLabel(for: key)
    }
  }

  /// A compact preview of the plan markdown for the collapsed card — the full
  /// text is available in the expand sheet.
  private func planPreviewText(_ text: String) -> String {
    // A review can run to many pages. Only inspect the first six lines
    // and enough of the seventh to tell whether there is more.
    let lines = text.prefix(401).split(maxSplits: 6, omittingEmptySubsequences: false, whereSeparator: \.isNewline)
    var preview = lines.prefix(6).joined(separator: "\n")
    if preview.count > 400 {
      preview = String(preview.prefix(400)).trimmingCharacters(in: .whitespacesAndNewlines) + "…"
    } else if lines.count > 6 {
      preview += "\n…"
    }
    return preview
  }

  private var accessibilityText: String {
    var parts: [String] = ["\(workChatSurfaceProviderName(resolvedProvider)) plan."]
    if let plan, !plan.title.isEmpty {
      parts.append(plan.title)
    }
    if let resolution {
      parts.append(planResolutionLabel(resolution.lowercased()) + ".")
    }
    return parts.joined(separator: " ")
  }
}

/// Resolved / historical generic (tool / file-change) approval, rendered as a
/// sleek one-line chip — provider logo + a small-caps "✓ ACCEPTED" / "✕ DECLINED"
/// outcome + the request description — instead of the old full card that printed
/// the description three times. The standalone "Input resolved" ribbon is folded
/// away (see `buildWorkEventCards`), so this chip is the single resolved surface.
struct WorkResolvedApprovalChip: View {
  let card: WorkEventCardModel
  var fallbackProvider: String? = nil

  private var accent: Color { ADEColor.providerChatAccent(for: fallbackProvider) }
  private var resolutionKey: String { (card.resolution ?? "").lowercased() }
  private var isResolved: Bool { card.resolution?.isEmpty == false }

  var body: some View {
    HStack(spacing: 8) {
      WorkProviderBareLogo(
        provider: fallbackProvider,
        fallbackSymbol: providerIcon(fallbackProvider ?? ""),
        tint: accent,
        size: 14
      )
      HStack(spacing: 4) {
        Image(systemName: isResolved ? pendingInputResolutionIcon(for: resolutionKey) : "checkmark.shield")
        Text(statusLabel)
      }
      .font(.caption2.monospaced().weight(.semibold))
      .foregroundStyle(statusTint)
      .padding(.horizontal, 7)
      .padding(.vertical, 4)
      .background(statusTint.opacity(0.08), in: Capsule())
      if let description = card.body, !description.isEmpty {
        Text(description)
          .font(.caption.monospaced())
          .foregroundStyle(ADEColor.textMuted)
          .lineLimit(1)
          .truncationMode(.tail)
      }
      Spacer(minLength: 8)
      Text(relativeTimestamp(card.timestamp))
        .font(.caption2)
        .foregroundStyle(ADEColor.textMuted)
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 6)
    .frame(maxWidth: .infinity, alignment: .leading)
    .accessibilityElement(children: .combine)
    .accessibilityLabel([statusLabel, card.body].compactMap { $0 }.joined(separator: ". "))
  }

  private var statusTint: Color {
    isResolved ? pendingInputResolutionTint(for: resolutionKey).transcriptText : ADEColor.textMuted
  }

  private var statusLabel: String {
    isResolved ? pendingInputResolutionLabel(for: resolutionKey) : "Approval"
  }
}

/// One Codex auto-review row (desktop's `auto_approval_review` row): the
/// verdict and risk, what was reviewed, "Why" for the reviewer's rationale,
/// and "Approve anyway" on a denied action Codex lets the person override.
/// Approve anyway answers through `chat.respondToInput` with
/// `codex-auto-review:<reviewId>`, so it reaches the chat's machine by its pin
/// like any approval. Codex records it and the next try still goes through
/// auto-review, so the row stays as it is.
struct WorkAutoReviewRow: View {
  let review: WorkAutoApprovalReview
  /// False on a read-only or unreachable chat: the button is then not offered.
  var approveEnabled: Bool = true
  var onApproveAnyway: (@MainActor (String) async -> Void)? = nil

  @State private var whyExpanded = false
  @State private var approveSent = false

  private var tint: Color { review.started ? ADEColor.workingText : (review.blocked ? ADEColor.warningText : ADEColor.successText) }

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      HStack(spacing: 8) {
        if review.started {
          ProgressView()
            .controlSize(.mini)
            .accessibilityHidden(true)
        } else {
          Image(systemName: review.blocked ? "exclamationmark.shield.fill" : "checkmark.shield.fill")
            .font(.system(size: 11, weight: .bold))
            .foregroundStyle(tint)
            .accessibilityHidden(true)
        }
        Text(review.headline)
          .font(.caption.monospaced().weight(.semibold))
          .foregroundStyle(tint)
          .lineLimit(1)
          .minimumScaleFactor(0.85)
        Spacer(minLength: 4)
        if let itemId = review.approveAnywayItemId, approveEnabled, let onApproveAnyway {
          Button {
            guard !approveSent else { return }
            approveSent = true
            ADEHaptics.light()
            Task { await onApproveAnyway(itemId) }
          } label: {
            Text(approveSent ? "Approval sent" : "Approve anyway")
              .font(.caption2.weight(.medium))
              .foregroundStyle(ADEColor.warningText)
              .padding(.horizontal, 8)
              .padding(.vertical, 3)
              .overlay(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                  .stroke(ADEColor.warning.opacity(0.35), lineWidth: 0.6)
              )
              .fixedSize(horizontal: false, vertical: true)
              .frame(minHeight: 44)
              .contentShape(Rectangle())
          }
          .buttonStyle(ADEPressableCardStyle())
          .disabled(approveSent)
          .accessibilityHint("Approves one retry. Codex reads it in the running turn, or on its next one.")
          .accessibilityIdentifier("Work.Chat.AutoReview.ApproveAnyway")
        }
      }
      // What the reviewer looked at, on its own line so a long command keeps
      // its head and tail on a phone.
      if let action = review.action, !action.isEmpty {
        Text(action)
          .font(.caption2.monospaced())
          .foregroundStyle(ADEColor.textMuted)
          .lineLimit(2)
          .truncationMode(.middle)
      }
      if let rationale = review.rationale, !rationale.isEmpty {
        Button {
          whyExpanded.toggle()
        } label: {
          Text(whyExpanded ? "Hide why" : "Why")
            .font(.caption.weight(.semibold))
            .foregroundStyle(ADEColor.accentText)
            .frame(minWidth: 44, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(ADEPressableCardStyle())
        if whyExpanded {
          Text(rationale)
            .font(.caption2)
            .foregroundStyle(ADEColor.textSecondary)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 6)
    .frame(maxWidth: .infinity, alignment: .leading)
    .workTranscriptSurface(stripe: review.blocked || review.started ? tint : nil, radius: 12)
    .accessibilityElement(children: .contain)
    .accessibilityLabel([review.headline, review.action].compactMap { $0 }.joined(separator: ". "))
    .accessibilityIdentifier("Work.Chat.AutoReview")
    #if DEBUG
    // `-adePreviewScreen chat-auto-review -adePreviewOpenWhy`: a blocked row opens its "Why".
    .onAppear {
      if review.blocked, ProcessInfo.processInfo.arguments.contains("-adePreviewOpenWhy") { whyExpanded = true }
    }
    #endif
  }
}

/// Rich proposed-plan card — per-step checklist with status icon/color and a
/// progress meter. Replaces the generic "Status: text" bullet list so plans
/// feel like a plan, not a dumped array.
struct WorkProposedPlanCard: View {
  let card: WorkEventCardModel
  /// The checklist while the plan is being written; `Plan · <step>  4/7` after
  /// its turn ends.
  var isExpanded: Bool = true
  var onToggle: () -> Void = {}

  private var steps: [WorkPlanStep] { card.planSteps }

  private var completed: Int {
    workPlanCardCompletedStepCount(card)
  }

  private var inProgress: Int {
    steps.count(where: { normalize($0.status) == .inProgress })
  }

  private var progressFraction: Double {
    guard !steps.isEmpty else { return 0 }
    return Double(completed) / Double(steps.count)
  }

  var body: some View {
    Group {
      if isExpanded {
        expandedBody
          .padding(14)
      } else {
        collapsedRow
      }
    }
    .adeKitCard(padding: nil)
    .accessibilityElement(children: .combine)
    .accessibilityLabel(isExpanded ? accessibilitySummary : workPlanCardCollapsedAccessibilityLabel(card))
    .workCollapsedCardPeek(enabled: !isExpanded, onExpand: onToggle) {
      expandedBody
    }
  }

  private var collapsedRow: some View {
    WorkCollapsedCardRow(
      systemImage: "list.bullet.clipboard",
      glyphTint: ADEColor.workingText,
      summary: workPlanCardCollapsedSummary(card),
      chips: workPlanCardCollapsedProgressLabel(card).map { label in
        [
          WorkCollapsedStatusChip(
            id: "progress",
            label: label,
            tone: completed == steps.count ? .success : .accent,
            accessibilityText: "\(completed) of \(steps.count) steps done"
          )
        ]
      } ?? [],
      accessibilityText: workPlanCardCollapsedAccessibilityLabel(card),
      onToggle: onToggle
    )
  }

  private var expandedBody: some View {
    VStack(alignment: .leading, spacing: 12) {
      header

      if let body = card.body, !body.isEmpty {
        Text(body)
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .frame(maxWidth: .infinity, alignment: .leading)
      }

      if !steps.isEmpty {
        progressBar

        VStack(alignment: .leading, spacing: 8) {
          ForEach(Array(steps.enumerated()), id: \.offset) { index, step in
            planStepRow(step: step, index: index + 1)
          }
        }
      }
    }
  }

  private var header: some View {
    HStack(alignment: .center, spacing: 10) {
      Image(systemName: "list.bullet.clipboard")
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(ADEColor.workingText)
        .frame(width: 28, height: 28)
        .background(ADEColor.workingText.opacity(0.14), in: RoundedRectangle(cornerRadius: 10, style: .continuous))

      VStack(alignment: .leading, spacing: 2) {
        Text("Plan")
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
        Text(stepSummary)
          .font(.caption2)
          .foregroundStyle(ADEColor.textMuted)
      }

      Spacer(minLength: 8)

      if !steps.isEmpty {
        Text("\(completed)/\(steps.count)")
          .font(.caption.weight(.semibold).monospacedDigit())
          .foregroundStyle(progressFraction == 1 ? ADEColor.successText : ADEColor.workingText)
      }

      Image(systemName: "chevron.down")
        .font(.system(size: 10, weight: .semibold))
        .foregroundStyle(ADEColor.textMuted)
    }
    .frame(minHeight: 44)
    .contentShape(Rectangle())
    .onTapGesture { onToggle() }
  }

  private var progressBar: some View {
    let fraction = progressFraction
    return ADEKitMeter(fraction: fraction, color: fraction == 1 ? ADEColor.success : ADEColor.workingText)
  }

  @ViewBuilder
  private func planStepRow(step: WorkPlanStep, index: Int) -> some View {
    let status = normalize(step.status)
    HStack(alignment: .top, spacing: 10) {
      statusGlyph(for: status)
        .font(.system(size: 15, weight: .semibold))
        .foregroundStyle(tint(for: status))
        .frame(width: 20, height: 20)

      VStack(alignment: .leading, spacing: 2) {
        Text(step.text)
          .font(.caption)
          .foregroundStyle(status == .completed ? ADEColor.textMuted : ADEColor.textPrimary)
          .strikethrough(status == .completed, color: ADEColor.textMuted)
          .frame(maxWidth: .infinity, alignment: .leading)
        if status != .pending {
          Text(statusLabel(for: status))
            .font(.caption2.weight(.medium))
            .foregroundStyle(tint(for: status))
        }
      }

      Spacer(minLength: 0)

      Text("\(index)")
        .font(.caption2.monospacedDigit())
        .foregroundStyle(ADEColor.textMuted)
    }
    .padding(.vertical, 4)
  }

  private var stepSummary: String {
    if steps.isEmpty { return "Waiting for steps…" }
    var parts: [String] = ["\(steps.count) step\(steps.count == 1 ? "" : "s")"]
    let inProgress = self.inProgress
    let completed = self.completed
    if inProgress > 0 { parts.append("\(inProgress) running") }
    if completed > 0 && completed < steps.count { parts.append("\(completed) done") }
    if completed == steps.count { parts.append("complete") }
    return parts.joined(separator: " · ")
  }

  private var accessibilitySummary: String {
    var parts = ["Plan. \(stepSummary)."]
    if let body = card.body { parts.append(body) }
    for (idx, step) in steps.enumerated() {
      parts.append("Step \(idx + 1), \(statusLabel(for: normalize(step.status))). \(step.text)")
    }
    return parts.joined(separator: " ")
  }

  private enum NormalizedStatus {
    case pending, inProgress, completed, failed
  }

  private func normalize(_ raw: String) -> NormalizedStatus {
    switch raw.lowercased().replacingOccurrences(of: "_", with: "-") {
    case "completed", "done", "complete", "success": return .completed
    case "in-progress", "running", "active", "started": return .inProgress
    case "failed", "error", "cancelled", "canceled": return .failed
    default: return .pending
    }
  }

  private func tint(for status: NormalizedStatus) -> Color {
    switch status {
    case .pending: return ADEColor.textMuted
    case .inProgress: return ADEColor.workingText
    case .completed: return ADEColor.successText
    case .failed: return ADEColor.dangerText
    }
  }

  private func statusGlyph(for status: NormalizedStatus) -> Image {
    switch status {
    case .pending: return Image(systemName: "circle")
    case .inProgress: return Image(systemName: "circle.dotted")
    case .completed: return Image(systemName: "checkmark.circle.fill")
    case .failed: return Image(systemName: "xmark.circle.fill")
    }
  }

  private func statusLabel(for status: NormalizedStatus) -> String {
    switch status {
    case .pending: return "Pending"
    case .inProgress: return "In progress"
    case .completed: return "Done"
    case .failed: return "Failed"
    }
  }
}

/// An inline plan awaiting a decision. Keep the full source selectable,
/// including when the requested revision has an optional feedback field.
struct WorkPlanReviewCard: View {
  let plan: WorkPendingPlanApprovalModel
  let busy: Bool
  let onDecision: @MainActor (AgentChatApprovalDecision, String?) async -> Void
  /// Provider fallback for when the plan-approval detail carried no `source`.
  /// Usually the session provider.
  var fallbackProvider: String? = nil

  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.ctoBotAvatar) private var scout

  /// True while the "Reject & Revise" flow is open.
  @State private var rejectFlowVisible = false
  /// Optional feedback text the user can supply when rejecting.
  @State private var feedbackText = ""

  /// Resolved asking provider: the parsed plan source, else the session
  /// fallback. Drives the header verb, logo, and per-provider accent.
  private var resolvedProvider: String? {
    workCardAskerProvider(source: plan.source, fallbackProvider: fallbackProvider)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 8) {
        WorkPlanProviderHeader(plan: plan, fallbackProvider: fallbackProvider, showsChevron: false)
        Spacer(minLength: 0)
        WorkPlanComposerCopyButton(text: plan.planText, accessibilityCopyLabel: "Copy plan to clipboard")
      }
      if !plan.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        Text(plan.title)
          .font(.headline)
          .foregroundStyle(ADEColor.textPrimary)
      }
      Text(plan.planText)
        .font(.footnote.monospaced())
        .foregroundStyle(ADEColor.textPrimary)
        .lineSpacing(3)
        .frame(maxWidth: .infinity, alignment: .leading)
        .textSelection(.enabled)
        .padding(12)
        .background(ADEColor.recessedBackground, in: RoundedRectangle(cornerRadius: 10, style: .continuous))

      if rejectFlowVisible {
        WorkPlanRejectFeedbackSection(feedbackText: $feedbackText, busy: busy)
      }
      WorkPillWrapLayout(spacing: 8, lineSpacing: 6, wrapsBeforeCutting: true) {
        if rejectFlowVisible {
          WorkDecisionButton(
            title: "Send Rejection", icon: "arrow.up", tone: .decline,
            accessibilityLabel: "Confirm plan rejection"
          ) {
            let feedback = feedbackText.trimmingCharacters(in: .whitespacesAndNewlines)
            Task { await onDecision(.decline, feedback.isEmpty ? nil : feedback) }
          }
          WorkDecisionButton(title: "Cancel", tone: .neutral, accessibilityLabel: "Cancel rejection") {
            rejectFlowVisible = false
            feedbackText = ""
          }
        } else {
          WorkDecisionButton(
            title: "Approve & Implement", icon: "checkmark", tone: .accept,
            accessibilityLabel: "Approve plan and begin implementation"
          ) {
            Task { await onDecision(.accept, nil) }
          }
          WorkDecisionButton(
            title: "Reject & Revise", icon: "arrow.uturn.backward", tone: .neutral,
            accessibilityLabel: "Reject plan and request revisions"
          ) {
            rejectFlowVisible = true
          }
        }
      }
      .disabled(busy)
    }
    .padding(ADEKit.inset)
    .workTranscriptSurface(stripe: ADEColor.warningText)
    .animation(reduceMotion ? nil : .snappy, value: rejectFlowVisible)
    .accessibilityElement(children: .contain)
    .accessibilityLabel("\(workCardAskerName(scout, provider: resolvedProvider)) · Plan ready. \(plan.title). \(plan.planText.prefix(120))")
  }
}

struct WorkComposerBadgeCapsule<Content: View>: View {
  let tint: Color
  let spacing: CGFloat
  let strokeOpacity: Double
  let accessibilityLabel: String
  /// Nil on the phone, where a pill opens a sheet (the chevron says so). On a
  /// wide display a pill toggles the tools pane beside the thread: no
  /// chevron, and the pill of what the pane shows is drawn selected.
  let selection: Bool?
  let onOpen: () -> Void
  @ViewBuilder let content: () -> Content

  init(
    tint: Color,
    spacing: CGFloat = 7,
    strokeOpacity: Double = 0.22,
    accessibilityLabel: String,
    selection: Bool? = nil,
    onOpen: @escaping () -> Void,
    @ViewBuilder content: @escaping () -> Content
  ) {
    self.tint = tint
    self.spacing = spacing
    self.strokeOpacity = strokeOpacity
    self.accessibilityLabel = accessibilityLabel
    self.selection = selection
    self.onOpen = onOpen
    self.content = content
  }

  private var isSelected: Bool { selection == true }

  var body: some View {
    Button(action: onOpen) {
      HStack(spacing: spacing) {
        content()
        if selection == nil {
          Image(systemName: "chevron.up")
            .font(.system(size: 9, weight: .bold))
            .foregroundStyle(ADEColor.textMuted)
        }
      }
      .foregroundStyle(isSelected ? ADEColor.accent : tint)
      .padding(.horizontal, 10)
      .frame(minHeight: workChatComposerChipRowHeight)
      .workChatGlass(in: Capsule(style: .continuous), interactive: true)
      .background {
        if isSelected {
          Capsule(style: .continuous).fill(ADEColor.accent.opacity(0.16))
        }
      }
      .overlay(
        Capsule(style: .continuous)
          .stroke(isSelected ? ADEColor.accent.opacity(0.55) : tint.opacity(strokeOpacity), lineWidth: isSelected ? 1 : 0.75)
      )
      .contentShape(Capsule(style: .continuous))
    }
    .buttonStyle(.plain)
    .accessibilityLabel(accessibilityLabel)
    .accessibilityAddTraits(isSelected ? .isSelected : [])
  }
}

/// What the Chat info pill says: what is running right now, else how much
/// proof was filed. Nil (no pill) when neither: Chat info is then one tap away
/// in the ⋯ menu, not a pill.
struct WorkChatInfoPillModel: Equatable {
  /// Subagents and background work running now.
  var running: Int
  /// Proof artifacts filed in this chat.
  var proof: Int

  init?(running: Int, proof: Int, hasCitations: Bool = false) {
    guard running > 0 || proof > 0 || hasCitations else { return nil }
    self.running = running
    self.proof = proof
  }

  var label: String {
    running > 0 ? "\(running) running" : (proof > 0 ? "\(proof) proof" : "Proof")
  }

  var accessibilityLabel: String {
    var parts: [String] = []
    if running > 0 { parts.append("\(running) agent\(running == 1 ? "" : "s") running") }
    if proof > 0 { parts.append("\(proof) proof filed") }
    else if running == 0 { parts.append("Proof") }
    return "Chat info, " + parts.joined(separator: ", ")
  }
}

/// The Chat info pill above the composer (desktop's floating chat-actions
/// preview): only while something is going on.
struct WorkChatInfoActivePopup: View {
  let model: WorkChatInfoPillModel
  var isSelected: Bool? = nil
  let onOpen: () -> Void

  var body: some View {
    WorkComposerBadgeCapsule(
      tint: ADEColor.accent,
      spacing: 6,
      accessibilityLabel: model.accessibilityLabel,
      selection: isSelected,
      onOpen: onOpen
    ) {
      Image(systemName: model.running > 0 ? "flowchart.fill" : "photo.on.rectangle.angled")
        .font(.system(size: 13, weight: .semibold))
      Text(model.label)
        .font(.caption.weight(.semibold).monospacedDigit())
        .foregroundStyle(ADEColor.textPrimary)
        .lineLimit(1)
    }
  }
}

func workScheduledWorkIsActive(_ item: WorkScheduledWorkSnapshot) -> Bool {
  let status = item.status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  return !workScheduleItemIsEarlier(item)
    && ["scheduled", "paused", "running", "fired", "failed", "missed"].contains(status)
}

func workScheduledWorkActiveCount(_ snapshots: [WorkScheduledWorkSnapshot]) -> Int {
  snapshots.reduce(0) { count, item in
    count + (workScheduledWorkIsActive(item) ? 1 : 0)
  }
}

/// Unified Chat Info sheet: three ordered sections — Subagents, Background,
/// Schedule. Mirrors the desktop chat-info pane (`groupPaneSectionItems` +
/// `deriveScheduleItems` / `deriveBackgroundItems`). Empty sections are hidden;
/// a shared empty state renders only when all three are empty.
/// Which parts of Chat Info a surface shows. The sheet shows all of it; the
/// Duo's tools pane splits it into desktop's drawer tabs: Agents (subagents and
/// background work) and Info (tasks, schedule and sources).
struct WorkChatInfoSections: OptionSet, Equatable {
  let rawValue: Int
  static let agents = WorkChatInfoSections(rawValue: 1 << 0)
  static let info = WorkChatInfoSections(rawValue: 1 << 1)
  static let all: WorkChatInfoSections = [.agents, .info]

  var title: String {
    switch self {
    case .agents: return "Agents"
    case .info: return "Info"
    default: return "Chat Info"
    }
  }

  var emptyMessage: String {
    switch self {
    case .agents: return "No agents yet. Subagents and background work show up as the chat runs."
    case .info: return "Nothing here yet. Tasks, schedules and sources show up as the chat runs."
    default: return "Nothing here yet. Agents, tasks and sources show up as the chat runs."
    }
  }
}

/// A Chat Info section's label, icon and tone: desktop's `SECTION_ICON`.
struct WorkChatInfoSectionStyle {
  let title: String
  let symbol: String
  let tone: Color

  static let tasks = WorkChatInfoSectionStyle(title: "Tasks", symbol: "checklist", tone: ADEColor.warning)
  static let subagents = WorkChatInfoSectionStyle(title: "Subagents", symbol: "point.3.filled.connected.trianglepath.dotted", tone: ADEColor.accent)
  /// Chats in other lanes that report back here: the reverse of a child's
  /// "Reporting to" arrow (`arrow.turn.up.left`).
  static let managing = WorkChatInfoSectionStyle(title: "Managing", symbol: "arrow.turn.down.right", tone: ADEColor.accent)
  static let background = WorkChatInfoSectionStyle(title: "Background", symbol: "terminal", tone: ADEColor.seriesTokenCache)
  static let shells = WorkChatInfoSectionStyle(title: "Shells", symbol: "terminal.fill", tone: ADEColor.seriesTokenCache)
  static let schedule = WorkChatInfoSectionStyle(title: "Schedule", symbol: "clock", tone: ADEColor.info)
  static let proof = WorkChatInfoSectionStyle(title: "Proof", symbol: "photo.on.rectangle", tone: ADEColor.success)
  static let sources = WorkChatInfoSectionStyle(title: "Sources", symbol: "link", tone: ADEColor.tintGraph)
}

/// The rule between Chat Info's sections, and above its account row.
struct WorkChatInfoHairline: View {
  var body: some View {
    Rectangle()
      .fill(ADEColor.border.opacity(0.35))
      .frame(height: 0.5)
  }
}

/// Chat Info's "Set a goal" row (desktop `GoalCard` with no goal): a quiet
/// row that opens a field in place; Set goal sends it on one line.
struct WorkChatInfoSetGoalRow: View {
  /// A turn is running and the provider takes a goal between turns.
  var lockedReason: String? = nil
  let onSet: (String) -> Void
  @State private var editing = false
  @State private var draft = ""
  @FocusState private var fieldFocused: Bool

  private static let lineBreaks = try! NSRegularExpression(pattern: #"\s*[\r\n]+\s*"#)

  private var objective: String {
    Self.lineBreaks.stringByReplacingMatches(
      in: draft, range: NSRange(draft.startIndex..., in: draft), withTemplate: " "
    ).trimmingCharacters(in: .whitespacesAndNewlines)
  }

  var body: some View {
    if editing {
      VStack(alignment: .leading, spacing: 8) {
        HStack(spacing: 6) {
          Image(systemName: "target")
            .font(.system(size: 10, weight: .semibold))
            .foregroundStyle(ADEColor.warning)
          Text("New goal")
            .font(.caption2.weight(.semibold))
            .textCase(.uppercase)
            .foregroundStyle(ADEColor.textMuted)
        }
        TextField("e.g. All tests pass", text: $draft, axis: .vertical)
          .lineLimit(1...4)
          .font(.subheadline)
          .focused($fieldFocused)
          .padding(10)
          .background(ADEColor.border.opacity(0.18), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
          .accessibilityIdentifier("Work.ChatInfo.GoalField")
        HStack(spacing: 12) {
          Spacer(minLength: 0)
          Button("Cancel") {
            editing = false
            draft = ""
          }
          .font(.subheadline)
          .foregroundStyle(ADEColor.textSecondary)
          .frame(minHeight: 44)
          Button("Set goal") {
            let text = objective
            guard !text.isEmpty else { return }
            ADEHaptics.light()
            onSet(text)
            editing = false
            draft = ""
          }
          .font(.subheadline.weight(.semibold))
          .disabled(objective.isEmpty || lockedReason != nil)
          .frame(minHeight: 44)
        }
        if let lockedReason {
          Text(lockedReason)
            .font(.caption)
            .foregroundStyle(ADEColor.textMuted)
        }
      }
      .onAppear { fieldFocused = true }
    } else {
      Button {
        editing = true
      } label: {
        HStack(spacing: 6) {
          Image(systemName: "plus")
            .font(.system(size: 11, weight: .bold))
            .foregroundStyle(ADEColor.warning)
          Text("Set a goal")
            .font(.subheadline)
            .foregroundStyle(ADEColor.textSecondary)
          Spacer(minLength: 0)
          if lockedReason != nil {
            Text("after this turn")
              .font(.caption)
              .foregroundStyle(ADEColor.textMuted)
          }
        }
        .frame(minHeight: 44)
        .contentShape(Rectangle())
        .opacity(lockedReason == nil ? 1 : 0.55)
      }
      .buttonStyle(.plain)
      .disabled(lockedReason != nil)
      .accessibilityHint(lockedReason ?? "The agent keeps working across turns until it is true.")
      .accessibilityIdentifier("Work.ChatInfo.SetGoal")
    }
  }
}

/// Nothing live, only finished rows: the section folds to its header line
/// ("Subagents · 2 done"), which opens the finished list (desktop's
/// `onlyEarlier`). The finished count, or nil when the section does not fold.
private func workChatInfoFoldedCount<Item>(_ partition: (active: [Item], earlier: [Item], clearedCount: Int)) -> Int? {
  partition.active.isEmpty && !partition.earlier.isEmpty ? partition.earlier.count : nil
}

/// The Chat info sheet's own navigation stack, and its absence in a pane.
private struct WorkChatInfoStackChrome: ViewModifier {
  let embedded: Bool
  let title: String

  func body(content: Content) -> some View {
    if embedded {
      content
    } else {
      NavigationStack {
        content
          .navigationTitle(title)
          .navigationBarTitleDisplayMode(.inline)
      }
    }
  }
}

struct WorkChatInfoDetailsSheet: View {
  var sections: WorkChatInfoSections = .all
  let sessionId: String
  let subagentSnapshots: [WorkSubagentSnapshot]
  /// Child chats in another lane that report back (`WorkChatChildRoster.managedIds`):
  /// their rows go under Managing, not Subagents.
  var managedChildIds: Set<String> = []
  /// Optional Lead configuration for this chat, used to enrich the Managing section.
  var leadConfig: SessionLeadConfig? = nil
  /// On a Lead's chat, a helper failure before this instant is history: its row
  /// files under Done (`workLeadFailuresSettledAt`).
  var failuresSettledAt: Date? = nil
  /// Optional lane display names keyed by managed child session id.
  var managedLaneNamesById: [String: String] = [:]
  let scheduledWorkSnapshots: [WorkScheduledWorkSnapshot]
  let scheduledWorkPaused: Bool
  let nextWakeAt: String?
  let provider: String?
  let sessionModel: String?
  let sourceRefs: [AgentChatSourceRef]
  let omittedSourceRefCount: Int
  let taskList: WorkChatTaskListSnapshot?
  var onResolveSourceFavicons: (([String]) async throws -> [String: String])? = nil
  @Binding var expandedTaskIds: Set<String>
  let onSelect: @MainActor (WorkSubagentSnapshot) async -> Void
  let onCancelScheduledWork: (@MainActor (WorkScheduledWorkSnapshot) async -> Void)?
  let onSetScheduledWorkPaused: (@MainActor (Bool) async -> Void)?
  /// The chat's event waits, listed in Schedule. Nil: nothing to ask.
  var eventWaitSource: WorkEventWaitSource? = nil
  var onStopTask: (@MainActor (String) async -> Void)? = nil
  /// The chat's proof, as desktop's drawer shows it between the agents and
  /// the sources: the latest few, and the way into all of it.
  var proof: [ComputerUseArtifactSummary] = []
  private let showsProofSection: Bool
  var onShowProof: (() -> Void)? = nil
  /// Inside the Duo's tools pane: no navigation stack of its own (it would
  /// take over the chat's title and rail); the pane header names it.
  var embedded = false
  /// Pinned below the sections and never scrolled away: the chat's account
  /// row (desktop's drawer footer). Shown with the empty line too.
  var accountFooter: AnyView? = nil
  /// "Set a goal" at the top of Info (desktop `GoalCard` with no goal): set
  /// only when the chat's provider has goals, its machine takes
  /// `chat.setGoal`, and no goal is in force (the composer chip holds a live one).
  var onSetGoal: ((String) -> Void)? = nil
  /// Set while a turn runs on a provider that takes a goal between turns.
  var setGoalLockedReason: String? = nil
  /// The chat's team board entry (`WorkTeamBoardEntry`); draws nothing when the chat runs no team.
  var teamEntry: AnyView? = nil
  let shells: [TerminalSessionSummary]
  let onOpenShell: ((TerminalSessionSummary) -> Void)?
  @State private var shellLimit = 8
  @SavedSetting private var paneUiRaw: String
  @SavedSetting private var paneClearedRaw: String
  @State private var showAllSections: Set<String> = []
  @State private var schedulePauseMutationInFlight = false
  @StateObject private var eventWaits = WorkEventWaitsModel()
  @Environment(\.scenePhase) private var scenePhase
  @State private var showAllSources = false
  @State private var showAllTasks = false
  @State private var sourceFavicons: [String: String] = [:]
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  // Mirrors SUBAGENTS_ACTIVE_CAP / BACKGROUND_ACTIVE_CAP / SCHEDULE_ACTIVE_CAP,
  // the pane storage-key/empty-state shapes, and the section-hint format in
  // apps/desktop/src/shared/chatSubagents.ts + ChatSubagentsPanel.tsx — keep
  // the twins in sync when changing any of them.
  private let subagentsCap = 12
  private let backgroundCap = 8
  private let scheduleCap = 10

  init(
    sections: WorkChatInfoSections = .all,
    sessionId: String,
    subagentSnapshots: [WorkSubagentSnapshot],
    managedChildIds: Set<String> = [],
    leadConfig: SessionLeadConfig? = nil,
    failuresSettledAt: Date? = nil,
    managedLaneNamesById: [String: String] = [:],
    scheduledWorkSnapshots: [WorkScheduledWorkSnapshot],
    scheduledWorkPaused: Bool,
    nextWakeAt: String?,
    provider: String?,
    expandedTaskIds: Binding<Set<String>>,
    sessionModel: String? = nil,
    sourceRefs: [AgentChatSourceRef] = [],
    omittedSourceRefCount: Int = 0,
    taskList: WorkChatTaskListSnapshot? = nil,
    onResolveSourceFavicons: (([String]) async throws -> [String: String])? = nil,
    onSelect: @escaping @MainActor (WorkSubagentSnapshot) async -> Void,
    onCancelScheduledWork: (@MainActor (WorkScheduledWorkSnapshot) async -> Void)? = nil,
    onSetScheduledWorkPaused: (@MainActor (Bool) async -> Void)? = nil,
    eventWaitSource: WorkEventWaitSource? = nil,
    onStopTask: (@MainActor (String) async -> Void)? = nil,
    proof: [ComputerUseArtifactSummary] = [],
    hasProofCitations: Bool = false,
    onShowProof: (() -> Void)? = nil,
    embedded: Bool = false,
    accountFooter: AnyView? = nil,
    onSetGoal: ((String) -> Void)? = nil,
    setGoalLockedReason: String? = nil,
    teamEntry: AnyView? = nil,
    shells: [TerminalSessionSummary] = [],
    onOpenShell: ((TerminalSessionSummary) -> Void)? = nil
  ) {
    self.shells = sections.contains(.info) ? shells : []
    self.onOpenShell = onOpenShell
    self.accountFooter = accountFooter
    self.teamEntry = sections.contains(.agents) ? teamEntry : nil
    self.onSetGoal = sections.contains(.info) ? onSetGoal : nil
    self.setGoalLockedReason = setGoalLockedReason
    self.proof = sections.contains(.agents) ? proof : []
    self.showsProofSection = sections.contains(.agents) && (!proof.isEmpty || (hasProofCitations && onShowProof != nil))
    self.onShowProof = onShowProof
    self.embedded = embedded
    self.sections = sections
    self.sessionId = sessionId
    self.subagentSnapshots = subagentSnapshots
    self.managedChildIds = managedChildIds
    self.leadConfig = leadConfig
    self.failuresSettledAt = failuresSettledAt
    self.managedLaneNamesById = managedLaneNamesById
    self.scheduledWorkSnapshots = scheduledWorkSnapshots
    self.scheduledWorkPaused = scheduledWorkPaused
    self.nextWakeAt = nextWakeAt
    self.provider = provider
    self.sessionModel = sessionModel
    // Tasks and sources are Info; a surface showing Agents only drops them here
    // so every section below reads one source of truth.
    let showsInfo = sections.contains(.info)
    self.sourceRefs = showsInfo ? sourceRefs : []
    self.omittedSourceRefCount = showsInfo ? max(0, omittedSourceRefCount) : 0
    self.taskList = showsInfo ? taskList : nil
    self.onResolveSourceFavicons = onResolveSourceFavicons
    self._expandedTaskIds = expandedTaskIds
    self.onSelect = onSelect
    self.onCancelScheduledWork = onCancelScheduledWork
    self.onSetScheduledWorkPaused = onSetScheduledWorkPaused
    self.eventWaitSource = sections.contains(.info) ? eventWaitSource : nil
    self.onStopTask = onStopTask
    self._paneUiRaw = SavedSetting(
      wrappedValue: #"{"collapsed":{},"earlier":{}}"#,
      "ade.chat.paneUi.v1:\(sessionId)"
    )
    self._paneClearedRaw = SavedSetting(
      wrappedValue: #"{"subagents":[],"managing":[],"background":[],"schedule":[]}"#,
      "ade.chat.paneCleared.v1:\(sessionId)"
    )
  }

  /// Real subagents only (command-shaped historical snapshots are classified
  /// out via the shared background-shell predicate), foreground + background
  /// merged into one list. Source order is stable; terminal rows move into the
  /// Earlier partition without reordering survivors.
  private var subagents: [WorkSubagentSnapshot] {
    guard sections.contains(.agents) else { return [] }
    return workChatInfoSubagents(subagentSnapshots).filter { !isManaged($0) }
  }

  /// Chats in other lanes that report back to this chat, listed under Managing.
  private var managed: [WorkSubagentSnapshot] {
    guard sections.contains(.agents), !managedChildIds.isEmpty else { return [] }
    return workChatInfoSubagents(subagentSnapshots).filter(isManaged)
  }

  private func isManaged(_ snapshot: WorkSubagentSnapshot) -> Bool {
    guard let childId = workChatInfoChildSessionId(snapshot) else { return false }
    return managedChildIds.contains(childId)
  }

  private var backgroundItems: [WorkScheduledWorkSnapshot] {
    guard sections.contains(.agents) else { return [] }
    return workChatInfoBackgroundItems(scheduledWorkSnapshots)
  }

  private var scheduleItems: [WorkScheduledWorkSnapshot] {
    guard sections.contains(.info) else { return [] }
    return workChatInfoScheduleItems(scheduledWorkSnapshots)
  }

  /// Schedule holds the event waits too, and shows for waits alone.
  private var hasSchedule: Bool {
    !scheduleItems.isEmpty || !eventWaits.rows.isEmpty || eventWaits.failed
  }

  private var isEmpty: Bool {
    subagents.isEmpty && managed.isEmpty && backgroundItems.isEmpty && !hasSchedule
      && sourceRefs.isEmpty && omittedSourceRefCount == 0
      && taskList == nil && !showsProofSection && shells.isEmpty
      && !(leadConfig != nil && sections.contains(.agents))
  }

  private var nextWakeLabel: String? {
    guard !scheduledWorkPaused,
          scheduleItems.contains(where: { workScheduledWorkIsActive($0) && !workScheduledWorkIsPaused($0.status) }),
          let nextWakeAt = workScheduledWorkText(nextWakeAt)
    else { return nil }
    return "Next wake · \(relativeTimestamp(nextWakeAt))"
  }

  private var scheduleHeaderAccessory: AnyView? {
    // A pause holds event waits too, so a paused chat with waits alone can resume.
    guard scheduledWorkPaused || (!scheduleItems.isEmpty && onSetScheduledWorkPaused != nil) else { return nil }
    return AnyView(
      HStack(spacing: 6) {
        if scheduledWorkPaused {
          Text("Paused")
            .font(.caption2.weight(.semibold))
            .foregroundStyle(ADEColor.textMuted)
        }
        if let onSetScheduledWorkPaused {
          Button {
            guard !schedulePauseMutationInFlight else { return }
            schedulePauseMutationInFlight = true
            Task { @MainActor in
              await onSetScheduledWorkPaused(!scheduledWorkPaused)
              schedulePauseMutationInFlight = false
            }
          } label: {
            Group {
              if schedulePauseMutationInFlight {
                ProgressView().controlSize(.mini)
              } else {
                Image(systemName: scheduledWorkPaused ? "play.fill" : "pause.fill")
                  .font(.caption2.weight(.bold))
              }
            }
            .frame(width: 44, height: 44)
          }
          .buttonStyle(.plain)
          .foregroundStyle(ADEColor.textMuted)
          .disabled(schedulePauseMutationInFlight)
          .accessibilityLabel(scheduledWorkPaused ? "Resume scheduled work for this chat" : "Pause scheduled work for this chat")
        }
      }
    )
  }

  private func jsonObject(_ raw: String) -> [String: Any] {
    guard let data = raw.data(using: .utf8),
          let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      return [:]
    }
    return object
  }

  private func jsonString(_ object: [String: Any], fallback: String) -> String {
    guard JSONSerialization.isValidJSONObject(object),
          let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]),
          let value = String(data: data, encoding: .utf8) else {
      return fallback
    }
    return value
  }

  private func paneFlag(_ field: String, section: String) -> Bool {
    let object = jsonObject(paneUiRaw)
    let values = object[field] as? [String: Any]
    return values?[section] as? Bool ?? false
  }

  private func setPaneFlag(_ field: String, section: String, value: Bool) {
    var object = jsonObject(paneUiRaw)
    var values = object[field] as? [String: Any] ?? [:]
    values[section] = value
    object[field] = values
    paneUiRaw = jsonString(object, fallback: #"{"collapsed":{},"earlier":{}}"#)
  }

  private func clearedIds(_ section: String) -> Set<String> {
    let object = jsonObject(paneClearedRaw)
    return Set((object[section] as? [String] ?? []).filter { !$0.isEmpty })
  }

  private func clear(_ section: String, ids: [String]) {
    var object = jsonObject(paneClearedRaw)
    let existing = object[section] as? [String] ?? []
    object[section] = (existing + ids).reduce(into: [String]()) { result, id in
      if !id.isEmpty, !result.contains(id) { result.append(id) }
    }
    for key in ["subagents", "managing", "background", "schedule"] where object[key] == nil {
      object[key] = []
    }
    paneClearedRaw = jsonString(object, fallback: #"{"subagents":[],"managing":[],"background":[],"schedule":[]}"#)
  }

  private func restore(_ section: String) {
    var object = jsonObject(paneClearedRaw)
    object[section] = []
    for key in ["subagents", "managing", "background", "schedule"] where object[key] == nil {
      object[key] = []
    }
    paneClearedRaw = jsonString(object, fallback: #"{"subagents":[],"managing":[],"background":[],"schedule":[]}"#)
  }

  private func withPaneAnimation(_ changes: () -> Void) {
    withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.18), changes)
  }

  private func partitionSubagents(
    _ items: [WorkSubagentSnapshot],
    section: String = "subagents"
  ) -> (active: [WorkSubagentSnapshot], earlier: [WorkSubagentSnapshot], clearedCount: Int) {
    let cleared = clearedIds(section)
    let pinned = expandedTaskIds
    var active: [WorkSubagentSnapshot] = []
    var earlier: [WorkSubagentSnapshot] = []
    var clearedCount = 0
    for item in items {
      // A thread that asks again comes back after a Clear.
      if pinned.contains(item.taskId) || item.needsInput {
        active.append(item)
      } else if cleared.contains(item.taskId) {
        clearedCount += 1
      } else if workSubagentIsEarlier(item) || workSubagentFailureIsSettled(item, settledAt: failuresSettledAt) {
        earlier.append(item)
      } else {
        active.append(item)
      }
    }
    return (active, earlier, clearedCount)
  }

  /// A section with a thread that needs the person stays open, also when it was collapsed before.
  private func canCollapseThreads(active: [WorkSubagentSnapshot], earlier: [WorkSubagentSnapshot]) -> Bool {
    if active.contains(where: { $0.needsInput }) { return false }
    return !earlier.isEmpty || active.count > subagentsCap
  }

  private func partitionScheduled(
    _ items: [WorkScheduledWorkSnapshot],
    section: String,
    isEarlier: (WorkScheduledWorkSnapshot) -> Bool
  ) -> (active: [WorkScheduledWorkSnapshot], earlier: [WorkScheduledWorkSnapshot], clearedCount: Int) {
    let cleared = clearedIds(section)
    var active: [WorkScheduledWorkSnapshot] = []
    var earlier: [WorkScheduledWorkSnapshot] = []
    var clearedCount = 0
    for item in items {
      if cleared.contains(item.id) {
        clearedCount += 1
      } else if isEarlier(item) {
        earlier.append(item)
      } else {
        active.append(item)
      }
    }
    return (active, earlier, clearedCount)
  }

  private func capped<T>(_ items: [T], cap: Int, showAll: Bool, isExempt: (T) -> Bool) -> (visible: [T], hiddenCount: Int) {
    guard !showAll, items.count > cap else { return (items, 0) }
    let visible = items.enumerated().compactMap { index, item in
      index < cap || isExempt(item) ? item : nil
    }
    return (visible, items.count - visible.count)
  }

  private func sectionHint(active: Int, earlier: Int, hidden: Int, running: Int, failed: Int) -> String {
    // Every row the section lists (live plus the "Done (n)" group): a
    // bare active count read "0" above two completed subagents.
    running > 0 && failed > 0 ? "\(running) running · \(failed) failed" : "\(active + earlier)"
  }

  /// The Schedule header's count, with the event waits in it.
  private func scheduleHint(active: [WorkScheduledWorkSnapshot], earlierCount: Int, hidden: Int) -> String {
    let failedWaits = eventWaits.rows.count { $0.isFailed }
    let failed = active.count { $0.status.lowercased() == "failed" } + failedWaits
    let running = active.count { $0.status.lowercased() == "running" }
    var hint = sectionHint(
      active: active.count + eventWaits.rows.count,
      earlier: earlierCount,
      hidden: hidden,
      running: running,
      failed: failed
    )
    if failedWaits > 0, running == 0 { hint += " · \(failed) failed" }
    if eventWaits.failed { hint += " · not refreshed" }
    return hint
  }

  private var eventWaitReadKey: [String]? {
    eventWaitSource.map { [$0.sessionId, $0.connection] }
  }

  private func eventWaitCancel(_ wait: AgentChatEventWait) -> (@MainActor () async -> Void)? {
    guard let source = eventWaitSource, source.cancel != nil else { return nil }
    return { await eventWaits.cancel(wait, source: source) }
  }

  /// Schedule's event waits, above its timed work. Kept out of `body`, which
  /// the compiler can no longer type-check with them in it.
  @ViewBuilder
  private func eventWaitRows(_ waits: [AgentChatEventWait]) -> some View {
    if eventWaits.failed {
      WorkEventWaitsReadNotice(hasRows: !eventWaits.rows.isEmpty) {
        Task { await eventWaits.refresh(eventWaitSource) }
      }
    }
    ForEach(waits) { wait in
      WorkEventWaitRow(
        wait: wait,
        cancelFailed: eventWaits.cancelFailedId == wait.id,
        onCancel: eventWaitCancel(wait)
      )
    }
  }

  var body: some View {
    let subagentPartition = partitionSubagents(subagents)
    let managedPartition = partitionSubagents(managed, section: "managing")
    let backgroundPartition = partitionScheduled(backgroundItems, section: "background", isEarlier: workBackgroundItemIsEarlier)
    let schedulePartition = partitionScheduled(scheduleItems, section: "schedule", isEarlier: workScheduleItemIsEarlier)
    let visibleSubagents = capped(subagentPartition.active, cap: subagentsCap, showAll: showAllSections.contains("subagents")) {
      $0.needsInput || $0.status == .failed || expandedTaskIds.contains($0.taskId)
    }
    let visibleManaged = capped(managedPartition.active, cap: subagentsCap, showAll: showAllSections.contains("managing")) {
      $0.needsInput || $0.status == .failed || expandedTaskIds.contains($0.taskId)
    }
    let visibleBackground = capped(backgroundPartition.active, cap: backgroundCap, showAll: showAllSections.contains("background")) {
      $0.status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "failed"
    }
    let visibleWaits = capped(eventWaits.rows, cap: scheduleCap, showAll: showAllSections.contains("schedule")) { $0.isFailed }
    let visibleSchedule = capped(schedulePartition.active, cap: max(0, scheduleCap - visibleWaits.visible.count), showAll: showAllSections.contains("schedule")) {
      $0.status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "failed"
    }
    Group {
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 0) {
          if let teamEntry {
            teamEntry
          }
          if let onSetGoal {
            WorkChatInfoSetGoalRow(lockedReason: setGoalLockedReason, onSet: onSetGoal)
              .padding(.top, 6)
              .padding(.bottom, isEmpty ? 0 : 10)
            if !isEmpty {
              WorkChatInfoHairline()
            }
          }
          if isEmpty {
            Text(sections.emptyMessage)
              .font(.footnote)
              .foregroundStyle(ADEColor.textMuted)
              .padding(.vertical, 16)
          } else {
            // Desktop order (ChatActionsDrawerPanel): tasks, subagents,
            // background, schedule, sources. A hairline separates sections;
            // rows sit on the sheet itself.
            if let taskList {
              infoSection(first: true) {
                VStack(alignment: .leading, spacing: 6) {
                  plainHeader(.tasks, hint: "\(taskList.completedCount)/\(taskList.items.count)")
                  ForEach(visibleTaskItems) { item in
                    WorkChatTaskListItemRow(item: item)
                  }
                  if !showAllTasks && taskList.items.count > taskPreviewCount {
                    quietButton("Show \(taskList.items.count - taskPreviewCount) more") { showAllTasks = true }
                  }
                }
              }
            }
            if !subagents.isEmpty {
              infoSection(first: taskList == nil) {
                section(
                  style: .subagents,
                  foldedCount: workChatInfoFoldedCount(subagentPartition),
                  hint: sectionHint(
                    active: subagentPartition.active.count,
                    earlier: subagentPartition.earlier.count,
                    hidden: subagentPartition.clearedCount,
                    running: subagentPartition.active.count { $0.status == .running && !$0.needsInput },
                    failed: subagentPartition.active.count { $0.status == .failed }
                  ),
                  key: "subagents",
                  collapsible: canCollapseThreads(active: subagentPartition.active, earlier: subagentPartition.earlier),
                  clearIds: subagentPartition.earlier.map(\.taskId),
                  clearedCount: subagentPartition.clearedCount,
                  allClear: subagentPartition.active.isEmpty && subagentPartition.earlier.isEmpty && subagentPartition.clearedCount > 0
                ) {
                  scalableSectionBody(title: "Subagents", sectionKey: "subagents", spacing: 2, partition: subagentPartition, visible: visibleSubagents) { snapshot, _ in subagentRow(snapshot) }
                }
              }
            }
            if let leadConfig, sections.contains(.agents) {
              infoSection(first: taskList == nil && subagents.isEmpty) {
                HStack(spacing: 10) {
                  LeadAvatarView(
                    lead: leadConfig,
                    seed: sessionId,
                    appearance: managedPartition.active.contains(where: { $0.status == .running }) ? .working : .resting,
                    size: 32,
                    animated: false
                  )
                  VStack(alignment: .leading, spacing: 2) {
                    Text("\(Brand.name) Lead")
                      .font(.subheadline.weight(.semibold))
                      .foregroundStyle(ADEColor.textPrimary)
                    Text("Runs other chats for you")
                      .font(.caption2)
                      .foregroundStyle(ADEColor.textMuted)
                  }
                  Spacer(minLength: 0)
                  if !managed.isEmpty {
                    Text("\(managed.count) chat\(managed.count == 1 ? "" : "s")")
                      .font(.caption2.monospacedDigit().weight(.semibold))
                      .foregroundStyle(ADEColor.accent)
                      .padding(.horizontal, 8)
                      .padding(.vertical, 3)
                      .background(ADEColor.accent.opacity(0.12), in: Capsule())
                  }
                }
              }
            }
            if !managed.isEmpty {
              infoSection(first: taskList == nil && subagents.isEmpty && leadConfig == nil) {
                section(
                  style: .managing,
                  foldedCount: workChatInfoFoldedCount(managedPartition),
                  hint: sectionHint(
                    active: managedPartition.active.count,
                    earlier: managedPartition.earlier.count,
                    hidden: managedPartition.clearedCount,
                    running: managedPartition.active.count { $0.status == .running && !$0.needsInput },
                    failed: managedPartition.active.count { $0.status == .failed }
                  ),
                  key: "managing",
                  collapsible: canCollapseThreads(active: managedPartition.active, earlier: managedPartition.earlier),
                  clearIds: managedPartition.earlier.map(\.taskId),
                  clearedCount: managedPartition.clearedCount,
                  allClear: managedPartition.active.isEmpty && managedPartition.earlier.isEmpty && managedPartition.clearedCount > 0
                ) {
                  scalableSectionBody(title: "Managing", sectionKey: "managing", spacing: 2, partition: managedPartition, visible: visibleManaged) { snapshot, _ in
                    VStack(alignment: .leading, spacing: 2) {
                      subagentRow(snapshot)
                      if let childId = workChatInfoChildSessionId(snapshot),
                         let laneLabel = managedLaneNamesById[childId],
                         !laneLabel.isEmpty {
                        HStack(spacing: 4) {
                          Image(systemName: "arrow.triangle.branch")
                            .font(.system(size: 9, weight: .semibold))
                          Text(laneLabel)
                            .font(.caption2)
                            .lineLimit(1)
                        }
                        .foregroundStyle(ADEColor.textMuted)
                        .padding(.leading, 26)
                        .padding(.bottom, 2)
                      }
                    }
                  }
                }
              }
            }
            if !backgroundItems.isEmpty {
              infoSection(first: taskList == nil && subagents.isEmpty && managed.isEmpty) {
                section(
                  style: .background,
                  foldedCount: workChatInfoFoldedCount(backgroundPartition),
                  hint: sectionHint(
                    active: backgroundPartition.active.count,
                    earlier: backgroundPartition.earlier.count,
                    hidden: backgroundPartition.clearedCount,
                    running: backgroundPartition.active.count { $0.status.lowercased() == "running" },
                    failed: backgroundPartition.active.count { $0.status.lowercased() == "failed" }
                  ),
                  key: "background",
                  collapsible: !backgroundPartition.earlier.isEmpty || backgroundPartition.active.count > backgroundCap,
                  clearIds: backgroundPartition.earlier.map(\.id),
                  clearedCount: backgroundPartition.clearedCount,
                  allClear: backgroundPartition.active.isEmpty && backgroundPartition.earlier.isEmpty && backgroundPartition.clearedCount > 0
                ) {
                  scalableSectionBody(title: "Background", sectionKey: "background", spacing: 2, partition: backgroundPartition, visible: visibleBackground) { item, _ in
                    WorkBackgroundWorkRow(
                      item: item,
                      onStop: onStopTask.flatMap { stop in
                        guard workBackgroundCanStopTask(item), let taskId = item.sourceTaskId else { return nil }
                        return { Task { await stop(taskId) } }
                      }
                    )
                  }
                }
              }
            }
            if hasSchedule {
              let hasWaits = !eventWaits.rows.isEmpty || eventWaits.failed
              infoSection(first: taskList == nil && subagents.isEmpty && managed.isEmpty && backgroundItems.isEmpty) {
                section(
                  style: .schedule,
                  foldedCount: hasWaits ? nil : workChatInfoFoldedCount(schedulePartition),
                  hint: scheduleHint(
                    active: schedulePartition.active,
                    earlierCount: schedulePartition.earlier.count,
                    hidden: schedulePartition.clearedCount
                  ),
                  key: "schedule",
                  collapsible: hasWaits || !schedulePartition.earlier.isEmpty || schedulePartition.active.count > scheduleCap,
                  clearIds: schedulePartition.earlier.map(\.id),
                  clearedCount: schedulePartition.clearedCount,
                  allClear: !hasWaits && schedulePartition.active.isEmpty && schedulePartition.earlier.isEmpty && schedulePartition.clearedCount > 0,
                  headerAccessory: scheduleHeaderAccessory
                ) {
                  VStack(alignment: .leading, spacing: 4) {
                    if let nextWakeLabel {
                      Label(nextWakeLabel, systemImage: "alarm")
                        .font(.caption2)
                        .foregroundStyle(ADEColor.textMuted)
                    }
                    eventWaitRows(visibleWaits.visible)
                    scalableSectionBody(
                      title: "Schedule", sectionKey: "schedule", spacing: 2, partition: schedulePartition,
                      visible: (visibleSchedule.visible, visibleSchedule.hiddenCount + visibleWaits.hiddenCount),
                      showsAllClear: !hasWaits, onlyEarlierFolds: !hasWaits
                    ) { item, isEarlier in
                      if isEarlier && workScheduleItemIsFiredOneShotWakeup(item) {
                        WorkScheduledWorkRow(item: item).opacity(0.55).allowsHitTesting(false)
                      } else {
                        WorkScheduledWorkRow(
                          item: item,
                          schedulesPaused: scheduledWorkPaused && !isEarlier,
                          onCancel: onCancelScheduledWork.map { cancel -> @MainActor @Sendable () async -> Void in
                            { await cancel(item) }
                          }
                        )
                      }
                    }
                  }
                }
              }
            }
            if showsProofSection {
              infoSection(first: taskList == nil && subagents.isEmpty && managed.isEmpty && backgroundItems.isEmpty && !hasSchedule) {
                proofSection
              }
            }
            if !sourceRefs.isEmpty || omittedSourceRefCount > 0 {
              infoSection(first: taskList == nil && subagents.isEmpty && managed.isEmpty && backgroundItems.isEmpty && !hasSchedule && !showsProofSection) {
                VStack(alignment: .leading, spacing: 6) {
                  plainHeader(.sources, hint: "\(sourceRefs.count + omittedSourceRefCount)")
                  ForEach(Array(visibleSourceRefs), id: \.self) { source in
                    WorkChatSourceRowView(source: source, faviconDataURL: sourceFavicon(for: source))
                  }
                  if !showAllSources && sourceRefs.count > sourcePreviewCount {
                    quietButton("Show \(sourceRefs.count - sourcePreviewCount) more") { showAllSources = true }
                  }
                  if omittedSourceRefCount > 0 {
                    Text("\(omittedSourceRefCount) additional source references were omitted from mobile sync.")
                      .font(.caption2)
                      .foregroundStyle(ADEColor.textMuted)
                      .fixedSize(horizontal: false, vertical: true)
                  }
                }
              }
            }
            if !shells.isEmpty, let onOpenShell {
              infoSection(first: taskList == nil && subagents.isEmpty && managed.isEmpty && backgroundItems.isEmpty && !hasSchedule && !showsProofSection && sourceRefs.isEmpty && omittedSourceRefCount == 0) {
                shellSection(open: onOpenShell)
              }
            }
          }
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 16)
      }
      .scrollIndicators(.hidden)
      .safeAreaInset(edge: .bottom, spacing: 0) {
        if let accountFooter {
          accountFooter
            .background(workChatCanvasBackground.ignoresSafeArea(edges: .bottom))
        }
      }
      .background(workChatCanvasBackground.ignoresSafeArea())
      .task(id: visibleSourceHosts.joined(separator: "|")) {
        guard !visibleSourceHosts.isEmpty, let onResolveSourceFavicons else { return }
        do {
          let resolved = try await onResolveSourceFavicons(visibleSourceHosts)
          guard !Task.isCancelled else { return }
          sourceFavicons.merge(resolved) { _, latest in latest }
        } catch {
          // The domain initial remains as the icon if the host is offline or
          // the paired runtime does not advertise this command yet.
        }
      }
    }
    // Read on open, when the computer comes back, on a change it reports, and
    // on a return to the app, which can have missed one.
    .task(id: eventWaitReadKey) { await eventWaits.refresh(eventWaitSource) }
    .task(id: eventWaits.nextHide) {
      guard let hides = eventWaits.nextHide else { return }
      try? await Task.sleep(for: .seconds(max(0, hides.timeIntervalSinceNow) + 1))
      if !Task.isCancelled { eventWaits.hideOld() }
    }
    .onReceive(NotificationCenter.default.publisher(for: .workEventWaitsChanged)) { note in
      guard let source = eventWaitSource, note.userInfo?["sessionId"] as? String == source.sessionId else { return }
      Task { await eventWaits.refresh(source) }
    }
    .onChange(of: scenePhase) { _, phase in
      guard phase == .active, let eventWaitSource else { return }
      Task { await eventWaits.refresh(eventWaitSource) }
    }
    .modifier(WorkChatInfoStackChrome(embedded: embedded, title: sections.title))
  }

  /// Proof: the latest few, newest first, each opening the Proof view, which
  /// holds the rest.
  private var proofSection: some View {
    VStack(alignment: .leading, spacing: 6) {
      plainHeader(.proof, hint: proof.isEmpty ? "" : "\(proof.count)")
      let latest = proof.sorted { $0.createdAt > $1.createdAt }.prefix(3)
      ForEach(Array(latest), id: \.id) { artifact in
        let row = WorkProofRowModel(artifact: artifact)
        Button {
          onShowProof?()
        } label: {
          HStack(spacing: 10) {
            Image(systemName: row.isVideo ? "video" : "photo")
              .font(.system(size: 12, weight: .medium))
              .foregroundStyle(ADEColor.success)
              .frame(width: 26, height: 26)
              .background(ADEColor.success.opacity(0.12), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            VStack(alignment: .leading, spacing: 1) {
              Text(row.title)
                .font(.footnote)
                .foregroundStyle(ADEColor.textPrimary)
              Text(row.subtitle)
                .font(.caption2)
                .foregroundStyle(ADEColor.textMuted)
            }
            .lineLimit(1)
            Spacer(minLength: 0)
          }
          .frame(minHeight: 36)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(onShowProof == nil)
        .accessibilityLabel(row.accessibilityLabel)
      }
      if let onShowProof {
        quietButton(proof.count > 3 ? "Show all \(proof.count)" : "Open proof", action: onShowProof)
      }
    }
  }

  private let sourcePreviewCount = 3
  private let taskPreviewCount = 12

  private var visibleSourceRefs: [AgentChatSourceRef] {
    showAllSources ? sourceRefs : Array(sourceRefs.prefix(sourcePreviewCount))
  }

  private var visibleSourceHosts: [String] {
    Array(Set(visibleSourceRefs.compactMap { source in
      guard let raw = source.url,
            let components = URLComponents(string: raw),
            let scheme = components.scheme?.lowercased(),
            scheme == "http" || scheme == "https",
            components.user == nil,
            components.password == nil,
            let host = components.host?.lowercased(),
            !host.isEmpty else { return nil }
      return host
    })).sorted()
  }

  private func sourceFavicon(for source: AgentChatSourceRef) -> String? {
    guard let raw = source.url,
          let host = URLComponents(string: raw)?.host?.lowercased() else { return nil }
    return sourceFavicons[host]
  }

  private var visibleTaskItems: [WorkChatTaskItem] {
    guard let taskList else { return [] }
    return showAllTasks ? taskList.items : Array(taskList.items.prefix(taskPreviewCount))
  }

  @ViewBuilder
  private func subagentRow(_ snapshot: WorkSubagentSnapshot) -> some View {
    WorkChatInfoSubagentRow(
      snapshot: snapshot,
      expanded: expandedTaskIds.contains(snapshot.taskId),
      sessionModel: sessionModel,
      treePrefix: workSubagentTreePrefix(snapshot, in: subagents),
      onSelect: { Task { await onSelect(snapshot) } },
      onStop: onStopTask.flatMap { stop in
        guard workSubagentCanStopTask(snapshot) else { return nil }
        return { Task { await stop(snapshot.taskId) } }
      }
    )
  }

  @ViewBuilder
  private func scalableSectionBody<Item: Identifiable, Row: View>(
    title: String, sectionKey: String, spacing: CGFloat,
    partition: (active: [Item], earlier: [Item], clearedCount: Int),
    visible: (visible: [Item], hiddenCount: Int),
    // Other rows stand above these (Schedule's event waits).
    showsAllClear: Bool = true, onlyEarlierFolds: Bool = true,
    @ViewBuilder row: @escaping (Item, _ isEarlier: Bool) -> Row
  ) -> some View {
    // A folded section's header is its toggle: no second "Done (n)" line.
    let onlyEarlier = onlyEarlierFolds && workChatInfoFoldedCount(partition) != nil
    VStack(alignment: .leading, spacing: spacing) {
      if showsAllClear, partition.active.isEmpty && partition.earlier.isEmpty && partition.clearedCount > 0 { allClearRow(title) }
      ForEach(visible.visible) { item in row(item, false) }
      showAllButton(section: sectionKey, hiddenCount: visible.hiddenCount)
      if !onlyEarlier {
        earlierButton(section: sectionKey, count: partition.earlier.count, clearedCount: partition.clearedCount)
      }
      if paneFlag("earlier", section: sectionKey) {
        ForEach(partition.earlier) { item in row(item, true) }
        restoreButton(section: sectionKey, count: partition.clearedCount)
      }
    }
  }

  /// One sheet section: a hairline above it (none for the first) and even
  /// vertical rhythm. Rows inside sit on the sheet background, no cards.
  @ViewBuilder
  private func infoSection<Content: View>(first: Bool, @ViewBuilder content: () -> Content) -> some View {
    VStack(alignment: .leading, spacing: 0) {
      if !first {
        WorkChatInfoHairline()
      }
      content()
        .padding(.top, 6)
        .padding(.bottom, 10)
    }
  }

  /// Desktop's section label: small uppercase text after the section's icon in
  /// its tone, count on the right.
  private func headerLabel(_ style: WorkChatInfoSectionStyle) -> some View {
    HStack(spacing: 6) {
      Image(systemName: style.symbol)
        .font(.system(size: 10, weight: .semibold))
        .foregroundStyle(style.tone.opacity(0.85))
        .frame(width: 14)
      Text(style.title)
        .font(.caption2.weight(.medium))
        .tracking(0.6)
        .textCase(.uppercase)
        .foregroundStyle(ADEColor.textMuted)
    }
  }

  /// Keep long command histories out of the way until the reader asks for them.
  private func shellSection(open: @escaping (TerminalSessionSummary) -> Void) -> some View {
    DisclosureGroup {
      ForEach(shells.prefix(shellLimit)) { shell in
        Button {
          open(shell)
        } label: {
          WorkSessionRow(
            session: shell, lane: nil, chatSummary: nil, status: shell.status,
            isArchived: false, isSelected: false, compact: true, showsLaneIdentity: false
          )
          .frame(minHeight: 44)
          .contentShape(.rect)
        }
        .buttonStyle(.plain)
      }
      if shellLimit < shells.count {
        quietButton("Show more shells") { shellLimit += 16 }
      }
    } label: {
      HStack {
        headerLabel(.shells)
        Spacer()
        headerHint(String(shells.count))
      }
      .frame(minHeight: 44)
    }
  }

  private func headerHint(_ hint: String) -> some View {
    Text(hint)
      .font(.caption2.monospacedDigit())
      .foregroundStyle(ADEColor.textMuted)
      .lineLimit(1)
  }

  private let chevronColumn: CGFloat = 9

  /// The fold chevron, or (`open == nil`) its empty column on a header that
  /// does not fold, so every section's icon lines up.
  @ViewBuilder
  private func chevron(open: Bool?) -> some View {
    if let open {
      Image(systemName: open ? "chevron.down" : "chevron.right")
        .font(.system(size: 8, weight: .bold))
        .frame(width: chevronColumn)
    } else {
      Color.clear.frame(width: chevronColumn, height: 1)
    }
  }

  private func plainHeader(_ style: WorkChatInfoSectionStyle, hint: String) -> some View {
    HStack(spacing: 5) {
      chevron(open: nil)
      headerLabel(style)
      Spacer(minLength: 0)
      headerHint(hint)
    }
    .frame(minHeight: 30)
  }

  private func quietButton(_ title: String, action: @escaping () -> Void) -> some View {
    Button(title, action: action)
      .font(.caption.weight(.medium))
      .foregroundStyle(ADEColor.textMuted)
      .frame(minHeight: 36, alignment: .leading)
  }

  @ViewBuilder
  private func section<Content: View>(
    style: WorkChatInfoSectionStyle,
    foldedCount: Int?,
    hint: String,
    key: String,
    collapsible: Bool,
    clearIds: [String],
    clearedCount: Int,
    allClear: Bool,
    headerAccessory: AnyView? = nil,
    @ViewBuilder content: () -> Content
  ) -> some View {
    // A folded section's header opens the finished list.
    let onlyEarlier = foldedCount != nil
    let earlierOpen = paneFlag("earlier", section: key)
    let collapsed = onlyEarlier ? !earlierOpen : collapsible && paneFlag("collapsed", section: key)
    let shownHint = allClear ? "all clear" : foldedCount.map { "\($0) done" } ?? hint
    VStack(alignment: .leading, spacing: 2) {
      HStack(spacing: 8) {
        if collapsible {
          Button {
            withPaneAnimation {
              if onlyEarlier {
                setPaneFlag("earlier", section: key, value: !earlierOpen)
              } else {
                setPaneFlag("collapsed", section: key, value: !collapsed)
              }
            }
          } label: {
            HStack(spacing: 5) {
              chevron(open: !collapsed)
                .foregroundStyle(ADEColor.textMuted.opacity(0.7))
              headerLabel(style)
              Spacer(minLength: 0)
              headerHint(shownHint)
            }
            .contentShape(.rect)
          }
          .buttonStyle(.plain)
          .frame(maxWidth: .infinity, minHeight: 36)
          .accessibilityLabel("\(style.title), \(shownHint)")
          .accessibilityHint(collapsed ? "Shows the rows" : "Hides the rows")
        } else {
          HStack(spacing: 5) {
            chevron(open: nil)
            headerLabel(style)
          }
          Spacer(minLength: 0)
          headerHint(shownHint)
        }
        if allClear || (onlyEarlier && !earlierOpen && clearedCount > 0) {
          headerAction("Restore (\(clearedCount))") { restore(key) }
        } else if !clearIds.isEmpty && earlierOpen {
          headerAction("Clear") { clear(key, ids: clearIds) }
        }
        if let headerAccessory {
          headerAccessory
        }
      }
      .frame(minHeight: 36)
      if !collapsed { content() }
    }
  }

  /// Desktop's `PaneTextAction`: a quiet word beside the header.
  private func headerAction(_ title: String, action: @escaping () -> Void) -> some View {
    Button(title, action: action)
      .buttonStyle(.plain)
      .font(.caption2.weight(.medium))
      .foregroundStyle(ADEColor.textSecondary)
      .padding(.horizontal, 8)
      .frame(minHeight: 36)
      .contentShape(.rect)
  }

  @ViewBuilder
  private func showAllButton(section: String, hiddenCount: Int) -> some View {
    if hiddenCount > 0 {
      Button("Show all (\(hiddenCount))") { showAllSections.insert(section) }
        .font(.caption)
        .foregroundStyle(ADEColor.textMuted)
        .frame(minHeight: 44)
    }
  }

  @ViewBuilder
  private func earlierButton(section: String, count: Int, clearedCount: Int) -> some View {
    if count > 0 || clearedCount > 0 {
      let expanded = paneFlag("earlier", section: section)
      Button {
        withPaneAnimation { setPaneFlag("earlier", section: section, value: !expanded) }
      } label: {
        HStack(spacing: 5) {
          chevron(open: expanded)
          Text("Done (\(count))\(clearedCount > 0 ? " · \(clearedCount) hidden" : "")")
          Spacer(minLength: 0)
        }
        .contentShape(.rect)
      }
      .buttonStyle(.plain)
      .font(.caption2)
      .foregroundStyle(ADEColor.textMuted)
      .frame(maxWidth: .infinity, minHeight: 32, alignment: .leading)
    }
  }

  @ViewBuilder
  private func restoreButton(section: String, count: Int) -> some View {
    if count > 0 {
      Button("Restore (\(count))") { restore(section) }
        .font(.caption)
        .foregroundStyle(ADEColor.textMuted)
        .frame(minHeight: 44)
    }
  }

  private func allClearRow(_ title: String) -> some View {
    Text("\(title) · all clear")
      .font(.caption)
      .foregroundStyle(ADEColor.textMuted)
  }
}

/// A single subagent roster row inside Chat Info. Reuses the drawer row shape
/// (glyph, name, subtitle, status chip, expandable detail). Background agents
/// get a small "background" chip.
private struct WorkSquareStopButton: View {
  let label: String
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      Image(systemName: "stop.fill")
        .font(.system(size: 9, weight: .bold))
        .foregroundStyle(ADEColor.danger.opacity(0.85))
        .frame(width: 28, height: 28)
        .background(
          RoundedRectangle(cornerRadius: 6, style: .continuous)
            .fill(ADEColor.danger.opacity(0.08))
        )
        .overlay {
          RoundedRectangle(cornerRadius: 6, style: .continuous)
            .stroke(ADEColor.danger.opacity(0.25), lineWidth: 1)
        }
        // Stopping a subagent is destructive and must not need a precise 28pt
        // hit, so the target reaches 44pt while the row keeps its 28pt rhythm.
        // Leading, not the default centre: this button sits inside (spawn row)
        // or over (Chat Info row) a row-wide Button that OPENS the subagent, and
        // a centred shape would put an 8pt strip of "stop" to the LEFT of the
        // glyph, stealing row taps. The extra width is taken on the trailing
        // side only, where the row has nothing but padding and the card edge.
        .adeTapTarget(visual: 28, alignment: .leading)
    }
    .buttonStyle(.plain)
    .accessibilityLabel(label)
  }
}

/// Chat Info status for a subagent: a small spinner while running, else one
/// short word in the status tint (desktop's row tail).
private struct WorkChatInfoStatusMark: View {
  let status: WorkSubagentSnapshot.Status
  var needsInput = false

  var body: some View {
    if needsInput {
      Text("Needs you").font(.caption2.weight(.semibold)).foregroundStyle(ADEColor.warning)
    } else {
      statusWord
    }
  }

  @ViewBuilder
  private var statusWord: some View {
    switch status {
    case .running:
      ProgressView()
        .controlSize(.mini)
        .accessibilityLabel("Running")
    case .standby:
      Text("standing by").font(.caption2.weight(.semibold)).foregroundStyle(ADEColor.textMuted)
    case .succeeded:
      Text("done").font(.caption2.weight(.semibold)).foregroundStyle(ADEColor.success)
    case .failed:
      Text("failed").font(.caption2.weight(.semibold)).foregroundStyle(ADEColor.danger)
    case .stopped:
      Text("stopped").font(.caption2.weight(.semibold)).foregroundStyle(ADEColor.textMuted)
    }
  }
}

private struct WorkChatInfoSubagentRow: View {
  let snapshot: WorkSubagentSnapshot
  let expanded: Bool
  let sessionModel: String?
  var treePrefix: String = ""
  let onSelect: () -> Void
  var onStop: (() -> Void)? = nil

  @State private var filesOpen = false

  private var elapsed: String? { workSubagentElapsedLabel(snapshot) }
  private var detailText: String? {
    if let summary = filteredDetail(snapshot.latestSummary) { return summary }
    return filteredDetail(snapshot.description)
  }
  private var lastToolName: String? { trimmedNonEmpty(snapshot.lastToolName) }
  private var filePaths: [String] { workSubagentResourcePaths(snapshot) }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Button(action: onSelect) {
        VStack(alignment: .leading, spacing: 8) {
          HStack(spacing: 10) {
            if !treePrefix.isEmpty {
              Text(treePrefix)
                .font(.caption2.monospaced())
                .foregroundStyle(ADEColor.textMuted.opacity(0.6))
            }
            WorkSubagentGlyph(id: snapshot.agentId ?? snapshot.taskId, status: snapshot.status)
            if let provider = trimmedNonEmpty(snapshot.provider) {
              WorkProviderBareLogo(provider: provider, fallbackSymbol: providerIcon(provider), tint: ADEColor.textSecondary, size: 18)
                .accessibilityLabel("\(workChatSurfaceProviderName(provider)) child")
            }
            VStack(alignment: .leading, spacing: 2) {
              Text(workSubagentMeaningfulName(snapshot))
                .font(.footnote.weight(.medium))
                .foregroundStyle(titleColor)
                .lineLimit(1)
                .truncationMode(.tail)
              if let subtitleText {
                subtitleText
                  .font(.caption2)
                  .foregroundStyle(ADEColor.textMuted)
                  .lineLimit(1)
              }
            }
            Spacer(minLength: 0)
            HStack(spacing: 6) {
              if snapshot.background {
                Text("BG")
                  .font(.system(size: 9, weight: .semibold))
                  .tracking(0.4)
                  .foregroundStyle(ADEColor.seriesTokenCache)
                  .padding(.horizontal, 4)
                  .padding(.vertical, 1.5)
                  .background(ADEColor.seriesTokenCache.opacity(0.12), in: RoundedRectangle(cornerRadius: 3, style: .continuous))
                  .accessibilityLabel("background")
              }
              WorkChatInfoStatusMark(status: snapshot.status, needsInput: snapshot.needsInput)
            }
            .fixedSize()
          }

          if expanded, detailText != nil || lastToolName != nil {
            VStack(alignment: .leading, spacing: 5) {
              if let detailText {
                Text(detailText)
              }
              if let tool = lastToolName {
                Text("last: \(tool)")
                  .font(.caption2.monospaced())
                  .foregroundStyle(ADEColor.textMuted)
              }
            }
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.leading, 34)
          }
        }
        .padding(.vertical, 5)
        .contentShape(.rect)
      }
      .buttonStyle(.plain)
      // The stop button is the row's last element, beside the status, never on
      // top of it; its reserved width keeps the status column aligned.
      .padding(.trailing, onStop == nil ? 0 : 40)
      .overlay(alignment: .trailing) {
        if let onStop {
          WorkSquareStopButton(label: workSubagentStopLabel(snapshot), action: onStop)
        }
      }

      if !filePaths.isEmpty {
        VStack(alignment: .leading, spacing: 4) {
          HStack(spacing: 8) {
            Button {
              filesOpen.toggle()
            } label: {
              Text("\(filesOpen ? "▾" : "▸") \(filePaths.count) file\(filePaths.count == 1 ? "" : "s") returned")
                .font(.caption)
                .foregroundStyle(ADEColor.textMuted)
            }
            .buttonStyle(.plain)
            Button("Copy paths") {
              UIPasteboard.general.string = filePaths.joined(separator: "\n")
            }
            .font(.caption2)
            .foregroundStyle(ADEColor.textMuted)
            .buttonStyle(.plain)
          }
          if filesOpen {
            ForEach(filePaths, id: \.self) { path in
              Text(path)
                .font(.caption2.monospaced())
                .foregroundStyle(ADEColor.textMuted)
                .lineLimit(1)
            }
          }
        }
        .padding(.leading, 34)
      }
    }
  }

  private var subtitleText: Text? {
    // "Needs you" never stands alone: the agent's own words say what for.
    if snapshot.needsInput, let ask = snapshot.childAsk { return Text(ask) }
    var parts: [Text] = []
    // The roster is where the agent TYPE lives now — the transcript row is
    // glyph · name · status only, and the title prefers the spawn label /
    // description. Second line, so it costs no width.
    if let agentType = workHumanizedAgentType(snapshot.agentType) {
      parts.append(Text(agentType))
    }
    if let elapsed { parts.append(Text(elapsed)) }
    // A child chat never inherits this chat's model: it can run on another
    // provider. With its own model unknown, the row names none.
    if let attribution = workSubagentModelAttribution(
      snapshotModel: snapshot.model,
      sessionModel: workChatInfoChildSessionId(snapshot) == nil ? sessionModel : nil
    ) {
      var model = Text(attribution.label)
      if attribution.inherited {
        let inherited = Text(" · inherited").foregroundStyle(ADEColor.textMuted)
        model = Text("\(model)\(inherited)")
      }
      parts.append(model)
    }
    if let effort = snapshot.reasoningEffort?.trimmingCharacters(in: .whitespacesAndNewlines),
       !effort.isEmpty {
      parts.append(Text(effort))
    }
    if let detailText { parts.append(Text(truncated(detailText, limit: 58))) }
    guard let first = parts.first else { return nil }
    return parts.dropFirst().reduce(first) { Text("\($0) · \($1)") }
  }

  private var titleColor: Color {
    switch snapshot.status {
    case .running: return ADEColor.accent
    case .failed: return ADEColor.danger
    // Finished rows step back, as desktop's do.
    case .succeeded, .standby: return ADEColor.textSecondary
    case .stopped: return ADEColor.textMuted
    }
  }

  private func filteredDetail(_ value: String?) -> String? {
    guard let trimmed = trimmedNonEmpty(value) else { return nil }
    switch trimmed.lowercased() {
    case "agent closed", "agent stopped", "subagent closed", "subagent stopped":
      return nil
    default:
      return trimmed
    }
  }

  private func trimmedNonEmpty(_ value: String?) -> String? {
    guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
      return nil
    }
    return trimmed
  }

  private func truncated(_ value: String, limit: Int) -> String {
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.count > limit, limit > 1 else { return trimmed }
    return String(trimmed.prefix(limit - 1)) + "…"
  }
}

/// A background_task scheduled snapshot rendered as `$ <smart label>` with a
/// status chip; tapping expands to the full command in monospaced text with a
/// dim cwd chip when the command carried a leading `cd <path> &&`.
private struct WorkBackgroundWorkRow: View {
  let item: WorkScheduledWorkSnapshot
  var onStop: (() -> Void)? = nil

  @State private var expanded = false

  private var command: String { workBackgroundCommandSource(item) }
  private var presentation: WorkBackgroundCommandPresentation {
    workBackgroundCommandPresentation(command)
  }
  private var status: String {
    item.status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  }
  private var tint: Color { workScheduledWorkStatusTint(status) }

  var body: some View {
    Button {
      withAnimation(.easeInOut(duration: 0.15)) { expanded.toggle() }
    } label: {
      VStack(alignment: .leading, spacing: 8) {
        HStack(alignment: .top, spacing: 8) {
          Text("$")
            .font(.caption.monospaced().weight(.bold))
            .foregroundStyle(ADEColor.textMuted)
          Text(workRedactCommandLine(presentation.label.isEmpty ? item.title : presentation.label))
            .font(.system(size: 11.5, design: .monospaced))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(expanded ? nil : 1)
            .truncationMode(.middle)
            .frame(maxWidth: .infinity, alignment: .leading)
          Text(workScheduledWorkStatusLabel(status).lowercased())
            .font(.caption2.weight(.semibold))
            .foregroundStyle(tint)
            .fixedSize()
        }
        if expanded {
          VStack(alignment: .leading, spacing: 6) {
            Text(workRedactCommandLine(command))
              .font(.caption2.monospaced())
              .foregroundStyle(ADEColor.textSecondary)
              .frame(maxWidth: .infinity, alignment: .leading)
              .textSelection(.enabled)
            if let cwd = presentation.cwd {
              Text(cwd)
                .font(.caption2.monospaced())
                .foregroundStyle(ADEColor.textMuted)
                .lineLimit(1)
                .truncationMode(.head)
                .padding(.horizontal, 7)
                .padding(.vertical, 3)
                .background(ADEColor.textMuted.opacity(0.10), in: Capsule(style: .continuous))
            }
          }
        }
      }
      .padding(.vertical, 8)
      .contentShape(.rect)
    }
    .buttonStyle(.plain)
    .padding(.trailing, onStop == nil ? 0 : 40)
    .overlay(alignment: .trailing) {
      if let onStop {
        WorkSquareStopButton(label: "Stop \(item.title)", action: onStop)
      }
    }
  }
}

private struct WorkScheduledWorkRow: View {
  let item: WorkScheduledWorkSnapshot
  var schedulesPaused = false
  var onCancel: (@MainActor () async -> Void)? = nil
  @State private var cancellationInFlight = false

  private var status: String {
    item.status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  }

  private var tint: Color {
    workScheduledWorkStatusTint(status)
  }

  private var metadata: String {
    [
      workScheduledWorkKindLabel(item.kind),
      item.nextRunAt.map { "next \(relativeTimestamp($0))" },
      item.lastRunAt.map { "last \(relativeTimestamp($0))" },
      item.cron,
    ].compactMap(workScheduledWorkText).joined(separator: " · ")
  }

  private var detail: String? {
    let statusError = status == "failed" || status == "missed"
      ? workScheduledWorkText(item.error)
      : nil
    return statusError
      ?? workScheduledWorkText(item.summary)
      ?? workScheduledWorkText(item.reason)
      ?? workScheduledWorkText(item.prompt)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .top, spacing: 10) {
        Image(systemName: workScheduledWorkStatusSymbol(status))
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(tint)
          .frame(width: 20, height: 20)
          .background(tint.opacity(0.12), in: Circle())
        VStack(alignment: .leading, spacing: 2) {
          Text(item.title)
            .font(.footnote.weight(.medium))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(2)
          if !metadata.isEmpty {
            Text(metadata)
              .font(.caption2)
              .foregroundStyle(ADEColor.textMuted)
              .lineLimit(2)
          }
        }
        Spacer(minLength: 0)
        Text(workScheduledWorkStatusLabel(status).lowercased())
          .font(.caption2.weight(.semibold))
          .foregroundStyle(tint)
          .fixedSize()
        if let onCancel, item.cancellable == true, workScheduledWorkIsActive(item) {
          Button {
            guard !cancellationInFlight else { return }
            cancellationInFlight = true
            Task { @MainActor in
              await onCancel()
              cancellationInFlight = false
            }
          } label: {
            Group {
              if cancellationInFlight {
                ProgressView()
                  .controlSize(.mini)
              } else {
                Image(systemName: "xmark")
                  .font(.caption2.weight(.bold))
              }
            }
            .frame(width: 44, height: 44)
          }
          .buttonStyle(.plain)
          .foregroundStyle(ADEColor.danger)
          .disabled(cancellationInFlight)
          .accessibilityLabel("Cancel \(item.title)")
          .accessibilityHint("Stops this scheduled work on the paired machine")
        }
      }
      if let detail {
        Text(detail)
          .font(.caption)
          .foregroundStyle(status == "failed" || status == "missed" ? ADEColor.danger : ADEColor.textSecondary)
          .lineLimit(3)
      }
    }
    .padding(.vertical, 8)
    // Paused schedules read as inactive (matches desktop's dimmed row).
    .opacity(schedulesPaused || workScheduledWorkIsPaused(status) ? 0.55 : 1)
  }
}

private func workScheduledWorkText(_ value: String?) -> String? {
  let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  return trimmed.isEmpty ? nil : trimmed
}

private func workScheduledWorkKindLabel(_ raw: String) -> String {
  switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
  case "wakeup":
    return "Wakeup"
  case "cron":
    return "Scheduled task"
  case "loop":
    return "Loop wakeup"
  case "remote_trigger":
    return "Remote trigger"
  case "background_task":
    return "Background work"
  default:
    return raw.replacingOccurrences(of: "_", with: " ").capitalized
  }
}

private func workScheduledWorkStatusLabel(_ raw: String) -> String {
  switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
  case "fired":
    return "Fired"
  case "paused":
    return "Paused"
  case "missed":
    return "Missed"
  case "completed":
    // Desktop labels a completed one-shot schedule "done".
    return "Done"
  default:
    return raw.replacingOccurrences(of: "_", with: " ").capitalized
  }
}

private func workScheduledWorkStatusTint(_ status: String) -> Color {
  switch status {
  case "running", "fired":
    return ADEColor.accent
  case "scheduled":
    return ADEColor.warning
  case "completed":
    return ADEColor.success
  case "failed", "missed":
    return ADEColor.danger
  // `paused`, `cancelled`, `stopped`, and any unknown status read as muted.
  default:
    return ADEColor.textMuted
  }
}

private func workScheduledWorkStatusSymbol(_ status: String) -> String {
  switch status {
  case "running", "fired":
    return "play.circle.fill"
  case "scheduled":
    return "clock.fill"
  case "completed":
    return "checkmark.circle.fill"
  case "failed", "missed":
    return "xmark.circle.fill"
  case "paused":
    return "pause.circle.fill"
  case "cancelled", "stopped":
    return "stop.circle"
  default:
    return "circle"
  }
}

/// A paused schedule is dimmed on desktop (opacity 0.45). Mirror that so the
/// mobile Schedule section reads paused rows as inactive at a glance.
func workScheduledWorkIsPaused(_ status: String) -> Bool {
  status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "paused"
}

private struct WorkSubagentGlyph: View {
  let id: String
  let status: WorkSubagentSnapshot.Status

  private static let palette = [ADEColor.accent, ADEColor.success, ADEColor.warning, ADEColor.info, ADEColor.danger]

  var body: some View {
    // Hash the id once. The old nine-cell grid hashed the same prefix for
    // every mark and again for each palette lookup.
    let hash = id.unicodeScalars.reduce(UInt(5381)) { ($0 &* 33) &+ UInt($1.value) }
    let color = Self.palette[Int(hash % UInt(Self.palette.count))]
    let prefix = (hash &* 33) &+ UInt(UInt8(ascii: ":"))
    Canvas { context, _ in
      for index in 0..<9 {
        let digit = UInt(UInt8(ascii: "0")) + UInt(index)
        let filled = ((prefix &* 33) &+ digit) % 3 != 0
        let rect = CGRect(x: index % 3 * 6, y: index / 3 * 6, width: 5, height: 5)
        context.fill(Path(roundedRect: rect, cornerRadius: 1.5), with: .color(filled ? color : color.opacity(0.22)))
      }
    }
    .frame(width: 17, height: 17)
    .padding(5)
    .background(color.opacity(0.12), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
    .overlay(alignment: .bottomTrailing) {
      Circle()
        .fill(workSubagentStatusTint(status))
        .frame(width: 7, height: 7)
        .overlay(Circle().stroke(ADEKit.surface, lineWidth: 1.5))
    }
    .accessibilityHidden(true)
  }
}

private func workSubagentStatusTint(_ status: WorkSubagentSnapshot.Status) -> Color {
  switch status {
  case .running: return ADEColor.workingText
  case .standby: return ADEColor.textMuted
  case .succeeded: return ADEColor.successText
  case .failed: return ADEColor.dangerText
  case .stopped: return ADEColor.warningText
  }
}

private func workSubagentElapsedLabel(_ snapshot: WorkSubagentSnapshot) -> String? {
  // A parked helper has no run to time.
  guard snapshot.status != .standby,
        let startedAt = snapshot.startedAt,
        let start = workParsedDate(startedAt)
  else { return nil }
  let end = snapshot.status == .running
    ? Date()
    : workParsedDate(snapshot.updatedAt) ?? Date()
  return workFormatThinkingElapsed(Int(max(0, end.timeIntervalSince(start))))
}

// MARK: - Subagent timeline rows

/// Compact in-transcript rows for subagent lifecycle. Mirrors the desktop
/// spawn/result/background-chip rows produced by `deriveSubagentTimelineRows`
/// (chatSubagents.ts). These rows are hard timeline boundaries anchored where
/// the subagent started and ended; the full roster lives in Chat Info.
///
/// The rows themselves are not tappable. Opening an in-thread subagent's
/// transcript was removed on the phone (see `handleSubagentSelection`), so the
/// card IS the surface — a button that only toggled hidden Chat Info state read
/// as a dead affordance. Stopping a running spawn is the one action left.
struct WorkSubagentTimelineRowView: View {
  let row: WorkSubagentTimelineRow
  var onStop: (@MainActor (WorkSubagentSnapshot) async -> Void)? = nil

  var body: some View {
    switch row.kind {
    case .backgroundCommand:
      WorkSubagentBackgroundChipRow(row: row)
    case .spawn, .result:
      // A lone card is a grid of one (desktop `SubagentCardGrid`), so a card
      // joining it keeps the first one where it was.
      WorkSubagentTimelineGridView(model: WorkSubagentTimelineGrid(id: row.id, rows: [row]), onStop: onStop)
    }
  }
}

/// Mobile counterpart to the desktop card grid (`SubagentCardGrid`): up to
/// three tiles per line, at desktop's width breakpoints — one column on a
/// phone (desktop goes to two only from 472px), three on a regular-width
/// screen. A short last line stretches its tiles across the full width. Lines
/// are laid out lazily so long-running chats stay cheap.
///
/// Built from lines of equal-width tiles rather than `LazyVGrid` +
/// `gridCellColumns`: `LazyVGrid` ignores `gridCellColumns` (it only applies
/// inside `Grid`), which gave every tile a single narrow track.
struct WorkSubagentTimelineGridView: View {
  let model: WorkSubagentTimelineGrid
  var onStop: (@MainActor (WorkSubagentSnapshot) async -> Void)? = nil

  @Environment(\.horizontalSizeClass) private var horizontalSizeClass
  @Environment(\.dynamicTypeSize) private var typeSize

  private var columnsPerRow: Int {
    workSubagentGridColumnsPerRow(isCompactWidth: horizontalSizeClass != .regular || typeSize.isAccessibilitySize)
  }

  var body: some View {
    let lines = workSubagentGridLines(count: model.rows.count, columnsPerRow: columnsPerRow)
    LazyVStack(alignment: .leading, spacing: 8) {
      ForEach(lines, id: \.lowerBound) { line in
        // Tiles in a line share its height, as desktop's grid does: each
        // fills to the tallest, and the line is only as tall as that one.
        HStack(alignment: .top, spacing: 8) {
          ForEach(model.rows[line], id: \.id) { row in
            WorkSubagentTimelineGridTile(row: row, onStop: onStop)
          }
        }
        .fixedSize(horizontal: false, vertical: true)
      }
    }
  }
}

func workSubagentGridColumnsPerRow(isCompactWidth: Bool) -> Int {
  isCompactWidth ? 1 : 3
}

/// Index ranges of the grid's lines: `columnsPerRow` tiles each, the last
/// line holding the remainder.
func workSubagentGridLines(count: Int, columnsPerRow: Int) -> [Range<Int>] {
  guard count > 0 else { return [] }
  let perLine = max(1, columnsPerRow)
  return stride(from: 0, to: count, by: perLine).map { $0..<min(count, $0 + perLine) }
}

private func workTrimmedSubagentProvider(_ value: String?) -> String? {
  guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else { return nil }
  return trimmed
}

private struct WorkSubagentTimelineGridTile: View {
  let row: WorkSubagentTimelineRow
  var onStop: (@MainActor (WorkSubagentSnapshot) async -> Void)? = nil

  private var snapshot: WorkSubagentSnapshot { row.snapshot }

  private var metadata: String {
    // A chat this one started that does not report back is not a subagent.
    let relationship = snapshot.spawnKind == .peer ? "Started by this chat" : "Subagent"
    let provider = workTrimmedSubagentProvider(snapshot.provider).map(workChatSurfaceProviderName)
    let type = workHumanizedAgentType(snapshot.agentType)
    let background = snapshot.background ? "Background" : nil
    return ([relationship, provider, type, background].compactMap { $0 }).joined(separator: " · ")
  }

  private var status: String {
    switch snapshot.status {
    case .running: return "running"
    case .standby: return "standing by"
    case .succeeded: return "completed"
    case .failed: return "failed"
    case .stopped: return workSubagentStoppedStatusLine(snapshot)
    }
  }

  private var tint: Color { workSubagentStatusTint(snapshot.status) }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 6) {
        WorkSubagentGlyph(id: snapshot.agentId ?? snapshot.taskId, status: snapshot.status)
        if let provider = workTrimmedSubagentProvider(snapshot.provider) {
          WorkProviderBareLogo(provider: provider, fallbackSymbol: providerIcon(provider), tint: ADEColor.textSecondary, size: 16)
        }
        Spacer(minLength: 2)
        if let onStop, workSubagentCanStopTask(snapshot) {
          Button { Task { await onStop(snapshot) } } label: {
            Image(systemName: "stop.fill")
              .font(.system(size: 9, weight: .bold))
              .foregroundStyle(ADEColor.warningText)
              .frame(width: 28, height: 28)
              .background(ADEColor.warningText.opacity(0.08), in: Circle())
              .frame(width: 44, height: 44)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityLabel(workSubagentStopLabel(snapshot))
        }
      }
      Text(workSubagentMeaningfulName(snapshot))
        .font(.footnote.weight(.semibold))
        .foregroundStyle(ADEColor.textPrimary)
        .lineLimit(2)
        .frame(maxWidth: .infinity, alignment: .leading)
      Text(metadata)
        .font(.caption2.weight(.medium))
        .foregroundStyle(ADEColor.textMuted)
        .lineLimit(1)
      HStack(spacing: 4) {
        Text(status)
          .foregroundStyle(tint)
          .padding(.horizontal, 7)
          .padding(.vertical, 3)
          .background(tint.opacity(0.08), in: Capsule())
        if let duration = workSubagentDurationLabel(snapshot) {
          Text("· \(duration)").foregroundStyle(ADEColor.textMuted)
        }
      }
      .font(.caption2.monospaced().weight(.semibold))
      .lineLimit(1)
      if let summary = workSubagentResultSummaryText(row) {
        Text(summary)
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(2)
          .frame(maxWidth: .infinity, alignment: .leading)
      }
    }
    .frame(maxWidth: .infinity, minHeight: 96, maxHeight: .infinity, alignment: .topLeading)
    .padding(12)
    .workTranscriptSurface(stripe: snapshot.status == .running ? tint : nil, radius: 12)
    .accessibilityElement(children: .combine)
  }
}

/// Folded card for a run of 2+ same-cause, same-source stopped subagents —
/// desktop parity with `SubagentStoppedGroupCard`. A mass stop renders as one
/// calm line whose attribution is honest about who stopped the work, then
/// expands to a per-agent list with title, last activity, and outcome.
struct WorkSubagentStoppedGroupCardView: View {
  let model: WorkSubagentStoppedGroupModel
  let isExpanded: Bool
  let onToggle: () -> Void

  private var headline: String { model.headline }

  /// A usage limit is a wait, not an interrupt — a clock, not a stop sign, and
  /// no amber. The interrupt case keeps its original treatment.
  private var glyphName: String {
    model.reason == .usageLimit ? "clock" : "stop.fill"
  }

  private var glyphTint: Color {
    model.reason == .usageLimit ? ADEColor.textMuted : ADEColor.warningText
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      Button {
        // No height animation — mirror the desktop card, which just toggles the
        // list, and stay calm under Reduce Motion.
        onToggle()
      } label: {
        HStack(spacing: 10) {
          Image(systemName: glyphName)
            .font(.system(size: 12, weight: .bold))
            .foregroundStyle(glyphTint)
          Text(headline)
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
            .truncationMode(.tail)
          Spacer(minLength: 6)
          Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(ADEColor.textMuted)
        }
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .contentShape(Rectangle())
      }
      .buttonStyle(ADEPressableCardStyle())
      .accessibilityLabel(headline)
      .accessibilityHint(isExpanded ? "Collapse list" : "Expand list")

      if isExpanded {
        VStack(alignment: .leading, spacing: 0) {
          ForEach(model.rows) { row in
            stoppedItem(row)
          }
        }
        .padding(.top, 8)
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, isExpanded ? 6 : 0)
    .workTranscriptSurface(stripe: model.reason == .usageLimit ? nil : glyphTint, radius: 12)
    .contentShape(Rectangle())
  }

  /// Flat rows, not buttons: the phone has no in-thread subagent drill-in to
  /// open, and the list already carries each agent's title, last activity and
  /// outcome.
  @ViewBuilder
  private func stoppedItem(_ row: WorkSubagentTimelineRow) -> some View {
    let title = workSubagentMeaningfulName(row.snapshot)
    let lastActivity = row.snapshot.lastActivity?.trimmingCharacters(in: .whitespacesAndNewlines)
    let outcome = workSubagentStoppedOutcomeLabel(row.snapshot)
    HStack(spacing: 8) {
      VStack(alignment: .leading, spacing: 2) {
        Text(title)
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(1)
          .truncationMode(.tail)
        if let lastActivity, !lastActivity.isEmpty {
          Text(lastActivity)
            .font(.caption2)
            .foregroundStyle(ADEColor.textMuted)
            .lineLimit(1)
            .truncationMode(.tail)
        }
      }
      Spacer(minLength: 6)
      Text(outcome)
        .font(.caption2.weight(.semibold))
        .foregroundStyle(row.snapshot.resultLanded ? ADEColor.successText : ADEColor.warningText)
    }
    .padding(.vertical, 5)
    .contentShape(Rectangle())
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(
      [title, lastActivity, outcome]
        .compactMap { value in
          guard let value, !value.isEmpty else { return nil }
          return value
        }
        .joined(separator: ", ")
    )
  }
}

private struct WorkSubagentBackgroundChipRow: View {
  let row: WorkSubagentTimelineRow

  private var succeeded: Bool {
    row.snapshot.status == .succeeded
  }

  private var glyph: String {
    succeeded ? "checkmark" : "xmark"
  }

  private var tint: Color {
    succeeded ? ADEColor.successText : ADEColor.warningText
  }

  var body: some View {
    HStack(spacing: 8) {
      Image(systemName: glyph)
        .font(.system(size: 11, weight: .bold))
        .foregroundStyle(tint)
      Text(workRedactCommandLine(row.commandLabel ?? "Background command"))
        .font(.caption.monospaced())
        .foregroundStyle(ADEColor.textSecondary)
        .lineLimit(1)
        .truncationMode(.middle)
      if let exitLabel = row.exitLabel {
        Text("· \(exitLabel)")
          .font(.caption2)
          .foregroundStyle(ADEColor.textMuted)
      }
      if let duration = workSubagentDurationLabel(row.snapshot) {
        Text("· \(duration)")
          .font(.caption2)
          .foregroundStyle(ADEColor.textMuted)
      }
      Spacer(minLength: 0)
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 6)
    .workTranscriptSurface(radius: 10)
  }
}

/// Result-row summary preview with placeholder summaries suppressed (mirrors
/// the desktop `SUBAGENT_PLACEHOLDER_SUMMARY` filter). `row.summary` is already
/// placeholder-filtered by the builder, but keep the local guard defensive so a
/// stray "Status: …"/"Task updated" line never leaks into the timeline.
private func workSubagentResultSummaryText(_ row: WorkSubagentTimelineRow) -> String? {
  guard let summary = row.summary?.trimmingCharacters(in: .whitespacesAndNewlines),
        !summary.isEmpty,
        !isWorkSubagentPlaceholderSummary(summary)
  else { return nil }
  return summary
}

/// Compact elapsed label for a settled subagent/background snapshot. Reuses the
/// same start/end derivation as the drawer's elapsed label.
func workSubagentDurationLabel(_ snapshot: WorkSubagentSnapshot) -> String? {
  guard snapshot.status != .standby, let startedAt = snapshot.startedAt,
        let start = workParsedDate(startedAt),
        let updatedAt = snapshot.updatedAt,
        let end = workParsedDate(updatedAt)
  else { return nil }
  let seconds = Int(max(0, end.timeIntervalSince(start)))
  guard seconds > 0 else { return nil }
  return workFormatThinkingElapsed(seconds)
}

// MARK: - ade_card

/// `ade://` URL for a card's nav target, or nil when the target has no
/// addressable form. Reuses `LaneDeeplinkHelpers` for the shapes it already
/// builds; the rest are assembled from the same `ADEDeepLinkURLParsing`
/// encoders `DeepLinkRouter` parses back out.
func workAdeCardDeeplink(_ target: WorkAdeCardNavTarget?) -> URL? {
  guard let target else { return nil }
  let string: String
  switch target {
  case .lane(let laneId):
    string = LaneDeeplinkHelpers.laneLink(laneId: laneId, form: .ade)
  case .session(let sessionId, let laneId):
    string = LaneDeeplinkHelpers.sessionLink(sessionId: sessionId, laneId: laneId, form: .ade)
  case .pr(let repoOwner, let repoName, let prNumber, let detailTab):
    string = LaneDeeplinkHelpers.prLink(
      repoOwner: repoOwner,
      repoName: repoName,
      number: prNumber,
      detailTab: detailTab,
      form: .ade
    )
  case .branch(let repoOwner, let repoName, let branch, let prNumber):
    string = LaneDeeplinkHelpers.branchLink(
      repoOwner: repoOwner,
      repoName: repoName,
      branch: branch,
      prNumber: prNumber,
      form: .ade
    )
  case .file(let path, let line, let laneId):
    string = workAdeCardURLString(
      base: "ade://file/\(ADEDeepLinkURLParsing.encodedPath(path))",
      items: [("line", line.map(String.init)), ("lane", laneId)]
    )
  case .commit(let sha, let laneId):
    string = workAdeCardURLString(
      base: "ade://commit/\(ADEDeepLinkURLParsing.encodedPathSegment(sha))",
      items: [("lane", laneId)]
    )
  case .artifact(let artifactId):
    string = "ade://artifact/\(ADEDeepLinkURLParsing.encodedPathSegment(artifactId))"
  case .linearIssue(let issueIdentifier, let branch):
    string = workAdeCardURLString(
      base: "ade://linear-issue/\(ADEDeepLinkURLParsing.encodedPathSegment(issueIdentifier))",
      items: [("branch", branch)]
    )
  }
  return URL(string: string)
}

private func workAdeCardURLString(base: String, items: [(String, String?)]) -> String {
  let query = ADEDeepLinkURLParsing.queryString(items)
  return query.isEmpty ? base : "\(base)?\(query)"
}

/// Short label for the card's nav target, used on the "open" affordance.
func workAdeCardNavLabel(_ target: WorkAdeCardNavTarget?) -> String? {
  switch target {
  case .none: return nil
  case .session: return "Open chat"
  case .file(let path, _, _): return (path as NSString).lastPathComponent
  case .commit(let sha, _): return "Commit \(sha.prefix(7))"
  case .artifact: return "Open artifact"
  case .lane: return "Open lane"
  case .pr(_, _, let prNumber, _): return "#\(prNumber)"
  case .branch(_, _, let branch, _): return branch
  case .linearIssue(let identifier, _): return identifier
  }
}

/// Transcript row for an `ade_card`.
///
/// Two rendering modes, and the fallback one is the load-bearing half: a card
/// whose `variant` this build does not know (or whose payload arrived broken)
/// renders `fallbackText` plus its deeplink as tappable text. It never renders
/// nothing, and it never renders an empty row — that is what lets desktop ship
/// a new variant without waiting on an App Store review.
///
/// Tone note: failures are AMBER here, never red. The wire contract has no
/// danger tone and `workAdeCardTone(from:)` folds red-ish values into
/// `.warning`, so this view has no red path to take.
/// "What the agent was told" under a PR Watch / Ship wake card: the exact
/// message ADE sent, folded by default (desktop's `<details>` under the card).
private struct WorkAdeCardWakeTextDisclosure: View {
  let text: String
  @State private var expanded = false

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Button {
        withAnimation(.easeInOut(duration: 0.15)) { expanded.toggle() }
      } label: {
        HStack(spacing: 4) {
          Image(systemName: expanded ? "chevron.down" : "chevron.right")
            .font(.system(size: 9, weight: .semibold))
          Text(expanded ? "Hide what the agent was told" : "What the agent was told")
            .font(.caption2.weight(.medium))
        }
        .foregroundStyle(ADEColor.textSecondary)
        .frame(minHeight: 44)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel(expanded ? "Hide what the agent was told" : "Show what the agent was told")
      if expanded {
        Text(text)
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .textSelection(.enabled)
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(8)
          .background(ADEColor.cardBackground.opacity(0.5), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
      }
    }
    .padding(.horizontal, 12)
    .padding(.bottom, 8)
  }
}

struct WorkAdeCardView: View, Equatable {
  nonisolated static func == (lhs: WorkAdeCardView, rhs: WorkAdeCardView) -> Bool {
    lhs.card == rhs.card && lhs.isExpanded == rhs.isExpanded && lhs.isAtRest == rhs.isAtRest
  }

  /// The card as drawn: a CI card at rest already says so (`workRestingCiCard`).
  let card: WorkAdeCardModel
  /// Full card while its turn is live; a single "CI · PR #490  18✓ 3✕" row once
  /// the turn has ended. Owned by the session so a reopened chat starts folded.
  let isExpanded: Bool
  let onToggle: () -> Void
  /// Dispatch for host-specific actions. The reserved `open` action is handled
  /// locally through `navTarget` on every client.
  let onAction: ((WorkAdeCardAction) -> Void)?
  /// A live CI card nothing updates now (`workAdeCardIsAtRest`): neutral, with
  /// no running dot and no result.
  let isAtRest: Bool
  var onOpenDeeplink: (URL) -> Void = { DeepLinkRouter.shared.handle($0) }

  init(
    card: WorkAdeCardModel,
    isExpanded: Bool = true,
    onToggle: @escaping () -> Void = {},
    onAction: ((WorkAdeCardAction) -> Void)? = nil,
    isAtRest: Bool = false
  ) {
    let phoneSafeCard = workSanitizeCloudDiskCardForPhone(card)
    self.card = isAtRest ? workRestingCiCard(phoneSafeCard) : phoneSafeCard
    self.isExpanded = isExpanded
    self.onToggle = onToggle
    self.onAction = onAction
    self.isAtRest = isAtRest
  }

  private var deeplink: URL? { workAdeCardDeeplink(card.navTarget) }

  /// Amber whenever anything on the card is in a warning tone (the contract's
  /// failure state), emerald for a settled all-good card, accent otherwise. A
  /// CI card at rest has no result, so it has no tone.
  private var accentTone: WorkAdeCardTone {
    if isAtRest { return .neutral }
    if card.degradedReason != nil { return .warning }
    if let progress = card.progress, progress.failed > 0 { return .warning }
    if card.metrics.contains(where: { $0.tone == .warning })
      || card.rows.contains(where: { $0.tone == .warning }) {
      return .warning
    }
    if card.isTerminal,
       card.metrics.contains(where: { $0.tone == .success })
        || card.rows.contains(where: { $0.tone == .success }) {
      return .success
    }
    return .accent
  }

  private var accentTint: Color { workAdeCardToneColor(accentTone) }

  var body: some View {
    if card.variant == "pr_conflict" {
      WorkPrConflictLine(card: card, deeplink: deeplink, onOpenDeeplink: onOpenDeeplink)
    } else if card.variant == "pr_watch_wake" {
      WorkPrWatchWakeLine(card: card, deeplink: deeplink, onOpenDeeplink: onOpenDeeplink)
    } else if card.variant == cloudSponsoredPickVariant {
      // Gravity's Index pick: its own calm card, which folds itself (Not now).
      WorkSponsoredPickCard(card: card)
    } else {
      boxedCard
    }
  }

  private var boxedCard: some View {
    VStack(alignment: .leading, spacing: 0) {
      if isExpanded {
        progressBar
        if card.isKnownVariant {
          richBody
        } else {
          fallbackBody
        }
        if let wakeText = card.wakeText?.trimmingCharacters(in: .whitespacesAndNewlines), !wakeText.isEmpty {
          WorkAdeCardWakeTextDisclosure(text: wakeText)
        }
      } else {
        collapsedRow
      }
    }
    .adeKitCard(padding: nil)
    .accessibilityElement(children: .contain)
    .accessibilityLabel(isExpanded ? card.fallbackText : collapsedAccessibilityText)
    .workCollapsedCardPeek(enabled: !isExpanded, onExpand: onToggle) {
      expandedPeekBody
    }
  }

  /// The one-line form: glyph, `Title · PR #490`, pass/fail chips, chevron. At
  /// rest the line is the whole sentence, with the time of the last update.
  private var collapsedRow: some View {
    WorkCollapsedCardRow(
      systemImage: isAtRest ? workRestingCiGlyph : workAdeCardCollapsedGlyph(card),
      glyphTint: accentTint,
      summary: isAtRest ? card.fallbackText : workAdeCardCollapsedSummary(card),
      summaryLineLimit: isAtRest ? 2 : 1,
      chips: workAdeCardCollapsedChips(card),
      accessibilityText: collapsedAccessibilityText,
      onToggle: onToggle
    )
  }

  private var collapsedAccessibilityText: String {
    isAtRest ? "\(card.fallbackText), collapsed" : workAdeCardCollapsedAccessibilityLabel(card)
  }

  private var expandedPeekBody: some View {
    VStack(alignment: .leading, spacing: 0) {
      if card.isKnownVariant {
        richBody
      } else {
        fallbackBody
      }
    }
  }

  // MARK: Progress

  @ViewBuilder
  private var progressBar: some View {
    if let progress = card.progress, progress.total > 0 {
      Canvas { context, size in
        let total = CGFloat(progress.total)
        var x: CGFloat = 0
        func segment(_ count: Int, _ tint: Color) {
          guard count > 0 else { return }
          let width = size.width * CGFloat(count) / total
          context.fill(Path(CGRect(x: x, y: 0, width: width, height: size.height)), with: .color(tint))
          x += width
        }
        segment(progress.passed, ADEColor.success)
        segment(progress.failed, ADEColor.warning)
        segment(progress.running, ADEColor.workingText)
        segment(progress.queued, ADEKit.fill)
      }
      .frame(height: 2)
      .accessibilityHidden(true)
    }
  }

  // MARK: Rich body

  private var richBody: some View {
    VStack(alignment: .leading, spacing: 6) {
      let target = deeplink
      let actions = card.actions.filter { onAction != nil || ($0.id == "open" && target != nil) }
      let rows = workAdeCardCandidateRows(card)
      header(deeplink: target)
      if isAtRest, let updateText = workRestingCiUpdateText(card) {
        Text(updateText)
          .font(.caption2)
          .foregroundStyle(ADEColor.textMuted)
          .padding(.horizontal, 12)
      }
      if card.degradedReason != nil || card.isStale == true { degradedStatus }
      if !card.metrics.isEmpty { metricsRow }
      if !rows.isEmpty { detailRows(rows) }
      if !actions.isEmpty { actionsRow(actions, deeplink: target) }
    }
    .padding(.vertical, 8)
  }

  private func header(deeplink: URL?) -> some View {
    HStack(spacing: 8) {
      statusGlyph
      Text(card.title)
        .font(.footnote.weight(.semibold))
        .foregroundStyle(ADEColor.textPrimary)
        .lineLimit(1)
      if let subtitle = card.subtitle, !subtitle.isEmpty {
        Text(subtitle)
          .font(.caption2.monospaced())
          .foregroundStyle(ADEColor.textMuted)
          .lineLimit(1)
          .truncationMode(.middle)
      }
      Spacer(minLength: 6)
      if let durationMs = card.durationMs {
        Text(formattedDuration(milliseconds: durationMs))
          .font(.caption2.monospacedDigit())
          .foregroundStyle(ADEColor.textMuted)
      }
      if let deeplink, let label = workAdeCardNavLabel(card.navTarget) {
        Button {
          onOpenDeeplink(deeplink)
        } label: {
          HStack(spacing: 3) {
            Text(label)
              .lineLimit(1)
            Image(systemName: "arrow.up.right")
          }
          .font(.caption2.weight(.semibold))
          .foregroundStyle(ADEColor.accentText)
          .frame(minWidth: 44, minHeight: 44)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Open \(label)")
      }
      Image(systemName: "chevron.up")
        .font(.system(size: 10, weight: .semibold))
        .foregroundStyle(ADEColor.textMuted)
    }
    .padding(.horizontal, 12)
    .frame(minHeight: 44)
    .contentShape(Rectangle())
    .onTapGesture { onToggle() }
  }

  private var degradedStatus: some View {
    HStack(spacing: 5) {
      Image(systemName: "exclamationmark.circle")
        .font(.system(size: 9, weight: .semibold))
      Text(card.isStale == true ? "Earlier detail · refresh unavailable" : "Detail unavailable")
        .font(.caption2)
        .lineLimit(1)
    }
    .foregroundStyle(ADEColor.warningText)
    .padding(.horizontal, 12)
    .accessibilityLabel(
      card.degradedReason.map { "Card detail unavailable. \($0)" }
        ?? "Card detail may be stale"
    )
  }

  @ViewBuilder
  private var statusGlyph: some View {
    if isAtRest {
      Image(systemName: workRestingCiGlyph)
        .font(.system(size: 11, weight: .semibold))
        .foregroundStyle(accentTint)
    } else if card.isTerminal {
      let tone = accentTone
      Image(systemName: tone == .warning ? "exclamationmark.circle.fill" : "checkmark.circle.fill")
        .font(.system(size: 11, weight: .semibold))
        .foregroundStyle(workAdeCardToneColor(tone))
    } else {
      Circle()
        .fill(ADEColor.workingText)
        .frame(width: 7, height: 7)
        .overlay(Circle().stroke(ADEColor.workingText.opacity(0.35), lineWidth: 2).scaleEffect(1.5))
    }
  }

  private var metricsRow: some View {
    HStack(spacing: 12) {
      ForEach(Array(card.metrics.enumerated()), id: \.offset) { _, metric in
        HStack(spacing: 4) {
          Text(metric.value)
            .monospacedDigit()
            .font(.caption.weight(.semibold))
          Text(metric.label)
            .font(.caption)
        }
        .foregroundStyle(workAdeCardToneColor(metric.tone))
        .lineLimit(1)
      }
      Spacer(minLength: 0)
    }
    .padding(.horizontal, 12)
  }

  /// Cap the detail list: the transcript row is a summary, and the full list
  /// lives behind the card's nav target.
  private func detailRows(_ rows: [WorkAdeCardRow]) -> some View {
    let visible = rows.prefix(workAdeCardRowLimit)
    let hiddenRowCount = (card.rowsTruncated ?? 0) + rows.count - visible.count
    return VStack(alignment: .leading, spacing: 3) {
      ForEach(visible.indices, id: \.self) { index in
        let row = visible[index]
        HStack(spacing: 6) {
          if let icon = row.icon {
            Image(systemName: workAdeCardIconSymbol(icon))
              .font(.system(size: 9, weight: .semibold))
              .foregroundStyle(workAdeCardToneColor(workAdeCardIconTone(icon, fallback: row.tone)))
              .frame(width: 11)
          }
          Text(row.text)
            .font(.caption2)
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(1)
            .truncationMode(.middle)
          Spacer(minLength: 6)
          if let detail = row.detail, !detail.isEmpty {
            Text(detail)
              .monospacedDigit()
              .font(.caption2.monospaced())
              .foregroundStyle(ADEColor.textMuted)
              .lineLimit(1)
          }
        }
      }
      if hiddenRowCount > 0 {
        Text("+\(hiddenRowCount) more")
          .font(.caption2)
          .foregroundStyle(ADEColor.textMuted)
      }
    }
    .padding(.horizontal, 12)
  }

  private func actionsRow(_ actions: [WorkAdeCardAction], deeplink: URL?) -> some View {
    WorkPillWrapLayout(spacing: 6, lineSpacing: 4, wrapsBeforeCutting: true) {
      ForEach(actions.indices, id: \.self) { index in
        let action = actions[index]
        Button {
          if action.id == "open", let deeplink {
            onOpenDeeplink(deeplink)
          } else {
            onAction?(action)
          }
        } label: {
          Text(action.label)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(action.isPrimary ? ADEColor.accentText : ADEColor.textSecondary)
            .padding(.horizontal, 9)
            .padding(.vertical, 5)
            .background(
              (action.isPrimary ? ADEColor.accent.opacity(0.12) : Color.clear),
              in: Capsule(style: .continuous)
            )
            .overlay(
              Capsule(style: .continuous)
                .stroke(
                  action.isPrimary ? ADEColor.accent.opacity(0.36) : ADEColor.glassBorder,
                  lineWidth: 1
                )
            )
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
      }
    }
    .padding(.horizontal, 12)
    .padding(.top, 2)
  }

  // MARK: Degradation

  /// Unknown variant (or a payload we could not make sense of): fallback text
  /// plus the deeplink as tappable text. Never blank.
  private var fallbackBody: some View {
    VStack(alignment: .leading, spacing: 6) {
      Text(card.fallbackText)
        .font(.caption)
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
        .textSelection(.enabled)
      if let deeplink {
        Button {
          onOpenDeeplink(deeplink)
        } label: {
          Text(deeplink.absoluteString)
            .font(.caption2.monospaced())
            .foregroundStyle(ADEColor.accentText)
            .underline()
            .lineLimit(2)
            .truncationMode(.middle)
            .multilineTextAlignment(.leading)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Open \(deeplink.absoluteString)")
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(12)
  }
}

/// A PR that fell behind its base or picked up conflicts. It often lands mid-turn
/// while the agent is still working, so it is one quiet transcript line — glyph,
/// sentence, "open ›" — with no box, no expand state, and an amber glyph only
/// for a conflict. Mirrors desktop's `PrConflictLine`.
private struct WorkPrConflictLine: View {
  let card: WorkAdeCardModel
  let deeplink: URL?
  let onOpenDeeplink: (URL) -> Void

  /// `buildPrConflictCard` marks the conflict kind with this metric.
  private var conflicted: Bool {
    card.metrics.contains { $0.label == "merge state" && $0.value == "conflicted" }
  }

  /// The fallback is the whole sentence, PR number included, on every card;
  /// older cards' titles ("Branch behind main") left the number to a subtitle.
  private var text: String {
    let sentence = card.fallbackText.trimmingCharacters(in: .whitespacesAndNewlines)
    if !sentence.isEmpty { return sentence.hasSuffix(".") ? String(sentence.dropLast()) : sentence }
    return card.title.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  var body: some View {
    Button {
      if let deeplink { onOpenDeeplink(deeplink) }
    } label: {
      HStack(spacing: 8) {
        Image(systemName: conflicted ? "exclamationmark.triangle" : "arrow.triangle.branch")
          .font(.system(size: 12, weight: .regular))
          .foregroundStyle(conflicted ? ADEColor.warningText : ADEColor.textMuted)
          .frame(width: 18)
        Text(text)
          .font(.caption)
          .foregroundStyle(ADEColor.textMuted)
          .lineLimit(1)
          .truncationMode(.tail)
        if deeplink != nil {
          HStack(spacing: 2) {
            Text("open")
            Image(systemName: "chevron.right")
              .font(.system(size: 8, weight: .semibold))
          }
          .font(.caption2)
          .foregroundStyle(ADEColor.textMuted.opacity(0.7))
          .layoutPriority(1)
        }
        Spacer(minLength: 0)
      }
      .frame(minHeight: 44)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(deeplink == nil)
    .accessibilityLabel(card.fallbackText)
    .accessibilityHint(deeplink != nil ? "Opens the pull request" : "")
  }
}

/// "Watching PR #1991 · 8 new comments", read off a `pr_watch_wake` card: the
/// subtitle ends in the watch's state when ADE sent it ("watching", "shipping",
/// "watch stopped"), the title is "PR #N · <what changed>". Mirrors desktop's
/// `prWatchWakeLineText`.
func workPrWatchWakeLineText(_ card: WorkAdeCardModel) -> (lead: String, summary: String) {
  let title = card.title.trimmingCharacters(in: .whitespacesAndNewlines)
  var titleNumber: Int? = nil
  var summary = title
  if title.hasPrefix("PR #"), let dot = title.range(of: "·") {
    titleNumber = Int(title[title.index(title.startIndex, offsetBy: 4)..<dot.lowerBound].trimmingCharacters(in: .whitespaces))
    summary = title[dot.upperBound...].trimmingCharacters(in: .whitespaces)
  }
  var targetNumber: Int? = nil
  if case .pr(_, _, let number, _) = card.navTarget { targetNumber = number }
  let prNumber = targetNumber ?? titleNumber
  let status = (card.subtitle ?? "").split(separator: "·").last.map { $0.trimmingCharacters(in: .whitespaces) } ?? ""
  let verb = status == "shipping" ? "Shipping" : status == "watch stopped" ? "Stopped watching" : "Watching"
  return (prNumber.map { "\(verb) PR #\($0)" } ?? verb, summary)
}

/// A PR Watch / Ship wake as one quiet divider line: what ADE is watching,
/// what changed, and Open PR. Tapping the line shows what changed and the
/// exact message the agent got. Mirrors desktop's `PrWatchWakeLine`.
private struct WorkPrWatchWakeLine: View {
  let card: WorkAdeCardModel
  let deeplink: URL?
  let onOpenDeeplink: (URL) -> Void
  @State private var expanded = false

  private var warning: Bool { card.rows.contains { $0.tone == .warning || $0.icon == .fail } }
  /// A wake that is only about checks says it with the counts alone.
  private var checksOnly: Bool {
    card.progress != nil && !card.rows.isEmpty && card.rows.allSatisfy { $0.icon == .pass || $0.icon == .fail }
  }

  var body: some View {
    let text = workPrWatchWakeLineText(card)
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 6) {
        Rectangle().fill(ADEColor.textMuted.opacity(0.15)).frame(height: 1)
        Button {
          withAnimation(.easeInOut(duration: 0.15)) { expanded.toggle() }
        } label: {
          HStack(spacing: 4) {
            Text(text.lead).fontWeight(.medium).foregroundStyle(ADEColor.textSecondary)
            if !text.summary.isEmpty && !checksOnly {
              Text("·").foregroundStyle(ADEColor.textMuted.opacity(0.5))
              Text(text.summary).foregroundStyle(warning ? ADEColor.warningText : ADEColor.textMuted).lineLimit(1)
            }
            if let progress = card.progress {
              Text("·").foregroundStyle(ADEColor.textMuted.opacity(0.5))
              checkCounts(progress)
            }
            Image(systemName: expanded ? "chevron.down" : "chevron.right").font(.system(size: 8, weight: .semibold))
          }
          .frame(minHeight: 44)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(accessibilityText(text))
        .accessibilityHint(expanded ? "Hides what changed" : "Shows what changed and what the agent was told")
        if let deeplink {
          Text("·").foregroundStyle(ADEColor.textMuted.opacity(0.5))
          Button {
            onOpenDeeplink(deeplink)
          } label: {
            HStack(spacing: 2) {
              Image(systemName: "arrow.triangle.pull").font(.system(size: 10, weight: .semibold))
              Image(systemName: "chevron.right").font(.system(size: 8, weight: .semibold))
            }
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .layoutPriority(1)
          .accessibilityLabel("Open the pull request")
        }
        Rectangle().fill(ADEColor.textMuted.opacity(0.15)).frame(height: 1)
      }
      .font(.caption2)
      .foregroundStyle(ADEColor.textMuted)
      if expanded {
        VStack(alignment: .leading, spacing: 3) {
          ForEach(Array(card.rows.enumerated()), id: \.offset) { _, row in
            HStack(alignment: .firstTextBaseline, spacing: 6) {
              Text("•").foregroundStyle(row.tone == .warning || row.icon == .fail ? ADEColor.warningText : ADEColor.textMuted)
              Text(row.text).foregroundStyle(ADEColor.textSecondary).lineLimit(2)
              if let detail = row.detail?.trimmingCharacters(in: .whitespacesAndNewlines), !detail.isEmpty {
                Text(detail).foregroundStyle(ADEColor.textMuted).lineLimit(1)
              }
            }
          }
          if let more = card.rowsTruncated, more > 0 {
            Text("+\(more) more").foregroundStyle(ADEColor.textMuted)
          }
          if let wakeText = card.wakeText?.trimmingCharacters(in: .whitespacesAndNewlines), !wakeText.isEmpty {
            Text("What the agent was told").foregroundStyle(ADEColor.textMuted).padding(.top, 2)
            Text(wakeText)
              .foregroundStyle(ADEColor.textSecondary)
              .textSelection(.enabled)
              .frame(maxWidth: .infinity, alignment: .leading)
              .padding(8)
              .background(ADEColor.cardBackground.opacity(0.5), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
          }
        }
        .font(.caption)
      }
    }
    .padding(.vertical, 4)
  }

  /// What the line says, for VoiceOver: "Watching PR #1991, 36 passed, 2 failed".
  private func accessibilityText(_ text: (lead: String, summary: String)) -> String {
    var parts = [text.lead]
    if !text.summary.isEmpty && !checksOnly { parts.append(text.summary) }
    if let progress = card.progress {
      if progress.passed > 0 { parts.append("\(progress.passed) passed") }
      if progress.failed > 0 { parts.append("\(progress.failed) failed") }
      if progress.running + progress.queued > 0 { parts.append("\(progress.running + progress.queued) still running") }
    }
    return parts.joined(separator: ", ")
  }

  /// "✓ 38  ✕ 2  ◌ 1": the checks behind a checks wake, each count with its glyph.
  private func checkCounts(_ progress: WorkAdeCardProgress) -> some View {
    let parts: [(count: Int, symbol: String, tint: Color, label: String)] = [
      (progress.passed, "checkmark.circle.fill", ADEColor.successText, "passed"),
      (progress.failed, "xmark.circle.fill", ADEColor.warningText, "failed"),
      (progress.running + progress.queued, "circle.dotted", ADEColor.textMuted, "still running"),
    ].filter { $0.count > 0 }
    return HStack(spacing: 6) {
      ForEach(parts, id: \.label) { part in
        HStack(spacing: 2) {
          Image(systemName: part.symbol).font(.system(size: 9, weight: .semibold))
          Text("\(part.count)").monospacedDigit()
        }
        .foregroundStyle(part.tint)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(part.count) \(part.label)")
      }
    }
  }
}

private let workAdeCardRowLimit = 4

func workAdeCardVisibleRows(_ card: WorkAdeCardModel) -> [WorkAdeCardRow] {
  Array(workAdeCardCandidateRows(card).prefix(workAdeCardRowLimit))
}

func workAdeCardHiddenRowCount(_ card: WorkAdeCardModel) -> Int {
  let candidates = workAdeCardCandidateRows(card)
  return (card.rowsTruncated ?? 0) + max(0, candidates.count - workAdeCardRowLimit)
}

private func workAdeCardCandidateRows(_ card: WorkAdeCardModel) -> [WorkAdeCardRow] {
  guard card.variant == "pr_ci" else { return card.rows }
  // Mobile's selected checks treatment is failures-only. A green run stays
  // one line; failed checks earn the small amount of transcript space.
  return card.rows.filter { $0.icon == .fail || $0.tone == .warning }
}

/// How old the last update of a live CI card can be before it stops reading as
/// running. A new push gets its own card, so the one before it can stay live.
private let workCiCardRestsAfter: TimeInterval = 6 * 60 * 60
private let workRestingCiGlyph = "pause.circle"

/// A live CI card that nothing updates now. Only its computer reads GitHub for
/// it, so it rests while that computer does (`computerAtRest`).
func workAdeCardIsAtRest(_ card: WorkAdeCardModel, computerAtRest: Bool, now: Date = Date()) -> Bool {
  guard card.variant == "pr_ci", !card.isTerminal else { return false }
  return computerAtRest || workCiCardRestDate(card).map { now >= $0 } ?? false
}

/// When a live CI card goes to rest with no newer update.
private func workCiCardRestDate(_ card: WorkAdeCardModel) -> Date? {
  workParsedDate(card.lastUpdateAt)?.addingTimeInterval(workCiCardRestsAfter)
}

/// When the first of the live CI cards among these rows goes to rest by time
/// alone, so the thread can draw it again then. Nil when none will: no such
/// card, or each one already rests.
func workNextCiCardRest(in rows: [WorkTimelineRenderEntry], computerAtRest: Bool, now: Date = Date()) -> Date? {
  if computerAtRest { return nil }
  return rows.lazy.compactMap { row -> Date? in
    guard case .entry(let entry) = row.payload, case .adeCard(let card) = entry.payload,
          card.variant == "pr_ci", !card.isTerminal,
          let restsAt = workCiCardRestDate(card), restsAt > now
    else { return nil }
    return restsAt
  }.min()
}

/// "last update 3:12 PM", with the day when it is not today's.
func workRestingCiUpdateText(_ card: WorkAdeCardModel, now: Date = Date()) -> String? {
  workParsedDate(card.lastUpdateAt).map { date in
    let time = Calendar.current.isDate(date, inSameDayAs: now)
      ? date.formatted(date: .omitted, time: .shortened)
      : date.formatted(.dateTime.month(.abbreviated).day().hour().minute())
    return "last update \(time)"
  }
}

/// App Store Guideline 3.1.1: cloud disk refusal/grow cards can carry desktop
/// copy such as "Paid plans have no such limit." Strip paid-plan and billing
/// sentences from subtitle, rows, degraded reason, and fallback text on iPhone.
func workSanitizeCloudDiskCardForPhone(_ card: WorkAdeCardModel) -> WorkAdeCardModel {
  let normalizedVariant = card.variant.trimmingCharacters(in: .whitespacesAndNewlines)
  guard normalizedVariant == "cloud_disk_limit" || normalizedVariant == "cloud_disk_grow" else {
    return card
  }
  let sanitizedSubtitle: String? = card.subtitle.flatMap { raw in
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    // Keep a non-nil neutral subtitle when an incoming refusal was entirely
    // stripped so `WorkAdeCardModel.merging` never revives an earlier "growing" subtitle.
    return cloudPhoneWords(trimmed) ?? "\(Brand.cloudName) couldn't do that right now."
  }
  let sanitizedDegraded = card.degradedReason.flatMap { cloudPhoneWords($0) }
  let sanitizedRows: [WorkAdeCardRow] = card.rows.compactMap { row in
    guard let text = cloudPhoneWords(row.text) else { return nil }
    // The `ask` row's `detail` carries the agent's own reason (e.g. "Xcode upgrade"),
    // not billing refusal text; keep it untouched so harmless words aren't dropped.
    let detail = row.key == "ask" ? row.detail : row.detail.flatMap { cloudPhoneWords($0) }
    return WorkAdeCardRow(
      icon: row.icon,
      text: text,
      detail: detail,
      tone: row.tone,
      key: row.key
    )
  }
  let sanitizedFallback = workAdeCardFallbackText(
    provided: cloudPhoneWords(card.fallbackText),
    variant: card.variant,
    title: card.title,
    subtitle: sanitizedSubtitle,
    metrics: card.metrics,
    rowCount: sanitizedRows.count,
    isTerminal: card.isTerminal
  )
  return WorkAdeCardModel(
    id: card.id,
    variant: card.variant,
    isTerminal: card.isTerminal,
    title: card.title,
    subtitle: sanitizedSubtitle,
    metrics: card.metrics,
    rows: sanitizedRows,
    progress: card.progress,
    navTarget: card.navTarget,
    actions: card.actions,
    durationMs: card.durationMs,
    degradedReason: sanitizedDegraded,
    isStale: card.isStale,
    rowsTruncated: card.rowsTruncated,
    fallbackText: sanitizedFallback,
    turnId: card.turnId,
    timestamp: card.timestamp,
    lastUpdateAt: card.lastUpdateAt,
    wakeText: card.wakeText,
    toolHold: card.toolHold,
    phoneLink: card.phoneLink,
    devicePick: card.devicePick
  )
}

/// What a live CI card says at rest: "CI was running · PR #490 · last update
/// 3:12 PM". How the run ended is unknown, so no count keeps a pass or fail
/// color, and the failed rows, the meter and the read error go.
func workRestingCiCard(_ card: WorkAdeCardModel, now: Date = Date()) -> WorkAdeCardModel {
  let title = "CI was running"
  // "PR #490 · <run name or reason>": the rest is about the running state.
  let subtitle = card.subtitle?.components(separatedBy: " · ").first
  return WorkAdeCardModel(
    id: card.id,
    variant: card.variant,
    isTerminal: card.isTerminal,
    title: title,
    subtitle: subtitle,
    metrics: card.metrics.map { WorkAdeCardMetric(label: $0.label, value: $0.value, tone: .neutral) },
    rows: [],
    progress: nil,
    navTarget: card.navTarget,
    actions: card.actions,
    durationMs: nil,
    degradedReason: nil,
    isStale: nil,
    rowsTruncated: nil,
    fallbackText: [title, subtitle, workRestingCiUpdateText(card, now: now)].compactMap { $0 }.joined(separator: " · "),
    turnId: card.turnId,
    timestamp: card.timestamp,
    lastUpdateAt: card.lastUpdateAt
  )
}

func workAdeCardToneColor(_ tone: WorkAdeCardTone) -> Color {
  switch tone {
  case .neutral: return ADEColor.textSecondary
  case .accent: return ADEColor.accentText
  case .success: return ADEColor.successText
  // No red path: a failed check is amber. See `adeCard.ts`'s tone policy.
  case .warning: return ADEColor.warningText
  }
}

func workAdeCardIconSymbol(_ icon: WorkAdeCardIcon) -> String {
  switch icon {
  case .pass: return "checkmark.circle.fill"
  case .fail: return "exclamationmark.circle.fill"
  case .running: return "circle.dotted"
  case .queued: return "clock"
  case .skipped: return "minus.circle"
  case .info: return "info.circle"
  case .file: return "doc.text"
  }
}

/// Glyph tone. `pass`/`fail` carry their own semantics; everything else defers
/// to the row's declared tone.
func workAdeCardIconTone(_ icon: WorkAdeCardIcon, fallback: WorkAdeCardTone) -> WorkAdeCardTone {
  switch icon {
  case .pass: return .success
  case .fail: return .warning
  case .running: return .accent
  case .queued, .skipped, .info, .file: return fallback
  }
}


