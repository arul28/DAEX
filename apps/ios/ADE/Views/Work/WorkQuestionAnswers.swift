import SwiftUI

// The two parts of a question card people look at: the question on the asker's
// own sky, and the answers. Desktop twin: `AskQuestionComposer.tsx`.

// MARK: - The question

struct WorkQuestionBanner<Tabs: View>: View {
  let asker: String
  let provider: String?
  let chips: [String]
  /// Nil when it is too long for here: then it opens the scrolling part.
  let question: String?
  let isAnswered: Bool
  let isTight: Bool
  @ViewBuilder let tabs: Tabs

  @Environment(\.ctoBotAvatar) private var scoutAvatar
  @Environment(\.workAgentCardColor) private var agentColor

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(alignment: question == nil ? .center : .top, spacing: 11) {
        mark
        VStack(alignment: .leading, spacing: 2) {
          HStack(spacing: 6) {
            Text(asker)
              .font(.footnote.weight(.medium))
              .foregroundStyle(.white.opacity(0.88))
              .lineLimit(1)
              .layoutPriority(1)
            ForEach(chips, id: \.self) { chip in
              Text(chip)
                .font(.caption.weight(.medium))
                .foregroundStyle(.white)
                .lineLimit(1)
                .padding(.horizontal, 7)
                .padding(.vertical, 2)
                .background(.black.opacity(0.24), in: Capsule())
            }
          }
          .accessibilityHidden(true)
          if let question {
            Text(question)
              .font(.headline)
              .foregroundStyle(.white)
              .lineLimit(isTight ? 2 : nil)
              .fixedSize(horizontal: false, vertical: true)
              .accessibilityAddTraits(.isHeader)
          }
        }
        Spacer(minLength: 0)
      }
      tabs
    }
    .padding(isTight ? 9 : 11)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background { TextingSky(tint: agentColor?.sky) }
    .clipShape(RoundedRectangle(cornerRadius: 17, style: .continuous))
    // Closer to the card's edge than its words.
    .padding(.horizontal, -5)
    .padding(.top, -5)
  }

  @ViewBuilder
  private var mark: some View {
    if let scoutAvatar {
      BotAvatarView(look: scoutAvatar.look, size: isTight ? 36 : 50, state: isAnswered ? .done : .idle, offline: scoutAvatar.homeOffline)
    } else {
      ADEBrandTile(brand: .provider(provider ?? ""), size: isTight ? 34 : 44)
        .shadow(color: .black.opacity(0.28), radius: 5, y: 3)
    }
  }
}

// MARK: - The answers

/// The choices, laid out by what they carry (`WorkAnswerLayout`).
struct WorkQuestionAnswers: View {
  let options: [WorkPendingQuestionOption]
  let picks: Set<String>
  let multiSelect: Bool
  /// Whose pick a recommended choice is; nil when nobody is named.
  let asker: String?
  let accent: (fill: Color, label: Color)
  /// The card's padding, which a row of pictures runs over.
  let edge: CGFloat
  let onTap: (WorkPendingQuestionOption) -> Void
  let onLookCloser: (WorkPendingQuestionOption) -> Void

  var body: some View {
    switch WorkAnswerLayout.of(options) {
    case .bubbles:
      WorkPillWrapLayout(spacing: 8, lineSpacing: 8, wrapsBeforeCutting: true) {
        ForEach(numbered, id: \.offset) { answer($0.element, .bubble) }
      }
    case .tiles, .rows:
      VStack(spacing: 8) {
        ForEach(numbered, id: \.offset) { answer($0.element, .tile) }
      }
    case .pictures:
      VStack(spacing: 8) {
        WorkPicturedAnswers(edge: edge, options: options.filter(\.isPictured), onLookCloser: onLookCloser) { option, width, height, onHeight in
          answer(option, .picture(width: width, height: height, onHeight: onHeight))
        }
        ForEach(numbered.filter { !$0.element.isPictured }, id: \.offset) { answer($0.element, .tile) }
      }
    }
  }

  private var numbered: [EnumeratedSequence<[WorkPendingQuestionOption]>.Element] { Array(options.enumerated()) }

  private func answer(_ option: WorkPendingQuestionOption, _ kind: WorkQuestionAnswer.Kind) -> some View {
    WorkQuestionAnswer(
      option: option, kind: kind, isPicked: picks.contains(option.value), multiSelect: multiSelect,
      pickedBy: !option.recommended ? nil : asker.map { "\($0)’s pick" } ?? "Recommended",
      accent: accent, onTap: { onTap(option) }
    )
  }
}

/// Choices with a picture, side by side: two fit a phone, more scroll sideways
/// with the next one showing. Pictures in one row share a height.
private struct WorkPicturedAnswers<Answer: View>: View {
  let edge: CGFloat
  let options: [WorkPendingQuestionOption]
  let onLookCloser: (WorkPendingQuestionOption) -> Void
  @ViewBuilder let answer: (WorkPendingQuestionOption, CGFloat, CGFloat, @escaping (CGFloat) -> Void) -> Answer

  @State private var room: CGFloat = 350
  @State private var heights: [Int: CGFloat] = [:]
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  private static var spacing: CGFloat { 8 }

  private var width: CGFloat {
    let count = CGFloat(options.count)
    let fit = (room - Self.spacing * (count - 1)) / count
    if dynamicTypeSize.isAccessibilitySize { return min(room * 0.88, 360) }
    return fit >= 156 ? min(fit, 360) : 206
  }

  private var pictureHeight: CGFloat {
    guard heights.count == options.count else { return WorkQuestionAnswer.pictureCap }
    return min(WorkQuestionAnswer.pictureCap, max(56, heights.values.max() ?? 0))
  }

  var body: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(alignment: .top, spacing: Self.spacing) {
        ForEach(Array(options.enumerated()), id: \.offset) { index, option in
          answer(option, width, pictureHeight) { heights[index] = $0 }
            .overlay(alignment: .top) {
              Button { onLookCloser(option) } label: {
                Image(systemName: "arrow.up.left.and.arrow.down.right")
                  .font(.system(size: 11, weight: .bold))
                  .foregroundStyle(.white)
                  .frame(width: 28, height: 28)
                  .background(.black.opacity(0.62), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                  .padding(6)
                  .frame(width: 44, height: 44, alignment: .bottomTrailing)
                  .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
              .accessibilityLabel("Look closer at \(WorkOptionFace(option).label)")
              .frame(width: width - 10, height: pictureHeight + 5, alignment: .bottomTrailing)
            }
        }
      }
      // Every tile as tall as the tallest.
      .fixedSize(horizontal: false, vertical: true)
      .scrollTargetLayout()
    }
    .contentMargins(.horizontal, edge, for: .scrollContent)
    .scrollTargetBehavior(.viewAligned)
    .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
    .padding(.horizontal, -edge)
    .onGeometryChange(for: CGFloat.self, of: \.size.width) { room = max(120, $0) }
  }
}

/// One answer: its picture when it has one, the real thing it names, and its
/// words. The one picked fills with the asker's color.
private struct WorkQuestionAnswer: View {
  enum Kind {
    case tile
    case bubble
    case picture(width: CGFloat, height: CGFloat, onHeight: (CGFloat) -> Void)
  }

  static let pictureCap: CGFloat = 126

  let option: WorkPendingQuestionOption
  let kind: Kind
  let isPicked: Bool
  let multiSelect: Bool
  let pickedBy: String?
  let accent: (fill: Color, label: Color)
  let onTap: () -> Void

  @Environment(\.colorScheme) private var scheme

  private var face: WorkOptionFace { WorkOptionFace(option) }
  private var ink: Color { isPicked ? accent.label : ADEColor.textPrimary }
  private var quietInk: Color { isPicked ? accent.label : ADEColor.textSecondary }
  private var line: Color { accent.fill.opacity(scheme == .dark ? 0.42 : 0.34) }

  var body: some View {
    Button(action: onTap) { content.contentShape(shape) }
      .buttonStyle(WorkAnswerButtonStyle(
        fill: isPicked ? accent.fill : accent.fill.opacity(scheme == .dark ? 0.15 : 0.09),
        line: isPicked ? accent.fill : line, shape: shape
      ))
      .accessibilityElement(children: .ignore)
      .accessibilityLabel([face.label, pickedBy, option.description].compactMap { $0 }.joined(separator: ", "))
      .accessibilityAddTraits(isPicked ? [.isButton, .isSelected] : .isButton)
      .accessibilityValue(multiSelect ? "Checkbox, \(isPicked ? "checked" : "unchecked")" : "")
  }

  private var shape: AnyShape {
    if case .bubble = kind {
      return AnyShape(UnevenRoundedRectangle(topLeadingRadius: 21, bottomLeadingRadius: 7, bottomTrailingRadius: 21, topTrailingRadius: 21, style: .continuous))
    }
    return AnyShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
  }

  @ViewBuilder
  private var content: some View {
    switch kind {
    case .bubble:
      HStack(spacing: 8) {
        WorkOptionGlyph(face: face, size: 24, edge: swatchEdge).padding(.leading, -5)
        label
        code
        pick
        if multiSelect { mark }
      }
      .padding(.horizontal, 15)
      .padding(.vertical, 9)
      .frame(minHeight: 44)
    case .tile:
      HStack(alignment: option.description == nil ? .center : .top, spacing: 11) {
        WorkOptionGlyph(face: face, edge: swatchEdge)
        words
        Spacer(minLength: 0)
        mark
      }
      .padding(12)
      .frame(maxWidth: .infinity, minHeight: 46, alignment: .leading)
    case .picture(let width, let height, let onHeight):
      VStack(alignment: .leading, spacing: 8) {
        if let picture = WorkOptionPicture(option) {
          WorkOptionPictureView(picture: picture, width: width - 10, height: height, cap: Self.pictureCap, onHeight: onHeight)
            .padding([.top, .horizontal], 5)
        }
        VStack(alignment: .leading, spacing: 2) {
          HStack(alignment: .top, spacing: 4) {
            name
            Spacer(minLength: 0)
            mark
          }
          about
        }
        .padding(.horizontal, 10)
        .padding(.bottom, 11)
      }
      .frame(width: width)
      .frame(maxHeight: .infinity, alignment: .top)
    }
  }

  private var swatchEdge: Color { isPicked ? accent.label : ADEColor.textPrimary.opacity(0.24) }

  private var words: some View {
    VStack(alignment: .leading, spacing: 2) { name; about }
  }

  /// Whose pick it is goes beside its name where it fits, else under it.
  private var name: some View {
    ViewThatFits(in: .horizontal) {
      HStack(alignment: .firstTextBaseline, spacing: 7) { label.lineLimit(1); code; pick }
      VStack(alignment: .leading, spacing: 1) {
        label
        if face.colorCode != nil || pickedBy != nil { HStack(spacing: 7) { code; pick } }
      }
    }
  }

  @ViewBuilder
  private var about: some View {
    if let description = option.description, !description.isEmpty {
      Text(description)
        .font(.footnote)
        .foregroundStyle(quietInk)
        .multilineTextAlignment(.leading)
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  private var label: some View {
    Text(face.label)
      .font(.subheadline.weight(.semibold))
      .foregroundStyle(ink)
      .multilineTextAlignment(.leading)
  }

  @ViewBuilder
  private var code: some View {
    if let code = face.colorCode {
      Text(code).font(.caption.monospacedDigit()).foregroundStyle(quietInk).lineLimit(1)
    }
  }

  @ViewBuilder
  private var pick: some View {
    if let pickedBy {
      Text(pickedBy)
        .font(.caption.weight(.semibold))
        .foregroundStyle(isPicked ? accent.label : accent.fill.mix(with: ADEColor.textPrimary, by: scheme == .dark ? 0.3 : 0.25))
        .lineLimit(1)
    }
  }

  /// Always there, so a pick never moves the words: a ring for one answer, a box for several.
  private var mark: some View {
    let outline = RoundedRectangle(cornerRadius: multiSelect ? 6.5 : 10.5, style: .continuous)
    return ZStack {
      if isPicked {
        Image(systemName: "checkmark").font(.system(size: 13, weight: .bold)).foregroundStyle(accent.label)
      } else {
        outline.strokeBorder(accent.fill.opacity(0.6), lineWidth: 1.5)
      }
    }
    .frame(width: 21, height: 21)
  }
}

private struct WorkAnswerButtonStyle: ButtonStyle {
  let fill: Color
  let line: Color
  let shape: AnyShape
  @Environment(\.isEnabled) private var isEnabled

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .background(fill, in: shape)
      .overlay(shape.stroke(line, lineWidth: 1))
      .opacity(configuration.isPressed ? 0.7 : isEnabled ? 1 : 0.6)
      .animation(.smooth(duration: 0.12), value: configuration.isPressed)
  }
}
