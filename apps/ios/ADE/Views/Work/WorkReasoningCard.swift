import SwiftUI

/// A dedicated reasoning surface for the Work chat timeline.
///
/// Reasoning stays folded by default. The live pill offers a short preview,
/// and a finished thought shows its measured duration when available.
struct WorkReasoningCard: View {
  let card: WorkEventCardModel
  let isLive: Bool
  // Default collapsed — reasoning is the model's scratchpad, not the answer.
  // We no longer auto-expand while live: thoughts should not fill the view
  // unless the user explicitly opts in by tapping the pill. Expansion is owned
  // by the session's central set so it survives list recycling.
  let isExpanded: Bool
  let onToggle: () -> Void

  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private func toggle() {
    withAnimation(reduceMotion ? nil : ADEMotion.quick(reduceMotion: reduceMotion)) {
      onToggle()
    }
  }

  private var headerTitle: String {
    isLive ? "Thinking" : "Thought"
  }

  /// `for 12s` after a finished thought with a measured duration.
  private var durationSuffix: String? {
    guard !isLive, let seconds = card.thoughtSeconds else { return nil }
    return "for \(workFormatThinkingElapsed(seconds))"
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      compactPill
      if (isExpanded || isLive), let text = card.body,
         let start = text.firstIndex(where: { !$0.isWhitespace }) {
        if isExpanded {
          Text(text.trimmingCharacters(in: .whitespacesAndNewlines))
            .font(.subheadline)
            .foregroundStyle(ADEColor.textSecondary)
            .lineSpacing(3)
            .frame(maxWidth: .infinity, alignment: .leading)
            .textSelection(.enabled)
            .adeKitCard(padding: 12, radius: 12)
            .transition(reduceMotion ? .identity : .opacity)
        } else {
          // Bound text layout while the model appends to a long thought.
          Button(action: toggle) {
            Text(String(text[start...].prefix(512)))
              .font(.footnote)
              .foregroundStyle(ADEColor.textSecondary)
              .lineLimit(4)
              .lineSpacing(2)
              .padding(.leading, 12)
              .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
              .overlay(alignment: .leading) {
                Capsule().fill(ADEColor.workingText.opacity(0.45)).frame(width: 2)
              }
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityLabel("Live thinking preview. Tap to expand.")
        }
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private var compactPill: some View {
    let tint = isLive ? ADEColor.workingText : ADEColor.textSecondary
    let durationSuffix = self.durationSuffix
    return Button(action: toggle) {
      HStack(spacing: 6) {
        if isLive {
          WorkThinkingDots()
        }
        Text(headerTitle)
          .font(.footnote.weight(.semibold))
        if let durationSuffix {
          Text(durationSuffix)
            .font(.caption.monospacedDigit())
        }
        Image(systemName: "chevron.right")
          .font(.caption2.weight(.semibold))
          .rotationEffect(isExpanded ? .degrees(90) : .zero)
      }
      .foregroundStyle(tint)
      .padding(.horizontal, 11)
      .padding(.vertical, 6)
      .background(tint.opacity(isLive ? 0.09 : 0.06), in: Capsule())
      .frame(minWidth: 44, minHeight: 44)
      .contentShape(Rectangle())
    }
    .buttonStyle(ADEPressableCardStyle())
    .accessibilityLabel("\(isLive ? "Reasoning in progress." : durationSuffix.map { "Thought \($0)." } ?? "Reasoning.") Tap to \(isExpanded ? "collapse" : "expand").")
  }
}

/// Floating pill that appears when new messages arrive while the user has
/// scrolled up. Tap to jump back to the latest message and clear the unread
/// count. Hides itself when the count is zero.
/// Round glass "jump to latest" button: a down arrow and nothing else. It sits
/// at the right end of the badge-chip line, just above the composer. New
/// messages below the reader add a small accent dot, and the count goes to
/// VoiceOver.
struct WorkJumpToLatestPill: View {
  let count: Int
  let action: () -> Void

  static let diameter: CGFloat = workChatComposerChipRowHeight

  var body: some View {
    Button(action: action) {
      WorkChatGlassCircleLabel(
        systemName: "arrow.down",
        size: Self.diameter,
        glyphSize: 13,
        tint: ADEColor.textPrimary
      )
      .overlay(alignment: .topTrailing) {
        if count > 0 {
          Circle()
            .fill(ADEColor.accent)
            .frame(width: 8, height: 8)
            .offset(x: -1, y: 1)
        }
      }
    }
    .buttonStyle(.plain)
    .accessibilityIdentifier("Work.Chat.JumpToLatest")
    .accessibilityLabel(count > 0
      ? "\(count) new message\(count == 1 ? "" : "s"). Tap to scroll to latest."
      : "Jump to latest message.")
  }
}

/// A static ellipsis keeps each live row free of animation and timer work.
struct WorkThinkingDots: View {
  var body: some View {
    Image(systemName: "ellipsis")
      .font(.caption.weight(.bold))
      .foregroundStyle(ADEColor.workingText)
      .accessibilityHidden(true)
  }
}
