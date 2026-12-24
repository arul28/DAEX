import SwiftUI

// What the texting note and card are drawn with (desktop `textingScene.tsx`):
// the DAEX sky, and Messages bubbles. One picture for both themes: the sky is
// dusk, so the words on it are always light. Motion plays once, when a thing
// arrives; only the scout's face keeps moving.

enum TextingColor {
  /// The blue Messages draws a person's own iMessage in.
  static let mine = Color(red: 0x0A / 255, green: 0x84 / 255, blue: 0xFF / 255)
  static let ink = Color(red: 0x0C / 255, green: 0x0F / 255, blue: 0x1A / 255)
}

struct TextingSky: View {
  /// `TextingSkyStrip` is its lower part alone, for a low scene.
  var image = "TextingSky"
  /// The same sky in one color: an agent's own.
  var tint: Color?

  var body: some View {
    (tint ?? Color(red: 0x17 / 255, green: 0x12 / 255, blue: 0x3F / 255))
      .overlay {
        Image(image)
          .resizable()
          .scaledToFill()
          .frame(minWidth: 0, maxWidth: .infinity, minHeight: 0, maxHeight: .infinity, alignment: .bottom)
          .blendMode(tint == nil ? .normal : .luminosity)
      }
      .overlay {
        if let tint { LinearGradient(colors: [tint.opacity(0.62), tint.opacity(0.26)], startPoint: .top, endPoint: .bottom) }
      }
      .compositingGroup()
      .clipped()
      .allowsHitTesting(false)
      .accessibilityHidden(true)
  }
}

/// A Messages bubble, with the tail under its outer corner.
struct TextBubbleShape: Shape {
  let mine: Bool

  func path(in rect: CGRect) -> Path {
    let body = Path(roundedRect: rect, cornerRadius: min(21, rect.height / 2), style: .continuous)
    // Joined where the bubble's own edge is straight, so no corner shows.
    let top = min(0, 20 - rect.height / 2)
    var tail = Path()
    tail.move(to: CGPoint(x: 6, y: top))
    tail.addLine(to: CGPoint(x: 6, y: 8))
    tail.addCurve(to: CGPoint(x: 0.6, y: 18.9), control1: CGPoint(x: 6, y: 13.5), control2: CGPoint(x: 4.6, y: 17))
    tail.addCurve(to: CGPoint(x: 0.8, y: 19.7), control1: CGPoint(x: 0.1, y: 19.1), control2: CGPoint(x: 0.2, y: 19.6))
    tail.addCurve(to: CGPoint(x: 11.6, y: 17.4), control1: CGPoint(x: 5, y: 20.2), control2: CGPoint(x: 8.7, y: 19.3))
    tail.addCurve(to: CGPoint(x: 38, y: 20), control1: CGPoint(x: 15.6, y: 19.6), control2: CGPoint(x: 24, y: 20))
    tail.addLine(to: CGPoint(x: 38, y: top))
    tail.closeSubpath()
    let place = mine
      ? CGAffineTransform(a: -1, b: 0, c: 0, d: 1, tx: rect.maxX + 6, ty: rect.maxY - 20)
      : CGAffineTransform(translationX: rect.minX - 6, y: rect.maxY - 20)
    return body.union(tail.applying(place))
  }
}

extension View {
  func textBubble(mine: Bool) -> some View {
    self
      .font(.body.weight(.medium))
      .foregroundStyle(mine ? Color.white : TextingColor.ink)
      .padding(.horizontal, 16)
      .padding(.vertical, 10)
      .frame(minHeight: 42)
      .background(mine ? TextingColor.mine : Color.white, in: TextBubbleShape(mine: mine))
  }

  /// How a bubble arrives: it grows out of its tail.
  func textBubbleArrival(mine: Bool, reduceMotion: Bool) -> some View {
    transition(reduceMotion ? .opacity : .scale(scale: 0.5, anchor: mine ? .bottomTrailing : .bottomLeading).combined(with: .opacity))
  }
}

/// Something the scout says: it types first, then says it. New words are typed again.
struct ScoutBubble: View {
  /// Nil: still typing.
  let words: String?
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var said: String?

  var body: some View {
    Group {
      if let said {
        Text(said).fixedSize(horizontal: false, vertical: true)
      } else {
        TextingDots(still: reduceMotion)
      }
    }
    .textBubble(mine: false)
    .id(said)
    .textBubbleArrival(mine: false, reduceMotion: reduceMotion)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(words ?? "Loading")
    .task(id: words) {
      guard words != said else { return }
      guard let words, !reduceMotion else {
        said = words
        return
      }
      withAnimation(.spring(response: 0.34, dampingFraction: 0.62)) { said = nil }
      try? await Task.sleep(nanoseconds: 750_000_000)
      guard !Task.isCancelled else { return }
      withAnimation(.spring(response: 0.34, dampingFraction: 0.62)) { said = words }
      AccessibilityNotification.Announcement(words).post()
    }
  }
}

private struct TextingDots: View {
  let still: Bool

  var body: some View {
    TimelineView(.animation(minimumInterval: 1 / 30, paused: still)) { timeline in
      let now = timeline.date.timeIntervalSinceReferenceDate
      HStack(spacing: 5) {
        ForEach(0..<3, id: \.self) { index in
          let lift = still ? 0 : max(0, sin((now - Double(index) * 0.16) * 2 * .pi))
          Circle()
            .fill(TextingColor.ink.opacity(0.35 + 0.4 * lift))
            .frame(width: 8, height: 8)
            .offset(y: -4 * lift)
        }
      }
    }
    .frame(height: 20)
  }
}

/// One burst of confetti, the moment texting turns on. The same pieces every time.
struct TextingBurst: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var flown = false

  private static let colors: [Color] = [
    TextingColor.mine, .white,
    Color(red: 1, green: 0.62, blue: 0.27), Color(red: 1, green: 0.44, blue: 0.68),
    Color(red: 0.65, green: 0.55, blue: 0.98), Color(red: 0.37, green: 0.91, blue: 0.66),
  ]

  var body: some View {
    if !reduceMotion {
      ZStack {
        ForEach(0..<48, id: \.self) { index in
          let angle = Double(index) / 48 * 2 * .pi + Double(index % 3) * 0.21
          let reach = Double(110 + (index * 53) % 190)
          let round = index % 3 == 2
          RoundedRectangle(cornerRadius: round ? 6 : 3)
            .fill(Self.colors[index % 6])
            .frame(width: round ? 12 : 10, height: round ? 12 : 17)
            .rotationEffect(.degrees(flown ? Double((index * 97) % 540) : 0))
            .offset(x: flown ? cos(angle) * reach : 0, y: flown ? sin(angle) * reach * 0.8 + 10 : 0)
            .animation(.timingCurve(0.12, 0.8, 0.3, 1, duration: 1.9).delay(Double(index % 5) * 0.028), value: flown)
            .opacity(flown ? 0 : 1)
            .animation(.easeIn(duration: 0.7).delay(1.1), value: flown)
        }
      }
      .onAppear { flown = true }
      .allowsHitTesting(false)
      .accessibilityHidden(true)
    }
  }
}

/// The round close button on the sky.
struct TextingCloseButton: View {
  let label: String
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      Image(systemName: "xmark")
        .font(.system(size: 12, weight: .bold))
        .foregroundStyle(.white.opacity(0.9))
        .frame(width: 28, height: 28)
        .background(.black.opacity(0.35), in: Circle())
        .frame(width: 44, height: 44)
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(label)
  }
}

/// A US number shaped as it is typed; anything with a country code, and every
/// deletion, is left alone. Desktop twin: `typedNumber`.
func workTypedPhoneNumber(before: String, next: String) -> String {
  let digits = next.filter { $0.isASCII && $0.isNumber }
  guard next.count >= before.count, !next.trimmingCharacters(in: .whitespaces).hasPrefix("+"),
        (4...10).contains(digits.count)
  else { return next }
  let area = digits.prefix(3), rest = digits.dropFirst(3)
  return rest.count < 4 ? "(\(area)) \(rest)" : "(\(area)) \(rest.prefix(3))-\(rest.dropFirst(3))"
}
