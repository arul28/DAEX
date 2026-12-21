import SwiftUI
import UIKit

// The Apple plan question card (`providerMetadata.applePlanChoice`, v1), the
// one `daex apple plan <intent> --ask` posts. The desktop twin is
// `ApplePlanCard.tsx` + `applePlanCard.css`: the question, one grouped list of
// places to run, real app-style tiles, cost and time on the right, and one
// violet button that names what it does. On a phone, cost and time sit on
// one quiet line under each row's words instead of a right-hand column. User-only on every surface: the
// answer this card sends is the person's own pick. The model, parser and
// words live in `WorkApplePlanModel.swift`.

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
  /// A main button that can't be pressed yet: still readable, clearly off.
  static let offFill = planDynamic(light: planHex(0xE4DEFB), dark: planHex(0x6D4AFF, 0.3))
  static let offInk = planDynamic(light: planHex(0x4E3F9E), dark: Color.white.opacity(0.62))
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
    case .watch:
      glyph("rectangle.inset.filled.on.rectangle", top: 0xA78BFA, bottom: 0x6D3FF0, shape: shape)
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
  /// The chat's last error. An expired-options refusal swaps the choices for
  /// Dismiss and Refresh options, as desktop's `RefreshPlan` does.
  var answerError: String? = nil
  /// Closes this card, then asks the chat for fresh options. Nil when this
  /// screen cannot send.
  var onRefresh: (@MainActor (_ intent: String) async -> Bool)? = nil
  /// Where this card's pick is kept: the request and its plan.
  private let pickKey: String

  @Environment(\.ctoBotAvatar) private var scoutAvatar
  @Environment(\.ctoLiveModel) private var scoutLive
  @Environment(\.horizontalSizeClass) private var sizeClass
  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  @State private var selectedId: String?
  /// Ship with several Apple teams: the team whose rows show.
  @State private var teamId: String?
  /// The simulator model the person picked; nil keeps the brain's `current`.
  @State private var simModelId: String?
  /// Nil until the person touches the box: then the pick's own default holds.
  @State private var rememberChoice: Bool?
  @State private var refreshState: RefreshState = .ready
  @State private var setupOpen: String?
  @State private var tipOpen: String?
  /// The option being sent, or `decline`.
  @State private var sending: String?
  @State private var measuredBody: CGFloat?
  @State private var footerHeight: CGFloat = 104
  /// The choices scroll and their end is out of sight: the bottom edge fades.
  @State private var moreBelow = false

  private enum RefreshState { case ready, asking, sent, failed }

  init(
    card: WorkApplePlanCardModel,
    busy: Bool,
    maxCardHeight: CGFloat = 0,
    onAnswer: @escaping @MainActor ([String: AgentChatInputAnswerValue]) async -> Bool,
    onDecline: @escaping @MainActor () async -> Bool,
    answerError: String? = nil,
    onRefresh: (@MainActor (_ intent: String) async -> Bool)? = nil,
    requestId: String? = nil,
    macName: String? = nil
  ) {
    // The person is holding the iPhone the card talks about.
    self.card = UIDevice.current.userInterfaceIdiom == .phone ? card.onThisIphone(macName: macName) : card
    self.busy = busy
    self.maxCardHeight = maxCardHeight
    self.onAnswer = onAnswer
    self.onDecline = onDecline
    self.answerError = answerError
    self.onRefresh = onRefresh
    self.pickKey = WorkApplePlanPicks.key(requestId: requestId, planId: card.planId)
    // Minimizing the card or a refused send remounts it: the pick holds.
    let kept = WorkApplePlanPicks.kept[pickKey]
    _selectedId = State(initialValue: kept?.optionId)
    _rememberChoice = State(initialValue: kept?.remember)
    _teamId = State(initialValue: kept?.teamId)
    _simModelId = State(initialValue: kept?.simModelId)
  }

  private static let padding: CGFloat = 16
  private static let footerGap: CGFloat = 14

  // Checklist fixes are that line's button, never a build place.
  private var allRows: [WorkApplePlanOption] { card.options.filter { $0.id != "check-again" && !$0.fix } }
  private var teams: [WorkApplePlanTeam] {
    var seen = Set<String>()
    return allRows.compactMap(\.team).filter { seen.insert($0.id).inserted }
  }
  /// The team on show: the person's pick, else the recommended ready row's.
  private var team: WorkApplePlanTeam? {
    guard teams.count > 1 else { return nil }
    let start = allRows.first { $0.team != nil && $0.recommended && $0.unavailable == nil }?.team?.id
      ?? allRows.first { $0.team != nil && $0.unavailable == nil }?.team?.id
    // A kept pick (the card was minimized) keeps its team on show.
    let picked = allRows.first { $0.id == selectedId }?.team?.id
    return teams.first { $0.id == (teamId ?? picked ?? start) } ?? teams[0]
  }
  private var rows: [WorkApplePlanOption] {
    guard let team else { return allRows }
    return allRows.filter { $0.team == nil || $0.team?.id == team.id }
  }
  private var checkAgain: WorkApplePlanOption? { card.options.first { $0.id == "check-again" } }
  private var pickable: [WorkApplePlanOption] { rows.filter { $0.unavailable == nil } }
  private var selected: WorkApplePlanOption? {
    pickable.first { $0.id == selectedId } ?? pickable.first { $0.recommended } ?? pickable.first
  }
  private var remember: Bool {
    rememberChoice ?? (card.canRemember && !WorkApplePlanWords.startsUnticked(selected, intent: card.intent))
  }
  private var blocked: Bool { card.checklist.contains { !$0.ok } }
  /// The simulator line, while the picked option would make a new simulator.
  private var simLine: WorkApplePlanSimulatorModel? {
    guard let model = card.simulatorModel, let selected, model.optionIds.contains(selected.id) else { return nil }
    return model
  }
  /// The model a new simulator will be: the person's pick, else the brain's current.
  private func simChoice(_ model: WorkApplePlanSimulatorModel) -> WorkApplePlanSimulatorChoice? {
    model.choices.first { $0.id == simModelId } ?? model.current
  }
  /// No model chosen for this project yet: the main button waits for one.
  private var needsSimModel: Bool { simLine.map { simChoice($0) == nil } ?? false }
  /// Nothing can run yet (desktop's rule): the brain sent Check again and every
  /// row, on every team, needs setting up. The main button checks again.
  private var setupOnly: Bool {
    checkAgain != nil && !allRows.isEmpty && allRows.allSatisfy { $0.unavailable != nil }
  }
  private var locked: Bool { busy || sending != nil }
  private var regular: Bool { sizeClass == .regular }
  private var question: String { WorkApplePlanWords.question(card) }

  private var bodyHeight: CGFloat {
    let budget = maxCardHeight > 0 ? maxCardHeight : 520
    let cap = max(64, budget - footerHeight - Self.footerGap - Self.padding * 2)
    guard let measuredBody else { return cap }
    return max(1, min(measuredBody, cap))
  }

  var body: some View {
    if WorkApplePlanWords.isExpiredError(answerError) {
      refreshPanel
    } else {
      choices
    }
  }

  private var choices: some View {
    VStack(alignment: .leading, spacing: Self.footerGap) {
      ScrollView {
        content
          .background(GeometryReader { geo in
            Color.clear.preference(key: WorkApplePlanBodyHeightKey.self, value: geo.size.height)
          })
      }
      .frame(height: bodyHeight)
      .scrollBounceBehavior(.basedOnSize)
      .onScrollGeometryChange(for: Bool.self) { geo in
        geo.contentSize.height - (geo.contentOffset.y + geo.containerSize.height) > 4
      } action: { _, next in
        moreBelow = next
      }
      .mask {
        // A soft fade at the bottom edge says there is more to scroll to.
        VStack(spacing: 0) {
          Rectangle()
          LinearGradient(colors: [.black, .black.opacity(moreBelow ? 0 : 1)], startPoint: .top, endPoint: .bottom)
            .frame(height: 36)
        }
      }
      .animation(.easeOut(duration: 0.15), value: moreBelow)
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
    .dynamicTypeSize(...DynamicTypeSize.accessibility2)
  }

  /// The person's text size, for sizes the card sets by hand.
  private func font(_ size: CGFloat, _ weight: Font.Weight = .regular) -> Font {
    let traits = UITraitCollection(preferredContentSizeCategory: UIContentSizeCategory(dynamicTypeSize))
    return .system(size: UIFontMetrics(forTextStyle: .body).scaledValue(for: size, compatibleWith: traits), weight: weight)
  }

  /// The plan the card showed changed underneath it: close it and ask again.
  private var refreshPanel: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text("These options have expired.")
        .font(font(15, .semibold))
        .foregroundStyle(WorkApplePlanInk.ink)
        .oneLine()
      if refreshState == .failed {
        Text("Couldn’t ask for new options. Try again.")
          .font(font(13))
          .foregroundStyle(WorkApplePlanInk.warn)
          .oneLine()
      }
      HStack(spacing: 8) {
        Button {
          ADEHaptics.light()
          Task { _ = await onDecline() }
        } label: {
          Text("Dismiss")
            .font(font(15, .semibold))
            .foregroundStyle(WorkApplePlanInk.ink)
            .padding(.horizontal, 16)
            .frame(minHeight: 44)
            .overlay(Capsule().strokeBorder(WorkApplePlanInk.hair2, lineWidth: 1))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .disabled(busy || refreshState == .asking)
        if let onRefresh {
          Button {
            ADEHaptics.light()
            refreshState = .asking
            Task { refreshState = await onRefresh(card.intent) ? .sent : .failed }
          } label: {
            Text(refreshState == .sent ? "Refresh requested" : refreshState == .asking ? "Requesting…" : "Refresh options")
              .lineLimit(1)
              .font(font(15, .semibold))
              .foregroundStyle(Color.white)
              .padding(.horizontal, 18)
              .frame(maxWidth: .infinity, minHeight: 44)
              .background(WorkApplePlanInk.violetInk, in: Capsule())
              .contentShape(Capsule())
          }
          .buttonStyle(.plain)
          .disabled(busy || refreshState == .asking || refreshState == .sent)
        } else {
          Text("Ask me to check again.")
            .font(font(13))
            .foregroundStyle(WorkApplePlanInk.ink2)
            .oneLine()
        }
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(Self.padding)
    .background(cardBackground)
    .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous).strokeBorder(WorkApplePlanInk.hair2, lineWidth: 1))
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
        if let team { teamLine(team) }
        if !card.checklist.isEmpty { sectionTitle("Where should I build it?") }
        optionList
        if let simLine {
          simulatorLine(simLine)
            .padding(.leading, 4)
        }
        // A card whose rows are all ready still offers the rescan it was sent with.
        if checkAgain != nil, !rows.contains(where: { $0.unavailable != nil }) {
          checkAgainTextButton
            .padding(.leading, 4)
        }
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  // MARK: Head

  private var head: some View {
    VStack(alignment: .leading, spacing: 6) {
      if scoutAvatar != nil, let name = scoutLive?.name, !name.isEmpty {
        Text("\(name) is asking")
          .font(font(12.5))
          .foregroundStyle(WorkApplePlanInk.ink3)
          .oneLine()
      }
      // One line at the heading's size; a long question has shorter words for a
      // narrow phone, and the heading never shrinks below the captions.
      ViewThatFits(in: .horizontal) {
        heading(question).fixedSize()
        if let short = narrowQuestion { heading(short).fixedSize() }
        heading(narrowQuestion ?? question).lineLimit(1).minimumScaleFactor(0.8)
      }
      .accessibilityElement(children: .ignore)
      .accessibilityLabel(question)
      .accessibilityAddTraits(.isHeader)
      // The ship card keeps one line on what TestFlight is; the others are just the question.
      if card.intent == "ship", let explainer = card.explainer {
        Text(explainer)
          .font(font(13.5))
          .foregroundStyle(WorkApplePlanInk.ink2)
          .oneLine()
      }
    }
  }

  /// "Apple team: Acme · Change": one team's rows at a time, as on desktop.
  private func teamLine(_ team: WorkApplePlanTeam) -> some View {
    HStack(spacing: 6) {
      (Text("Apple team: ").foregroundStyle(WorkApplePlanInk.ink2) + Text(team.label).foregroundStyle(WorkApplePlanInk.ink).bold())
        .font(font(13))
        .oneLine()
      Text("·").font(font(13)).foregroundStyle(WorkApplePlanInk.ink3).accessibilityHidden(true)
      ADEMenu {
        ForEach(teams, id: \.id) { option in
          Button {
            chooseTeam(option.id)
          } label: {
            if option.id == team.id { Label(option.label, systemImage: "checkmark") } else { Text(option.label) }
          }
        }
      } label: {
        Text("Change")
          .font(font(13, .semibold))
          .underline(true, color: WorkApplePlanInk.live)
          .foregroundStyle(WorkApplePlanInk.live)
          .fixedSize()
      }
      .disabled(locked)
      .accessibilityLabel("Change Apple team")
    }
  }

  /// "Simulator: iPhone 18 Pro · Change", the team line's twin: the model a new
  /// simulator will be. "Simulator: Choose a model" until the project has one.
  private func simulatorLine(_ model: WorkApplePlanSimulatorModel) -> some View {
    let chosen = simChoice(model)
    return HStack(spacing: 6) {
      Group {
        if let chosen {
          Text("Simulator: ").foregroundStyle(WorkApplePlanInk.ink2) + Text(chosen.label).foregroundStyle(WorkApplePlanInk.ink).bold()
        } else {
          Text("Simulator:").foregroundStyle(WorkApplePlanInk.ink2)
        }
      }
      .font(font(13))
      .oneLine()
      .accessibilityLabel(chosen.map { "Simulator, \($0.label)" } ?? "Simulator, not chosen yet")
      if chosen != nil {
        Text("·").font(font(13)).foregroundStyle(WorkApplePlanInk.ink3).accessibilityHidden(true)
      }
      ADEMenu {
        ForEach(model.choices, id: \.id) { choice in
          Button {
            chooseSimModel(choice.id)
          } label: {
            if choice.id == chosen?.id { Label(choice.label, systemImage: "checkmark") } else { Text(choice.label) }
          }
        }
      } label: {
        Text(chosen == nil ? "Choose a model" : "Change")
          .font(font(13, .semibold))
          .underline(true, color: WorkApplePlanInk.live)
          .foregroundStyle(WorkApplePlanInk.live)
          .fixedSize()
      }
      .disabled(locked)
      .accessibilityLabel(chosen == nil ? "Choose a simulator model" : "Change simulator model")
    }
  }

  private func chooseSimModel(_ id: String) {
    ADEHaptics.light()
    simModelId = id
    keep()
  }

  /// The same place on the new team stays picked when it can; else that team's first.
  private func chooseTeam(_ id: String) {
    ADEHaptics.light()
    let place = { (option: WorkApplePlanOption?) in
      option?.id.replacingOccurrences(of: #":team:.*$"#, with: "", options: .regularExpression) ?? ""
    }
    let next = allRows.filter { $0.team?.id == id && $0.unavailable == nil }
    let stay = next.first { place($0) == place(selected) } ?? next.first { $0.recommended } ?? next.first
    teamId = id
    setupOpen = nil
    selectedId = stay?.id
    rememberChoice = nil
    keep()
  }

  /// The brain's narrow question, else the phone's own shorter words.
  private var narrowQuestion: String? {
    card.questionNarrow.map { WorkApplePlanWords.friendly($0) }.flatMap { $0.isEmpty ? nil : $0 }
      ?? WorkApplePlanWords.shortQuestion(question)
  }

  private func heading(_ text: String) -> some View {
    Text(text)
      .font(font(17, .semibold))
      .tracking(-0.25)
      .foregroundStyle(WorkApplePlanInk.ink)
  }

  private func sectionTitle(_ text: String) -> some View {
    Text(text)
      .font(font(13, .semibold))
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
                  .font(font(13))
                  .foregroundStyle(WorkApplePlanInk.warn)
                  .frame(width: 20, height: 20)
              }
            }
            .accessibilityHidden(true)
            Text(check.label)
              .font(font(13.5))
              .foregroundStyle(WorkApplePlanInk.ink)
              .oneLine()
              .frame(maxWidth: .infinity, alignment: .leading)
            if !check.ok, let fix = check.fixOptionId {
              pillButton(check.fixLabel ?? "Fix it for me") { answer(fix, remember: false, spend: false) }
            }
          }
          .padding(.horizontal, 12)
          .padding(.vertical, 8)
          .frame(minHeight: 40)
          // `.contain` keeps "Fix it for me" reachable as its own button.
          .accessibilityElement(children: .contain)
          .accessibilityLabel("\(check.label), \(check.ok ? "done" : "not done yet")")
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
        VStack(alignment: .leading, spacing: 4) {
          VStack(alignment: .leading, spacing: 3) {
            titleLine(title, recommended: option.recommended && !off)
              // VoiceOver reads the row once here and picks it from here; the
              // "?" and the cost line's buttons stay their own elements.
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
          // A phone: cost and time under the words, not beside them.
          if !regular { metaLine(option) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        if regular {
          costColumn(option)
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
    let titleText = Text(title).font(font(14.5, .semibold)).foregroundStyle(WorkApplePlanInk.ink)
    if recommended {
      let pill = Text("Recommended")
        .font(font(11.5, .semibold))
        .foregroundStyle(WorkApplePlanInk.lilac)
        .padding(.horizontal, 8)
        .padding(.vertical, 1.5)
        .background(WorkApplePlanInk.violetWash, in: Capsule())
        .fixedSize()
      // No text wraps: a title too long for the pill beside it puts the pill under it.
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 6) { titleText.fixedSize(); pill }
        VStack(alignment: .leading, spacing: 3) { titleText.oneLine(); pill }
      }
    } else {
      titleText.oneLine()
    }
  }

  @ViewBuilder
  private func subtitleLine(_ line: String, option: WorkApplePlanOption, title: String) -> some View {
    let text = Text(line).font(font(13)).foregroundStyle(WorkApplePlanInk.ink2)
    // Full size whenever it fits; shrinking is only the safety net.
    ViewThatFits(in: .horizontal) {
      HStack(spacing: 6) {
        text.fixedSize().accessibilityHidden(true)
        if !option.needs.isEmpty { infoTip(option, title: title) }
      }
      HStack(spacing: 6) {
        text.oneLine().accessibilityHidden(true)
        if !option.needs.isEmpty { infoTip(option, title: title) }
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
        ForEach(Array(WorkApplePlanWords.lines(option.needs).enumerated()), id: \.offset) { _, step in
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text("•").foregroundStyle(WorkApplePlanInk.ink3)
            Text(step)
              .foregroundStyle(WorkApplePlanInk.ink2)
              .oneLine()
          }
          .font(font(13.5))
        }
      }
      .padding(16)
      .frame(width: 320, alignment: .leading)
      .presentationCompactAdaptation(.popover)
      .presentationBackground(WorkApplePlanInk.popover)
    }
  }

  @ViewBuilder
  private func costColumn(_ option: WorkApplePlanOption) -> some View {
    VStack(alignment: .trailing, spacing: 3) {
      if let reason = option.unavailable {
        Text(reason)
          .font(font(13, .medium))
          .foregroundStyle(WorkApplePlanInk.warn)
          .fixedSize()
        HStack(spacing: 12) {
          setUpLink(option)
          checkAgainTextButton
        }
      } else if option.costOutside {
        if option.outsideReady == true {
          // One run of text, so the check stays with its words when they wrap.
          (Text(Image(systemName: "checkmark")).font(font(11, .bold)) + Text(" Apple account connected"))
          .font(font(13, .semibold))
          .foregroundStyle(WorkApplePlanInk.live)
          .fixedSize()
        } else {
          Text(WorkApplePlanWords.costText(option))
            .font(font(13))
            .foregroundStyle(WorkApplePlanInk.ink2)
            .fixedSize()
        }
      } else {
        Text(WorkApplePlanWords.costText(option))
          .font(font(13.5, .semibold))
          .foregroundStyle(WorkApplePlanWords.isPaid(option) ? WorkApplePlanInk.lilac : WorkApplePlanInk.live)
          .lineLimit(1)
          .minimumScaleFactor(0.85)
      }
      if let eta = option.eta, option.unavailable == nil {
        Text(eta)
          .font(font(12.5))
          .foregroundStyle(WorkApplePlanInk.ink3)
          .fixedSize()
      }
    }
    .fixedSize()
  }

  /// A phone's cost and time: one quiet line under the row's words
  /// ("Free · About 1 min"), or why it isn't ready with Set it up.
  @ViewBuilder
  private func metaLine(_ option: WorkApplePlanOption) -> some View {
    if let reason = option.unavailable {
      let why = Text(reason).font(font(13, .medium)).foregroundStyle(WorkApplePlanInk.warn)
      // Each on one line: the controls move under the reason when there's no room beside it.
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 14) { why.fixedSize(); setUpLink(option).fixedSize(); checkAgainTextButton.fixedSize() }
        VStack(alignment: .leading, spacing: 4) {
          why.oneLine()
          HStack(spacing: 14) { setUpLink(option).fixedSize(); checkAgainTextButton.fixedSize() }
        }
      }
    } else {
      let cost: Text = {
        if option.costOutside, option.outsideReady == true {
          return (Text(Image(systemName: "checkmark")).font(font(10.5, .bold)) + Text(" Apple account connected"))
            .font(font(13, .semibold))
            .foregroundStyle(WorkApplePlanInk.live)
        }
        if option.costOutside {
          return Text(WorkApplePlanWords.costText(option)).font(font(13)).foregroundStyle(WorkApplePlanInk.ink2)
        }
        return Text(WorkApplePlanWords.costText(option))
          .font(font(13, .semibold))
          .foregroundStyle(WorkApplePlanWords.isPaid(option) ? WorkApplePlanInk.lilac : WorkApplePlanInk.live)
      }()
      let eta = option.eta.map { Text("  ·  \($0)").font(font(13)).foregroundStyle(WorkApplePlanInk.ink3) } ?? Text("")
      // The time drops before anything wraps.
      ViewThatFits(in: .horizontal) {
        (cost + eta).fixedSize()
        cost.oneLine()
      }
    }
  }

  @ViewBuilder
  private func setUpLink(_ option: WorkApplePlanOption) -> some View {
    if !option.setup.isEmpty || !option.needs.isEmpty {
      Button {
        ADEHaptics.light()
        setupOpen = setupOpen == option.id ? nil : option.id
      } label: {
        Text("Set it up")
          .font(font(13, .semibold))
          .underline(true, color: WorkApplePlanInk.live)
          .foregroundStyle(WorkApplePlanInk.live)
          .padding(.vertical, 2)
      }
      .buttonStyle(.plain)
      .accessibilityValue(setupOpen == option.id ? "Open" : "Closed")
    }
  }

  @ViewBuilder
  private var checkAgainTextButton: some View {
    if let checkAgain, !setupOnly {
      Button {
        answer(checkAgain.id, remember: false, spend: false)
      } label: {
        HStack(spacing: 4) {
          if sending == checkAgain.id {
            ProgressView().controlSize(.mini)
          } else {
            Image(systemName: "arrow.clockwise").font(font(11, .bold))
          }
          Text("Check again")
        }
        .font(font(13, .semibold))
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
        ForEach(Array(WorkApplePlanWords.lines(steps).enumerated()), id: \.offset) { index, step in
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text("\(index + 1).")
              .font(font(13, .semibold))
              .foregroundStyle(WorkApplePlanInk.ink3)
              .frame(minWidth: 16, alignment: .trailing)
            Text(step)
              .font(font(13))
              .foregroundStyle(WorkApplePlanInk.ink)
              .oneLine()
              .frame(maxWidth: .infinity, alignment: .leading)
          }
        }
      }
      if let checkAgain, !setupOnly {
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
          Image(systemName: symbol).font(font(11, .bold))
        }
        Text(title).lineLimit(1)
      }
      .font(font(12.5, .semibold))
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
    if card.canRemember && !setupOnly {
      Button {
        ADEHaptics.light()
        rememberChoice = !remember
        keep()
      } label: {
        HStack(spacing: 8) {
          Image(systemName: remember ? "checkmark.square.fill" : "square")
            .font(font(18))
            .foregroundStyle(remember ? WorkApplePlanInk.violet : WorkApplePlanInk.ink3)
          Text("Use this next time")
            .font(font(13.5))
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
          .font(font(15, .semibold))
          .foregroundStyle(WorkApplePlanInk.ink)
          .padding(.horizontal, 16)
          .frame(minHeight: 44)
          .overlay(Capsule().strokeBorder(WorkApplePlanInk.hair2, lineWidth: 1))
          .contentShape(Capsule())
          .fixedSize()
      }
      .buttonStyle(.plain)
      .disabled(locked)

      let enabled = !locked && (setupOnly || (selected != nil && !blocked && !needsSimModel))
      Button {
        guard enabled else { return }
        ADEHaptics.light()
        if setupOnly, let checkAgain {
          answer(checkAgain.id, remember: false, spend: false)
        } else if let selected {
          answer(selected.id, remember: card.canRemember && remember, spend: WorkApplePlanWords.isPaid(selected))
        }
      } label: {
        HStack(spacing: 6) {
          if let id = setupOnly ? checkAgain?.id : selected?.id, sending == id {
            ProgressView().controlSize(.small).tint(Color.white)
          } else if setupOnly {
            Image(systemName: "arrow.clockwise").font(font(13, .bold))
          }
          if setupOnly { Text("Check again").lineLimit(1) } else { primaryLabel }
        }
        .font(font(15, .semibold))
        .foregroundStyle(enabled ? Color.white : WorkApplePlanInk.offInk)
        .padding(.horizontal, 18)
        .frame(maxWidth: fill ? .infinity : nil, minHeight: 44)
        .background(enabled ? WorkApplePlanInk.violetInk : WorkApplePlanInk.offFill, in: Capsule())
        .overlay(Capsule().strokeBorder(Color.white.opacity(enabled ? 0.14 : 0), lineWidth: 0.5))
        .shadow(color: enabled ? planHex(0x6D4AFF, 0.45) : .clear, radius: 10, y: 6)
        .contentShape(Capsule())
      }
      .buttonStyle(.plain)
      .disabled(!enabled)
      .accessibilityHint(setupOnly ? "" : blocked ? "Finish the steps above first" : needsSimModel ? "Choose a simulator model first" : "")
    }
  }

  private func select(_ option: WorkApplePlanOption) {
    guard option.unavailable == nil, !locked, option.id != selected?.id else { return }
    ADEHaptics.light()
    selectedId = option.id
    rememberChoice = nil
    keep()
  }

  private func keep() {
    WorkApplePlanPicks.kept[pickKey] = .init(optionId: selectedId, remember: rememberChoice, teamId: teamId, simModelId: simModelId)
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
              .font(font(12, .semibold))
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
    // A new simulator's model rides only with the options that make one.
    if let model = card.simulatorModel, model.optionIds.contains(optionId), let choice = simChoice(model) {
      answers[WorkApplePlanAnswerKey.simModel] = .string(choice.id)
    }
    Task {
      // A refused answer keeps the card: give the buttons back.
      if await onAnswer(answers) {
        WorkApplePlanPicks.kept[pickKey] = nil
      } else {
        sending = nil
      }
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

extension View {
  /// The plan cards never wrap a line: text shrinks a little, then ends in "…".
  func oneLine() -> some View {
    lineLimit(1).minimumScaleFactor(0.8).truncationMode(.tail)
  }
}
