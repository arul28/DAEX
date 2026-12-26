import Foundation
import SwiftUI

/// One list row, desktop's anatomy: the agent's logo, the heading, and one
/// quiet meta line (lane · when · prompts) with the import state at its end.
/// No card: the selected row (wide) gets the kit's pressed plane.
struct WorkImportSessionSummaryRow: View {
  let session: ExternalSessionSummary
  let lanes: [LaneSummary]
  /// False when the lane filter already names the one lane every row is in.
  var showsLane: Bool = true
  /// The row shown in the preview beside the list.
  var selected: Bool = false
  /// Compact: the row opens the preview as a step.
  var showsChevron: Bool = false
  /// A line of its own under the row's facts.
  var note: String?

  private var metaParts: [String] {
    var parts: [String] = []
    if !session.relativeUpdatedAt.isEmpty { parts.append(session.relativeUpdatedAt) }
    if let count = session.messageCount { parts.append("\(count) \(count == 1 ? "prompt" : "prompts")") }
    return parts
  }

  private var importState: String? {
    if session.alreadyImported { return "In \(Brand.name)" }
    if session.importedBefore { return "Copied before" }
    return nil
  }

  private var facts: some View {
    HStack(spacing: 4) {
      if showsLane {
        WorkImportLaneLabel(session: session, lanes: lanes)
      }
      if !metaParts.isEmpty {
        if showsLane {
          Text("·").accessibilityHidden(true)
        }
        // When and how long win over a long folder name, which
        // truncates in the middle instead.
        Text(metaParts.joined(separator: " · "))
          .lineLimit(1)
          .layoutPriority(1)
      }
    }
  }

  var body: some View {
    HStack(alignment: .top, spacing: 10) {
      WorkProviderBareLogo(
        provider: session.provider,
        fallbackSymbol: providerIcon(session.provider),
        tint: workImportProviderTint(session.provider),
        size: 16
      )
      .padding(.top, 2)
      .accessibilityLabel(workExternalSessionProviderName(session.provider))

      VStack(alignment: .leading, spacing: 3) {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
          Text(session.rowHeading)
            .font(.subheadline.weight(selected ? .semibold : .medium))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(2)
            .frame(maxWidth: .infinity, alignment: .leading)
          if session.possiblyActive {
            WorkImportLiveDot()
          }
        }

        Group {
          if let importState {
            let state = Text(importState)
              .foregroundStyle(session.alreadyImported ? ADEColor.success : ADEColor.textMuted)
              .fixedSize()
            // The facts are never cut for the state: without room it gets its own line.
            ViewThatFits(in: .horizontal) {
              HStack(spacing: 4) {
                facts
                Spacer(minLength: 4)
                state
              }
              VStack(alignment: .leading, spacing: 3) {
                facts
                state
              }
            }
          } else {
            facts
          }
        }
        .font(.caption)
        .foregroundStyle(ADEColor.textMuted)
        .lineLimit(1)

        if let note {
          Text(note)
            .font(.caption)
            .foregroundStyle(ADEColor.textMuted)
            .fixedSize(horizontal: false, vertical: true)
        }
      }

      if showsChevron {
        Image(systemName: "chevron.right")
          .font(.caption.weight(.semibold))
          .foregroundStyle(ADEColor.textMuted.opacity(0.7))
          .padding(.top, 3)
      }
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 9)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background {
      if selected {
        RoundedRectangle(cornerRadius: 10, style: .continuous)
          .fill(ADEColor.textPrimary.opacity(0.07))
      }
    }
    .contentShape(Rectangle())
    .accessibilityElement(children: .combine)
    .accessibilityAddTraits(selected ? .isSelected : [])
  }
}

/// The tint for an agent drawn as a symbol (no bundled logo): a readable
/// neutral, never a hue that disappears on the dark page (Pi's).
func workImportProviderTint(_ provider: String) -> Color {
  providerAssetName(provider) == nil ? ADEColor.textSecondary : ADEColor.providerChatAccent(for: provider)
}

/// "May be open elsewhere", as one small amber dot (the meta line says the rest).
private struct WorkImportLiveDot: View {
  var body: some View {
    Circle()
      .fill(ADEColor.warning)
      .frame(width: 7, height: 7)
      .accessibilityLabel("May be open elsewhere")
  }
}

/// The preview's header, quiet like desktop's: the agent's logo and the
/// heading, then one meta line — agent, lane, when, prompts, size — and the
/// import state when there is one.
struct WorkImportSessionHeader: View {
  let session: ExternalSessionSummary
  let lanes: [LaneSummary]

  private var metaParts: [String] {
    var parts: [String] = []
    if !session.relativeUpdatedAt.isEmpty { parts.append(session.relativeUpdatedAt) }
    if let count = session.messageCount { parts.append("\(count) \(count == 1 ? "prompt" : "prompts")") }
    if let size = session.sizeDisplay { parts.append(size) }
    return parts
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 5) {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Text(session.rowHeading)
          .font(.headline)
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(2)
          .fixedSize(horizontal: false, vertical: true)
          .accessibilityAddTraits(.isHeader)
        Spacer(minLength: 0)
      }
      HStack(spacing: 5) {
        WorkProviderBareLogo(
          provider: session.provider,
          fallbackSymbol: providerIcon(session.provider),
          tint: workImportProviderTint(session.provider),
          size: 14
        )
        .accessibilityHidden(true)
        Text(workExternalSessionProviderName(session.provider))
          .foregroundStyle(ADEColor.textSecondary)
        separator
        WorkImportLaneLabel(session: session, lanes: lanes)
          .foregroundStyle(ADEColor.textSecondary)
        ForEach(metaParts, id: \.self) { part in
          separator
          Text(part)
        }
      }
      .font(.caption)
      .foregroundStyle(ADEColor.textMuted)
      .lineLimit(1)
      WorkImportStatusBadges(session: session)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private var separator: some View {
    Text("·")
      .foregroundStyle(ADEColor.textMuted.opacity(0.7))
      .accessibilityHidden(true)
  }
}

/// "In ADE", "Copied before" and "May be open elsewhere", as on the desktop row.
struct WorkImportStatusBadges: View {
  let session: ExternalSessionSummary

  var body: some View {
    if session.alreadyImported || session.importedBefore || session.possiblyActive {
      HStack(spacing: 6) {
        if session.alreadyImported {
          ADEKitTag(text: "In \(Brand.name)", tone: .ok)
        } else if session.importedBefore {
          ADEKitTag(text: "Copied before", tone: .neutral)
        }
        if session.possiblyActive {
          ADEKitTag(text: "May be open elsewhere", tone: .warn)
        }
      }
      .padding(.top, 2)
    }
  }
}

/// Lane dot + name for a row. Never a worktree folder: a removed lane says so,
/// and a folder outside every lane shows its last path segment.
struct WorkImportLaneLabel: View {
  let session: ExternalSessionSummary
  let lanes: [LaneSummary]

  private var liveLane: LaneSummary? {
    guard session.home?.kind == "lane", let laneId = session.home?.laneId else { return nil }
    return lanes.first(where: { $0.id == laneId })
  }

  var body: some View {
    HStack(spacing: 4) {
      if session.home?.kind == "lane" {
        Circle()
          .fill(LaneColorPalette.displayColor(
            forHex: liveLane?.color ?? session.home?.color,
            fallback: ADEColor.textSecondary
          ))
          .frame(width: 6, height: 6)
      } else if session.home != nil {
        Image(systemName: "folder")
          .font(.caption2.weight(.semibold))
          .accessibilityHidden(true)
      }
      Text(liveLane?.displayName ?? session.laneDisplayName)
        .lineLimit(1)
        .truncationMode(.middle)
    }
  }
}

/// The agent sessions a person ran by hand in an ended shell, each one tap
/// away from a chat. Empty for a shell that ran none. Mirrors desktop's
/// `ShellAgentSessions`.
struct WorkShellAgentSessions: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }

  let shell: TerminalSessionSummary

  @State private var sessions: [ExternalSessionSummary] = []
  @State private var openingKey: String?
  /// The row waiting on a second tap: its session may be open elsewhere.
  @State private var confirmingKey: String?
  @State private var error: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      ForEach(sessions, id: \.importIdentity) { session in
        HStack(spacing: 8) {
          WorkImportSessionSummaryRow(
            session: session,
            lanes: [],
            showsLane: false,
            // Matched by its times alone, so it may be from another window.
            note: session.ranInTerminal == "time" ? "Started while this shell was open" : nil
          )
          Button {
            Task { await open(session) }
          } label: {
            Text(buttonTitle(session)).lineLimit(1).fixedSize()
          }
          .buttonStyle(ADEKitButtonStyle(prominent: true))
          .disabled(openingKey != nil)
        }
        .padding(.trailing, 12)
      }
      if let error {
        Text(error)
          .font(.caption)
          .foregroundStyle(ADEColor.warningText)
          .fixedSize(horizontal: false, vertical: true)
          .padding(.horizontal, 12)
          .padding(.top, 4)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .task(id: shell.id) { await load() }
  }

  private func plan(for session: ExternalSessionSummary) -> WorkImportPlan {
    let home = session.home?.kind == "lane" ? session.home?.laneId : nil
    return workPlanImport(session, surface: "chat", targetLaneId: home ?? shell.laneId, originLaneId: shell.laneId)
  }

  private func buttonTitle(_ session: ExternalSessionSummary) -> String {
    if workImportedSessionRef(for: session) != nil { return "Open" }
    if confirmingKey == session.importIdentity { return "Continue anyway" }
    if openingKey == session.importIdentity { return "Opening…" }
    return plan(for: session).primary?.mode == "resume" ? "Continue as chat" : "Open as chat"
  }

  /// An offer, not an answer the person asked for: a failed read shows nothing,
  /// and Import still lists every session.
  @MainActor
  private func load() async {
    let rows = try? await syncService.listExternalSessions(
      laneId: shell.laneId,
      sessionId: shell.id,
      ranInTerminal: true
    )
    guard !Task.isCancelled else { return }
    sessions = (rows ?? []).filter { $0.ranInTerminal != nil && workImportHasPrompts($0) }
  }

  @MainActor
  private func open(_ session: ExternalSessionSummary) async {
    if let ref = workImportedSessionRef(for: session) {
      navigate(to: ref.sessionId, laneId: session.home?.laneId)
      return
    }
    let plan = plan(for: session)
    guard let action = plan.primary else { return }
    if action.confirmBeforeRun, confirmingKey != session.importIdentity {
      confirmingKey = session.importIdentity
      error = "This session may still be open somewhere else. Close it there first."
      return
    }
    confirmingKey = nil
    error = nil
    openingKey = session.importIdentity
    defer { openingKey = nil }
    do {
      let laneId = plan.targetLaneId ?? shell.laneId
      let result = try await syncService.importExternalSession(
        provider: session.provider,
        sessionId: session.id,
        laneId: laneId,
        target: action.target,
        mode: action.mode
      )
      guard let chatSessionId = result.chatSessionId else {
        error = "The machine returned an incomplete import result."
        return
      }
      if let summary = result.chatSummary { syncService.cacheChatSummary(summary) }
      ADEHaptics.medium()
      navigate(to: chatSessionId, laneId: laneId)
    } catch {
      ADEHaptics.error()
      self.error = error.localizedDescription
    }
  }

  private func navigate(to sessionId: String, laneId: String?) {
    syncService.requestedWorkSessionNavigation = WorkSessionNavigationRequest(sessionId: sessionId, laneId: laneId)
  }
}
