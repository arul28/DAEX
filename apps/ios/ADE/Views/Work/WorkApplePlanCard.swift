import SwiftUI
import UIKit

// The Apple plan question card (`providerMetadata.applePlanChoice`, v1), the
// one `daex apple plan <intent> --ask` posts. The desktop twin is
// `ApplePlanCard.tsx` + `applePlanCard.css`: the question, one grouped list of
// places to run, real app-style tiles, cost and time on the right, and one
// violet button that names what it does. User-only on every surface: the
// answer this card sends is the person's own pick.

// MARK: - Model

struct WorkApplePlanOption: Hashable, Identifiable {
  let id: String
  let label: String
  let subtitle: String
  /// "What you'll need", step by step. Empty from an older brain.
  var needs: [String] = []
  /// Roughly how long it takes ("About a minute"). Nil from an older brain.
  var eta: String? = nil
  /// "free" or "credits".
  let costKind: String
  let costBadge: String
  /// The badge names a paid outside account (Apple's developer membership).
  var costOutside = false
  let recommended: Bool
  let requiresSpendConsent: Bool
  /// Shown but not pickable yet, with why in plain words ("Not connected").
  var unavailable: String? = nil
  /// Step-by-step setup for an unavailable option, behind "Set it up".
  var setup: [String] = []
  /// The outside account the badge names is already connected.
  var outsideReady = false
  /// The account machine this option runs on, for its usual icon and color.
  var machineKey: String? = nil
}

/// One "Before you can send it" line on a ship card.
struct WorkApplePlanCheck: Hashable {
  let label: String
  let ok: Bool
  var fixOptionId: String? = nil
  var fixLabel: String? = nil
}

struct WorkApplePlanCardModel: Hashable {
  let planId: String
  let intent: String
  let question: String
  /// One plain sentence on what this is. Only the ship card shows it.
  var explainer: String? = nil
  /// What must be true first; the main button stays off while a line is not ok.
  var checklist: [WorkApplePlanCheck] = []
  let options: [WorkApplePlanOption]
  let canRemember: Bool
  let rememberScopeLabel: String
}

/// The answer keys the brain reads (`APPLE_PLAN_*_QUESTION_ID` in `shared/applePlan.ts`).
enum WorkApplePlanAnswerKey {
  static let option = "apple_plan_option"
  static let remember = "apple_plan_remember"
  static let spendConfirm = "apple_plan_spend_confirm"
  static let spendConfirmValue = "confirm"
}

private let workApplePlanIntents: Set<String> = ["preview", "my-iphone", "share", "ship", "test"]

private func planText(_ value: Any?) -> String? {
  guard let text = (value as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return nil }
  return text
}

private func planSteps(_ value: Any?, limit: Int) -> [String] {
  Array(((value as? [Any]) ?? []).compactMap(planText).prefix(limit))
}

/// Parses `providerMetadata.applePlanChoice`, as `readApplePlanCard` does on
/// the desktop. Every field the v2 card added is optional, so an older brain's
/// card still draws.
func workReadApplePlanCard(_ request: [String: Any]) -> WorkApplePlanCardModel? {
  guard let metadata = request["providerMetadata"] as? [String: Any],
        let raw = metadata["applePlanChoice"] as? [String: Any],
        (raw["v"] as? NSNumber)?.intValue == 1,
        let planId = planText(raw["planId"]),
        let intent = planText(raw["intent"]), workApplePlanIntents.contains(intent),
        let question = planText(raw["question"])
  else { return nil }

  let options: [WorkApplePlanOption] = ((raw["options"] as? [Any]) ?? []).compactMap { item in
    guard let entry = item as? [String: Any],
          let id = planText(entry["id"]),
          let label = planText(entry["label"]) else { return nil }
    let kindRaw = entry["costKind"] as? String
    guard kindRaw == "free" || kindRaw == "credits" else { return nil }
    let costKind = kindRaw ?? "free"
    return WorkApplePlanOption(
      id: id,
      label: label,
      subtitle: planText(entry["subtitle"]) ?? "",
      needs: planSteps(entry["needs"], limit: 8),
      eta: planText(entry["eta"]),
      costKind: costKind,
      costBadge: planText(entry["costBadge"]) ?? (costKind == "free" ? "Free" : "Uses credits"),
      costOutside: workBoolValue(entry["costOutside"]) == true,
      recommended: workBoolValue(entry["recommended"]) == true,
      requiresSpendConsent: workBoolValue(entry["requiresSpendConsent"]) == true,
      unavailable: planText(entry["unavailable"]),
      setup: planSteps(entry["setup"], limit: 10),
      outsideReady: workBoolValue(entry["outsideReady"]) == true,
      machineKey: planText(entry["machineKey"])
    )
  }
  guard !options.isEmpty else { return nil }

  let checklist: [WorkApplePlanCheck] = ((raw["checklist"] as? [Any]) ?? []).prefix(8).compactMap { item in
    guard let entry = item as? [String: Any], let label = planText(entry["label"]) else { return nil }
    return WorkApplePlanCheck(
      label: label,
      ok: workBoolValue(entry["ok"]) == true,
      fixOptionId: planText(entry["fixOptionId"]),
      fixLabel: planText(entry["fixLabel"])
    )
  }

  return WorkApplePlanCardModel(
    planId: planId,
    intent: intent,
    question: question,
    explainer: planText(raw["explainer"]),
    checklist: checklist,
    options: options,
    canRemember: workBoolValue(raw["canRemember"]) == true,
    rememberScopeLabel: planText(raw["rememberScopeLabel"]) ?? "Remember for this workspace"
  )
}

// MARK: - Words (desktop `ApplePlanCard.tsx`)

enum WorkApplePlanTileKind {
  case mac, cloud, flight, link, expo, phone, shot, setup
}

enum WorkApplePlanWords {
  static func tileKind(_ option: WorkApplePlanOption) -> WorkApplePlanTileKind {
    let id = option.id
    if id == "appdrop" { return .link }
    if id.hasPrefix("peer-mac:") || id.hasPrefix("local") || id.hasPrefix("release-local") { return .mac }
    if id == "cloud-iphone" || id.hasPrefix("cloud-mac:") || id == "release-cloud" { return .cloud }
    if id.contains("testflight") || id.hasPrefix("release-") { return .flight }
    if id.hasPrefix("share-static-proof") { return .shot }
    if id == "check-again" || id == "connect-asc" || id.hasPrefix("fix-") { return .setup }
    if id.hasPrefix("expo-go") { return .expo }
    return id.hasPrefix("physical-iphone:") ? .phone : .mac
  }

  /// Agent-only words never reach the person.
  static func friendly(_ text: String?, fallback: String = "") -> String {
    guard let text, !text.isEmpty else { return fallback }
    let agentOnly = #"\b(?:kind\s*[ab]|argv|slot|planId|Revyl|NoMac)\b|daex apple plan"#
    return text.range(of: agentOnly, options: [.regularExpression, .caseInsensitive]) == nil ? text : fallback
  }

  /// `"Mac Studio · Free"` -> `"Mac Studio"`, so the price never shows twice.
  static func cleanTitle(_ label: String) -> String {
    let first = label.components(separatedBy: " · ").first?.trimmingCharacters(in: .whitespaces) ?? ""
    return first.isEmpty ? "Device" : first
  }

  /// "On your Mac Studio" -> "Mac Studio".
  static func place(_ title: String) -> String {
    title.replacingOccurrences(of: #"^On (?:your )?"#, with: "", options: [.regularExpression, .caseInsensitive])
  }

  static func subtitle(_ option: WorkApplePlanOption) -> String {
    let text = friendly(option.subtitle)
    if text == option.costBadge || text.range(of: "^Bind this project", options: [.regularExpression, .caseInsensitive]) != nil { return "" }
    if text.contains("daex proof") { return "Capture screenshots for review" }
    return text
  }

  static func question(_ card: WorkApplePlanCardModel) -> String {
    // An older brain's simulator question, in the person's words.
    if card.question == "Where should I run the iPhone Simulator?" { return "Where should I open your app so you can try it?" }
    return friendly(card.question, fallback: "Which option would you like to use?")
  }

  static func costText(_ option: WorkApplePlanOption) -> String {
    friendly(option.costBadge, fallback: option.costKind == "free" ? "Free" : "Uses credits")
  }

  static func isPaid(_ option: WorkApplePlanOption) -> Bool {
    option.requiresSpendConsent || option.costKind == "credits"
  }

  /// Choices that publish never start remembered; the person ticks it themselves.
  static func publishes(_ option: WorkApplePlanOption?, intent: String) -> Bool {
    guard let option else { return false }
    let kind = tileKind(option)
    return intent == "ship" || kind == .flight || kind == .link
  }

  /// The main button: what happens, plus the price when it costs credits.
  static func actionLabel(_ option: WorkApplePlanOption, intent: String) -> String {
    isPaid(option) ? "\(actionVerb(option, intent: intent)) · \(costText(option))" : actionVerb(option, intent: intent)
  }

  /// What the main button does, without the price.
  static func actionVerb(_ option: WorkApplePlanOption, intent: String) -> String {
    let title = cleanTitle(option.label)
    let where_ = place(title)
    let verb: String
    switch tileKind(option) {
    case _ where option.costOutside && !option.outsideReady: verb = "Connect Apple account"
    case _ where intent == "ship": verb = "Send to TestFlight"
    case .link: verb = "Create install link"
    case .flight: verb = "Send to TestFlight"
    case .expo: verb = "Open in Expo Go"
    case .shot: verb = "Make screenshots"
    case .phone: verb = "Install on my iPhone"
    case .cloud where intent == "preview": verb = "Open on \(Brand.cloudName) iPhone"
    case _ where intent == "test": verb = "Run tests on \(where_)"
    case _ where title.range(of: #"^(?:Upload|Run|Open|Create|Send|Check|Connect|Build|Install|Scan)\b"#, options: .regularExpression) != nil:
      verb = title
    default: verb = "Open on \(where_)"
    }
    return verb
  }

  /// A Mac's shape from its name, as the desktop's `machineFormFactor` reads it.
  static func macSymbol(_ name: String) -> String {
    let lower = name.lowercased()
    if lower.contains("macbook") || lower.contains("laptop") { return "laptopcomputer" }
    if lower.range(of: #"mac\s*studio"#, options: .regularExpression) != nil { return "macstudio" }
    if lower.range(of: #"mac\s*mini"#, options: .regularExpression) != nil { return "macmini" }
    if lower.range(of: #"mac\s*pro\b"#, options: .regularExpression) != nil { return "macpro.gen3" }
    return "desktopcomputer"
  }
}

// MARK: - Palette (desktop `--ap-*`)

private func planDynamic(light: Color, dark: Color) -> Color {
  Color(UIColor { $0.userInterfaceStyle == .dark ? UIColor(dark) : UIColor(light) })
}

private func planHex(_ hex: UInt32, _ alpha: Double = 1) -> Color { settingsProviderHexColor(hex, alpha) }

enum WorkApplePlanInk {
  static let ink = planDynamic(light: planHex(0x14111F), dark: planHex(0xF4F2FB))
  static let ink2 = planDynamic(light: planHex(0x3C3850), dark: planHex(0xECE8FA, 0.72))
  static let ink3 = planDynamic(light: planHex(0x6A6680), dark: planHex(0xECE8FA, 0.5))
  static let hair = planDynamic(light: planHex(0x14111F, 0.08), dark: Color.white.opacity(0.08))
  static let hair2 = planDynamic(light: planHex(0x14111F, 0.13), dark: Color.white.opacity(0.14))
  static let surface = planDynamic(light: .white, dark: planHex(0x18151F))
  static let group = planDynamic(light: planHex(0xF7F6F2), dark: Color.white.opacity(0.035))
  static let violet = planDynamic(light: planHex(0x6D4AFF), dark: planHex(0x7C5CFF))
  static let violetInk = planDynamic(light: planHex(0x4B2FD6), dark: planHex(0x6D4AFF))
  static let lilac = planDynamic(light: planHex(0x4B2FD6), dark: planHex(0xC9B8FF))
  static let pick = planDynamic(light: planHex(0xECE6FF), dark: planHex(0x7C5CFF, 0.14))
  static let violetWash = planHex(0x7C5CFF, 0.16)
  static let live = planDynamic(light: planHex(0x0F8A4F), dark: planHex(0x5EE39B))
  static let warn = planDynamic(light: planHex(0xB85F00), dark: planHex(0xFFB15C))
  static let checkGreen = planHex(0x19B46A)
  static let popover = planDynamic(light: .white, dark: planHex(0x221E2C))
}

// MARK: - Tiles

/// Apple's TestFlight icon, as the DAEX website draws it (a 64×64 grid).
struct WorkTestFlightIcon: View {
  var size: CGFloat = 38

  private struct Blades: Shape {
    func path(in rect: CGRect) -> Path {
      let u = rect.width / 64
      func p(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: rect.minX + x * u, y: rect.minY + y * u) }
      var blade = Path()
      blade.move(to: p(32, 32))
      blade.addCurve(to: p(32, 14.6), control1: p(28.6, 27.4), control2: p(28.4, 19.6))
      blade.addCurve(to: p(32, 32), control1: p(35.6, 19.6), control2: p(35.4, 27.4))
      blade.closeSubpath()
      var path = Path()
      let center = p(32, 32)
      for turn in 0..<3 {
        let angle = CGFloat(turn) * 2 * .pi / 3
        let spin = CGAffineTransform(translationX: center.x, y: center.y).rotated(by: angle).translatedBy(x: -center.x, y: -center.y)
        path.addPath(blade.applying(spin))
      }
      return path
    }
  }

  var body: some View {
    let u = size / 64
    ZStack {
      RoundedRectangle(cornerRadius: 14.5 * u, style: .continuous)
        .fill(LinearGradient(colors: [planHex(0x5FD3FF), planHex(0x1668F2)], startPoint: .top, endPoint: .bottom))
      Circle()
        .stroke(Color.white.opacity(0.85), lineWidth: 2.6 * u)
        .frame(width: 39 * u, height: 39 * u)
      Blades().fill(Color.white)
      Circle()
        .fill(planHex(0x1D7CF5))
        .overlay(Circle().stroke(Color.white, lineWidth: 2.2 * u))
        .frame(width: 6.8 * u, height: 6.8 * u)
    }
    .frame(width: size, height: size)
    .shadow(color: planHex(0x1668F2, 0.35), radius: 6, y: 4)
    .accessibilityHidden(true)
  }
}

/// The same icon the person sees for this place everywhere else in DAEX.
struct WorkApplePlanTile: View {
  let option: WorkApplePlanOption
  var size: CGFloat = 38

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: size * 0.29, style: .continuous)
    switch WorkApplePlanWords.tileKind(option) {
    case .mac:
      let name = WorkApplePlanWords.place(WorkApplePlanWords.cleanTitle(option.label))
      let key = option.machineKey ?? option.id.split(separator: ":", maxSplits: 1).dropFirst().first.map(String.init) ?? option.id
      SettingsMachineIdentityTile(colorKey: key, symbol: WorkApplePlanWords.macSymbol(name), size: size)
    case .flight:
      WorkTestFlightIcon(size: size)
    case .cloud:
      shape
        .fill(planDynamic(light: planHex(0xF1EDFF), dark: planHex(0x1D1830)))
        .overlay(shape.strokeBorder(planDynamic(light: planHex(0x14111F, 0.08), dark: Color.white.opacity(0.12)), lineWidth: 1))
        .overlay(CloudLogo(size: size * 0.42))
        .frame(width: size, height: size)
    case .expo:
      shape
        .fill(planHex(0x0B0B10))
        .overlay(shape.strokeBorder(Color.white.opacity(0.16), lineWidth: 1))
        .overlay(
          Image("ExpoMark")
            .renderingMode(.template)
            .resizable()
            .scaledToFit()
            .foregroundStyle(Color.white)
            .frame(width: size * 0.5, height: size * 0.5)
        )
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    case .link:
      glyph("link", top: 0x57E3A0, bottom: 0x10A35F, shape: shape)
    case .phone:
      glyph("iphone", top: 0x5B5866, bottom: 0x2B2934, shape: shape)
    case .shot:
      glyph("camera.fill", top: 0xFF8FB1, bottom: 0xE5487A, shape: shape)
    case .setup:
      glyph("powerplug.fill", top: 0xFFC46B, bottom: 0xF08A12, shape: shape)
    }
  }

  private func glyph(_ symbol: String, top: UInt32, bottom: UInt32, shape: RoundedRectangle) -> some View {
    shape
      .fill(LinearGradient(colors: [planHex(top), planHex(bottom)], startPoint: .topLeading, endPoint: .bottomTrailing))
      .overlay(
        Image(systemName: symbol)
          .font(.system(size: size * 0.45, weight: .bold))
          .foregroundStyle(Color.white)
      )
      .frame(width: size, height: size)
      .accessibilityHidden(true)
  }
}

// MARK: - Card

struct WorkApplePlanCard: View {
  let card: WorkApplePlanCardModel
  let busy: Bool
  /// Ceiling for the whole card; the list scrolls inside it. 0 until measured.
  var maxCardHeight: CGFloat = 0
  /// Sends the answers (`chat.respondToInput`). Returns whether it was taken.
  let onAnswer: @MainActor ([String: AgentChatInputAnswerValue]) async -> Bool
  let onDecline: @MainActor () async -> Bool

  @Environment(\.ctoBotAvatar) private var scoutAvatar
  @Environment(\.ctoLiveModel) private var scoutLive
  @Environment(\.horizontalSizeClass) private var sizeClass
  @Environment(\.colorScheme) private var colorScheme

  @State private var selectedId: String?
  /// Nil until the person touches the box: then the pick's own default holds.
  @State private var rememberChoice: Bool?
  @State private var setupOpen: String?
  @State private var tipOpen: String?
  /// The option being sent, or `decline`.
  @State private var sending: String?
  @State private var measuredBody: CGFloat?
  @State private var footerHeight: CGFloat = 104

  private static let padding: CGFloat = 16
  private static let footerGap: CGFloat = 14

  private var rows: [WorkApplePlanOption] { card.options.filter { $0.id != "check-again" } }
  private var checkAgain: WorkApplePlanOption? { card.options.first { $0.id == "check-again" } }
  private var pickable: [WorkApplePlanOption] { rows.filter { $0.unavailable == nil } }
  private var selected: WorkApplePlanOption? {
    pickable.first { $0.id == selectedId } ?? pickable.first { $0.recommended } ?? pickable.first
  }
  private var remember: Bool {
    rememberChoice ?? (card.canRemember && !WorkApplePlanWords.publishes(selected, intent: card.intent))
  }
  private var blocked: Bool { card.checklist.contains { !$0.ok } }
  private var locked: Bool { busy || sending != nil }
  private var regular: Bool { sizeClass == .regular }
  private var question: String { WorkApplePlanWords.question(card) }

  private var bodyHeight: CGFloat {
    let budget = maxCardHeight > 0 ? maxCardHeight : 520
    let cap = max(140, budget - footerHeight - Self.footerGap - Self.padding * 2)
    guard let measuredBody else { return cap }
    return max(1, min(measuredBody, cap))
  }

  var body: some View {
    VStack(alignment: .leading, spacing: Self.footerGap) {
      ScrollView {
        content
          .background(GeometryReader { geo in
            Color.clear.preference(key: WorkApplePlanBodyHeightKey.self, value: geo.size.height)
          })
      }
      .frame(height: bodyHeight)
      .scrollBounceBehavior(.basedOnSize)
      .onPreferenceChange(WorkApplePlanBodyHeightKey.self) { height in
        if measuredBody.map({ abs($0 - height) > 0.5 }) ?? true { measuredBody = height }
      }

      footer
        .background(GeometryReader { geo in
          Color.clear.preference(key: WorkApplePlanFooterHeightKey.self, value: geo.size.height)
        })
    }
    .onPreferenceChange(WorkApplePlanFooterHeightKey.self) { height in
      if height > 0, abs(footerHeight - height) > 0.5 { footerHeight = height }
    }
    .padding(Self.padding)
    .background(cardBackground)
    .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous).strokeBorder(WorkApplePlanInk.hair2, lineWidth: 1))
    .shadow(color: colorScheme == .dark ? Color.black.opacity(0.4) : planHex(0x14111F, 0.12), radius: 18, y: 12)
    .accessibilityElement(children: .contain)
    .accessibilityLabel(question)
  }

  private var cardBackground: some View {
    let shape = RoundedRectangle(cornerRadius: 20, style: .continuous)
    return ZStack {
      shape.fill(WorkApplePlanInk.surface)
      if colorScheme == .dark {
        shape.fill(RadialGradient(
          colors: [planHex(0x7C5CFF, 0.10), .clear],
          center: .topLeading,
          startRadius: 0,
          endRadius: 340
        ))
      }
    }
  }

  private var content: some View {
    VStack(alignment: .leading, spacing: 16) {
      head
      if !card.checklist.isEmpty { checklist }
      VStack(alignment: .leading, spacing: 8) {
        if !card.checklist.isEmpty { sectionTitle("Where should I build it?") }
        optionList
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  // MARK: Head

  private var head: some View {
    VStack(alignment: .leading, spacing: 6) {
      if scoutAvatar != nil, let name = scoutLive?.name, !name.isEmpty {
        Text("\(name) is asking")
          .font(.system(size: 12.5))
          .foregroundStyle(WorkApplePlanInk.ink3)
      }
      Text(question)
        .font(.system(size: 17, weight: .semibold))
        .tracking(-0.25)
        .foregroundStyle(WorkApplePlanInk.ink)
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityAddTraits(.isHeader)
      // The ship card keeps one line on what TestFlight is; the others are just the question.
      if card.intent == "ship", let explainer = card.explainer {
        Text(explainer)
          .font(.system(size: 13.5))
          .foregroundStyle(WorkApplePlanInk.ink2)
          .lineLimit(2)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
  }

  private func sectionTitle(_ text: String) -> some View {
    Text(text)
      .font(.system(size: 13, weight: .semibold))
      .foregroundStyle(WorkApplePlanInk.ink2)
      .accessibilityAddTraits(.isHeader)
  }

  // MARK: Checklist

  private var checklist: some View {
    VStack(alignment: .leading, spacing: 8) {
      sectionTitle("Before you can send it")
      VStack(spacing: 0) {
        ForEach(Array(card.checklist.enumerated()), id: \.offset) { index, check in
          if index > 0 { hairline }
          HStack(spacing: 10) {
            Group {
              if check.ok {
                Image(systemName: "checkmark")
                  .font(.system(size: 10, weight: .heavy))
                  .foregroundStyle(Color.white)
                  .frame(width: 20, height: 20)
                  .background(WorkApplePlanInk.checkGreen, in: Circle())
              } else {
                Image(systemName: "exclamationmark.triangle.fill")
                  .font(.system(size: 13))
                  .foregroundStyle(WorkApplePlanInk.warn)
                  .frame(width: 20, height: 20)
              }
            }
            .accessibilityHidden(true)
            Text(check.label)
              .font(.system(size: 13.5))
              .foregroundStyle(WorkApplePlanInk.ink)
              .lineSpacing(2)
              .frame(maxWidth: .infinity, alignment: .leading)
              .fixedSize(horizontal: false, vertical: true)
            if !check.ok, let fix = check.fixOptionId {
              pillButton(check.fixLabel ?? "Fix it for me") { answer(fix, remember: false, spend: false) }
            }
          }
          .padding(.horizontal, 12)
          .padding(.vertical, 8)
          .frame(minHeight: 40)
          .accessibilityElement(children: .combine)
          .accessibilityValue(check.ok ? "Done" : "Not done yet")
        }
      }
      .padding(.vertical, 4)
      .background(WorkApplePlanInk.group, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(WorkApplePlanInk.hair, lineWidth: 1))
    }
  }

  private var hairline: some View {
    Rectangle().fill(WorkApplePlanInk.hair).frame(height: 1)
  }

  // MARK: Options

  private var optionList: some View {
    VStack(spacing: 0) {
      ForEach(Array(rows.enumerated()), id: \.element.id) { index, option in
        if index > 0 { hairline }
        row(option)
      }
    }
    .background(WorkApplePlanInk.group)
    .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(WorkApplePlanInk.hair, lineWidth: 1))
  }

  private func row(_ option: WorkApplePlanOption) -> some View {
    let off = option.unavailable != nil
    let active = !off && option.id == selected?.id
    let title = WorkApplePlanWords.cleanTitle(option.label)
    let line = WorkApplePlanWords.subtitle(option)
    let showingSetup = off && setupOpen == option.id
    return VStack(alignment: .leading, spacing: 0) {
      HStack(alignment: .center, spacing: 12) {
        WorkApplePlanTile(option: option)
          .opacity(off ? 0.6 : 1)
        VStack(alignment: .leading, spacing: 3) {
          titleLine(title, recommended: option.recommended && !off)
            // VoiceOver reads the row once here and picks it from here; the
            // "?" and the right-hand buttons stay their own elements.
            .accessibilityElement(children: .ignore)
            .accessibilityLabel([title, option.recommended && !off ? "Recommended" : nil, line.isEmpty ? nil : line]
              .compactMap { $0 }.joined(separator: ". "))
            .accessibilityAddTraits(off ? [] : (active ? [.isButton, .isSelected] : .isButton))
            .accessibilityAction { select(option) }
          if !line.isEmpty {
            subtitleLine(line, option: option, title: title)
          }
        }
        .opacity(off ? 0.6 : 1)
        .frame(maxWidth: .infinity, alignment: .leading)
        costColumn(option)
        if regular {
          radio(active: active)
            .opacity(off ? 0 : 1)
        }
      }
      .padding(.horizontal, 14)
      .padding(.vertical, 12)
      .contentShape(Rectangle())
      .onTapGesture { select(option) }
      .accessibilityElement(children: .contain)

      if showingSetup {
        setupPanel(option)
      }
    }
    .background(active ? WorkApplePlanInk.pick : Color.clear)
    .animation(.easeOut(duration: 0.14), value: active)
  }

  /// The title, with "Recommended" beside it; the pill drops to the next line
  /// only when the title leaves no room.
  @ViewBuilder
  private func titleLine(_ title: String, recommended: Bool) -> some View {
    let font = Font.system(size: 14.5, weight: .semibold)
    if recommended {
      WorkApplePlanFlowLayout(spacing: 5, lineSpacing: 3) {
        ForEach(Array(title.split(separator: " ").enumerated()), id: \.offset) { _, word in
          Text(String(word)).font(font).foregroundStyle(WorkApplePlanInk.ink)
        }
        Text("Recommended")
          .font(.system(size: 11.5, weight: .semibold))
          .foregroundStyle(WorkApplePlanInk.lilac)
          .padding(.horizontal, 8)
          .padding(.vertical, 1.5)
          .background(WorkApplePlanInk.violetWash, in: Capsule())
          .lineLimit(1)
      }
    } else {
      Text(title)
        .font(font)
        .foregroundStyle(WorkApplePlanInk.ink)
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  @ViewBuilder
  private func subtitleLine(_ line: String, option: WorkApplePlanOption, title: String) -> some View {
    let font = Font.system(size: 13)
    if option.needs.isEmpty {
      Text(line)
        .font(font)
        .foregroundStyle(WorkApplePlanInk.ink2)
        .lineSpacing(2)
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityHidden(true)
    } else {
      // The last word rides with the "?" so it never sits alone on a line.
      let words = line.split(separator: " ").map(String.init)
      WorkApplePlanFlowLayout(spacing: 3.6, lineSpacing: 2.5) {
        ForEach(Array(words.dropLast().enumerated()), id: \.offset) { _, word in
          Text(word).font(font).foregroundStyle(WorkApplePlanInk.ink2).accessibilityHidden(true)
        }
        HStack(spacing: 6) {
          Text(words.last ?? "").font(font).foregroundStyle(WorkApplePlanInk.ink2).accessibilityHidden(true)
          infoTip(option, title: title)
        }
      }
    }
  }

  private func infoTip(_ option: WorkApplePlanOption, title: String) -> some View {
    let open = tipOpen == option.id
    return Button {
      ADEHaptics.light()
      tipOpen = open ? nil : option.id
    } label: {
      Image(systemName: "questionmark")
        .font(.system(size: 9.5, weight: .heavy))
        .foregroundStyle(open ? Color.white : WorkApplePlanInk.ink2)
        .frame(width: 18, height: 18)
        .background(open ? WorkApplePlanInk.violet : WorkApplePlanInk.hair2, in: Circle())
        .padding(4)
        .contentShape(Rectangle())
        .padding(-4)
    }
    .buttonStyle(.plain)
    .accessibilityLabel("What \(title) involves")
    .popover(
      isPresented: Binding(get: { tipOpen == option.id }, set: { if !$0, tipOpen == option.id { tipOpen = nil } }),
      attachmentAnchor: .rect(.bounds),
      arrowEdge: .top
    ) {
      VStack(alignment: .leading, spacing: 8) {
        ForEach(Array(option.needs.enumerated()), id: \.offset) { _, step in
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text("•").foregroundStyle(WorkApplePlanInk.ink3)
            Text(step)
              .foregroundStyle(WorkApplePlanInk.ink2)
              .fixedSize(horizontal: false, vertical: true)
          }
          .font(.system(size: 13.5))
        }
      }
      .padding(16)
      .frame(width: 290, alignment: .leading)
      .presentationCompactAdaptation(.popover)
      .presentationBackground(WorkApplePlanInk.popover)
    }
  }

  @ViewBuilder
  private func costColumn(_ option: WorkApplePlanOption) -> some View {
    VStack(alignment: .trailing, spacing: 3) {
      if let reason = option.unavailable {
        Text(reason)
          .font(.system(size: 13, weight: .medium))
          .foregroundStyle(WorkApplePlanInk.warn)
          .multilineTextAlignment(.trailing)
          .fixedSize(horizontal: false, vertical: true)
        let links = Group {
          if !option.setup.isEmpty || !option.needs.isEmpty {
            Button {
              ADEHaptics.light()
              setupOpen = setupOpen == option.id ? nil : option.id
            } label: {
              Text("Set it up")
                .font(.system(size: 13, weight: .semibold))
                .underline(true, color: WorkApplePlanInk.live)
                .foregroundStyle(WorkApplePlanInk.live)
                .padding(.vertical, 2)
            }
            .buttonStyle(.plain)
            .accessibilityValue(setupOpen == option.id ? "Open" : "Closed")
          }
          checkAgainTextButton
        }
        if regular {
          HStack(spacing: 12) { links }
        } else {
          VStack(alignment: .trailing, spacing: 4) { links }
        }
      } else if option.costOutside {
        if option.outsideReady {
          // One run of text, so the check stays with its words when they wrap.
          (Text(Image(systemName: "checkmark")).font(.system(size: 11, weight: .bold)) + Text(" Apple account connected"))
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(WorkApplePlanInk.live)
          .multilineTextAlignment(.trailing)
          .fixedSize(horizontal: regular, vertical: true)
        } else {
          Text(WorkApplePlanWords.costText(option))
            .font(.system(size: 13))
            .foregroundStyle(WorkApplePlanInk.ink2)
            .multilineTextAlignment(.trailing)
            .frame(maxWidth: regular ? 116 : nil, alignment: .trailing)
            .fixedSize(horizontal: false, vertical: true)
        }
      } else {
        Text(WorkApplePlanWords.costText(option))
          .font(.system(size: 13.5, weight: .semibold))
          .foregroundStyle(WorkApplePlanWords.isPaid(option) ? WorkApplePlanInk.lilac : WorkApplePlanInk.live)
          .lineLimit(1)
          .minimumScaleFactor(0.85)
      }
      if let eta = option.eta, option.unavailable == nil {
        Text(eta)
          .font(.system(size: 12.5))
          .foregroundStyle(WorkApplePlanInk.ink3)
          .multilineTextAlignment(.trailing)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    // A phone gives the words the room: the right edge keeps one narrow column.
    .frame(width: regular ? nil : 100, alignment: .trailing)
    .fixedSize(horizontal: regular && !option.costOutside, vertical: false)
  }

  @ViewBuilder
  private var checkAgainTextButton: some View {
    if let checkAgain {
      Button {
        answer(checkAgain.id, remember: false, spend: false)
      } label: {
        HStack(spacing: 4) {
          if sending == checkAgain.id {
            ProgressView().controlSize(.mini)
          } else {
            Image(systemName: "arrow.clockwise").font(.system(size: 11, weight: .bold))
          }
          Text("Check again")
        }
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(WorkApplePlanInk.ink2)
        .padding(.vertical, 2)
      }
      .buttonStyle(.plain)
      .disabled(locked)
    }
  }

  private func setupPanel(_ option: WorkApplePlanOption) -> some View {
    let steps = option.setup.isEmpty ? option.needs : option.setup
    return VStack(alignment: .leading, spacing: 12) {
      VStack(alignment: .leading, spacing: 8) {
        ForEach(Array(steps.enumerated()), id: \.offset) { index, step in
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text("\(index + 1).")
              .font(.system(size: 13, weight: .semibold))
              .foregroundStyle(WorkApplePlanInk.ink3)
              .frame(minWidth: 16, alignment: .trailing)
            Text(step)
              .font(.system(size: 13))
              .foregroundStyle(WorkApplePlanInk.ink)
              .lineSpacing(2)
              .frame(maxWidth: .infinity, alignment: .leading)
              .fixedSize(horizontal: false, vertical: true)
          }
        }
      }
      if let checkAgain {
        pillButton("Check again", symbol: "arrow.clockwise", spinning: sending == checkAgain.id) {
          answer(checkAgain.id, remember: false, spend: false)
        }
      }
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 14)
    .background(WorkApplePlanInk.hair, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    .padding(.leading, regular ? 64 : 14)
    .padding(.trailing, 14)
    .padding(.bottom, 14)
    .padding(.top, -4)
    .transition(.opacity)
  }

  private func radio(active: Bool) -> some View {
    ZStack {
      Circle().strokeBorder(active ? WorkApplePlanInk.violet : WorkApplePlanInk.hair2, lineWidth: 1.5)
      if active { Circle().fill(WorkApplePlanInk.violet).padding(5) }
    }
    .frame(width: 20, height: 20)
    .accessibilityHidden(true)
  }

  private func pillButton(_ title: String, symbol: String? = nil, spinning: Bool = false, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      HStack(spacing: 5) {
        if spinning {
          ProgressView().controlSize(.mini).tint(WorkApplePlanInk.lilac)
        } else if let symbol {
          Image(systemName: symbol).font(.system(size: 11, weight: .bold))
        }
        Text(title).lineLimit(1)
      }
      .font(.system(size: 12.5, weight: .semibold))
      .foregroundStyle(WorkApplePlanInk.lilac)
      .padding(.horizontal, 12)
      .frame(minHeight: 30)
      .background(WorkApplePlanInk.violetWash, in: Capsule())
      .fixedSize()
    }
    .buttonStyle(.plain)
    .disabled(locked)
  }

  // MARK: Footer

  private var footer: some View {
    ViewThatFits(in: .horizontal) {
      HStack(spacing: 12) {
        rememberBox
        Spacer(minLength: 8)
        actions(fill: false)
      }
      VStack(alignment: .leading, spacing: 10) {
        rememberBox
        actions(fill: true)
      }
    }
  }

  @ViewBuilder
  private var rememberBox: some View {
    if card.canRemember {
      Button {
        ADEHaptics.light()
        rememberChoice = !remember
      } label: {
        HStack(spacing: 8) {
          Image(systemName: remember ? "checkmark.square.fill" : "square")
            .font(.system(size: 18))
            .foregroundStyle(remember ? WorkApplePlanInk.violet : WorkApplePlanInk.ink3)
          Text("Use this next time")
            .font(.system(size: 13.5))
            .foregroundStyle(WorkApplePlanInk.ink2)
        }
        .frame(minHeight: 32)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .disabled(locked)
      .accessibilityAddTraits(remember ? .isSelected : [])
      .fixedSize()
    }
  }

  private func actions(fill: Bool) -> some View {
    HStack(spacing: 8) {
      Button {
        ADEHaptics.light()
        guard !locked else { return }
        sending = "decline"
        Task {
          if !(await onDecline()) { sending = nil }
        }
      } label: {
        Text("Not now")
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(WorkApplePlanInk.ink)
          .padding(.horizontal, 16)
          .frame(minHeight: 44)
          .overlay(Capsule().strokeBorder(WorkApplePlanInk.hair2, lineWidth: 1))
          .contentShape(Capsule())
          .fixedSize()
      }
      .buttonStyle(.plain)
      .disabled(locked)

      let enabled = !locked && selected != nil && !blocked
      Button {
        guard let selected, enabled else { return }
        ADEHaptics.light()
        answer(selected.id, remember: card.canRemember && remember, spend: WorkApplePlanWords.isPaid(selected))
      } label: {
        HStack(spacing: 6) {
          if let selected, sending == selected.id {
            ProgressView().controlSize(.small).tint(Color.white)
          }
          primaryLabel
        }
        .font(.system(size: 15, weight: .semibold))
        .foregroundStyle(Color.white)
        .padding(.horizontal, 18)
        .frame(maxWidth: fill ? .infinity : nil, minHeight: 44)
        .background(WorkApplePlanInk.violetInk, in: Capsule())
        .overlay(Capsule().strokeBorder(Color.white.opacity(0.14), lineWidth: 0.5))
        .shadow(color: enabled ? planHex(0x6D4AFF, 0.45) : .clear, radius: 10, y: 6)
        .opacity(enabled ? 1 : 0.45)
        .contentShape(Capsule())
      }
      .buttonStyle(.plain)
      .disabled(!enabled)
      .accessibilityHint(blocked ? "Finish the steps above first" : "")
    }
  }

  private func select(_ option: WorkApplePlanOption) {
    guard option.unavailable == nil, !locked else { return }
    ADEHaptics.light()
    selectedId = option.id
    rememberChoice = nil
  }

  /// The button's words on one line; on a narrow phone a price that does not
  /// fit moves under the action, still inside the button.
  @ViewBuilder
  private var primaryLabel: some View {
    if let selected {
      let verb = WorkApplePlanWords.actionVerb(selected, intent: card.intent)
      if WorkApplePlanWords.isPaid(selected) {
        ViewThatFits(in: .horizontal) {
          Text(WorkApplePlanWords.actionLabel(selected, intent: card.intent)).lineLimit(1)
          VStack(spacing: 0) {
            Text(verb).lineLimit(1).minimumScaleFactor(0.8)
            Text(WorkApplePlanWords.costText(selected))
              .font(.system(size: 12, weight: .semibold))
              .opacity(0.85)
          }
          .accessibilityElement(children: .combine)
        }
      } else {
        Text(verb).lineLimit(1).minimumScaleFactor(0.8)
      }
    } else {
      Text("Continue").lineLimit(1)
    }
  }

  // MARK: Answer

  private func answer(_ optionId: String, remember: Bool, spend: Bool) {
    guard !locked else { return }
    sending = optionId
    var answers: [String: AgentChatInputAnswerValue] = [WorkApplePlanAnswerKey.option: .string(optionId)]
    if card.canRemember {
      let scope = card.rememberScopeLabel.range(of: "project", options: .caseInsensitive) != nil ? "project" : "lane"
      answers[WorkApplePlanAnswerKey.remember] = .string(remember ? scope : "once")
    }
    // The button names the price, so pressing it is the spend consent.
    if spend { answers[WorkApplePlanAnswerKey.spendConfirm] = .string(WorkApplePlanAnswerKey.spendConfirmValue) }
    Task {
      // A refused answer keeps the card: give the buttons back.
      if !(await onAnswer(answers)) { sending = nil }
    }
  }
}

private struct WorkApplePlanBodyHeightKey: PreferenceKey {
  static let defaultValue: CGFloat = 0
  static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = max(value, nextValue()) }
}

private struct WorkApplePlanFooterHeightKey: PreferenceKey {
  static let defaultValue: CGFloat = 0
  static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = max(value, nextValue()) }
}

/// Words that wrap like a paragraph, so a trailing control can ride the last word.
private struct WorkApplePlanFlowLayout: Layout {
  var spacing: CGFloat
  var lineSpacing: CGFloat

  private func lines(for width: CGFloat, subviews: Subviews) -> [[(index: Int, size: CGSize)]] {
    var lines: [[(index: Int, size: CGSize)]] = [[]]
    var x: CGFloat = 0
    for (index, subview) in subviews.enumerated() {
      let size = subview.sizeThatFits(.unspecified)
      if x > 0, x + size.width > width {
        lines.append([])
        x = 0
      }
      lines[lines.count - 1].append((index, size))
      x += size.width + spacing
    }
    return lines
  }

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    let width = proposal.width ?? .infinity
    let rows = lines(for: width, subviews: subviews)
    var height: CGFloat = 0
    var widest: CGFloat = 0
    for (index, row) in rows.enumerated() {
      let rowWidth = row.reduce(0) { $0 + $1.size.width } + spacing * CGFloat(max(0, row.count - 1))
      widest = max(widest, rowWidth)
      height += (row.map(\.size.height).max() ?? 0) + (index > 0 ? lineSpacing : 0)
    }
    return CGSize(width: proposal.width ?? widest, height: height)
  }

  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    var y = bounds.minY
    for row in lines(for: bounds.width, subviews: subviews) {
      let rowHeight = row.map(\.size.height).max() ?? 0
      var x = bounds.minX
      for item in row {
        subviews[item.index].place(
          at: CGPoint(x: x, y: y + rowHeight / 2),
          anchor: .leading,
          proposal: ProposedViewSize(item.size)
        )
        x += item.size.width + spacing
      }
      y += rowHeight + lineSpacing
    }
  }
}

#if DEBUG
// MARK: - Preview fixtures (`-adePreviewScreen apple-plan-<variant>`)

/// Apple plan cards from the desktop browser mock's
/// payloads (`BROWSER_MOCK_APPLE_PLAN_CARDS`), so every card is checked by eye
/// through the real parser and strip. `legacy` is an older brain's card, with
/// none of the v2 fields.
enum WorkApplePlanCardFixtures {

  private static let studio = "654f9f8e6933298be41587ea2f0d657b"
  private static let macbook = "625c203c74de93e0065074ae90a8cb2c"

  private static func opt(_ fields: [String: Any]) -> [String: Any] {
    ["costKind": "free", "costBadge": "Free", "recommended": false, "requiresSpendConsent": false, "subtitle": ""]
      .merging(fields) { _, new in new }
  }

  private static let cloudIphone = opt([
    "id": "cloud-iphone",
    "label": "\(Brand.cloudName) iPhone",
    "subtitle": "A virtual iPhone in the cloud, for when your Macs are busy or off.",
    "needs": [
      "Charges only while it runs: 5 credits a minute, so 10 minutes is about 50 credits.",
      "It stops by itself after a couple of minutes with nothing happening.",
      "Your agent stops it when it's done.",
    ],
    "eta": "1–2 min",
    "costKind": "credits",
    "costBadge": "5 credits/min",
    "requiresSpendConsent": true,
  ])

  private static let testflightNeeds = ["Needs a paid Apple Developer account. Yours is connected.", "Apple checks each build first, usually 15–30 minutes."]

  static func card(_ variant: String) -> [String: Any] {
    let base: [String: Any] = ["v": 1, "canRemember": true, "rememberScopeLabel": "Remember for this project", "defaultSpendCapMinutes": 60]
    var card: [String: Any]
    switch variant {
    case "test":
      card = ["planId": "ap_mock_test", "intent": "test", "question": "Where should I run your app’s tests?", "options": [
        opt(["id": "peer-mac:studio", "machineKey": studio, "label": "Mac Studio", "subtitle": "Runs the tests on your Mac Studio and shows the results here.", "eta": "2–4 min", "recommended": true]),
        opt(["id": "peer-mac:macbook", "machineKey": macbook, "label": "MacBook", "subtitle": "Runs the tests on your MacBook.", "eta": "2–4 min"]),
        cloudIphone.merging(["id": "cloud-mac:test", "label": "\(Brand.cloudName) Mac", "subtitle": "Runs the tests on a Mac in the cloud.", "eta": "3–5 min"]) { _, new in new },
      ]]
    case "my-iphone":
      card = ["planId": "ap_mock_phone", "intent": "my-iphone", "question": "How do you want to test the app on your phone?", "options": [
        opt(["id": "physical-iphone:arul", "label": "Plug in your iPhone", "subtitle": "Installs straight from your Mac. The quickest way to try changes.",
             "needs": ["Your Mac installs the app on your iPhone directly, like Xcode does.", "Free. With a free Apple ID the app works for 7 days, then I reinstall it."],
             "unavailable": "Not connected",
             "setup": [
               "Plug your iPhone into this Mac with a cable. After the first time, being on the same Wi‑Fi is enough.",
               "Unlock your iPhone. If it asks “Trust This Computer?”, tap Trust and enter your passcode.",
               "First time only: on your iPhone open Settings › Privacy & Security, scroll to the bottom, and turn on Developer Mode. If you don’t see it, keep the phone plugged in for a minute, then look again.",
               "Your iPhone asks to restart. After it restarts, unlock it and tap Turn On, then enter your passcode.",
               "Keep the phone unlocked, then tap Check again.",
             ]]),
        opt(["id": "appdrop", "label": "Install link", "subtitle": "Open a link, add a VPN profile, and the app installs on your phone.",
             "needs": ["First time only: turn on Developer Mode on the phone (needs a restart).", "Install AppDrop’s VPN profile when it asks. It stays on the phone and is only used to install the app.", "Sign in with any Apple ID. With a free one, the app needs refreshing every 7 days."],
             "eta": "5–10 min the first time", "recommended": true]),
        opt(["id": "expo-go", "label": "Expo Go", "subtitle": "Scan a code to open it in the Expo Go app. Changes show up instantly.",
             "needs": ["Install Expo Go from the App Store (free).", "Scan the code with your iPhone camera.", "Your computer sends the app to your phone, so it works while your computer is on. It isn’t installed as its own app."],
             "eta": "About 1 min"]),
        opt(["id": "testflight", "label": "TestFlight", "subtitle": "Install from Apple’s TestFlight app. Lasts 90 days and is easy to share.",
             "needs": testflightNeeds, "eta": "15–30 min", "costBadge": "Needs paid Apple account", "costOutside": true, "outsideReady": true]),
        opt(["id": "check-again", "label": "Check again", "subtitle": "Looks for your iPhone again."]),
      ]]
    case "share":
      card = ["planId": "ap_mock_share", "intent": "share", "question": "How do you want to share your app?", "options": [
        opt(["id": "appdrop", "label": "Install link", "subtitle": "Send a link. Each friend sets up their iPhone once.",
             "needs": ["Each friend turns on Developer Mode and installs AppDrop’s VPN profile the first time.", "With a free Apple ID, the app needs refreshing every 7 days."],
             "eta": "5–10 min per friend", "recommended": true]),
        opt(["id": "testflight", "label": "TestFlight", "subtitle": "Friends install from Apple’s TestFlight app. No setup on their phones.",
             "needs": testflightNeeds, "eta": "15–30 min", "costBadge": "Needs paid Apple account", "costOutside": true, "outsideReady": true]),
      ]]
    case "ship":
      card = ["planId": "ap_mock_ship", "intent": "ship", "question": "Send your app to TestFlight",
              "explainer": "TestFlight is Apple’s app for installing test builds before they’re on the App Store.",
              "checklist": [
                ["label": "Your Apple Developer account is connected", "ok": true],
                ["label": "Your app needs its own ID. It still has the placeholder one.", "ok": false, "fixOptionId": "fix-bundle-id", "fixLabel": "Fix it for me"],
                ["label": "Your app isn’t in App Store Connect yet.", "ok": false, "fixOptionId": "fix-asc-app", "fixLabel": "Set it up for me"],
              ],
              "options": [
                opt(["id": "release-local:studio", "machineKey": studio, "label": "On your Mac Studio", "subtitle": "Your Mac builds it and sends it to Apple. Keep it on until it’s done.",
                     "needs": ["About 15–30 minutes, then Apple checks it before it shows up."], "eta": "15–30 min", "recommended": true]),
                opt(["id": "release-cloud", "label": "In \(Brand.cloudName)", "subtitle": "Builds in the cloud. Nothing needed from your Macs.", "needs": ["Included in your plan."], "eta": "20–40 min", "costBadge": "Included"]),
              ]]
    case "legacy":
      // An older brain: no needs, eta, unavailable, setup, checklist or machine key.
      card = ["planId": "ap_mock_legacy", "intent": "preview", "question": "Where should I run the iPhone Simulator?", "options": [
        ["id": "peer-mac:studio", "label": "Mac Studio · Free", "subtitle": "Runs on your Mac Studio.", "costKind": "free", "costBadge": "Free", "recommended": true, "requiresSpendConsent": false],
        ["id": "cloud-iphone", "label": "\(Brand.cloudName) iPhone", "subtitle": "A virtual iPhone in the cloud.", "costKind": "credits", "costBadge": "5 credits/min", "recommended": false, "requiresSpendConsent": true],
      ]]
    default:
      card = ["planId": "ap_mock_preview", "intent": "preview", "question": "Where should I open your app?", "options": [
        opt(["id": "peer-mac:studio", "machineKey": studio, "label": "Mac Studio", "subtitle": "Runs on an iPhone simulator on your Mac Studio. You’ll see it here, live.",
             "needs": ["Your app opens on an iPhone simulator on your Mac Studio and streams here, so you can tap around.", "Your Mac Studio just needs to be on. Nothing to install."],
             "eta": "About 1 min", "recommended": true]),
        opt(["id": "peer-mac:macbook", "machineKey": macbook, "label": "MacBook", "subtitle": "Runs on an iPhone simulator on your MacBook.",
             "needs": ["Your app opens on an iPhone simulator on your MacBook and streams here.", "Your MacBook just needs to be on and awake."], "eta": "About 1 min"]),
        opt(["id": "expo-go", "label": "Your iPhone, with Expo Go", "subtitle": "Scan a code to open it in the Expo Go app.",
             "needs": ["Install Expo Go from the App Store (free).", "Scan the code with your iPhone camera and your app opens in Expo Go.", "Your computer sends the app to your phone, so it works while your computer is on. Changes show up on your phone right away."],
             "eta": "About 1 min"]),
        cloudIphone,
      ]]
    }
    return base.merging(card) { _, new in new }
  }

  /// The open card's `approval_request` detail, as the brain sends it.
  static func detailText(_ variant: String) -> (question: String, detail: String?) {
    let card = Self.card(variant)
    let question = card["question"] as? String ?? ""
    let options = (card["options"] as? [[String: Any]] ?? []).map { ["label": $0["label"] ?? "", "value": $0["id"] ?? "", "description": $0["subtitle"] ?? ""] }
    let detail: [String: Any] = ["request": [
      "requestId": "apple-plan-1",
      "itemId": "apple-plan-1",
      "source": "ade",
      "kind": "structured_question",
      "title": question,
      "description": question,
      "blocking": true,
      "allowsFreeform": false,
      "providerMetadata": ["applePlanChoice": card],
      "questions": [["id": WorkApplePlanAnswerKey.option, "header": "Apple target", "question": question, "allowsFreeform": false, "options": options]],
    ]]
    return (question, (try? JSONSerialization.data(withJSONObject: detail)).flatMap { String(data: $0, encoding: .utf8) })
  }
}
#endif
