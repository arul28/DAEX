import SwiftUI
import UIKit

func workPlanResolvedProvider(source: String, fallbackProvider: String?) -> String? {
  workCardAskerProvider(source: source, fallbackProvider: fallbackProvider)
}

/// A shared decision control for the composer, review cards and approval sheet.
/// The solid action uses the deep green in light mode and dark ink on bright
/// green in dark mode. Other choices keep their own text and a light wash.
struct WorkDecisionButton: View {
  enum Tone { case accept, decline, neutral, accent }

  let title: String
  var icon: String? = nil
  let tone: Tone
  var fillWidth = false
  let accessibilityLabel: String
  let action: () -> Void
  @Environment(\.colorScheme) private var scheme

  private var tint: Color {
    switch tone {
    case .accept: ADEColor.successText
    case .decline: ADEColor.dangerText
    case .neutral: ADEColor.textSecondary
    case .accent: ADEColor.accentText
    }
  }

  var body: some View {
    let solid = tone == .accept
    let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
    Button(action: action) {
      HStack(spacing: 5) {
        if let icon {
          Image(systemName: icon).font(.caption.weight(.bold))
        }
        Text(title)
          .font(.footnote.weight(.semibold))
          .fixedSize(horizontal: false, vertical: true)
      }
      .foregroundStyle(solid ? (scheme == .dark ? Color.black : Color.white) : tint)
      .padding(.horizontal, 10)
      .padding(.vertical, 6)
      .frame(minWidth: 44, maxWidth: fillWidth ? .infinity : nil, minHeight: 44)
      .background(solid ? tint : tint.opacity(0.08), in: shape)
      .overlay(ADEKitRim(shape: shape, tint: solid ? nil : tint))
      .contentShape(shape)
    }
    .buttonStyle(ADEPressableCardStyle())
    .accessibilityLabel(accessibilityLabel)
  }
}

struct WorkPlanProviderHeader: View {
  let plan: WorkPendingPlanApprovalModel
  var fallbackProvider: String? = nil
  var showsChevron: Bool = true
  @Environment(\.ctoBotAvatar) private var scout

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

      Text(plan.providerHeaderVerb(fallbackProvider: fallbackProvider, scout: scout))
        .font(.footnote.weight(.semibold))
        .foregroundStyle(ADEColor.textPrimary)
        .lineLimit(1)
        .truncationMode(.tail)

      if showsChevron {
        Image(systemName: "chevron.up")
          .font(.system(size: 9, weight: .bold))
          .foregroundStyle(ADEColor.textSecondary)
      }
    }
  }
}

struct WorkPlanComposerCopyButton: View {
  let text: String
  var accessibilityCopyLabel = "Copy plan"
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
        .foregroundStyle(copied ? ADEColor.successText : ADEColor.accentText)
        .frame(minWidth: 44, minHeight: 44)
        .contentShape(Rectangle())
    }
    .buttonStyle(ADEPressableCardStyle())
    .accessibilityLabel(copied ? "Copied to clipboard" : accessibilityCopyLabel)
  }
}

struct WorkPlanRejectFeedbackSection: View {
  @Binding var feedbackText: String
  let busy: Bool
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    VStack(alignment: .leading, spacing: 7) {
      Text("Feedback (optional)")
        .font(.caption.weight(.semibold))
        .foregroundStyle(ADEColor.textSecondary)

      TextField("Describe what to change...", text: $feedbackText, axis: .vertical)
        .lineLimit(2...4)
        .adePromptInputTraits()
        .adeInsetField(cornerRadius: 12, padding: 10)
        .disabled(busy)
    }
    .transition(reduceMotion ? .identity : .opacity)
  }
}

struct WorkPlanApprovalActionRow: View {
  @Binding var rejectFlowVisible: Bool
  @Binding var feedbackText: String
  let busy: Bool
  let onDecision: @MainActor (AgentChatApprovalDecision, String?) async -> Void

  var body: some View {
    if rejectFlowVisible {
      HStack(spacing: 8) {
        WorkDecisionButton(
          title: WorkAgentCardLabels.planKeepPlanning,
          icon: "arrow.uturn.backward",
          tone: .accent,
          fillWidth: true,
          accessibilityLabel: "Keep planning, with this feedback"
        ) {
          let feedback = feedbackText.trimmingCharacters(in: .whitespacesAndNewlines)
          Task { await onDecision(.decline, feedback.isEmpty ? nil : feedback) }
        }

        WorkDecisionButton(
          title: "Cancel", tone: .neutral, fillWidth: true, accessibilityLabel: "Cancel plan rejection"
        ) {
          rejectFlowVisible = false
          feedbackText = ""
        }
      }
      .disabled(busy)
    }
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

  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.ctoBotAvatar) private var scout

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      if rejectFlowVisible {
        reviewButton
      } else {
        ViewThatFits(in: .horizontal) {
          HStack(spacing: 10) {
            reviewButton
            actions(fillWidth: false)
          }
          VStack(alignment: .leading, spacing: 4) {
            reviewButton
            actions(fillWidth: true)
          }
        }
      }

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
    .padding(.horizontal, 12)
    .padding(.vertical, 9)
    .workTranscriptSurface(stripe: ADEColor.warningText)
    .sheet(isPresented: $isPlanExpanded) {
      WorkPlanFullScreenView(plan: plan, fallbackProvider: fallbackProvider)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
    }
    .animation(reduceMotion ? nil : .snappy, value: rejectFlowVisible)
    .accessibilityElement(children: .contain)
    .accessibilityLabel("\(workCardAskerName(scout, provider: resolvedProvider)) plan ready")
  }

  private var reviewButton: some View {
    Button {
      isPlanExpanded = true
    } label: {
      VStack(alignment: .leading, spacing: 3) {
        WorkPlanProviderHeader(plan: plan, fallbackProvider: fallbackProvider)
        if !plan.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          Text(plan.title)
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(1)
            .truncationMode(.tail)
        }
      }
      .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
      .contentShape(Rectangle())
    }
    .buttonStyle(ADEPressableCardStyle())
    .accessibilityLabel("\(plan.providerHeaderVerb(fallbackProvider: fallbackProvider, scout: scout)). Review full plan.")
    .accessibilityHint("Opens the full plan sheet.")
  }

  private func actions(fillWidth: Bool) -> some View {
    HStack(spacing: 8) {
      WorkDecisionButton(
        title: WorkAgentCardLabels.planImplement,
        icon: "checkmark",
        tone: .accept,
        fillWidth: fillWidth,
        accessibilityLabel: "Implement this plan"
      ) {
        Task { await onDecision(.accept, nil) }
      }

      if let onImplementInNewChat {
        // A separate menu keeps handoff a deliberate, two-tap choice.
        ADEMenu {
          Button {
            onImplementInNewChat()
          } label: {
            Label("Implement in a new chat", systemImage: "plus.bubble")
          }
        } label: {
          Image(systemName: "chevron.down")
            .font(.caption.weight(.bold))
            .foregroundStyle(ADEColor.successText)
            .frame(width: 44, height: 44)
            .background(ADEColor.successText.opacity(0.08), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .contentShape(Rectangle())
        }
        .menuOrder(.fixed)
        .accessibilityLabel("More ways to implement this plan")
        .accessibilityHint("Opens a menu with Implement in a new chat.")
      }

      WorkDecisionButton(
        title: WorkAgentCardLabels.planKeepPlanning,
        icon: "arrow.uturn.backward",
        tone: .neutral,
        fillWidth: fillWidth,
        accessibilityLabel: "Keep planning and say what to change"
      ) {
        rejectFlowVisible = true
      }
    }
    .disabled(busy)
  }
}

/// Header line for an approval card: "Pi · Run bash?" when the host named the
/// ask, "Pi · Approval" otherwise. Shared by the pinned strip and its detail
/// sheet so the two cannot drift.
func workApprovalCardHeadline(
  _ approval: WorkPendingApprovalModel,
  fallbackProvider: String?,
  scout: CtoBotAvatarContext?
) -> String {
  let askerName = workCardAskerName(scout, provider: fallbackProvider)
  let title = approval.title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  return "\(askerName) · \(title.isEmpty ? "Approval" : title)"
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

  @Environment(\.ctoBotAvatar) private var scout
  @State private var detailPresented = false

  private var accent: Color { ADEColor.providerChatAccent(for: fallbackProvider) }
  private var headline: String { workApprovalCardHeadline(approval, fallbackProvider: fallbackProvider, scout: scout) }
  /// The description as shown: masked like every command on screen, then
  /// split so a character a screen would not draw is named, never drawn raw.
  private var shownDescription: String { workRedactCommandLine(approval.description) }
  /// The one line cannot name every character, so it carries a mark instead;
  /// the detail sheet names them in place.
  private var hasHiddenChars: Bool {
    workHasHiddenApprovalChars(approval.description) || workHasHiddenApprovalChars(approval.detail)
  }

  var body: some View {
    let shownDescription = self.shownDescription
    let review = reviewButton(description: shownDescription)
    ViewThatFits(in: .horizontal) {
      HStack(spacing: 10) {
        review
        actions(fillWidth: false)
      }
      VStack(alignment: .leading, spacing: 6) {
        review
        actions(fillWidth: true)
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 9)
    .workTranscriptSurface(stripe: ADEColor.warningText)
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

  private func reviewButton(description shownDescription: String) -> some View {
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
        VStack(alignment: .leading, spacing: 3) {
          Text(headline)
            .font(.footnote.weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
          HStack(spacing: 4) {
            if hasHiddenChars {
              WorkApprovalHiddenCharsMark(size: 9)
            }
            Text(workApprovalAttributedString(
              workApprovalTextParts(shownDescription, limit: .inline).parts
            ))
              .font(.caption.monospaced())
              .foregroundStyle(ADEColor.textSecondary)
              .lineLimit(1)
              .truncationMode(.tail)
          }
        }
        Image(systemName: "chevron.up")
          .font(.system(size: 9, weight: .bold))
          .foregroundStyle(ADEColor.textSecondary)
      }
      .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
      .contentShape(Rectangle())
    }
    .buttonStyle(ADEPressableCardStyle())
    .accessibilityLabel("Review approval details and more options.")
    .accessibilityHint("Opens the approval detail sheet.")
  }

  private func actions(fillWidth: Bool) -> some View {
    HStack(spacing: 8) {
      WorkDecisionButton(
        title: "Accept",
        icon: "checkmark",
        tone: .accept,
        fillWidth: fillWidth,
        accessibilityLabel: "Accept and allow this action"
      ) {
        Task { await onDecision(.accept) }
      }
      .disabled(busy)

      WorkDecisionButton(
        title: "Decline",
        icon: "xmark",
        tone: .decline,
        fillWidth: fillWidth,
        accessibilityLabel: "Decline this action"
      ) {
        Task { await onDecision(.decline) }
      }
      .disabled(busy)
    }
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
  @Environment(\.ctoBotAvatar) private var scout

  private var accent: Color { ADEColor.providerChatAccent(for: fallbackProvider) }
  private var headline: String { workApprovalCardHeadline(approval, fallbackProvider: fallbackProvider, scout: scout) }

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
              .foregroundStyle(ADEColor.textPrimary)
            Spacer(minLength: 0)
            Label("Pending approval", systemImage: "clock")
              .font(.caption.weight(.semibold))
              .foregroundStyle(ADEColor.warningText)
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
            actionButton(title: "Accept", icon: "checkmark", tone: .accept) {
              await onDecision(.accept)
            }
            actionButton(title: "Allow for this chat", icon: "checkmark.circle", tone: .accent) {
              await onDecision(.acceptForSession)
            }
            actionButton(title: "Decline", icon: "xmark", tone: .decline) {
              await onDecision(.decline)
            }
          }
        }
        .frame(maxWidth: 680, alignment: .leading)
        .padding(20)
        .frame(maxWidth: .infinity)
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
    tone: WorkDecisionButton.Tone,
    action: @escaping @MainActor () async -> Void
  ) -> some View {
    WorkDecisionButton(title: title, icon: icon, tone: tone, fillWidth: true, accessibilityLabel: title) {
      Task {
        await action()
        dismiss()
      }
    }
    .disabled(busy)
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
        .frame(maxWidth: 720, alignment: .leading)
        .padding(20)
        .frame(maxWidth: .infinity)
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
          WorkPlanComposerCopyButton(text: plan.planText)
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
  /// What a card whose agent stopped waiting still offers.
  struct TimedOutActions {
    let retry: @MainActor () -> Void
    let dismiss: @MainActor () -> Void
  }

  /// The card's item id: a new card starts fresh.
  let itemId: String
  /// The chat, for its computer's clock (`WorkHostClock`).
  var sessionId = ""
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
  /// Set once the agent stopped waiting: the card says so, and answers nothing any more.
  var timedOut: TimedOutActions? = nil
  /// Sends a picked choice (`answers`) or a Deny's typed reason. Without it the
  /// strip offers only the plain decisions.
  var onAnswer: (@MainActor (AgentChatApprovalDecision, [String: AgentChatInputAnswerValue]?, String?) async -> Void)? = nil
  let onDecision: @MainActor (AgentChatApprovalDecision) async -> Void

  @Environment(\.openURL) private var openURL
  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.ctoBotAvatar) private var scout
  @Environment(\.dynamicTypeSize) private var typeSize
  @State private var opened = false
  @State private var detailsShown = false
  @State private var tapped: String? = nil
  @State private var status: String? = nil
  @State private var noteOpen = false
  @State private var note = ""
  @State private var ending = false
  @FocusState private var noteFocused: Bool

  /// The asking agent's own color, as on its questions; a scout keeps DAEX's.
  private var agentColor: WorkAgentCardColor? { scout == nil ? .of(fallbackProvider) : nil }
  /// Its main button. One that deletes is red, as on every card that deletes.
  private var ink: (fill: Color, label: Color) {
    deletes ? (settingsProviderHexColor(0xD93A40), .white) : WorkPromptCard.mainInk(colorScheme, agent: agentColor)
  }
  private var deletes: Bool { card.kind == .approve && card.about?.kind == .delete }
  /// The sky and its drawing leave when the words need the room: at
  /// accessibility text sizes, and while a reason is typed.
  private var showsArt: Bool { !typeSize.isAccessibilitySize && !noteFocused }
  private var locked: Bool { busy || tapped != nil }
  /// The subagent and the MCP server, once each: a subagent named like its
  /// server would otherwise give `ForEach` two rows with one identity.
  private var viaNames: [String] {
    var names: [String] = []
    for name in [subagentName, card.serverName] {
      // The title often names the server already, as a word of its own ("mail" is not in "send_gmail").
      guard let name, !name.isEmpty, !names.contains(name),
            name == subagentName || !asWords(card.headline).contains(asWords(name))
      else { continue }
      names.append(name)
    }
    return names
  }

  /// The words of a name or a sentence, spaced, so one can be looked up in the other whole.
  private func asWords(_ text: String) -> String {
    " " + text.lowercased().split { !($0.isLetter || $0.isNumber || $0 == "_") }.joined(separator: " ") + " "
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
      if let timedOut {
        timedOutBody(timedOut)
      } else {
        switch card.kind {
        case .link: linkBody
        case .approve: approveBody
        case .answer, .plan: EmptyView()
        }
      }
      if let status {
        Text(status)
          .font(.caption2)
          .foregroundStyle(ADEColor.textSecondary)
          .accessibilityAddTraits(.updatesFrequently)
      }
    }
    .workPromptCard(padding: 12, raised: false)
    .overlay(alignment: .top) {
      if let limit = card.timeLimit, timedOut == nil {
        WorkAgentCardTimeLine(limit: limit, sessionId: sessionId, ending: ending, accent: ink.fill)
          .frame(maxHeight: .infinity, alignment: .top)
          .clipShape(RoundedRectangle(cornerRadius: WorkPromptCard.cornerRadius, style: .continuous))
          .allowsHitTesting(false)
          .id(itemId)
      }
    }
    .task(id: WorkCardClockKey(itemId: itemId, hostOffset: WorkHostClock.shared.offset(sessionId: sessionId))) {
      guard let limit = card.timeLimit, timedOut == nil else { return }
      let untilEnding = limit.remaining(sessionId: sessionId) - WorkAgentCardTimeLimit.ending
      ending = untilEnding <= 0
      guard !ending else { return }
      try? await Task.sleep(for: .seconds(untilEnding))
      if !Task.isCancelled { ending = true }
    }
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

  /// Who asks and what for, on a strip of the DAEX sky with the thing it is
  /// about. The words stand on the strip, so the picture costs a few points.
  @ViewBuilder
  private var header: some View {
    if showsArt {
      HStack(alignment: .center, spacing: 6) {
        headerWords(onSky: true)
          .padding(.leading, 12)
          .padding(.vertical, 9)
        WorkApprovalArt(about: card.about ?? WorkApprovalAbout(kind: card.kind == .link ? .app : .agent), serverName: card.serverName, provider: fallbackProvider)
          .frame(width: 92, height: 74)
          .padding(.trailing, 36)
          .accessibilityHidden(true)
      }
      .frame(minHeight: 74)
      .background {
        // A delete has the plain night, without the agent's light.
        TextingSky(image: "TextingSkyStrip", tint: deletes ? nil : agentColor.map { settingsProviderHexColor($0.dark) })
          .overlay { settingsProviderHexColor(0x0C0922).opacity(deletes ? 0.62 : 0) }
          // Dark where the words are.
          .overlay { LinearGradient(colors: [settingsProviderHexColor(0x130E36).opacity(0.72), settingsProviderHexColor(0x130E36).opacity(0)], startPoint: .leading, endPoint: UnitPoint(x: 0.82, y: 0.5)) }
      }
      .overlay(alignment: .topTrailing) {
        TextingCloseButton(label: closeLabel) { close() }.disabled(timedOut == nil && locked)
      }
      .clipShape(RoundedRectangle(cornerRadius: 15, style: .continuous))
      .saturation(timedOut == nil ? 1 : 0.35)
      .padding(.horizontal, -5)
      .padding(.top, -5)
    } else {
      HStack(alignment: .top, spacing: 9) {
        headerWords(onSky: false)
        Button {
          close()
        } label: {
          Image(systemName: "xmark")
            .font(.system(size: 11, weight: .bold))
            .foregroundStyle(ADEColor.textSecondary)
            .frame(width: 26, height: 26)
            .background(ADEKit.track, in: Circle())
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(timedOut == nil && locked)
        .accessibilityLabel(closeLabel)
      }
    }
  }

  private var closeLabel: String { timedOut == nil ? WorkAgentCardLabels.notNow : WorkAgentCardLabels.dismiss }
  /// "Not now" while the agent waits; after that there is only the card to close.
  private func close() {
    if let timedOut { timedOut.dismiss() } else { answer("decline", .decline) }
  }

  @ViewBuilder
  private func timedOutBody(_ actions: TimedOutActions) -> some View {
    if card.kind == .approve {
      WorkAgentApprovalText(card: card, prose: prose)
        .equatable()
        .opacity(0.6)
    }
    if let limit = card.timeLimit {
      Text(workStoppedWaitingText(limit: limit, subagentName: subagentName))
        .font(.footnote)
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
    }
    WorkPillWrapLayout(spacing: 8, lineSpacing: 6, wrapsBeforeCutting: true) {
      quietButton(WorkAgentCardLabels.dismiss) { actions.dismiss() }
      secondaryButton(WorkAgentCardLabels.askToRetry, id: "retry") { actions.retry() }
    }
  }

  private func headerWords(onSky: Bool) -> some View {
    VStack(alignment: .leading, spacing: 3) {
      HStack(spacing: 5) {
        WorkPromptAsker(line: workCardAskerName(scout, provider: fallbackProvider), provider: fallbackProvider, onSky: onSky)
        // The line under a timed-out card names who asked, so the chip takes the room.
        if timedOut != nil {
          headerChip(WorkAgentCardLabels.timedOut, font: .caption2.weight(.medium), onSky: onSky).fixedSize()
        } else {
          ForEach(viaNames, id: \.self) { name in
            headerChip(name, font: .caption2.monospaced(), onSky: onSky)
          }
        }
      }
      Text(card.headline)
        .font(.subheadline.weight(.semibold))
        .foregroundStyle(onSky ? .white.opacity(timedOut == nil ? 1 : 0.75) : timedOut == nil ? ADEColor.textPrimary : ADEColor.textSecondary)
        .shadow(color: .black.opacity(onSky ? 0.45 : 0), radius: 3, y: 1)
        .lineLimit(3)
        .minimumScaleFactor(0.9)
        .fixedSize(horizontal: false, vertical: true)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private func headerChip(_ text: String, font: Font, onSky: Bool) -> some View {
    Text(text)
      .font(font)
      .foregroundStyle(onSky ? .white.opacity(0.86) : ADEColor.textSecondary)
      .padding(.horizontal, 5)
      .padding(.vertical, 1)
      .background(onSky ? Color.white.opacity(0.18) : ADEColor.textSecondary.opacity(0.12), in: RoundedRectangle(cornerRadius: 4, style: .continuous))
      .lineLimit(1)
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
    WorkAgentApprovalText(card: card, prose: prose)
      .equatable()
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
        Button {
          noteOpen = true
          noteFocused = true
        } label: {
          Text(WorkAgentCardLabels.denyWithNote)
            .font(.caption.weight(.medium))
            .foregroundStyle(ADEColor.textSecondary)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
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
    WorkPillWrapLayout(spacing: 8, lineSpacing: 6, wrapsBeforeCutting: true) {
      quietButton(WorkAgentCardLabels.deny, id: "decline") { answer("decline", .decline, note: typedNote) }
      if let requestDetail, !requestDetail.isEmpty {
        Button {
          detailsShown = true
        } label: {
          Text("Details")
            .font(.caption.weight(.medium))
            .foregroundStyle(ADEColor.textSecondary)
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityHint("Shows the whole request: where it runs and what it asks for.")
        .sheet(isPresented: $detailsShown) {
          WorkAgentCardDetailSheet(headline: card.headline, detail: requestDetail)
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
      }
      if let label = card.allowForChatLabel {
        secondaryButton(label, id: "accept_for_session") { answer("accept_for_session", .acceptForSession) }
      }
      // No option fits a plain Allow (`allow: false`): only the provider's
      // own choices above can approve, so no Allow goes out as a cancel.
      if !(card.allow == false && onAnswer != nil) {
        primaryButton(WorkAgentCardLabels.allow, icon: "checkmark", id: "accept") { answer("accept", .accept) }
      }
      if let limit = card.timeLimit {
        WorkAgentCardTimeNote(limit: limit, ending: ending)
      }
    }
    if subagentName != nil, !card.allowSavesRule, let label = card.allowForChatLabel {
      Text("\(label) covers this whole chat: the main agent and all its subagents.")
        .font(.caption2)
        .foregroundStyle(ADEColor.textSecondary)
    }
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
    let ink = self.ink
    return Button(action: action) {
      HStack(spacing: 5) {
        if tapped == id {
          ProgressView().controlSize(.mini).tint(ink.label)
        } else {
          Image(systemName: icon).font(.system(size: 11, weight: .bold))
        }
        Text(tapped == id ? WorkAgentCardLabels.sending : title)
          .font(.footnote.weight(.semibold))
          .fixedSize(horizontal: false, vertical: true)
      }
      .foregroundStyle(ink.label)
      .padding(.horizontal, 12)
      .padding(.vertical, 6)
      .frame(minWidth: 44, minHeight: 44)
      .contentShape(Rectangle())
      .background(ink.fill, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
    }
    .buttonStyle(ADEPressableCardStyle())
    .disabled(locked)
  }

  private func secondaryButton(_ title: String, id: String, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      HStack(spacing: 5) {
        if tapped == id { ProgressView().controlSize(.mini) }
        Text(tapped == id ? WorkAgentCardLabels.sending : title)
          .font(.footnote.weight(.semibold))
          .fixedSize(horizontal: false, vertical: true)
      }
      .foregroundStyle(ADEColor.textPrimary)
      .padding(.horizontal, 10)
      .padding(.vertical, 6)
      .frame(minWidth: 44, minHeight: 44)
      .contentShape(Rectangle())
      .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
      .overlay(ADEKitRim(shape: RoundedRectangle(cornerRadius: 9, style: .continuous)))
    }
    .buttonStyle(ADEPressableCardStyle())
    .disabled(locked)
  }

  private func quietButton(_ title: String, id: String? = nil, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Text(id != nil && tapped == id ? WorkAgentCardLabels.sending : title)
        .font(.caption.weight(.medium))
        .foregroundStyle(id == "decline" ? ADEColor.dangerText : ADEColor.textSecondary)
        .frame(minWidth: 44, minHeight: 44)
        .contentShape(Rectangle())
    }
    .buttonStyle(ADEPressableCardStyle())
    .disabled(locked)
  }
}

/// Keep command masking and hidden-character scanning independent of edits
/// to a denial note or a change in the busy state.
private struct WorkAgentApprovalText: View, Equatable {
  let card: WorkAgentCardModel
  let prose: String?

  var body: some View {
    if let summary = card.summary, let command = card.subjectVerbatim, !command.isEmpty {
      explainedCommand(summary, command: workRedactCommandLine(command))
    } else {
      subjectAndProse
    }
  }

  /// What the command does, under whose words those are, then always the full
  /// command. The desktop twin is `ApproveSubject` in `AgentCardComposer.tsx`.
  @ViewBuilder
  private func explainedCommand(_ summary: WorkAgentCardCommandSummary, command: String) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      caption(summary.label)
      scrolling(maxHeight: 120) {
        WorkApprovalTextView(text: workRedactCommandLine(summary.text), font: .subheadline)
      }
    }
    if let note = summary.note, !note.isEmpty {
      scrolling(maxHeight: 72) {
        WorkApprovalTextView(text: workRedactCommandLine(note), font: .footnote, foreground: ADEColor.textSecondary)
      }
    }
    VStack(alignment: .leading, spacing: 4) {
      caption("Full command")
      commandBox(command, maxHeight: 112)
    }
  }

  private func caption(_ text: String) -> some View {
    Text(text)
      .font(.caption.weight(.medium))
      .foregroundStyle(ADEColor.textSecondary)
  }

  private func scrolling<Content: View>(maxHeight: CGFloat, @ViewBuilder content: () -> Content) -> some View {
    ScrollView { content() }
      .frame(maxHeight: maxHeight)
      .fixedSize(horizontal: false, vertical: true)
  }

  private func commandBox(_ text: String, maxHeight: CGFloat) -> some View {
    scrolling(maxHeight: maxHeight) {
      WorkApprovalTextView(text: text, font: .caption.monospaced())
    }
    .padding(8)
    .background(ADEColor.recessedBackground, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
  }

  @ViewBuilder
  private var subjectAndProse: some View {
    // The provider's words, then the exact subject: masked first, then every
    // character a screen would not draw named in place (`WorkApprovalTextView`).
    // Both scroll when long; nothing is cut silently.
    // The request's own words and the descriptor's extra words, once each.
    let proseLines = approveProseLines
    let shownProse = proseLines.joined(separator: "\n")
    if !proseLines.isEmpty {
      scrolling(maxHeight: 96) {
        WorkApprovalTextView(text: shownProse, font: .footnote, foreground: ADEColor.textSecondary)
      }
    }
    // The exact subject; a tool-only ask shows the tool's name unless the
    // headline or the prose already says it.
    let subject = (card.subjectVerbatim?.isEmpty == false ? card.subjectVerbatim : nil)
      ?? (card.subjectLabel.flatMap { label in
        card.headline.contains(label) || shownProse.contains(label) ? nil : label
      })
    let maskedSubject = subject.map(workRedactCommandLine)
    if let subject, !subject.isEmpty, let maskedSubject,
       !shownProse.contains(maskedSubject) || workHasHiddenApprovalChars(subject) {
      commandBox(maskedSubject, maxHeight: 84)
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
        WorkApprovalDetailBlock(text: workRedactCommandLine(detail))
          .frame(maxWidth: 680, alignment: .leading)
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
