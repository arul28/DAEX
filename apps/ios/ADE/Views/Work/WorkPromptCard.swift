import SwiftUI

// The frame of a card that asks the person for something above the prompt box
// (desktop `PromptCard.tsx` + `promptCardArt.tsx`): a window onto the DAEX sky
// with the thing it is about and who asks, then the card's own words and
// controls. The card is solid and follows light and dark. A mark is always the
// maker's own art, never redrawn.

// MARK: - Frame

enum WorkPromptCard {
  static let cornerRadius: CGFloat = 22
  static let padding: CGFloat = 14
  static let sceneHeight: CGFloat = 92
  /// A row to type in: a small step up from the card. Darker than the card, it
  /// was a black hole; in light a grey fill reads as switched off.
  static let field = Color(uiColor: UIColor { traits in
    traits.userInterfaceStyle == .dark ? UIColor.white.withAlphaComponent(0.045) : UIColor.black.withAlphaComponent(0.03)
  })

  /// A choice to tap: one step further.
  static let choice = Color(uiColor: UIColor { traits in
    traits.userInterfaceStyle == .dark ? UIColor.white.withAlphaComponent(0.075) : UIColor.black.withAlphaComponent(0.03)
  })

  /// The card's main button: white on the light theme's green, dark ink on the
  /// dark theme's pale violet, as on desktop; an agent's card, its own color.
  static func mainInk(_ scheme: ColorScheme, agent: WorkAgentCardColor? = nil) -> (fill: Color, label: Color) {
    if let agent { return (agent.fill(scheme), agent.ink(scheme)) }
    return (ADEColor.accent, scheme == .dark ? settingsProviderHexColor(0x17122A) : .white)
  }
}

/// The asking agent's own color, on its card's buttons, picks and sky (desktop
/// `agentCardColors`, from `shared/providerColors.ts`). Claude's light one is a
/// shade deeper, as on desktop, so white words on it read at 4.5:1.
struct WorkAgentCardColor: Equatable {
  let light: UInt32
  let dark: UInt32

  /// A scout's question: the sun's, low on DAEX's own sky.
  static let scout = WorkAgentCardColor(light: 0xFFB45E, dark: 0xFFB45E)

  static func of(_ provider: String?) -> WorkAgentCardColor {
    switch ADESharedTheme.providerFamilyKey(for: provider ?? "") {
    case "claude", "anthropic": return .init(light: 0xB95B3A, dark: 0xD97757)
    case "codex", "openai": return .init(light: 0x0F9E8E, dark: 0x2DD4BF)
    case "copilot": return .init(light: 0x2DA44E, dark: 0x3FB950)
    case "gemini", "google": return .init(light: 0x2C6FE0, dark: 0x5B93F5)
    case "droid": return .init(light: 0xB45309, dark: 0xE0A82E)
    case "opencode": return .init(light: 0x7C5CE0, dark: 0xA78BFA)
    case "grok", "xai": return .init(light: 0x3F3F46, dark: 0xB4B4BD)
    case "devin": return .init(light: 0x1F1F1F, dark: 0xA1A1AA)
    case "muse": return .init(light: 0x0866FF, dark: 0x4A9BFF)
    case "antigravity": return .init(light: 0x2563EB, dark: 0x4F8EF7)
    case "pi": return .init(light: 0xC2570C, dark: 0xF97316)
    case "qwen": return .init(light: 0x5B3DE0, dark: 0x8B74FF)
    case "kimi": return .init(light: 0x1D4F94, dark: 0x6FA0E8)
    default: return .init(light: 0x52627A, dark: 0x93A6C4)
    }
  }

  func fill(_ scheme: ColorScheme) -> Color { settingsProviderHexColor(scheme == .dark ? dark : light) }

  /// White or near-black words, whichever reads better on it.
  func ink(_ scheme: ColorScheme) -> Color {
    WorkCardContrast.ratio(0xFFFFFF, scheme == .dark ? dark : light) >= 4.5 ? .white : settingsProviderHexColor(0x1B1512)
  }

}

/// The whole card as the sky, for a question and its answers (desktop
/// `.ade-pc[data-scene]`): the same in light and dark, its answers white paper.
enum WorkSkyCard {
  static let night = settingsProviderHexColor(0x17123F)
  static let button = settingsProviderHexColor(0x302866)
  static let edge = Color.white.opacity(0.2)
  static let ink = settingsProviderHexColor(0x1D1830)
  static let about = settingsProviderHexColor(0x5B5570)
  static let line = settingsProviderHexColor(0x1D1830).opacity(0.1)
}

private struct WorkSkyBackground: View {
  /// The asking agent's color, in the clouds; a scout's sky keeps DAEX's own.
  let glow: Color?

  var body: some View {
    TextingSky()
      .overlay {
        if let glow {
          LinearGradient(colors: [glow, glow.opacity(0)], startPoint: UnitPoint(x: 0.5, y: 0.9), endPoint: UnitPoint(x: 0.5, y: 0.22))
            .blendMode(.color)
            .opacity(0.5)
        }
      }
      // Dark where the words are.
      .overlay(alignment: .top) {
        LinearGradient(stops: [
          .init(color: settingsProviderHexColor(0x130E36).opacity(0.78), location: 0),
          .init(color: settingsProviderHexColor(0x130E36).opacity(0.44), location: 0.5),
          .init(color: settingsProviderHexColor(0x130E36).opacity(0.12), location: 1),
        ], startPoint: .top, endPoint: .bottom)
        .frame(height: 190)
      }
      .clipped()
      .compositingGroup()
      .accessibilityHidden(true)
  }
}

extension EnvironmentValues {
  /// Set by an agent's own card; a scout's card and DAEX's own keep DAEX's color.
  @Entry var workAgentCardColor: WorkAgentCardColor?
  /// The card is the sky: its buttons are solid on it.
  @Entry var workCardIsSky = false
}

extension View {
  /// The card itself: solid, with its own edge and a soft shadow. One in the
  /// transcript is not `raised`: it lies in the chat.
  func workPromptCard(padding: CGFloat = WorkPromptCard.padding, raised: Bool = true) -> some View {
    let shape = RoundedRectangle(cornerRadius: WorkPromptCard.cornerRadius, style: .continuous)
    return self
      .padding(padding)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(ADEColor.cardBackground, in: shape)
      .overlay(shape.strokeBorder(ADEColor.glassBorder, lineWidth: 1))
      .shadow(color: .black.opacity(raised ? 0.18 : 0), radius: raised ? 14 : 0, y: raised ? 8 : 0)
  }
}

extension View {
  /// A question's card: the sky, dark in either theme.
  func workSkyCard(padding: CGFloat, glow: Color?) -> some View {
    let shape = RoundedRectangle(cornerRadius: WorkPromptCard.cornerRadius, style: .continuous)
    return self
      .padding(padding)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background { WorkSkyBackground(glow: glow).clipShape(shape) }
      .overlay(shape.strokeBorder(.white.opacity(0.14), lineWidth: 1))
      .shadow(color: .black.opacity(0.22), radius: 14, y: 8)
      .environment(\.colorScheme, .dark)
      .environment(\.workCardIsSky, true)
  }
}

/// Who asks: a scout by its face and name, anyone else by the provider's logo.
struct WorkPromptAsker: View {
  let line: String
  let provider: String?
  var onSky = false

  @Environment(\.ctoBotAvatar) private var scoutAvatar

  var body: some View {
    HStack(spacing: 6) {
      if let scoutAvatar {
        BotAvatarView(look: scoutAvatar.look, size: 22, state: .still)
      } else {
        WorkProviderBareLogo(
          provider: provider,
          fallbackSymbol: providerIcon(provider ?? ""),
          tint: ADEColor.providerChatAccent(for: provider),
          size: 16
        )
      }
      Text(line)
        .font(.footnote.weight(.medium))
        .foregroundStyle(onSky ? Color.white : ADEColor.textSecondary)
        .lineLimit(1)
        .truncationMode(.tail)
    }
    // The marks drawn in the text colour turn white on the sky.
    .environment(\.colorScheme, onSky ? .dark : scheme)
    .shadow(color: .black.opacity(onSky ? 0.45 : 0), radius: 3, y: 1)
  }

  @Environment(\.colorScheme) private var scheme
}

/// The window on top of the card: the sky, who asks, and the thing it is about.
struct WorkPromptScene<Art: View>: View {
  let asker: String
  let provider: String?
  /// Closes the card without an answer ("Not now"); absent, no button.
  var closeLabel = "Not now"
  var busy = false
  var onClose: (() -> Void)?
  @ViewBuilder let art: Art
  @Environment(\.workAgentCardColor) private var agentColor

  var body: some View {
    TextingSky(image: "TextingSkyStrip", tint: agentColor.map { settingsProviderHexColor($0.dark) })
      .frame(height: WorkPromptCard.sceneHeight)
      .overlay(alignment: .trailing) {
        art
          .frame(width: 132, height: WorkPromptCard.sceneHeight)
          .padding(.trailing, onClose == nil ? 8 : 34)
          .accessibilityHidden(true)
      }
      .overlay(alignment: .bottomLeading) {
        WorkPromptAsker(line: asker, provider: provider, onSky: true)
          .padding(.leading, 12)
          .padding(.bottom, 10)
          .padding(.trailing, onClose == nil ? 144 : 170)
      }
      .overlay(alignment: .topTrailing) {
        if let onClose {
          TextingCloseButton(label: closeLabel, action: onClose).disabled(busy)
        }
      }
      .clipShape(RoundedRectangle(cornerRadius: 15, style: .continuous))
      .padding(.horizontal, -5)
      .padding(.top, -5)
  }
}

/// The card's buttons, as on the Apple card: the main one filled, the others
/// outlined. Switched off, the words stay readable.
struct WorkPromptButtonStyle: ButtonStyle {
  enum Kind { case primary, secondary, danger }
  var kind: Kind = .secondary
  /// Fills the row, as the main button of a card does.
  var wide = false

  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.isEnabled) private var isEnabled
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  @Environment(\.workAgentCardColor) private var agentColor
  @Environment(\.workCardIsSky) private var isSky

  func makeBody(configuration: Configuration) -> some View {
    let main = WorkPromptCard.mainInk(colorScheme, agent: agentColor)
    let danger = isSky ? settingsProviderHexColor(0xC0262D) : ADEColor.danger
    let ink = kind == .primary ? main.label : kind == .danger ? danger : ADEColor.textPrimary
    return configuration.label
      .font(.subheadline.weight(.semibold))
      .lineLimit(dynamicTypeSize.isAccessibilitySize ? 3 : 1)
      .multilineTextAlignment(.center)
      .foregroundStyle(isEnabled ? ink : isSky ? .white.opacity(0.6) : WorkApplePlanInk.offInk)
      .frame(maxWidth: wide ? .infinity : nil)
      .padding(.horizontal, 17)
      .padding(.vertical, 6)
      .frame(minHeight: 44)
      .background(ground(main.fill), in: Capsule())
      .overlay { if kind != .primary { Capsule().strokeBorder(isSky ? WorkSkyCard.edge : WorkApplePlanInk.hair2, lineWidth: 1) } }
      .contentShape(Capsule())
      .opacity(configuration.isPressed ? 0.7 : 1)
      .animation(.smooth(duration: 0.12), value: configuration.isPressed)
  }

  private func ground(_ main: Color) -> Color {
    guard isSky else { return kind != .primary ? .clear : main.opacity(isEnabled ? 1 : 0.28) }
    if !isEnabled || kind == .secondary { return WorkSkyCard.button }
    return kind == .danger ? .white : main
  }
}

extension View {
  /// A field to type in, on the solid card.
  func workPromptField() -> some View {
    let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
    return self
      .padding(12)
      .background(WorkPromptCard.field, in: shape)
      .overlay(shape.strokeBorder(ADEColor.glassBorder, lineWidth: 1))
  }
}

/// What a computer is and what it costs: on one line where it fits, else each
/// on its own.
struct WorkCloudSpecsLine: View {
  let words: String

  /// "6 CPU, 8 GB, 20 GB drive · 5 credits a minute · 4 with ads" and "Small
  /// computer (2 CPU, 4 GB). Small computers never use your credits."
  static func parts(_ words: String) -> [String] {
    for mark in [" · ", "). "] {
      guard let cut = words.range(of: mark) else { continue }
      return [String(words[..<cut.lowerBound]) + (mark == " · " ? "" : ")"), String(words[cut.upperBound...])]
    }
    return [words]
  }

  var body: some View {
    ViewThatFits(in: .horizontal) {
      Text(words).lineLimit(1).fixedSize()
      VStack(alignment: .leading, spacing: 2) {
        ForEach(Array(Self.parts(words).enumerated()), id: \.offset) { _, part in
          Text(part)
            .frame(maxWidth: .infinity, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
    }
    .font(.subheadline)
    .foregroundStyle(ADEColor.textSecondary)
    .frame(maxWidth: .infinity, alignment: .leading)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(words)
  }
}

// MARK: - Things

/// What a DAEX Cloud computer costs, as its card's price words say it.
struct WorkCloudPriceTag: Equatable {
  let amount: String
  var unit: String?

  /// Nil when the words name no price: then no tag is drawn.
  static func read(_ words: String) -> WorkCloudPriceTag? {
    if words.range(of: "never use your", options: .caseInsensitive) != nil { return WorkCloudPriceTag(amount: "Free") }
    guard let match = words.firstMatch(of: /(\d+(?:\.\d+)?) \w+ (?:an? |for each |per )(minute|hour)/) else { return nil }
    guard Double(match.1) != 0 else { return WorkCloudPriceTag(amount: "Free") }
    return WorkCloudPriceTag(amount: String(match.1), unit: match.2 == "hour" ? "an hour" : "a minute")
  }
}

private func ink(_ hex: UInt32) -> Color { settingsProviderHexColor(hex, 1) }

/// Tux, a Mac mini or an iPhone on a cloud, with what it costs.
struct WorkCloudComputerArt: View {
  let os: String
  let price: WorkCloudPriceTag?

  var body: some View {
    Canvas { context, size in
      // Desktop's 120-wide grid, with room under the tag.
      let scale = min(size.width / 120, size.height / 119)
      context.translateBy(x: (size.width - 120 * scale) / 2, y: 0)
      context.scaleBy(x: scale, y: scale)
      cloud(context, y: 22)
      switch os {
      case "mac": macMini(context)
      case "iphone": phone(context)
      default: tux(context)
      }
      if let price { tag(context, price) }
    }
    .accessibilityHidden(true)
  }

  private func lifted(_ context: GraphicsContext) -> GraphicsContext {
    var context = context
    context.addFilter(.shadow(color: ink(0x0C0832).opacity(0.5), radius: 5, y: 5))
    return context
  }

  private func cloud(_ context: GraphicsContext, y: CGFloat) {
    var context = lifted(context)
    context.translateBy(x: 0, y: y)
    var path = Path()
    path.move(to: CGPoint(x: 30, y: 86))
    path.addCurve(to: CGPoint(x: 4, y: 62.5), control1: CGPoint(x: 14, y: 86), control2: CGPoint(x: 4, y: 76))
    path.addCurve(to: CGPoint(x: 25, y: 39.5), control1: CGPoint(x: 4, y: 50), control2: CGPoint(x: 13, y: 41))
    path.addCurve(to: CGPoint(x: 56, y: 14), control1: CGPoint(x: 28, y: 24), control2: CGPoint(x: 40.5, y: 14))
    path.addCurve(to: CGPoint(x: 87, y: 36), control1: CGPoint(x: 71, y: 14), control2: CGPoint(x: 82.5, y: 22.5))
    path.addCurve(to: CGPoint(x: 117, y: 62), control1: CGPoint(x: 104.5, y: 36), control2: CGPoint(x: 117, y: 46.5))
    path.addCurve(to: CGPoint(x: 91, y: 86), control1: CGPoint(x: 117, y: 77), control2: CGPoint(x: 105.5, y: 86))
    path.closeSubpath()
    context.fill(path, with: .radialGradient(
      Gradient(stops: [
        .init(color: .white, location: 0),
        .init(color: ink(0xE8E6FB), location: 0.62),
        .init(color: ink(0xB4AEE6), location: 1),
      ]),
      center: CGPoint(x: 49, y: 25), startRadius: 0, endRadius: 100
    ))
  }

  private func tux(_ context: GraphicsContext) {
    lifted(context).draw(Image("LinuxTux"), in: CGRect(x: 28, y: 4, width: 54, height: 64))
  }

  private func macMini(_ context: GraphicsContext) {
    var context = lifted(context)
    context.translateBy(x: 20, y: 10)
    context.scaleBy(x: 1.34, y: 1.34)
    func side(_ points: [CGPoint]) -> Path {
      var path = Path()
      path.addLines(points)
      path.closeSubpath()
      return path
    }
    let top = side([.init(x: 30, y: 0), .init(x: 62, y: 12), .init(x: 30, y: 25), .init(x: -2, y: 12)])
    let left = side([.init(x: -2, y: 12), .init(x: 30, y: 25), .init(x: 30, y: 36), .init(x: -2, y: 23)])
    let right = side([.init(x: 62, y: 12), .init(x: 30, y: 25), .init(x: 30, y: 36), .init(x: 62, y: 23)])
    context.drawLayer { layer in
      layer.fill(left, with: .color(ink(0xC6C9D4)))
      layer.fill(right, with: .color(ink(0xA9ADBB)))
      layer.fill(top, with: .color(ink(0xF4F5F8)))
      // Apple's logo, lying on the lid.
      layer.concatenate(CGAffineTransform(a: 1.3333, b: 0.5208, c: -1.3333, d: 0.5208, tx: 30, ty: 0))
      apple(layer, in: CGRect(x: 5, y: 5, width: 14, height: 14), color: ink(0x3C3F4B))
    }
  }

  private func phone(_ context: GraphicsContext) {
    var context = lifted(context)
    context.translateBy(x: 34, y: 6)
    context.rotate(by: .degrees(-7))
    context.drawLayer { layer in
      layer.fill(Path(roundedRect: CGRect(x: 0, y: 0, width: 42, height: 80), cornerRadius: 10, style: .continuous), with: .color(ink(0x17161F)))
      layer.fill(Path(roundedRect: CGRect(x: 3, y: 3, width: 36, height: 74), cornerRadius: 7.5, style: .continuous), with: .color(ink(0x6E63D9)))
      layer.fill(Path(roundedRect: CGRect(x: 14, y: 6.5, width: 14, height: 4), cornerRadius: 2), with: .color(ink(0x17161F)))
      apple(layer, in: CGRect(x: 11, y: 22, width: 20, height: 24), color: .white)
    }
  }

  private func tag(_ context: GraphicsContext, _ price: WorkCloudPriceTag) {
    var context = lifted(context)
    context.translateBy(x: 52, y: 70)
    context.rotate(by: .degrees(5))
    var path = Path()
    path.move(to: CGPoint(x: 12, y: 0))
    path.addArc(tangent1End: CGPoint(x: 70, y: 0), tangent2End: CGPoint(x: 70, y: 38), radius: 6)
    path.addArc(tangent1End: CGPoint(x: 70, y: 38), tangent2End: CGPoint(x: 12, y: 38), radius: 6)
    path.addLine(to: CGPoint(x: 12, y: 38))
    path.addLine(to: CGPoint(x: 0, y: 19))
    path.closeSubpath()
    context.drawLayer { layer in
      layer.fill(path, with: .color(ink(0xFFD66B)))
      layer.fill(Path(ellipseIn: CGRect(x: 7.8, y: 15.8, width: 6.4, height: 6.4)), with: .color(ink(0x5B4A9B)))
      let amount = Text(price.amount).font(.system(size: 14.5, weight: .bold)).foregroundStyle(ink(0x2F2610))
      layer.draw(amount, at: CGPoint(x: 41, y: price.unit == nil ? 19 : 12))
      if let unit = price.unit {
        layer.draw(Text(unit).font(.system(size: 10, weight: .medium)).foregroundStyle(ink(0x6D5A1C)), at: CGPoint(x: 41, y: 27))
      }
    }
  }

  private func apple(_ context: GraphicsContext, in rect: CGRect, color: Color) {
    var logo = context.resolve(Image(systemName: "apple.logo"))
    logo.shading = .color(color)
    let fit = min(rect.width / logo.size.width, rect.height / logo.size.height)
    let size = CGSize(width: logo.size.width * fit, height: logo.size.height * fit)
    context.draw(logo, in: CGRect(x: rect.midX - size.width / 2, y: rect.midY - size.height / 2, width: size.width, height: size.height))
  }
}

/// Whoever asks: the scout looking up over the card, else the provider's logo
/// as an app icon.
struct WorkAskerArt: View {
  let provider: String?
  @Environment(\.ctoBotAvatar) private var scoutAvatar

  var body: some View {
    if let scoutAvatar {
      BotAvatarView(look: scoutAvatar.look, size: 104, state: .idle, offline: scoutAvatar.homeOffline)
        .offset(y: 14)
    } else {
      RoundedRectangle(cornerRadius: 15, style: .continuous)
        .fill(.white)
        .overlay {
          WorkProviderBareLogo(
            provider: provider,
            fallbackSymbol: providerIcon(provider ?? ""),
            tint: ADEColor.providerChatAccent(for: provider),
            size: 36
          )
          .environment(\.colorScheme, .light)
        }
        .frame(width: 60, height: 60)
        .shadow(color: ink(0x0C0832).opacity(0.5), radius: 6, y: 5)
    }
  }
}

/// The person's phone coming up over the card, with what goes on it: Apple's or
/// Android's logo, or the TestFlight icon for a build on its way there.
struct WorkIphoneArt: View {
  var testFlight = false
  var android = false

  var body: some View {
    RoundedRectangle(cornerRadius: 17, style: .continuous)
      .fill(ink(0x17161F))
      .overlay(RoundedRectangle(cornerRadius: 17, style: .continuous).strokeBorder(ink(0x5D5A6E), lineWidth: 1))
      .overlay(RoundedRectangle(cornerRadius: 13, style: .continuous).fill(ink(0xF6F4EF)).padding(4.5))
      .overlay(alignment: .top) { Capsule().fill(ink(0x17161F)).frame(width: 22, height: 6.5).padding(.top, 9) }
      .overlay(alignment: .top) {
        Group {
          if testFlight {
            WorkTestFlightIcon(size: 38)
          } else if android {
            Image("AndroidLogo").resizable().scaledToFit().frame(width: 40, height: 40).foregroundStyle(ink(0x2F9E60))
          } else {
            Image(systemName: "apple.logo").font(.system(size: 36)).foregroundStyle(ink(0x17161F))
          }
        }
        .padding(.top, 27)
      }
      .frame(width: 72, height: 126)
      .rotationEffect(.degrees(-5))
      .shadow(color: ink(0x0C0832).opacity(0.5), radius: 7, y: 5)
      .offset(y: 30)
  }
}

/// A Mac with Apple's logo on its screen, for work on a Mac app.
struct WorkMacArt: View {
  var body: some View {
    VStack(spacing: 0) {
      RoundedRectangle(cornerRadius: 8, style: .continuous)
        .fill(ink(0x17161F))
        .overlay(RoundedRectangle(cornerRadius: 5, style: .continuous).fill(ink(0x6E63D9)).padding(4))
        .overlay(Image(systemName: "apple.logo").font(.system(size: 26)).foregroundStyle(.white))
        .frame(width: 108, height: 64)
      Rectangle().fill(ink(0xA9AEBD)).frame(width: 20, height: 8)
      Capsule().fill(ink(0xCFD3DD)).frame(width: 42, height: 5)
    }
    .shadow(color: ink(0x0C0832).opacity(0.5), radius: 6, y: 5)
  }
}

/// Whose turn it is on one of the chat's tools: two pointers on the drawing.
/// While the agent waits, its own is parked there and yours is on its way in;
/// once you have the tool, yours is on it and the agent steps aside.
struct WorkHandOffArt: View {
  /// `browser`, `screen`, `ios` or `android`.
  let kind: String
  let held: Bool

  @Environment(\.ctoBotAvatar) private var scoutAvatar
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    ZStack(alignment: .topLeading) {
      tool.shadow(color: ink(0x0C0832).opacity(0.45), radius: 6, y: 5)
      turn(ink(0x6E63D9), showsPointer: !held) {
        if let scoutAvatar {
          BotAvatarView(look: scoutAvatar.look, size: 32, state: .idle, offline: scoutAvatar.homeOffline)
        } else {
          tag("Agent", ink(0x6E63D9), .white)
        }
      }
      .offset(x: held ? -20 : 16, y: held ? 46 : 22)
      turn(ink(0xFFB93E), showsPointer: true) { tag("You", ink(0xFFB93E), ink(0x2F2610)) }
        .offset(x: held ? 52 : 74, y: held ? 30 : 48)
    }
    .frame(width: 120, height: 84, alignment: .topLeading)
    .animation(reduceMotion ? nil : .spring(duration: 0.5, bounce: 0.18), value: held)
  }

  @ViewBuilder
  private var tool: some View {
    switch kind {
    case "ios": phone(Image(systemName: "apple.logo"), ink(0x17161F), island: true)
    case "android": phone(Image("AndroidLogo"), ink(0x2F9E60), island: false)
    case "browser": browser
    default: screen
    }
  }

  private var browser: some View {
    VStack(spacing: 0) {
      HStack(spacing: 5) {
        ForEach(0..<3, id: \.self) { _ in Circle().fill(ink(0xB9B2A3)).frame(width: 5, height: 5) }
        Capsule().fill(ink(0xFBF8F1)).frame(height: 8)
      }
      .padding(.horizontal, 8)
      .frame(height: 17)
      .background(ink(0xE4DFD3))
      VStack(alignment: .leading, spacing: 6) {
        line(50, 6)
        line(92, 12)
        line(38, 12)
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
      .padding(.leading, 13)
    }
    .background(ink(0xFBF8F1))
    .frame(width: 120, height: 78)
    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
    .offset(y: 3)
  }

  private func line(_ width: CGFloat, _ height: CGFloat) -> some View {
    RoundedRectangle(cornerRadius: min(4, height / 2)).fill(ink(0xDDD7CA)).frame(width: width, height: height)
  }

  private var screen: some View {
    VStack(spacing: 0) {
      RoundedRectangle(cornerRadius: 8, style: .continuous)
        .fill(ink(0x17161F))
        .overlay(RoundedRectangle(cornerRadius: 5, style: .continuous).fill(ink(0x6E63D9)).padding(4))
        .overlay(alignment: .topLeading) {
          RoundedRectangle(cornerRadius: 5, style: .continuous)
            .fill(ink(0xFBF8F1))
            .frame(width: 56, height: 36)
            .overlay(alignment: .top) {
              UnevenRoundedRectangle(topLeadingRadius: 5, topTrailingRadius: 5, style: .continuous).fill(ink(0xE4DFD3)).frame(height: 8)
            }
            .padding(14)
        }
        .frame(width: 120, height: 68)
      Rectangle().fill(ink(0xA9AEBD)).frame(width: 22, height: 10)
      Capsule().fill(ink(0xCFD3DD)).frame(width: 44, height: 5)
    }
  }

  /// Coming up over the card's edge, like the person's own iPhone (`WorkIphoneArt`).
  private func phone(_ mark: Image, _ color: Color, island: Bool) -> some View {
    RoundedRectangle(cornerRadius: 14, style: .continuous)
      .fill(ink(0x17161F))
      .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).fill(ink(0xF6F4EF)).padding(3.5))
      .overlay(alignment: .top) {
        Capsule().fill(ink(0x17161F)).frame(width: island ? 19 : 5, height: 5).padding(.top, 7.5)
      }
      .overlay(alignment: .top) {
        mark.resizable().scaledToFit().foregroundStyle(color).frame(width: 26, height: 28).padding(.top, 24)
      }
      .frame(width: 60, height: 106)
      .offset(x: 30, y: 2)
      .frame(width: 120, height: 84, alignment: .topLeading)
  }

  private func turn(_ color: Color, showsPointer: Bool, @ViewBuilder _ who: () -> some View) -> some View {
    ZStack(alignment: .topLeading) {
      WorkPointerShape()
        .fill(color)
        .stroke(.white, style: StrokeStyle(lineWidth: 1.5, lineJoin: .round))
        .frame(width: 14, height: 21)
        .opacity(showsPointer ? 1 : 0)
      who().offset(x: 12, y: 15)
    }
    .shadow(color: ink(0x0C0832).opacity(0.4), radius: 2, y: 2)
  }

  private func tag(_ word: String, _ fill: Color, _ label: Color) -> some View {
    Text(word)
      .font(.system(size: 11.5, weight: .bold))
      .foregroundStyle(label)
      .fixedSize()
      .padding(.horizontal, 8)
      .padding(.vertical, 2.5)
      .background(fill, in: UnevenRoundedRectangle(topLeadingRadius: 4, bottomLeadingRadius: 10, bottomTrailingRadius: 10, topTrailingRadius: 10, style: .continuous))
  }
}

private struct WorkPointerShape: Shape {
  func path(in rect: CGRect) -> Path {
    let points: [(CGFloat, CGFloat)] = [(0, 0), (0, 0.84), (0.32, 0.65), (0.56, 1), (0.8, 0.93), (0.57, 0.58), (1, 0.58)]
    return Path { path in
      path.addLines(points.map { CGPoint(x: rect.minX + $0.0 * rect.width, y: rect.minY + $0.1 * rect.height) })
      path.closeSubpath()
    }
  }
}

#if DEBUG
/// `-adePreviewScreen duo-cloud-cards-<cloud|ask|multi|agent|agent-linear>`: the cards on
/// one page, in a scout's chat (`agent-…`, as `agent-mockups`: another agent's). `cloud-short` and
/// `cloud-tiny`: with a keyboard up, and on a phone on its side. Names are made up.
struct WorkPromptCardsFixture: View {
  let set: String

  private func cloud(_ os: String, _ question: String, _ specs: String, _ detail: String?, _ confirm: String, notice: String? = nil) -> WorkPendingQuestionModel {
    let card = WorkCloudLaneApprovalCardModel(
      os: os, question: question, specsLine: specs, detailLine: detail, confirmLabel: confirm, limitNotice: notice,
      alwaysAllowOptions: [
        WorkCloudLaneApprovalOption(value: "always_agent", label: "Always allow Release Scout", hint: "On all machines"),
        WorkCloudLaneApprovalOption(value: "always_project", label: "Always allow any agent in acme/web", hint: "On all machines"),
        WorkCloudLaneApprovalOption(value: "always_all", label: "Always allow all agents in \(Brand.name)", hint: nil),
      ],
      alwaysAllowNote: "Macs and iPhone still ask. Limits still apply."
    )
    return WorkPendingQuestionModel(
      id: "fixture-\(os)", questions: [WorkPendingQuestion(questionId: "decision", question: question, options: [], allowsFreeform: false)],
      isCloudApproval: true, cloudLaneApproval: card
    )
  }

  /// As the host sends it (`integrationConnectRequest.ts`).
  private func linearConnect(_ id: String, savedNote: String?) -> WorkPendingQuestionModel? {
    var card: [String: Any] = ["provider": "linear", "reason": "I need ACME-142 to know what the new checkout must do."]
    card["savedNote"] = savedNote
    let request: [String: Any] = [
      "kind": "structured_question", "title": "Connect Linear", "description": "How do you want to connect Linear?", "source": "ade",
      "providerMetadata": ["integrationConnectRequest": card],
      "questions": [
        ["id": "connect_method", "header": "Linear", "question": "How do you want to connect Linear?", "allowsFreeform": false,
         "options": [["label": "API key", "value": "api_key", "description": "A personal API key from your Linear settings.", "recommended": true]]],
        ["id": "connect_linear_key", "header": "Linear", "question": "API key", "allowsFreeform": true, "isSecret": true],
      ],
    ]
    guard let data = try? JSONSerialization.data(withJSONObject: ["request": request]) else { return nil }
    return pendingWorkQuestionFromApproval(description: "Connect Linear", detail: String(data: data, encoding: .utf8), itemId: "fixture-linear-\(id)")
  }

  private func option(_ label: String, _ description: String? = nil, value: String? = nil, recommended: Bool = false, preview: String? = nil) -> WorkPendingQuestionOption {
    WorkPendingQuestionOption(label: label, value: value ?? label, description: description, recommended: recommended, preview: preview).readingPickMark()
  }

  /// What each agent really sends: Claude a page, a sketch or code for a
  /// choice, Codex a line of text.
  private static let markdown = [
    "## New table\n\nA `saved_searches` table, one row a search.\n\n- Follows people to every device\n- Can be shared later\n  - with a team\n  - by link\n\n| Part   | Size  |\n| ------ | ----- |\n| Work   | 1 day |\n| Risk   | Low   |\n\n```sql\ncreate table saved_searches (\n  id uuid primary key,\n  query text not null\n);\n```",
    "## User settings\n\nAdds one field to the settings we already sync.\n\n1. No migration\n2. Gets slow past **about 200** searches\n\n> Good for a first version.",
    "| Part     | What changes |\n| :------- | :----------- |\n| API      | 4 new routes |\n| Database | Its own      |\n| Deploy   | A new job    |\n\n**About a week**, and one more thing to keep running.",
  ]

  private var agentCards: [WorkPendingQuestionModel]? {
    func ask(_ id: String, _ source: String, blocking: Bool = true, _ questions: [WorkPendingQuestion]) -> WorkPendingQuestionModel {
      WorkPendingQuestionModel(id: "fixture-\(set)-\(id)", questions: questions, source: source, blocking: blocking, dismissible: !blocking)
    }
    func question(_ id: String, _ header: String?, _ words: String, multi: Bool = false, _ options: [WorkPendingQuestionOption] = []) -> WorkPendingQuestion {
      WorkPendingQuestion(questionId: id, question: words, options: options, allowsFreeform: true, header: header, multiSelect: multi)
    }
    let layout = "Which layout should the billing settings page use?"
    switch set {
    case "agent-mockups":
      return [ask("a", "claude", [question("q", "Layout", layout, [
        option("Stacked cards (Recommended)", "One scrolling column with plan, payment method, and invoices as separate cards.", preview: Self.mockups[0]),
        option("Sidebar sections", "Left navigation switches between billing sections.", preview: Self.mockups[1]),
      ])]), ask("b", "claude", [question("q", "Layout", layout, [
        option("Stacked cards (Recommended)", "One scrolling column.", preview: Self.mockups[0]),
        option("Sidebar sections", "Left navigation switches between billing sections.", preview: Self.mockups[1]),
        option("Summary + history", "Everything at a glance.", preview: Self.mockups[2]),
      ]), question("r", "Invoices", "Which page should the invoice list copy, so moving between the two still feels like one place?", [
        option("The history table", "Rows with a status.", preview: Self.mockups[2]),
        option("The stacked cards", "One card for each month.", preview: Self.mockups[0]),
      ])])]
    case "agent-markdown":
      let store = "How should the app keep its saved searches?"
      return [ask("a", "claude", [question("q", "Storage", store, [
        option("New table (Recommended)", "One small table in the database the project already has.", preview: Self.markdown[0]),
        option("User settings", "A list inside the settings everyone already has.", preview: Self.markdown[1]),
        option("Search service", "Its own small service with an API other apps can call.", preview: Self.markdown[2]),
        option("In the browser", "Fast, works offline, and stays on one device.", preview: Self.code[0]),
        option("A file in the project", "People can read it, edit it and check it in.", preview: Self.sketches[0]),
        option("Don’t save them", "Keep only the last ten in memory."),
      ])]), ask("b", "codex", [question("q", "Storage", store, [
        option("New table (Recommended)", "One small table in the database the project already has.", preview: Self.markdown[0]),
        option("Search service", "Its own small service with an API other apps can call.", preview: Self.markdown[2]),
      ])])]
    case "agent-sketch":
      return [ask("a", "claude", [question("q", "Layout", layout, [
        option("Stacked cards (Recommended)", "One scrolling column.", preview: Self.sketches[0]),
        option("Tabbed sections", "Tabs for Plan, Payment and Invoices.", preview: Self.sketches[1]),
      ])]), ask("b", "claude", [question("q", "Retry helper", "How should the retry helper be written?", [
        option("Async loop (Recommended)", "A plain function. Simple to read and debug.", preview: Self.code[0]),
        option("Wrapper", "Wraps a function once and returns a retrying version.", preview: Self.code[1]),
        option("A library", "Less code here, one more dependency."),
      ])])]
    case "agent-tools", "tools":
      return [ask("a", "claude", [question("q", "Database", "Where should the saved searches live?", [
        option("Postgres (Recommended)", "Already in the project. One new table and a small migration."),
        option("Redis", "Fast to read, but it needs its own server and a backup plan."),
        option("SQLite in the app", "Works offline. Searches stay on that one computer."),
      ])]), ask("b", "claude", [question("q", "Model", "Which model should answer the search box?", [
        option("Claude Haiku 5.5"), option("GPT-6 Luna"), option("Gemini 4 Flash"),
      ])]), ask("c", "claude", [question("q", "Tests", "The checkout test is flaky. Fix it in this pull request?", [option("Yes, fix it here"), option("No, leave it")])])]
    case "agent-codex":
      return ["codex", "opencode"].map { ask($0, $0, blocking: false, [
        question("a", "Question", "Which accent color should the dashboard use?", [option("Indigo #4F46E5"), option("Teal #0D9488"), option("Amber #D97706")]),
        question("b", "Question", "Should the sidebar start open?", [option("Yes"), option("No")]),
        question("c", "Question", "What should the empty state say?"),
      ]) } + [ask("open", "gemini", [question("q", nil, "What should the empty state say?")])]
    case "agent-many":
      let names = ["Release order", "Fixes", "Notes", "Audience", "Pricing", "Docs", "Tests", "Rollout"]
      return [ask("a", "claude", names.map { question($0, $0, "Is this one right: \($0.lowercased())?", [option("Yes"), option("No")]) }),
              ask("b", "claude", [question("q", "Checks", "Which checks should I run before I merge?", multi: true, [
                option("Unit tests"), option("Browser tests", "About 6 minutes."), option("Type check"),
              ])]),
              ask("c", "claude", [question("q", "Storage", "The saved searches have to live somewhere people can reach from every device they own, and the choice is hard to change once the first release is out. Where should they live?", [
                option("In the browser"), option("In the account"),
              ])])]
    default: return nil
    }
  }

  private var cards: [WorkPendingQuestionModel] {
    if let agentCards { return agentCards }
    switch set {
    case "cloud", "cloud-short", "cloud-tiny":
      return [
        cloud("linux", "Start a lane on \(Brand.cloudName)?", "Small computer (2 CPU, 4 GB). Small computers never use your credits.",
              "If this repository's setup needs more than 4 GB, \(Brand.name) uses Medium (it uses 1 credit an hour) instead.", "Start it"),
        cloud("mac", "Start a lane on a \(Brand.cloudName) Mac?", "6 CPU, 8 GB, 20 GB drive · 5 credits a minute · 4 with ads", nil, "Start the Mac"),
        cloud("iphone", "Start the \(Brand.cloudName) iPhone?", "iPhone 17 Pro · 5 credits a minute · 4 with ads", nil, "Start the iPhone",
              notice: "\(Brand.name) couldn't verify your \(Brand.cloudName) credits right now, so it asked first."),
      ]
    case "agent-linear":
      return [
        linearConnect("shared", savedNote: nil),
        linearConnect("local", savedNote: "This project has no Git remote, so this connection stays on this computer."),
      ].compactMap { $0 }
    case "delete":
      return [WorkPendingQuestionModel(id: "fixture-delete", questions: [
        WorkPendingQuestion(questionId: "q", question: "Delete 3 messages in Gmail?", options: [
          option("Allow once", value: "allow_once"), option("Always allow this action", value: "always_allow_action"),
          option("Deny", value: "deny", recommended: true),
        ], allowsFreeform: false, impact: "Account: sam@acme.com"),
      ], source: "claude"), WorkPendingQuestionModel(id: "fixture-delete-or-deny", questions: [
        WorkPendingQuestion(questionId: "q", question: "Delete the old backups?", options: [
          option("Delete", value: "delete"), option("Deny", value: "deny"),
        ], allowsFreeform: false),
      ], source: "claude")]
    case "agent-lane-delete", "lane-delete":
      return [("Checkout version check", "All its work is on GitHub."), ("Search experiment", "Not on GitHub, lost if you delete:\n• search-experiment: 3 commits not pushed")].map { lane, work in
        WorkPendingQuestionModel(id: "fixture-\(lane)", questions: [
          WorkPendingQuestion(questionId: "decision", question: "Delete \(lane)?", options: [
            option("Delete lane", "Its computer, files and 1 saved chat go for good. Its branch on GitHub stays.", value: "yes"),
            option("Keep for later", "Pushes its work to GitHub and removes only the computer.", value: "alternative"),
          ], allowsFreeform: false, header: Brand.cloudName, impact: work),
        ], source: "claude")
      }
    case "agent-multi":
      return ["claude", "codex"].map { (source: String) in
        WorkPendingQuestionModel(id: "fixture-agent-multi-\(source)", questions: [
          WorkPendingQuestion(questionId: "a", question: "Which one should ship first on Friday?", options: [
            option("New checkout", "Ready now, and every test passes.", recommended: true), option("Dark mode", "One bug left on the settings page."),
          ], allowsFreeform: true, header: "Release order"),
          WorkPendingQuestion(questionId: "b", question: "Which fixes should go in with it?", options: [option("Sign-in"), option("Search")], allowsFreeform: true, header: "Code fixes", multiSelect: true),
          WorkPendingQuestion(questionId: "c", question: "Anything you want in the release notes?", options: [], allowsFreeform: true, header: "Release notes"),
        ], cardHeadline: "Questions from Claude", source: source)
      }
    case "multi":
      return [WorkPendingQuestionModel(id: "fixture-multi", questions: [
        WorkPendingQuestion(questionId: "a", question: "Which release goes out first?", options: [
          option("1.4.0", "The sign-in fix and faster search", recommended: true), option("1.3.9", "Only the sign-in fix"),
        ], allowsFreeform: true, header: "Release"),
        WorkPendingQuestion(questionId: "b", question: "Who should hear about it?", options: [option("Everyone"), option("Beta testers")], allowsFreeform: false, header: "Audience", multiSelect: true),
      ])]
    default:
      return [
        WorkPendingQuestionModel(id: "fixture-allow", questions: [
          WorkPendingQuestion(questionId: "q", question: "Merge pull request 482 now?", options: [
            option("Allow", value: "allow"), option("Deny", value: "deny"),
          ], allowsFreeform: false, impact: "On Studio Mac, in acme/web"),
        ], source: "claude"),
        WorkPendingQuestionModel(id: "fixture-pick", questions: [
          WorkPendingQuestion(questionId: "q", question: "The checks pass. How should I ship it?", options: [
            option("Merge and release", "Goes to everyone today", recommended: true), option("Merge only", "Waits for the next release"),
          ], allowsFreeform: true),
        ], source: set == "agent" ? "codex" : "claude"),
      ]
    }
  }

  private static let mockups = [
          #"""
          <div style="font-family:sans-serif;width:360px;padding:12px;background:#f4f5f7;color:#222"><div style="font-weight:bold;margin-bottom:10px">Billing</div><div style="background:#fff;border:1px solid #ddd;border-radius:6px;padding:10px;margin-bottom:8px"><b>Pro plan</b><br>$20 / month <span style="float:right;color:#2563eb">Change plan</span></div><div style="background:#fff;border:1px solid #ddd;border-radius:6px;padding:10px;margin-bottom:8px"><b>Payment method</b><br>Visa •••• 4242 <span style="float:right;color:#2563eb">Update</span></div><div style="background:#fff;border:1px solid #ddd;border-radius:6px;padding:10px"><b>Invoices</b><br>Dec 2026 · $20 · Paid<br>Nov 2026 · $20 · Paid</div></div>
          """#,
          #"""
          <div style="font-family:sans-serif;width:360px;display:flex;border:1px solid #ddd;background:#fff;color:#222"><div style="width:110px;background:#f4f5f7;padding:10px;line-height:2"><b>Billing</b><br><span style="color:#2563eb;font-weight:bold">Plan</span><br>Payment<br>Invoices<br>Tax info</div><div style="flex:1;padding:12px"><b>Your plan</b><p>Pro, $20 / month<br>Renews Jan 1, 2027</p><div style="display:inline-block;background:#2563eb;color:#fff;border-radius:4px;padding:5px 10px">Change plan</div></div></div>
          """#,
          #"""
          <div style="font-family:sans-serif;width:360px;padding:12px;background:#f4f5f7;color:#222"><div style="font-weight:bold;margin-bottom:10px">Billing</div><div style="display:flex;gap:8px;margin-bottom:8px"><div style="flex:1;background:#fff;border:1px solid #ddd;border-radius:6px;padding:10px"><b>Pro</b><br>$20 / month<br><span style="color:#2563eb">Change</span></div><div style="flex:1;background:#fff;border:1px solid #ddd;border-radius:6px;padding:10px"><b>Card</b><br>Visa •••• 4242<br><span style="color:#2563eb">Update</span></div></div><table style="width:100%;background:#fff;border:1px solid #ddd;border-collapse:collapse;text-align:left"><tr style="border-bottom:1px solid #ddd"><th style="padding:6px">Date</th><th>Amount</th><th>Status</th></tr><tr><td style="padding:6px">Dec 2026</td><td>$20</td><td>Paid</td></tr><tr><td style="padding:6px">Nov 2026</td><td>$20</td><td>Paid</td></tr></table></div>
          """#,
  ]

  private static let sketches = [
          #"""
          ```
          +------------------------------------+
          | Billing                            |
          +------------------------------------+
          | +--------------------------------+ |
          | | Plan: Pro   $20/mo    [Change] | |
          | +--------------------------------+ |
          | +--------------------------------+ |
          | | Visa •••• 4242        [Update] | |
          | +--------------------------------+ |
          | +--------------------------------+ |
          | | Invoices                       | |
          | | Dec 2026     $20.00      [PDF] | |
          | | Nov 2026     $20.00      [PDF] | |
          | +--------------------------------+ |
          +------------------------------------+
          ```
          """#,
          #"""
          ```
          +------------------------------------+
          | Billing                            |
          +------------------------------------+
          | [Plan]   Payment    Invoices       |
          | ------                             |
          |                                    |
          |  Current plan: Pro                 |
          |  $20 per month                     |
          |  Renews Jan 1, 2027                |
          |                                    |
          |  [Change plan]   [Cancel]          |
          |                                    |
          +------------------------------------+
          ```
          """#,
  ]

  private static let code = [
          #"""
          ```ts
          export async function retry<T>(
            fn: () => Promise<T>,
            attempts = 3,
          ): Promise<T> {
            for (let i = 1; ; i++) {
              try {
                return await fn();
              } catch (err) {
                if (i >= attempts) throw err;
                await sleep(200 * 2 ** (i - 1));
              }
            }
          }
          ```
          """#,
          #"""
          ```ts
          export const withRetry =
            <A extends unknown[], T>(
              fn: (...args: A) => Promise<T>,
              attempts = 3,
            ) =>
            (...args: A) =>
              retry(() => fn(...args), attempts);

          const getUser = withRetry(fetchUser);
          ```
          """#,
  ]

  var body: some View {
    ScrollView {
      VStack(spacing: 18) {
        ForEach(cards) { card in
          WorkStructuredQuestionCard(
            question: card, busy: false,
            onSelectOption: { _, _ in true }, onSubmitAll: { _, _ in true }, onDecline: { true },
            fallbackProvider: set.hasPrefix("agent") ? "codex" : "claude", maxCardHeight: set == "cloud-short" ? 262 : set == "cloud-tiny" ? 160 : 470, onOpenAlwaysAllowed: {},
            linearSignInChatId: WorkLinearConnectCard.previewChatId
          )
        }
      }
      .padding(.horizontal, 14)
      .padding(.vertical, 8)
    }
    .background(ADEColor.pageBackground.ignoresSafeArea())
    .environment(\.ctoBotAvatar, set.hasPrefix("agent") ? nil : CtoBotAvatarContext(name: "Release Scout", look: BotLook(animal: .fox, color: .orange, skin: .natural), cloudHome: false, homeOffline: false))
  }
}
#endif

/// What an approval is about: the one drawing on its card, from the kind the
/// host read (desktop `ApprovalArt` in `promptCardArt.tsx`, the same drawings).
struct WorkApprovalArt: View {
  let about: WorkApprovalAbout
  let serverName: String?
  let provider: String?

  var body: some View {
    switch about.kind {
    case .command: drawing(CGSize(width: 118, height: 86), tilt: -4, terminal)
    case .edit: drawing(CGSize(width: 98, height: 94), tilt: -4) { page($0); pencil($0) }
    case .read: drawing(CGSize(width: 74, height: 94), tilt: -4, page)
    // Straight and still: this one is not a toy.
    case .delete: drawing(CGSize(width: 92, height: 112), tilt: 0, bin)
    case .folder: drawing(CGSize(width: 112, height: 86), tilt: -4, folder)
    case .web: drawing(CGSize(width: 122, height: 86), tilt: 0, browser)
    case .screen: WorkHandOffArt(kind: "screen", held: false).scaleEffect(0.74).frame(width: 90, height: 66)
    case .app: WorkAppSlipArt(serverName: serverName).scaleEffect(0.82)
    case .agent: WorkAskerArt(provider: provider).scaleEffect(0.86)
    }
  }

  private func drawing(_ box: CGSize, tilt: Double, _ draw: @escaping (GraphicsContext) -> Void) -> some View {
    Canvas { context, size in
      var context = context
      let scale = min((size.width - 6) / box.width, (size.height - 10) / box.height)
      context.translateBy(x: size.width / 2, y: size.height / 2)
      context.rotate(by: .degrees(tilt))
      context.scaleBy(x: scale, y: scale)
      context.translateBy(x: -box.width / 2, y: -box.height / 2)
      context.addFilter(.shadow(color: ink(0x0C0832).opacity(0.5), radius: 5, y: 5))
      context.drawLayer(content: { draw($0) })
    }
  }

  private func box(_ x: CGFloat, _ y: CGFloat, _ width: CGFloat, _ height: CGFloat, _ radius: CGFloat = 0) -> Path {
    Path(roundedRect: CGRect(x: x, y: y, width: width, height: height), cornerRadius: radius, style: .continuous)
  }

  private func lines(_ context: GraphicsContext, _ color: UInt32, _ rows: [(x: CGFloat, y: CGFloat, width: CGFloat)]) {
    for row in rows { context.fill(box(row.x, row.y, row.width, 4.5, 2.25), with: .color(ink(color))) }
  }

  private func cut(_ words: String, _ most: Int) -> String { words.count > most ? "\(words.prefix(most - 1))…" : words }

  private func terminal(_ context: GraphicsContext) {
    context.fill(box(0, 0, 118, 86, 10), with: .color(ink(0x17161F)))
    context.fill(Path(roundedRect: CGRect(x: 0, y: 0, width: 118, height: 19), cornerRadii: .init(topLeading: 10, topTrailing: 10)), with: .color(ink(0x3B3848)))
    for x in [11.0, 19.5, 28.0] { context.fill(Path(ellipseIn: CGRect(x: x - 2.6, y: 6.9, width: 5.2, height: 5.2)), with: .color(ink(0x8D8A9C))) }
    context.stroke(box(0.6, 0.6, 116.8, 84.8, 9.4), with: .color(ink(0x5D5A6E)), lineWidth: 1.2)
    var prompt = Path()
    prompt.addLines([CGPoint(x: 12, y: 32.5), CGPoint(x: 18, y: 37.5), CGPoint(x: 12, y: 42.5)])
    context.stroke(prompt, with: .color(ink(0xFFB93E)), style: StrokeStyle(lineWidth: 2.6, lineCap: .round, lineJoin: .round))
    if let program = about.label {
      context.draw(Text(cut(program, 11)).font(.system(size: 13, weight: .semibold, design: .monospaced)).foregroundStyle(ink(0xFBF8F1)), at: CGPoint(x: 25, y: 37.5), anchor: .leading)
    } else {
      context.fill(box(25, 31, 9, 13, 1.5), with: .color(ink(0xFBF8F1)))
    }
    lines(context, 0x4B475C, [(12, 54, 68), (12, 65, 44)])
  }

  private func sheet(_ context: GraphicsContext) {
    var paper = Path()
    paper.move(to: CGPoint(x: 7, y: 0))
    paper.addLine(to: CGPoint(x: 54, y: 0))
    paper.addLine(to: CGPoint(x: 74, y: 20))
    paper.addArc(tangent1End: CGPoint(x: 74, y: 94), tangent2End: CGPoint(x: 0, y: 94), radius: 7)
    paper.addArc(tangent1End: CGPoint(x: 0, y: 94), tangent2End: CGPoint(x: 0, y: 0), radius: 7)
    paper.addArc(tangent1End: CGPoint(x: 0, y: 0), tangent2End: CGPoint(x: 54, y: 0), radius: 7)
    paper.closeSubpath()
    context.fill(paper, with: .color(ink(0xFBF8F1)))
    var corner = Path()
    corner.move(to: CGPoint(x: 54, y: 0))
    corner.addLine(to: CGPoint(x: 74, y: 20))
    corner.addArc(tangent1End: CGPoint(x: 54, y: 20), tangent2End: CGPoint(x: 54, y: 0), radius: 6)
    corner.closeSubpath()
    context.fill(corner, with: .color(ink(0xD5CFC2)))
    lines(context, 0xDDD7CA, [(11, 16, 30), (11, 30, 52)])
  }

  private func name(_ context: GraphicsContext, _ label: String, at point: CGPoint) {
    context.draw(Text(cut(label, 13)).font(.system(size: label.count > 9 ? 9 : 11, weight: .semibold)).foregroundStyle(ink(0x2A2733)), at: point)
  }

  private func page(_ context: GraphicsContext) {
    sheet(context)
    lines(context, 0xDDD7CA, [(11, 41, 44), (11, 52, 50)])
    if let label = about.label {
      name(context, label, at: CGPoint(x: 37, y: 75))
    } else {
      lines(context, 0xDDD7CA, [(11, 63, 36)])
    }
  }

  private func pencil(_ context: GraphicsContext) {
    var context = context
    context.translateBy(x: 49, y: 62)
    context.rotate(by: .degrees(-48))
    func tip(_ x: CGFloat, _ y: CGFloat, _ color: UInt32) {
      var path = Path()
      path.addLines([.zero, CGPoint(x: x, y: -y), CGPoint(x: x, y: y)])
      path.closeSubpath()
      context.fill(path, with: .color(ink(color)))
    }
    tip(12, 6.5, 0xF0D3A8)
    tip(4.6, 2.5, 0x2A2733)
    context.fill(Path(CGRect(x: 12, y: -6.5, width: 36, height: 13)), with: .color(ink(0xFFB93E)))
    context.fill(Path(CGRect(x: 12, y: -2.2, width: 36, height: 4.4)), with: .color(ink(0xFFD66B)))
    context.fill(Path(CGRect(x: 48, y: -6.5, width: 5, height: 13)), with: .color(ink(0xCFD3DD)))
    context.fill(Path(roundedRect: CGRect(x: 53, y: -6.5, width: 8.5, height: 13), cornerRadii: .init(bottomTrailing: 4, topTrailing: 4)), with: .color(ink(0xE39A77)))
  }

  private func bin(_ context: GraphicsContext) {
    context.fill(Path(ellipseIn: CGRect(x: 8, y: 51, width: 76, height: 14)), with: .color(ink(0x3D414E)))
    context.drawLayer { layer in
      layer.clip(to: Path(CGRect(x: 0, y: -20, width: 92, height: 82)))
      layer.translateBy(x: 9, y: 0)
      sheet(layer)
      if let label = about.label { name(layer, label, at: CGPoint(x: 37, y: 46)) } else { lines(layer, 0xDDD7CA, [(11, 41, 44)]) }
    }
    func rim(_ path: inout Path) {
      path.move(to: CGPoint(x: 8, y: 58))
      path.addCurve(to: CGPoint(x: 84, y: 58), control1: CGPoint(x: 14, y: 67.5), control2: CGPoint(x: 78, y: 67.5))
    }
    var body = Path()
    rim(&body)
    body.addLine(to: CGPoint(x: 78, y: 104))
    body.addQuadCurve(to: CGPoint(x: 70, y: 111), control: CGPoint(x: 77, y: 111))
    body.addLine(to: CGPoint(x: 22, y: 111))
    body.addQuadCurve(to: CGPoint(x: 14, y: 104), control: CGPoint(x: 15, y: 111))
    body.closeSubpath()
    context.fill(body, with: .linearGradient(Gradient(colors: [ink(0xCFD3DD), ink(0xEEF0F5), ink(0xA9AEBD)]), startPoint: CGPoint(x: 8, y: 0), endPoint: CGPoint(x: 84, y: 0)))
    var ribs = Path()
    for (from, to) in [(CGPoint(x: 30, y: 74), CGPoint(x: 32.5, y: 101)), (CGPoint(x: 46, y: 75), CGPoint(x: 46, y: 102)), (CGPoint(x: 62, y: 74), CGPoint(x: 59.5, y: 101))] {
      ribs.move(to: from)
      ribs.addLine(to: to)
    }
    context.stroke(ribs, with: .color(ink(0x828798)), style: StrokeStyle(lineWidth: 3, lineCap: .round))
    var edge = Path()
    rim(&edge)
    context.stroke(edge, with: .color(ink(0x7F8494)), lineWidth: 2.4)
  }

  private func folder(_ context: GraphicsContext) {
    var back = Path()
    back.move(to: CGPoint(x: 0, y: 70))
    back.addArc(tangent1End: CGPoint(x: 0, y: 6), tangent2End: CGPoint(x: 43, y: 6), radius: 8)
    back.addLine(to: CGPoint(x: 43, y: 6))
    back.addLine(to: CGPoint(x: 52, y: 15))
    back.addArc(tangent1End: CGPoint(x: 112, y: 15), tangent2End: CGPoint(x: 112, y: 70), radius: 8)
    back.addLine(to: CGPoint(x: 112, y: 70))
    back.closeSubpath()
    context.fill(back, with: .color(ink(0xD99A2B)))
    context.fill(box(12, 20, 88, 40, 4), with: .color(ink(0xFBF8F1)))
    context.fill(box(0, 27, 112, 59, 8), with: .color(ink(0xFFC65A)))
    if let label = about.label {
      context.draw(Text(cut(label, 14)).font(.system(size: 12.5, weight: .semibold)).foregroundStyle(ink(0x4A3510)), at: CGPoint(x: 56, y: 57))
    } else {
      context.fill(box(36, 56, 40, 5, 2.5), with: .color(ink(0xD99A2B)))
    }
  }

  private func browser(_ context: GraphicsContext) {
    context.fill(box(0, 1, 122, 84, 10), with: .color(ink(0xFBF8F1)))
    context.fill(Path(roundedRect: CGRect(x: 0, y: 1, width: 122, height: 18), cornerRadii: .init(topLeading: 10, topTrailing: 10)), with: .color(ink(0xE4DFD3)))
    for x in [10.0, 18.0, 26.0] { context.fill(Path(ellipseIn: CGRect(x: x - 2.6, y: 7.4, width: 5.2, height: 5.2)), with: .color(ink(0xB9B2A3))) }
    context.fill(box(35, 5, 78, 10, 5), with: .color(ink(0xFBF8F1)))
    if let host = about.label {
      context.draw(Text(cut(host, 17)).font(.system(size: 7.5, weight: .semibold)).foregroundStyle(ink(0x4A4656)), at: CGPoint(x: 41, y: 10), anchor: .leading)
    }
    for (y, width, height) in [(30.0, 52.0, 6.0), (42.0, 94.0, 12.0), (60.0, 38.0, 12.0)] {
      context.fill(box(14, y, width, height, min(4, height / 2)), with: .color(ink(0xDDD7CA)))
    }
  }
}

/// A slip with the app's icon on it, for a tool of an app or an MCP server
/// (desktop `SlipArt`). An app without art here shows its first letter.
struct WorkAppSlipArt: View {
  let serverName: String?

  var body: some View {
    WorkSlipShape()
      .fill(ink(0xFBF8F1))
      .frame(width: 56, height: 74)
      .overlay(alignment: .bottomLeading) {
        VStack(alignment: .leading, spacing: 4) {
          ForEach([34, 24, 30], id: \.self) { width in Capsule().fill(ink(0xD5CFC2)).frame(width: CGFloat(width), height: 3) }
        }
        .padding(.leading, 11)
        .padding(.bottom, 12)
      }
      .overlay(alignment: .top) {
        ADEBrandTile(brand: brand, size: 31)
          .shadow(color: ink(0x0C0832).opacity(0.3), radius: 2, y: 2)
          .padding(.top, 7)
      }
      .rotationEffect(.degrees(-4))
      .shadow(color: ink(0x0C0832).opacity(0.45), radius: 5, y: 5)
  }

  private var brand: ADEBrand {
    let name = serverName ?? ""
    let slug = name.lowercased().replacingOccurrences(of: "-", with: "_")
    switch slug {
    case "linear": return .linear
    case "github": return .github
    case "atlassian", "jira": return .jira
    default: return .connectedApp(slug: slug, name: name)
    }
  }
}

/// A slip torn off a roll.
private struct WorkSlipShape: Shape {
  func path(in rect: CGRect) -> Path {
    let teeth = 8, step = rect.width / CGFloat(teeth)
    var path = Path()
    path.move(to: CGPoint(x: rect.minX, y: rect.maxY))
    path.addArc(tangent1End: CGPoint(x: rect.minX, y: rect.minY), tangent2End: CGPoint(x: rect.maxX, y: rect.minY), radius: 5)
    path.addArc(tangent1End: CGPoint(x: rect.maxX, y: rect.minY), tangent2End: CGPoint(x: rect.maxX, y: rect.maxY), radius: 5)
    path.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY))
    for tooth in 1...teeth {
      path.addLine(to: CGPoint(x: rect.maxX - CGFloat(tooth) * step, y: tooth.isMultiple(of: 2) ? rect.maxY : rect.maxY - 4))
    }
    path.closeSubpath()
    return path
  }
}
