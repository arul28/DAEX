import SwiftUI

// The two parts of a question card people look at: who asks what, written on
// the sky the whole card is, and the answers, white paper on it. Desktop twin:
// `AskQuestionComposer.tsx`.

// MARK: - The question

struct WorkQuestionBanner<Tabs: View>: View {
  let asker: String
  let provider: String?
  let chips: [String]
  /// Nil when it is too long for here: then it opens the scrolling part.
  let question: String?
  /// What the person decides on, right under the question.
  let facts: [String]
  let isAnswered: Bool
  let isTight: Bool
  @ViewBuilder let tabs: Tabs

  @Environment(\.ctoBotAvatar) private var scoutAvatar

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(alignment: question == nil ? .center : .top, spacing: 11) {
        mark
        VStack(alignment: .leading, spacing: 3) {
          HStack(spacing: 6) {
            Text(asker)
              .font(.caption.weight(.medium))
              .foregroundStyle(.white.opacity(0.76))
              .lineLimit(1)
              .layoutPriority(1)
            ForEach(chips, id: \.self) { chip in
              Text(chip)
                .font(.caption2.weight(.medium))
                .foregroundStyle(.white.opacity(0.88))
                .lineLimit(1)
                .padding(.horizontal, 7)
                .padding(.vertical, 2)
                .background(.white.opacity(0.15), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            }
          }
          .accessibilityHidden(true)
          if let question {
            Text(question)
              .font(.callout.weight(.semibold))
              .foregroundStyle(.white)
              .fixedSize(horizontal: false, vertical: true)
              .accessibilityAddTraits(.isHeader)
          }
          ForEach(facts, id: \.self) { WorkQuestionFact(text: $0) }
        }
        Spacer(minLength: 0)
      }
      tabs
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  @ViewBuilder
  private var mark: some View {
    if let scoutAvatar {
      BotAvatarView(look: scoutAvatar.look, size: isTight ? 34 : 44, state: isAnswered ? .done : .idle, offline: scoutAvatar.homeOffline)
    } else {
      ADEBrandTile(brand: .provider(provider ?? ""), size: isTight ? 30 : 36)
        .shadow(color: .black.opacity(0.35), radius: 5, y: 3)
    }
  }
}

/// A line about the question. One that says work would be lost is a warning,
/// and one about GitHub wears its logo (desktop `QuestionImpact`).
struct WorkQuestionFact: View {
  let text: String
  var isProblem = false

  private var isLoss: Bool { isProblem || text.contains("Not on GitHub") }

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 6) {
      if isLoss {
        Image(systemName: "exclamationmark.triangle.fill").font(.caption)
      } else if text.contains(/\bon GitHub\b/) {
        ADEProviderMark(assetName: "ProviderGitHub", size: 13)
          .alignmentGuide(.firstTextBaseline) { $0[.bottom] - 1.5 }
      }
      Text(text).fixedSize(horizontal: false, vertical: true)
    }
    .font(.footnote)
    .foregroundStyle(isLoss ? settingsProviderHexColor(0xFFD58A) : .white.opacity(0.88))
    .frame(maxWidth: .infinity, alignment: .leading)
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
  /// The asker's color as words on white.
  let tint: Color
  /// A tap marks an answer. False: a tap sends it, so there is nothing to mark.
  let marks: Bool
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
    case .list:
      VStack(spacing: 7) {
        ForEach(numbered, id: \.offset) { _, option in
          answer(option, .line)
            .overlay(alignment: dynamicTypeSize.isAccessibilitySize ? .bottomTrailing : .trailing) {
              if option.isPictured {
                WorkViewButton(label: WorkOptionFace(option).label, colors: viewColors(option)) { onLookCloser(option) }
                  .padding(WorkQuestionAnswer.linePadding)
              }
            }
        }
      }
    }
  }

  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  private func viewColors(_ option: WorkPendingQuestionOption) -> (fill: Color, label: Color) {
    picks.contains(option.value)
      ? (accent.label.opacity(0.18), accent.label)
      : (tint.opacity(0.13), tint)
  }

  private var numbered: [EnumeratedSequence<[WorkPendingQuestionOption]>.Element] { Array(options.enumerated()) }

  private func answer(_ option: WorkPendingQuestionOption, _ kind: WorkQuestionAnswer.Kind) -> some View {
    WorkQuestionAnswer(
      option: option, kind: kind, isPicked: picks.contains(option.value), multiSelect: multiSelect,
      pickedBy: !option.recommended ? nil : asker.map { "\($0)’s pick" } ?? "Recommended",
      accent: accent, tint: tint, marks: marks, showsAction: WorkOptionAction.isEvery(options), onTap: { onTap(option) }
    )
    // "View" lies on top of the answer, so VoiceOver has it as the answer's action too.
    .accessibilityActions { if option.isPictured { Button("View") { onLookCloser(option) } } }
  }
}

/// "View": opens the choice's picture up close.
private struct WorkViewButton: View {
  let label: String
  let colors: (fill: Color, label: Color)
  let action: () -> Void

  var body: some View {
    Button(action: action) { WorkViewMark(colors: colors).contentShape(Rectangle().inset(by: -7)) }
      .buttonStyle(.plain)
      .accessibilityLabel("View \(label)")
  }
}

private struct WorkViewMark: View {
  let colors: (fill: Color, label: Color)

  var body: some View {
    HStack(spacing: 5) {
      Image(systemName: "eye").font(.caption.weight(.bold))
      Text("View").font(.footnote.weight(.semibold)).lineLimit(1)
    }
    .foregroundStyle(colors.label)
    .padding(.horizontal, 10)
    .frame(minHeight: 32)
    .background(colors.fill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    .fixedSize()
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
              WorkViewButton(label: WorkOptionFace(option).label, colors: (.black.opacity(0.74), .white)) { onLookCloser(option) }
                .padding(6)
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
    /// Folded: a line in a list, with room kept for its "View" button.
    case line
    case picture(width: CGFloat, height: CGFloat, onHeight: (CGFloat) -> Void)
  }

  static let pictureCap: CGFloat = 126
  static let linePadding: CGFloat = 9

  let option: WorkPendingQuestionOption
  let kind: Kind
  let isPicked: Bool
  let multiSelect: Bool
  let pickedBy: String?
  let accent: (fill: Color, label: Color)
  let tint: Color
  let marks: Bool
  let showsAction: Bool
  let onTap: () -> Void

  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  private var face: WorkOptionFace { WorkOptionFace(option) }
  private var ink: Color { isPicked ? accent.label : WorkSkyCard.ink }
  private var quietInk: Color { isPicked ? accent.label : WorkSkyCard.about }

  var body: some View {
    Button(action: onTap) { content.contentShape(shape) }
      .buttonStyle(WorkAnswerButtonStyle(
        fill: isPicked ? accent.fill : .white,
        line: isPicked ? .white : WorkSkyCard.line, lineWidth: isPicked ? 2 : 1, shape: shape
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
        WorkOptionGlyph(face: face, size: 24, showsAction: showsAction, isPicked: isPicked, edge: swatchEdge).padding(.leading, -5)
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
        WorkOptionGlyph(face: face, showsAction: showsAction, isPicked: isPicked, edge: swatchEdge)
        words
        Spacer(minLength: 0)
        mark
      }
      .padding(12)
      .frame(maxWidth: .infinity, minHeight: 46, alignment: .leading)
    case .line:
      let row = dynamicTypeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .trailing, spacing: 8)) : AnyLayout(HStackLayout(spacing: 9))
      row {
        HStack(spacing: 11) {
          mark
          WorkOptionGlyph(face: face, size: 28, showsAction: showsAction, isPicked: isPicked, edge: swatchEdge)
          words
          Spacer(minLength: 0)
        }
        if option.isPictured { WorkViewMark(colors: (.clear, .clear)).hidden() }
      }
      .padding(Self.linePadding)
      .padding(.leading, 3)
      .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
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

  private var swatchEdge: Color { isPicked ? accent.label : WorkSkyCard.ink.opacity(0.24) }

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
        // Folded, the whole of it is beside its picture.
        .lineLimit(isFolded ? 2 : nil)
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  private var isFolded: Bool {
    if case .line = kind { return option.isPictured }
    return false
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
        .foregroundStyle(isPicked ? accent.label : tint)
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
        outline.strokeBorder(WorkSkyCard.ink.opacity(marks ? 0.32 : 0), lineWidth: 1.5)
      }
    }
    .frame(width: 21, height: 21)
  }
}

private struct WorkAnswerButtonStyle: ButtonStyle {
  let fill: Color
  let line: Color
  let lineWidth: CGFloat
  let shape: AnyShape
  @Environment(\.isEnabled) private var isEnabled

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .background(fill, in: shape)
      // Inside the edge: the scrolling part would cut what is outside.
      .overlay(shape.stroke(line, lineWidth: lineWidth * 2))
      .clipShape(shape)
      .opacity(configuration.isPressed ? 0.7 : isEnabled ? 1 : 0.6)
      .animation(.smooth(duration: 0.12), value: configuration.isPressed)
  }
}
