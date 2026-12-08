import SwiftUI
import UIKit

func workPlanResolvedProvider(source: String, fallbackProvider: String?) -> String? {
  let trimmed = source.trimmingCharacters(in: .whitespacesAndNewlines)
  return trimmed.isEmpty ? fallbackProvider : trimmed
}

struct WorkPlanAccentGradient: View {
  let accent: Color

  var body: some View {
    LinearGradient(
      colors: [Color.clear, accent.opacity(0.55), Color.clear],
      startPoint: .leading,
      endPoint: .trailing
    )
    .frame(height: 1)
  }
}

struct WorkPlanProviderHeader: View {
  let plan: WorkPendingPlanApprovalModel
  var fallbackProvider: String? = nil
  var showsChevron: Bool = true

  private var resolvedProvider: String? {
    workPlanResolvedProvider(source: plan.source, fallbackProvider: fallbackProvider)
  }

  private var accent: Color {
    ADEColor.providerChatAccent(for: resolvedProvider)
  }

  var body: some View {
    HStack(spacing: 7) {
      WorkProviderBareLogo(
        provider: resolvedProvider,
        fallbackSymbol: providerIcon(resolvedProvider ?? ""),
        tint: accent,
        size: 16
      )

      Text(plan.providerHeaderVerb(fallbackProvider: fallbackProvider))
        .font(.caption.weight(.semibold))
        .foregroundStyle(accent)
        .lineLimit(1)
        .truncationMode(.tail)

      if showsChevron {
        Image(systemName: "chevron.up")
          .font(.system(size: 9, weight: .bold))
          .foregroundStyle(accent.opacity(0.55))
      }
    }
  }
}

struct WorkPlanComposerCopyButton: View {
  let text: String
  var accent: Color
  @State private var copied = false

  var body: some View {
    Button {
      UIPasteboard.general.string = text
      copied = true
      Task { @MainActor in
        try? await Task.sleep(nanoseconds: 1_400_000_000)
        copied = false
      }
    } label: {
      Label(copied ? "Copied" : "Copy plan", systemImage: copied ? "checkmark" : "doc.on.doc")
        .font(.caption.weight(.semibold))
        .foregroundStyle(copied ? ADEColor.success : accent)
    }
    .buttonStyle(.plain)
    .accessibilityLabel(copied ? "Copied to clipboard" : "Copy plan")
  }
}

struct WorkPlanRejectFeedbackSection: View {
  @Binding var feedbackText: String
  let busy: Bool

  var body: some View {
    VStack(alignment: .leading, spacing: 7) {
      Text("Feedback (optional)")
        .font(.caption2.weight(.semibold))
        .foregroundStyle(ADEColor.textMuted)

      TextField("Describe what to change...", text: $feedbackText, axis: .vertical)
        .lineLimit(2...4)
        .adePromptInputTraits()
        .adeInsetField(cornerRadius: 12, padding: 10)
        .disabled(busy)
    }
    .transition(.opacity.combined(with: .move(edge: .top)))
  }
}

struct WorkPlanApprovalActionRow: View {
  @Binding var rejectFlowVisible: Bool
  @Binding var feedbackText: String
  let busy: Bool
  let onDecision: @MainActor (AgentChatApprovalDecision, String?) async -> Void

  var body: some View {
    HStack(spacing: 8) {
      if rejectFlowVisible {
        Button {
          let feedback = feedbackText.trimmingCharacters(in: .whitespacesAndNewlines)
          Task { await onDecision(.decline, feedback.isEmpty ? nil : feedback) }
        } label: {
          Text(WorkAgentCardLabels.planKeepPlanning)
            .font(.caption.weight(.semibold))
            .foregroundStyle(.white)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 8)
            .background(ADEColor.danger.opacity(0.82), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(busy)
        .accessibilityLabel("Keep planning, with this feedback")

        Button {
          withAnimation(.smooth(duration: 0.2)) {
            rejectFlowVisible = false
            feedbackText = ""
          }
        } label: {
          Text("Cancel")
            .font(.caption.weight(.semibold))
            .foregroundStyle(ADEColor.textSecondary)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 8)
            .background(ADEColor.surfaceBackground.opacity(0.70), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
              RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(ADEColor.border.opacity(0.22), lineWidth: 0.8)
            )
        }
        .buttonStyle(.plain)
        .disabled(busy)
        .accessibilityLabel("Cancel plan rejection")
      }
    }
    .animation(.smooth(duration: 0.2), value: rejectFlowVisible)
  }
}

struct WorkPlanComposerStrip: View {
  let plan: WorkPendingPlanApprovalModel
  let busy: Bool
  var fallbackProvider: String? = nil
  let onDecision: @MainActor (AgentChatApprovalDecision, String?) async -> Void
  /// Approve the plan and implement it in a chat of its own. Nil when this
  /// host cannot offer it (an older brain, a personal chat, a share guest),
  /// which is also what hides the caret beside Approve.
  var onImplementInNewChat: (() -> Void)? = nil

  @State private var rejectFlowVisible = false
  @State private var feedbackText = ""
  @State private var isPlanExpanded = false

  private var resolvedProvider: String? {
    workPlanResolvedProvider(source: plan.source, fallbackProvider: fallbackProvider)
  }

  private var accent: Color {
    ADEColor.providerChatAccent(for: resolvedProvider)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: rejectFlowVisible ? 8 : 0) {
      compactRow
        .frame(height: workChatSubagentActivePopupHeight)

      if rejectFlowVisible {
        WorkPlanRejectFeedbackSection(feedbackText: $feedbackText, busy: busy)
        WorkPlanApprovalActionRow(
          rejectFlowVisible: $rejectFlowVisible,
          feedbackText: $feedbackText,
          busy: busy,
          onDecision: onDecision
        )
      }
    }
    .padding(.horizontal, 10)
    .padding(.vertical, rejectFlowVisible ? 9 : 0)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(ADEColor.cardBackground.opacity(0.76), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 14, style: .continuous)
        .stroke(accent.opacity(0.22), lineWidth: 1)
    )
    .overlay(alignment: .top) {
      WorkPlanAccentGradient(accent: accent)
        .padding(.horizontal, 12)
    }
    .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
    .sheet(isPresented: $isPlanExpanded) {
      WorkPlanFullScreenView(plan: plan, fallbackProvider: fallbackProvider)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
    }
    .animation(.smooth(duration: 0.2), value: rejectFlowVisible)
    .accessibilityElement(children: .contain)
    .accessibilityLabel("\(workChatSurfaceProviderName(resolvedProvider)) plan ready")
  }

  private var compactRow: some View {
    HStack(spacing: 8) {
      Button {
        isPlanExpanded = true
      } label: {
        WorkPlanProviderHeader(plan: plan, fallbackProvider: fallbackProvider)
          .frame(maxWidth: .infinity, alignment: .leading)
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("\(plan.providerHeaderVerb(fallbackProvider: fallbackProvider)). Review full plan.")
      .accessibilityHint("Opens the full plan sheet.")

      if !rejectFlowVisible {
        compactActionButton(
          title: WorkAgentCardLabels.planImplement,
          icon: "checkmark",
          tint: ADEColor.success,
          filled: true,
          accessibilityLabel: "Implement this plan"
        ) {
          Task { await onDecision(.accept, nil) }
        }
        .disabled(busy)

        if let onImplementInNewChat {
          // Approve is the default; this caret is the second way to approve,
          // mirroring the desktop card's split button. It is a menu rather than
          // a second pill so the destructive-looking choice ("a new chat") is
          // never one stray tap away.
          ADEMenu {
            Button {
              onImplementInNewChat()
            } label: {
              Label("Implement in a new chat", systemImage: "plus.bubble")
            }
          } label: {
            Image(systemName: "chevron.down")
              .font(.system(size: 9, weight: .bold))
              .foregroundStyle(ADEColor.success)
              .padding(.horizontal, 7)
              .padding(.vertical, 6)
              .background(ADEColor.success.opacity(0.08), in: Capsule(style: .continuous))
              .overlay(
                Capsule(style: .continuous)
                  .stroke(ADEColor.success.opacity(0.28), lineWidth: 0.8)
              )
          }
          .menuOrder(.fixed)
          .disabled(busy)
          .accessibilityLabel("More ways to implement this plan")
          .accessibilityHint("Opens a menu with Implement in a new chat.")
        }

        compactActionButton(
          title: WorkAgentCardLabels.planKeepPlanning,
          icon: "arrow.uturn.backward",
          tint: ADEColor.textSecondary,
          filled: false,
          accessibilityLabel: "Keep planning and say what to change"
        ) {
          withAnimation(.smooth(duration: 0.2)) {
            rejectFlowVisible = true
          }
        }
        .disabled(busy)
      }
    }
  }

  private func compactActionButton(
    title: String,
    icon: String,
    tint: Color,
    filled: Bool,
    accessibilityLabel: String,
    action: @escaping () -> Void
  ) -> some View {
    Button(action: action) {
      HStack(spacing: 4) {
        Image(systemName: icon)
          .font(.system(size: 9, weight: .bold))
        Text(title)
          .font(.caption2.weight(.semibold))
          .lineLimit(1)
      }
      .foregroundStyle(filled ? .white : tint)
      .padding(.horizontal, 8)
      .padding(.vertical, 5)
      .background(
        filled ? tint.opacity(0.86) : tint.opacity(0.08),
        in: Capsule(style: .continuous)
      )
      .overlay(
        Capsule(style: .continuous)
          .stroke(tint.opacity(filled ? 0.18 : 0.28), lineWidth: 0.8)
      )
    }
    .buttonStyle(.plain)
    .accessibilityLabel(accessibilityLabel)
  }
}

/// Header line for an approval card: "Pi · Run bash?" when the host named the
/// ask, "Pi · Approval" otherwise. Shared by the pinned strip and its detail
/// sheet so the two cannot drift.
func workApprovalCardHeadline(
  _ approval: WorkPendingApprovalModel,
  fallbackProvider: String?
) -> String {
  let providerName = workChatSurfaceProviderName(fallbackProvider)
  let title = approval.title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  return "\(providerName) · \(title.isEmpty ? "Approval" : title)"
}

/// Pinned tool / file-change approval badge shown directly above the composer,
/// mirroring `WorkPlanComposerStrip`. Collapsed row = provider logo + "{Provider}
/// · Approval" + Accept / Decline; tapping the header opens a detail sheet that
/// adds an "Accept all for session" action and the raw request detail. Wired to
/// the same `onApproveRequest` path the plan badge uses (accept / accept_for_session
/// / decline).
struct WorkApprovalComposerStrip: View {
  let approval: WorkPendingApprovalModel
  let busy: Bool
  var fallbackProvider: String? = nil
  let onDecision: @MainActor (AgentChatApprovalDecision) async -> Void

  @State private var detailPresented = false

  private var accent: Color { ADEColor.providerChatAccent(for: fallbackProvider) }
  private var headline: String { workApprovalCardHeadline(approval, fallbackProvider: fallbackProvider) }
  /// The description as shown: masked like every command on screen, then
  /// split so a character a screen would not draw is named, never drawn raw.
  private var shownDescription: String { workRedactCommandLine(approval.description) }
  /// The one line cannot name every character, so it carries a mark instead;
  /// the detail sheet names them in place.
  private var hasHiddenChars: Bool {
    workHasHiddenApprovalChars(approval.description) || workHasHiddenApprovalChars(approval.detail)
  }

  var body: some View {
    compactRow
      .padding(.horizontal, 10)
      .padding(.vertical, 8)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(ADEColor.cardBackground.opacity(0.76), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: 14, style: .continuous)
          .stroke(accent.opacity(0.22), lineWidth: 1)
      )
      .overlay(alignment: .top) {
        WorkPlanAccentGradient(accent: accent)
          .padding(.horizontal, 12)
      }
      .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
      .sheet(isPresented: $detailPresented) {
        WorkApprovalDetailSheet(
          approval: approval,
          busy: busy,
          fallbackProvider: fallbackProvider,
          onDecision: onDecision
        )
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
      }
      .accessibilityElement(children: .contain)
      .accessibilityLabel("\(headline). \(workApprovalNamedText(shownDescription))")
  }

  private var compactRow: some View {
    HStack(spacing: 8) {
      Button {
        detailPresented = true
      } label: {
        HStack(spacing: 7) {
          WorkProviderBareLogo(
            provider: fallbackProvider,
            fallbackSymbol: providerIcon(fallbackProvider ?? ""),
            tint: accent,
            size: 16
          )
          VStack(alignment: .leading, spacing: 1) {
            Text(headline)
              .font(.caption.weight(.semibold))
              .foregroundStyle(accent)
              .lineLimit(1)
            HStack(spacing: 4) {
              if hasHiddenChars {
                WorkApprovalHiddenCharsMark(size: 9)
              }
              Text(workApprovalAttributedString(
                workApprovalTextParts(shownDescription, limit: .inline).parts
              ))
                .font(.caption2)
                .foregroundStyle(ADEColor.textSecondary)
                .lineLimit(1)
                .truncationMode(.tail)
            }
          }
          Image(systemName: "chevron.up")
            .font(.system(size: 9, weight: .bold))
            .foregroundStyle(accent.opacity(0.55))
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Review approval details and more options.")
      .accessibilityHint("Opens the approval detail sheet.")

      WorkApprovalCompactActionButton(
        title: "Accept",
        icon: "checkmark",
        tint: ADEColor.success,
        filled: true,
        accessibilityLabel: "Accept and allow this action"
      ) {
        Task { await onDecision(.accept) }
      }
      .disabled(busy)

      WorkApprovalCompactActionButton(
        title: "Decline",
        icon: "xmark",
        tint: ADEColor.danger,
        filled: false,
        accessibilityLabel: "Decline this action"
      ) {
        Task { await onDecision(.decline) }
      }
      .disabled(busy)
    }
  }
}

/// Compact capsule button matching the plan badge's action buttons — used by the
/// collapsed approval strip.
private struct WorkApprovalCompactActionButton: View {
  let title: String
  let icon: String
  let tint: Color
  let filled: Bool
  let accessibilityLabel: String
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      HStack(spacing: 4) {
        Image(systemName: icon)
          .font(.system(size: 9, weight: .bold))
        Text(title)
          .font(.caption2.weight(.semibold))
          .lineLimit(1)
      }
      .foregroundStyle(filled ? .white : tint)
      .padding(.horizontal, 8)
      .padding(.vertical, 5)
      .background(
        filled ? tint.opacity(0.86) : tint.opacity(0.08),
        in: Capsule(style: .continuous)
      )
      .overlay(
        Capsule(style: .continuous)
          .stroke(tint.opacity(filled ? 0.18 : 0.28), lineWidth: 0.8)
      )
    }
    .buttonStyle(.plain)
    .accessibilityLabel(accessibilityLabel)
  }
}

/// Expanded approval sheet: full request detail plus the three decision actions,
/// including "Allow for this chat" which doesn't fit the collapsed strip.
struct WorkApprovalDetailSheet: View {
  let approval: WorkPendingApprovalModel
  let busy: Bool
  var fallbackProvider: String? = nil
  let onDecision: @MainActor (AgentChatApprovalDecision) async -> Void

  @Environment(\.dismiss) private var dismiss

  private var accent: Color { ADEColor.providerChatAccent(for: fallbackProvider) }
  private var headline: String { workApprovalCardHeadline(approval, fallbackProvider: fallbackProvider) }

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 16) {
          HStack(spacing: 7) {
            WorkProviderBareLogo(
              provider: fallbackProvider,
              fallbackSymbol: providerIcon(fallbackProvider ?? ""),
              tint: accent,
              size: 18
            )
            Text(headline)
              .font(.caption.weight(.semibold))
              .foregroundStyle(accent)
          }

          // Masked first, then named: a secret stays hidden, and a carriage
          // return or a direction override in what is left is shown in place.
          WorkApprovalTextView(
            text: workRedactCommandLine(approval.description),
            font: .title3.weight(.semibold)
          )

          if let detail = approval.detail, !detail.isEmpty {
            WorkApprovalDetailBlock(text: workRedactCommandLine(detail))
          }

          VStack(spacing: 10) {
            actionButton(title: "Accept", icon: "checkmark", tint: ADEColor.success, filled: true) {
              await onDecision(.accept)
            }
            actionButton(title: "Allow for this chat", icon: "checkmark.circle", tint: accent, filled: false) {
              await onDecision(.acceptForSession)
            }
            actionButton(title: "Decline", icon: "xmark", tint: ADEColor.danger, filled: false) {
              await onDecision(.decline)
            }
          }
        }
        .padding(20)
      }
      .scrollIndicators(.hidden)
      .background(workChatCanvasBackground.ignoresSafeArea())
      .navigationTitle("Approval")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarLeading) {
          Button {
            dismiss()
          } label: {
            Image(systemName: "xmark")
              .font(.system(size: 13, weight: .semibold))
              .foregroundStyle(ADEColor.textSecondary)
          }
          .accessibilityLabel("Dismiss approval")
        }
      }
    }
  }

  private func actionButton(
    title: String,
    icon: String,
    tint: Color,
    filled: Bool,
    action: @escaping @MainActor () async -> Void
  ) -> some View {
    Button {
      Task {
        await action()
        dismiss()
      }
    } label: {
      HStack(spacing: 6) {
        Image(systemName: icon)
          .font(.system(size: 12, weight: .bold))
        Text(title)
          .font(.subheadline.weight(.semibold))
        Spacer(minLength: 0)
      }
      .foregroundStyle(filled ? .white : tint)
      .padding(.horizontal, 14)
      .padding(.vertical, 11)
      .frame(maxWidth: .infinity)
      .background(
        filled ? tint.opacity(0.86) : tint.opacity(0.08),
        in: RoundedRectangle(cornerRadius: 12, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: 12, style: .continuous)
          .stroke(tint.opacity(filled ? 0.20 : 0.28), lineWidth: 0.8)
      )
    }
    .buttonStyle(.plain)
    .disabled(busy)
    .accessibilityLabel(title)
  }
}

/// The request detail in the sheet: the exact text, every character a screen
/// would not draw named in place. Not clipped like a tool output box: the
/// person is deciding whether to run it, and a long text is already cut to its
/// beginning and end by `WorkApprovalTextView`.
private struct WorkApprovalDetailBlock: View {
  let text: String

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      WorkOutputBlockHeader(title: "Request detail", copyText: text)
      WorkApprovalTextView(text: text, font: .system(.caption, design: .monospaced))
        .padding(10)
        .background(ADEColor.recessedBackground.opacity(0.9), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }
  }
}

struct WorkPlanFullScreenView: View {
  let plan: WorkPendingPlanApprovalModel
  var fallbackProvider: String? = nil
  @Environment(\.dismiss) private var dismiss

  private var resolvedProvider: String? {
    workPlanResolvedProvider(source: plan.source, fallbackProvider: fallbackProvider)
  }

  private var accent: Color {
    ADEColor.providerChatAccent(for: resolvedProvider)
  }

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 16) {
          WorkPlanProviderHeader(plan: plan, fallbackProvider: fallbackProvider, showsChevron: false)

          if !plan.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            Text(plan.title)
              .font(.title3.weight(.semibold))
              .foregroundStyle(ADEColor.textPrimary)
              .frame(maxWidth: .infinity, alignment: .leading)
          }

          WorkMarkdownRenderer(markdown: plan.planText)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(20)
      }
      .scrollIndicators(.hidden)
      .background(workChatCanvasBackground.ignoresSafeArea())
      .navigationTitle(WorkAgentCardLabels.planHeadline)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarLeading) {
          Button {
            dismiss()
          } label: {
            Image(systemName: "xmark")
              .font(.system(size: 13, weight: .semibold))
              .foregroundStyle(ADEColor.textSecondary)
          }
          .accessibilityLabel("Dismiss plan")
        }
        ToolbarItem(placement: .topBarTrailing) {
          WorkPlanComposerCopyButton(text: plan.planText, accent: accent)
        }
      }
    }
  }
}

/// An agent's ask on the agent card frame (`providerMetadata.agentCard`): any
/// provider's tool, command or file approval, or an MCP server's sign-in link.
/// The header says who asks (the provider, then the subagent and the server);
/// the buttons name what the answer does. A tap shows at once: the tapped
/// button spins and says "Sending…", the others disable. The desktop twin is
/// `AgentCardComposer.tsx`.
/// A Deny's typed reason per card, kept outside `WorkAgentCardStrip`.
@MainActor
enum WorkAgentCardNoteDrafts {
  static var notes: [String: String] = [:]
}

struct WorkAgentCardStrip: View {
  /// The card's item id: a new card starts fresh.
  let itemId: String
  let card: WorkAgentCardModel
  /// The provider's own words about the ask (the request's description).
  var prose: String? = nil
  /// The subagent that raised the card, named in the header.
  var subagentName: String? = nil
  /// The whole request as the host sent it (where a command runs, the extra
  /// access it asks for, its full text). The card shows a short form; this
  /// stays one tap away under Details.
  var requestDetail: String? = nil
  let busy: Bool
  var fallbackProvider: String? = nil
  /// Sends a picked choice (`answers`) or a Deny's typed reason. Without it the
  /// strip offers only the plain decisions.
  var onAnswer: (@MainActor (AgentChatApprovalDecision, [String: AgentChatInputAnswerValue]?, String?) async -> Void)? = nil
  let onDecision: @MainActor (AgentChatApprovalDecision) async -> Void

  @Environment(\.openURL) private var openURL
  @Environment(\.colorScheme) private var colorScheme
  @State private var opened = false
  @State private var detailsShown = false
  @State private var tapped: String? = nil
  @State private var status: String? = nil
  @State private var noteOpen = false
  @State private var note = ""
  @FocusState private var noteFocused: Bool

  private var accent: Color { ADEColor.providerChatAccent(for: fallbackProvider) }
  /// The accent as a fill the card can show, with a label that reads on it
  /// (Codex's warm white on a light card, Cursor's near-black on a dark one).
  private var ink: (fill: Color, label: Color) {
    ADEColor.readableAccentFill(accent, dark: colorScheme == .dark)
  }
  private var locked: Bool { busy || tapped != nil }
  /// The subagent and the MCP server, once each: a subagent named like its
  /// server would otherwise give `ForEach` two rows with one identity.
  private var viaNames: [String] {
    var names: [String] = []
    for name in [subagentName, card.serverName] {
      guard let name, !name.isEmpty, !names.contains(name) else { continue }
      names.append(name)
    }
    return names
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 9) {
      header
      if card.kind != .approve, let detail = card.detail, !detail.isEmpty {
        // Masked, with each character a screen would not draw named, as every
        // approval shows its text.
        ScrollView {
          WorkApprovalTextView(
            text: workRedactCommandLine(detail),
            font: .footnote,
            foreground: ADEColor.textSecondary
          )
        }
        .frame(maxHeight: 96)
        .fixedSize(horizontal: false, vertical: true)
      }
      switch card.kind {
      case .link: linkBody
      case .approve: approveBody
      case .answer, .plan: EmptyView()
      }
      if let status {
        Text(status)
          .font(.caption2)
          .foregroundStyle(ADEColor.textSecondary)
          .accessibilityAddTraits(.updatesFrequently)
      }
    }
    .padding(12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(ADEColor.cardBackground.opacity(0.82), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 14, style: .continuous)
        .stroke(ink.fill.opacity(0.28), lineWidth: 1)
    )
    .accessibilityElement(children: .contain)
    .accessibilityLabel(card.headline)
    .onChange(of: itemId) { _, newId in
      opened = false
      tapped = nil
      status = nil
      note = WorkAgentCardNoteDrafts.notes[newId] ?? ""
      noteOpen = !note.isEmpty
    }
    // The strip is hidden while its answer is sent and shown again if that
    // fails: the typed reason lives outside it, so the retry keeps it.
    .onAppear {
      if let saved = WorkAgentCardNoteDrafts.notes[itemId], !saved.isEmpty {
        note = saved
        noteOpen = true
      }
    }
    .onChange(of: note) { _, value in
      WorkAgentCardNoteDrafts.notes[itemId] = value.isEmpty ? nil : value
    }
  }

  /// The typed reason, when Deny takes one and something was typed.
  private var typedNote: String? {
    guard card.denyNote, onAnswer != nil else { return nil }
    let trimmed = note.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }

  private var header: some View {
    HStack(alignment: .top, spacing: 9) {
      Image(systemName: card.kind == .approve && card.serverName == nil ? "checkmark.shield.fill" : "powerplug.fill")
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(ink.label)
        .frame(width: 28, height: 28)
        .background(ink.fill.opacity(0.85), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 2) {
        HStack(spacing: 5) {
          WorkProviderBareLogo(
            provider: fallbackProvider,
            fallbackSymbol: providerIcon(fallbackProvider ?? ""),
            tint: accent,
            size: 12
          )
          Text(workChatSurfaceProviderName(fallbackProvider))
            .font(.caption2)
            .foregroundStyle(ADEColor.textSecondary)
          ForEach(viaNames, id: \.self) { server in
            Text(server)
              .font(.caption2.monospaced())
              .foregroundStyle(ADEColor.textSecondary)
              .padding(.horizontal, 5)
              .padding(.vertical, 1)
              .background(ADEColor.textSecondary.opacity(0.12), in: RoundedRectangle(cornerRadius: 4, style: .continuous))
              .lineLimit(1)
          }
        }
        Text(card.headline)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(2)
      }
      Spacer(minLength: 0)
      Button {
        answer("decline", .decline)
      } label: {
        Image(systemName: "xmark")
          .font(.system(size: 11, weight: .bold))
          .foregroundStyle(ADEColor.textSecondary)
          .frame(width: 26, height: 26)
          .background(ADEColor.textSecondary.opacity(0.1), in: Circle())
      }
      .buttonStyle(.plain)
      .disabled(locked)
      .accessibilityLabel(WorkAgentCardLabels.notNow)
    }
  }

  @ViewBuilder
  private var linkBody: some View {
    let url = card.linkURL ?? ""
    let host = card.linkHost ?? url
    if !card.linkOpenable {
      Text(WorkAgentCardLabels.linkNotOpenable)
        .font(.footnote)
        .foregroundStyle(ADEColor.textSecondary)
      ScrollView {
        WorkApprovalTextView(
          text: workRedactCommandLine(url),
          font: .caption.monospaced(),
          foreground: ADEColor.textSecondary
        )
      }
      .frame(maxHeight: 60)
      .fixedSize(horizontal: false, vertical: true)
      // Opened by hand somewhere else: the person still tells the agent when
      // they are done.
      HStack(spacing: 8) {
        quietButton(WorkAgentCardLabels.linkCopy) { copy(url) }
        quietButton(WorkAgentCardLabels.notNow) { answer("decline", .decline) }
        Spacer(minLength: 0)
        secondaryButton(WorkAgentCardLabels.linkContinue, id: "accept") { answer("accept", .accept) }
      }
    } else {
      if opened && card.retriesOnAccept {
        Text(WorkAgentCardLabels.linkRetriesOnAccept)
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
      }
      HStack(spacing: 8) {
        Text(host)
          .font(.caption.monospaced())
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(1)
          .truncationMode(.middle)
        Spacer(minLength: 4)
        quietButton(WorkAgentCardLabels.linkCopy) { copy(url) }
        if opened {
          quietButton(WorkAgentCardLabels.linkOpenAgain) { open(url) }
        }
      }
      HStack(spacing: 8) {
        quietButton(WorkAgentCardLabels.notNow) { answer("decline", .decline) }
        Spacer(minLength: 0)
        if opened {
          primaryButton(WorkAgentCardLabels.linkContinue, icon: "checkmark", id: "accept") {
            answer("accept", .accept)
          }
        } else {
          primaryButton(WorkAgentCardLabels.linkOpen(host), icon: "arrow.up.right.square", id: "open") {
            open(url)
          }
        }
      }
    }
  }

  @ViewBuilder
  private var approveBody: some View {
    // The provider's words, then the exact subject: masked first, then every
    // character a screen would not draw named in place (`WorkApprovalTextView`).
    // Both scroll when long; nothing is cut silently.
    // The request's own words and the descriptor's extra words, once each.
    let proseLines = approveProseLines
    let shownProse = proseLines.joined(separator: "\n")
    if !proseLines.isEmpty {
      ScrollView {
        WorkApprovalTextView(text: shownProse, font: .footnote, foreground: ADEColor.textSecondary)
      }
      .frame(maxHeight: 96)
      .fixedSize(horizontal: false, vertical: true)
    }
    // The exact subject; a tool-only ask shows the tool's name unless the
    // headline or the prose already says it.
    let subject = (card.subjectVerbatim?.isEmpty == false ? card.subjectVerbatim : nil)
      ?? (card.subjectLabel.flatMap { label in
        card.headline.contains(label) || shownProse.contains(label) ? nil : label
      })
    if let subject, !subject.isEmpty,
       !shownProse.contains(workRedactCommandLine(subject)) || workHasHiddenApprovalChars(subject) {
      ScrollView {
        WorkApprovalTextView(text: workRedactCommandLine(subject), font: .caption.monospaced())
      }
      .frame(maxHeight: 84)
      .fixedSize(horizontal: false, vertical: true)
      .padding(8)
      .background(Color.black.opacity(0.2), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    }
    if card.denyNote, onAnswer != nil {
      if noteOpen {
        TextField(WorkAgentCardLabels.denyNotePlaceholder, text: $note, axis: .vertical)
          .font(.footnote)
          .lineLimit(1...4)
          .focused($noteFocused)
          .disabled(locked)
          .padding(8)
          .background(ADEColor.recessedBackground.opacity(0.9), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
          .accessibilityLabel(WorkAgentCardLabels.denyNotePlaceholder)
      } else {
        Button(WorkAgentCardLabels.denyWithNote) {
          noteOpen = true
          noteFocused = true
        }
        .font(.caption)
        .foregroundStyle(ADEColor.textSecondary)
        .buttonStyle(.plain)
        .disabled(locked)
      }
    }
    // The provider's own extra choices, each sent by its value.
    if let choices = card.choices, !choices.isEmpty, onAnswer != nil {
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 8) {
          ForEach(Array(choices.enumerated()), id: \.offset) { index, choice in
            secondaryButton(choice.label, id: "choice:\(index)") {
              answerChoice("choice:\(index)", choice)
            }
          }
        }
      }
    }
    HStack(spacing: 8) {
      quietButton(WorkAgentCardLabels.deny, id: "decline") { answer("decline", .decline, note: typedNote) }
      if let requestDetail, !requestDetail.isEmpty {
        Button("Details") { detailsShown = true }
          .font(.caption.weight(.medium))
          .foregroundStyle(ADEColor.textSecondary)
          .buttonStyle(.plain)
          .accessibilityHint("Shows the whole request: where it runs and what it asks for.")
          .sheet(isPresented: $detailsShown) {
            WorkAgentCardDetailSheet(headline: card.headline, detail: requestDetail)
              .presentationDetents([.medium, .large])
              .presentationDragIndicator(.visible)
          }
      }
      Spacer(minLength: 0)
      if let label = card.allowForChatLabel {
        secondaryButton(label, id: "accept_for_session") { answer("accept_for_session", .acceptForSession) }
      }
      // No option fits a plain Allow (`allow: false`): only the provider's
      // own choices above can approve, so no Allow goes out as a cancel.
      if !(card.allow == false && onAnswer != nil) {
        primaryButton(WorkAgentCardLabels.allow, icon: "checkmark", id: "accept") { answer("accept", .accept) }
      }
    }
    if subagentName != nil, let label = card.allowForChatLabel {
      Text("\(label) covers this whole chat: the main agent and all its subagents.")
        .font(.caption2)
        .foregroundStyle(ADEColor.textSecondary)
    }
  }

  /// The approval's words to show: the request's and the descriptor's,
  /// masked, without blanks, repeats or a copy of the headline.
  private var approveProseLines: [String] {
    var lines: [String] = []
    for text in [prose, card.detail] {
      guard let text else { continue }
      let shown = workRedactCommandLine(text)
      let trimmed = shown.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty, trimmed != card.headline, !lines.contains(shown) else { continue }
      lines.append(shown)
    }
    return lines
  }

  private func open(_ url: String) {
    guard let target = URL(string: url) else { return }
    openURL(target)
    opened = true
    status = nil
  }

  private func copy(_ url: String) {
    UIPasteboard.general.string = url
    status = "Link copied"
  }

  private func answer(_ id: String, _ decision: AgentChatApprovalDecision, note: String? = nil) {
    guard !locked else { return }
    tapped = id
    Task {
      if let note, let onAnswer {
        await onAnswer(decision, nil, note)
      } else {
        await onDecision(decision)
      }
      // A failed answer leaves the card up: let it be tapped again.
      tapped = nil
    }
  }

  private func answerChoice(_ id: String, _ choice: WorkAgentCardChoice) {
    guard !locked, let onAnswer else { return }
    tapped = id
    let questionId = card.choiceQuestionId ?? "decision"
    let reason = choice.decision == .decline ? typedNote : nil
    Task {
      await onAnswer(choice.decision, [questionId: .strings([choice.value])], reason)
      tapped = nil
    }
  }

  private func primaryButton(_ title: String, icon: String, id: String, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      HStack(spacing: 5) {
        if tapped == id {
          ProgressView().controlSize(.mini).tint(ink.label)
        } else {
          Image(systemName: icon).font(.system(size: 11, weight: .bold))
        }
        Text(tapped == id ? WorkAgentCardLabels.sending : title)
          .font(.footnote.weight(.semibold))
          .lineLimit(1)
      }
      .foregroundStyle(ink.label)
      .padding(.horizontal, 12)
      .padding(.vertical, 8)
      .background(ink.fill.opacity(locked ? 0.45 : 1), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
    }
    .buttonStyle(.plain)
    .disabled(locked)
  }

  private func secondaryButton(_ title: String, id: String, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      HStack(spacing: 5) {
        if tapped == id { ProgressView().controlSize(.mini) }
        Text(tapped == id ? WorkAgentCardLabels.sending : title)
          .font(.footnote.weight(.semibold))
          .lineLimit(1)
      }
      .foregroundStyle(ADEColor.textPrimary)
      .padding(.horizontal, 10)
      .padding(.vertical, 8)
      .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).stroke(ink.fill.opacity(0.55), lineWidth: 1))
    }
    .buttonStyle(.plain)
    .disabled(locked)
  }

  private func quietButton(_ title: String, id: String? = nil, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Text(id != nil && tapped == id ? WorkAgentCardLabels.sending : title)
        .font(.caption.weight(.medium))
        .foregroundStyle(ADEColor.textSecondary)
    }
    .buttonStyle(.plain)
    .disabled(locked)
  }
}

/// The whole request behind an agent card, masked, with every character a
/// screen would not draw named (`WorkApprovalTextView`). Read only: the answer
/// stays on the card, so this sheet never offers a choice the card does not.
private struct WorkAgentCardDetailSheet: View {
  let headline: String
  let detail: String
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 8) {
          WorkOutputBlockHeader(title: "Request detail", copyText: workRedactCommandLine(detail))
          WorkApprovalTextView(text: workRedactCommandLine(detail), font: .system(.caption, design: .monospaced))
            .padding(10)
            .background(ADEColor.recessedBackground.opacity(0.9), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
        .padding(20)
      }
      .background(workChatCanvasBackground.ignoresSafeArea())
      .navigationTitle(headline)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarLeading) {
          Button {
            dismiss()
          } label: {
            Image(systemName: "xmark")
              .font(.system(size: 13, weight: .semibold))
              .foregroundStyle(ADEColor.textSecondary)
          }
          .accessibilityLabel("Close details")
        }
      }
    }
  }
}
