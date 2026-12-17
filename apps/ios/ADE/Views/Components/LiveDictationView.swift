import SwiftUI

/// What a composer shows while it dictates: its draft with the new words after
/// it, then a row with the time, cancel (✕) and done (✓). A small dune of glyphs
/// behind that row rises with the voice and throws grains toward the newest word.
///
/// Nothing here writes to the draft. `DictationMicButton` inserts the finished
/// text once.
struct LiveDictationView: View {
  /// Empty where the composer's own field stays on screen.
  let draft: String
  let transcript: DictationLiveTranscript
  let meter: DictationController.MeterModel
  let isStarting: Bool
  let isFinishing: Bool
  var isPreparing = false
  var showStartupLabel = false
  let startupLabel: String
  let onCancel: () -> Void
  let onDone: () -> Void

  @State private var dune = DictationDuneField()

  private static let rowHeight: CGFloat = 44
  /// How far the grains fly above the row. They are gone before they get past
  /// the last line of text.
  private static let grainRise: CGFloat = 20

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      LiveDictationText(draft: draft, transcript: transcript, isStarting: isStarting, dune: dune)
      LiveDictationRow(
        transcript: transcript,
        meter: meter,
        isStarting: isStarting,
        isFinishing: isFinishing,
        showStartupLabel: showStartupLabel,
        startupLabel: startupLabel,
        onCancel: onCancel,
        onDone: onDone
      )
      .frame(height: Self.rowHeight)
    }
    .background(alignment: .bottom) {
      DictationDune(
        field: dune, meter: meter, crestHeight: Self.rowHeight,
        isStarting: isStarting, paused: isFinishing || isPreparing
      )
        .frame(height: Self.rowHeight + Self.grainRise)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
    .accessibilityElement(children: .contain)
  }
}

/// The draft and the words so far, as one paragraph. It grows with the text up
/// to a few lines, then keeps the newest line in view.
private struct LiveDictationText: View {
  let draft: String
  @ObservedObject var transcript: DictationLiveTranscript
  let isStarting: Bool
  let dune: DictationDuneField

  @Environment(\.verticalSizeClass) private var verticalSizeClass
  @ScaledMetric(relativeTo: .body) private var lineHeight: CGFloat = 22
  @State private var textHeight: CGFloat = 0

  /// Fewer lines in a short window, like the composer's own field.
  private var maxHeight: CGFloat { lineHeight * (verticalSizeClass == .compact ? 2 : 5) }

  var body: some View {
    ScrollView(.vertical) {
      Text(paragraph)
        .font(.body)
        .frame(maxWidth: .infinity, minHeight: lineHeight, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
        .backgroundPreferenceValue(Text.LayoutKey.self) { layouts in
          GeometryReader { proxy in
            Color.clear.onChange(of: newestWordX(layouts, in: proxy), initial: true) { _, x in
              dune.target = x
            }
          }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { textHeight = $0 }
    }
    .scrollIndicators(.hidden)
    .scrollBounceBehavior(.basedOnSize)
    .defaultScrollAnchor(.bottom)
    .frame(height: min(max(textHeight, lineHeight), maxHeight))
    .onChange(of: transcript.words) { _, words in
      if !words.isEmpty { dune.throwGrains() }
    }
  }

  private var paragraph: AttributedString {
    let words = transcript.words
    guard !draft.isEmpty || !words.isEmpty else {
      return run(isStarting ? " " : "Listening…", ADEColor.textMuted)
    }
    let separator = words.isEmpty ? "" : dictationSeparator(after: draft)
    return run(shownDraft + separator + words.settled, ADEColor.textPrimary)
      + run(words.tentative, ADEColor.textSecondary)
  }

  /// Only the last lines are in view, so a very long draft is not laid out
  /// again for every new word.
  private var shownDraft: String {
    draft.utf16.count > 800 ? "…" + draft.suffix(600) : draft
  }

  private func run(_ text: String, _ color: Color) -> AttributedString {
    var run = AttributedString(text)
    run.foregroundColor = color
    return run
  }

  /// Where the last line ends.
  private func newestWordX(_ layouts: Text.LayoutKey.Value, in proxy: GeometryProxy) -> CGFloat? {
    guard let text = layouts.last, let line = text.layout.last else { return nil }
    return proxy[text.origin].x + line.typographicBounds.rect.maxX
  }
}

/// The time, a short message when there is one, and the two buttons.
private struct LiveDictationRow: View {
  @ObservedObject var transcript: DictationLiveTranscript
  @ObservedObject var meter: DictationController.MeterModel
  let isStarting: Bool
  let isFinishing: Bool
  let showStartupLabel: Bool
  let startupLabel: String
  let onCancel: () -> Void
  let onDone: () -> Void

  private var message: String? {
    if isStarting { return showStartupLabel ? startupLabel : nil }
    guard meter.isSilent, !isFinishing else { return nil }
    return transcript.words.isEmpty ? "No words heard yet" : dictationSilenceReminder
  }

  var body: some View {
    HStack(spacing: 10) {
      if !isStarting {
        HStack(spacing: 6) {
          Circle()
            .fill(ADEColor.danger)
            .frame(width: 6, height: 6)
          Text(dictationTimeString(meter.elapsedTime))
            .font(.footnote.monospacedDigit().weight(.semibold))
            .foregroundStyle(ADEColor.textSecondary)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Recording, \(dictationSpokenTime(meter.elapsedTime))")
      }

      Text(message ?? "")
        .font(.footnote.weight(.medium))
        .foregroundStyle(ADEColor.textSecondary)
        .lineLimit(1)
        .minimumScaleFactor(0.8)
        .frame(maxWidth: .infinity, alignment: isStarting ? .leading : .center)
        .accessibilityHidden(message == nil)

      DictationControls(
        isStarting: isStarting,
        isFinishing: isFinishing,
        startupLabel: startupLabel,
        onCancel: onCancel,
        onDone: onDone
      )
    }
  }
}

// MARK: - Dune

/// Draws `DictationDuneField`. With Reduce Motion the dune keeps one shape,
/// throws no grains, and only brightens with the voice.
private struct DictationDune: View {
  let field: DictationDuneField
  let meter: DictationController.MeterModel
  let crestHeight: CGFloat
  let isStarting: Bool
  let paused: Bool

  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    if reduceMotion {
      StillDune(field: field, meter: meter, crestHeight: crestHeight)
    } else {
      TimelineView(.animation(minimumInterval: 1.0 / 30.0, paused: paused)) { timeline in
        let now = timeline.date.timeIntervalSinceReferenceDate
        Canvas { context, size in
          guard !meter.isSilent, !paused || isStarting else { return }
          // Keep the crest visible without ticking during a language download.
          if !paused {
            field.advance(to: now, level: CGFloat(meter.audioLevel), isStarting: isStarting,
                          size: size, crestHeight: crestHeight)
          }
          field.draw(in: &context, size: size, crestHeight: crestHeight)
        }
      }
    }
  }
}

private struct StillDune: View {
  let field: DictationDuneField
  @ObservedObject var meter: DictationController.MeterModel
  let crestHeight: CGFloat

  var body: some View {
    // Four steps, so the brightness answers the voice without a flicker.
    let step = (CGFloat(meter.audioLevel) * 3).rounded() / 3
    Canvas { context, size in
      guard !meter.isSilent else { return }
      field.drawStill(in: &context, size: size, crestHeight: crestHeight)
    }
    .opacity(0.45 + 0.55 * step)
  }
}

/// The dune's shape and its grains. A plain object, because the timeline
/// already redraws the canvas: nothing here needs to invalidate a view.
final class DictationDuneField {
  /// Where the newest word ends, in the canvas's own x. Grains fly toward it.
  var target: CGFloat?

  private struct Grain {
    let start: CGPoint
    let end: CGPoint
    let born: TimeInterval
    let life: TimeInterval
    let glyph: Int
  }

  private static let cell = CGSize(width: 6.5, height: 6.5)
  /// Lightest first: loose sand on the surface, packed sand below it.
  private static let sand = [".", ":", "-", "=", "+", "*"]
  private static let grainGlyphs = [".", "'", "+", "*"]
  private static let maxGrains = 18
  /// The crest, left to right. A dune leans: a long slope, then a short drop.
  private static let crest: CGFloat = 0.56
  private static let historyStep: TimeInterval = 1.0 / 30.0

  /// Newest first. The slopes read older values, so a word moves outward from
  /// the crest like wind over sand.
  private var history = [CGFloat](repeating: 0, count: 16)
  private var level: CGFloat = 0
  private var openedAt: TimeInterval?
  private var rise: CGFloat = 0
  private var now: TimeInterval = 0
  private var historyAt: TimeInterval = 0
  private var grains: [Grain] = []
  private var grainDebt: CGFloat = 0
  private var pendingGrains = 0

  /// A new word appeared: send a few grains to it.
  func throwGrains() {
    pendingGrains = min(pendingGrains + 3, 5)
  }

  func advance(to time: TimeInterval, level target: CGFloat, isStarting: Bool, size: CGSize, crestHeight: CGFloat) {
    // The first frame, and the first after a pause, has no useful interval.
    let elapsed = min(max(time - now, 0), 0.05)
    now = time
    // Lift the crest on tap without inventing speech or launching word grains.
    if isStarting {
      let start = openedAt ?? time
      openedAt = start
      let progress = min(1, max(0, time - start) / 0.2)
      rise = 0.35 * (1 - pow(1 - progress, 3))
    } else {
      rise *= exp(-10 * elapsed)
    }
    // Up fast, down slower, at the same speed for any frame rate.
    let rate: CGFloat = target > level ? 26 : 8
    level += (target - level) * (1 - exp(-rate * elapsed))
    if time - historyAt >= Self.historyStep {
      historyAt = time
      history.removeLast()
      history.insert(level, at: 0)
    }

    grains.removeAll { time - $0.born >= $0.life }
    // The room's own noise is below this level, so a quiet dune rests.
    grainDebt = level > 0.12 ? grainDebt + level * 26 * elapsed : 0
    let count = Int(grainDebt) + pendingGrains
    grainDebt -= CGFloat(Int(grainDebt))
    pendingGrains = 0
    for _ in 0..<min(count, Self.maxGrains - grains.count) {
      grains.append(makeGrain(size: size, crestHeight: crestHeight))
    }
  }

  private func makeGrain(size: CGSize, crestHeight: CGFloat) -> Grain {
    let spread = (CGFloat.random(in: -1...1) + CGFloat.random(in: -1...1)) * 0.11
    let unit = Self.crest + spread
    let start = CGPoint(x: unit * size.width, y: size.height - height(at: unit, crestHeight: crestHeight))
    let aim = min(max(target ?? start.x, 4), size.width - 4)
    return Grain(
      start: start,
      end: CGPoint(x: aim + .random(in: -8...8), y: .random(in: 0...6)),
      born: now,
      life: .random(in: 0.3...0.5),
      glyph: .random(in: 0..<Self.grainGlyphs.count)
    )
  }

  /// The dune's outline, 0...1 of its full height, before the voice moves it.
  private static func profile(_ unit: CGFloat) -> CGFloat {
    let distance = unit < crest ? (crest - unit) / 0.44 : (unit - crest) / 0.24
    guard distance < 1 else { return 0 }
    return 0.5 + 0.5 * cos(.pi * distance)
  }

  private func height(at unit: CGFloat, crestHeight: CGFloat) -> CGFloat {
    let reach = abs(unit - Self.crest) * 24
    let index = min(Int(reach), history.count - 2)
    let voice = max(rise, history[index] + (history[index + 1] - history[index]) * min(reach - CGFloat(index), 1))
    let wind = sin(unit * 17 - now * 2.2) * 0.07 + sin(unit * 41 - now * 5.1) * 0.05
    return Self.profile(unit) * crestHeight * min(0.24 + 0.72 * voice + wind * (0.4 + voice), 1)
  }

  func draw(in context: inout GraphicsContext, size: CGSize, crestHeight: CGFloat) {
    drawSand(in: &context, size: size) { self.height(at: $0, crestHeight: crestHeight) }

    let glyphs = resolve(Self.grainGlyphs, in: context, size: 9)
    for grain in grains {
      let progress = CGFloat((now - grain.born) / grain.life)
      // Leaves the dune fast and arrives slowly, gone as it meets the text.
      let travel = 1 - (1 - progress) * (1 - progress)
      context.opacity = Double(0.8 * (1 - progress))
      context.draw(glyphs[grain.glyph], at: CGPoint(
        x: grain.start.x + (grain.end.x - grain.start.x) * travel * travel,
        y: grain.start.y + (grain.end.y - grain.start.y) * travel
      ))
    }
    context.opacity = 1
  }

  func drawStill(in context: inout GraphicsContext, size: CGSize, crestHeight: CGFloat) {
    drawSand(in: &context, size: size) { Self.profile($0) * crestHeight * 0.6 }
  }

  private func drawSand(in context: inout GraphicsContext, size: CGSize, height: (CGFloat) -> CGFloat) {
    guard size.width > 0 else { return }
    let cell = Self.cell
    let glyphs = resolve(Self.sand, in: context, size: 8.5)
    for column in 0..<Int(size.width / cell.width) {
      let x = (CGFloat(column) + 0.5) * cell.width
      let surface = height(x / size.width)
      var row = 0
      while CGFloat(row) * cell.height < surface {
        let depth = surface - CGFloat(row) * cell.height
        // A fixed grain per cell keeps the sand from looking like a bar chart.
        let grain = (column * 7 + row * 13) % 3
        let packed = min(Int(depth / cell.height * 1.4) + grain, glyphs.count - 1)
        context.opacity = Double(min(0.28 + 0.13 * depth / cell.height, 0.7)) * Double(min(depth / 3, 1))
        context.draw(glyphs[packed], at: CGPoint(x: x, y: size.height - (CGFloat(row) + 0.5) * cell.height))
        row += 1
      }
    }
    context.opacity = 1
  }

  private func resolve(_ glyphs: [String], in context: GraphicsContext, size: CGFloat) -> [GraphicsContext.ResolvedText] {
    glyphs.map {
      context.resolve(
        Text(verbatim: $0)
          .font(.system(size: size, weight: .bold, design: .monospaced))
          .foregroundStyle(ADEColor.accent)
      )
    }
  }
}

#if DEBUG
#Preview("Live dictation") {
  let transcript = DictationLiveTranscript()
  transcript.apply("Open the lane and run the tests. ", isFinal: true)
  transcript.apply("Then show me", isFinal: false)
  return LiveDictationView(
    draft: "Before you start:",
    transcript: transcript,
    meter: DictationController.MeterModel(),
    isStarting: false,
    isFinishing: false,
    startupLabel: "",
    onCancel: {},
    onDone: {}
  )
  .padding(12)
}
#endif
