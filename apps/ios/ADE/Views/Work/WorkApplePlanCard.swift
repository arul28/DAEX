import SwiftUI
import UIKit

// The Apple plan question card (`providerMetadata.applePlanChoice`, v1), the
// one `daex apple plan <intent> --ask` posts. The desktop twin is
// `ApplePlanCard.tsx` + `applePlanCard.css`: the question, one grouped list of
// places to run, real app-style tiles, and one main button that names what it
// does. On a phone a row is its name and one quiet line; the question stays
// above the scrolling list, and a paid place's price sits right above the main
// button, never inside it. User-only on every surface: the answer this card
// sends is the person's own pick. The model, parser and words live in
// `WorkApplePlanModel.swift`.

// MARK: - Palette (desktop `--ap-*`): the app's own colours

private func planDynamic(light: Color, dark: Color) -> Color {
  Color(UIColor { $0.userInterfaceStyle == .dark ? UIColor(dark) : UIColor(light) })
}

private func planHex(_ hex: UInt32, _ alpha: Double = 1) -> Color { settingsProviderHexColor(hex, alpha) }

enum WorkApplePlanInk {
  static let ink = ADEColor.textPrimary
  static let ink2 = ADEColor.textSecondary
  static let ink3 = ADEColor.textMuted
  static let hair = planDynamic(light: planHex(0x14111F, 0.08), dark: Color.white.opacity(0.08))
  static let hair2 = planDynamic(light: planHex(0x14111F, 0.13), dark: Color.white.opacity(0.14))
  static let surface = ADEColor.cardBackground
  static let group = WorkPromptCard.field
  static let accent = ADEColor.accent
  static let accentInk = ADEColor.accentText
  static let pick = ADEColor.accent.opacity(0.14)
  static let accentWash = ADEColor.accent.opacity(0.16)
  static let live = ADEColor.successText
  static let warn = ADEColor.warningText
  static let checkGreen = planHex(0x19B46A)
  static let popover = planDynamic(light: .white, dark: planHex(0x221E2C))
  /// A main button that can't be pressed yet: still readable, clearly off.
  static let offFill = ADEColor.accent.opacity(0.28)
  static let offInk = ADEColor.textSecondary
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
      SettingsMachineIdentityTile(colorKey: key, symbol: WorkApplePlanWords.computerSymbol(name, platform: option.platform), size: size)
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
  let provider: String?
  let busy: Bool
  /// Ceiling for the whole card; the list scrolls inside it. 0 until measured.
  var maxCardHeight: CGFloat = 0
  /// Sends the answers (`chat.respondToInput`). Returns whether it was taken.
  let onAnswer: @MainActor ([String: AgentChatInputAnswerValue]) async -> Bool
  let onDecline: @MainActor () async -> Bool
  /// Closes a card that asks where work runs without an answer, which is not a
  /// No. Nil when this screen cannot send that.
  var onClose: (@MainActor () async -> Bool)? = nil
  /// The chat's last error. An expired-options refusal swaps the choices for
  /// Dismiss and Refresh options, as desktop's `RefreshPlan` does.
  var answerError: String? = nil
  /// Closes this card, then asks the chat for fresh options. Nil when this
  /// screen cannot send.
  var onRefresh: (@MainActor (WorkApplePlanCardModel) async -> Bool)? = nil
  /// Where this card's pick is kept: the request and its plan.
  private let pickKey: String

  @Environment(\.ctoBotAvatar) private var scoutAvatar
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
  /// How far the pick reaches, on a card that asks where work runs; nil keeps the brain's default.
  @State private var scopeChoice: WorkDevicePickScope?
  /// Explicit opt-in checkbox when the selected local peer currently has auto-checks OFF.
  @State private var alwaysAllowMachine = false
  @State private var refreshState: RefreshState = .ready
  @State private var setupOpen: String?
  @State private var tipOpen: String?
  /// The option being sent, or `decline`.
  @State private var sending: String?
  @State private var measuredBody: CGFloat?
  @State private var questionHeight: CGFloat = 22
  @State private var footerHeight: CGFloat = 104
  /// Edges with choices scrolled out of sight: they fade.
  @State private var hiddenEdges: Edge.Set = []

  private enum RefreshState { case ready, asking, sent, failed }

  init(
    card: WorkApplePlanCardModel,
    provider: String?,
    busy: Bool,
    maxCardHeight: CGFloat = 0,
    onAnswer: @escaping @MainActor ([String: AgentChatInputAnswerValue]) async -> Bool,
    onDecline: @escaping @MainActor () async -> Bool,
    onClose: (@MainActor () async -> Bool)? = nil,
    answerError: String? = nil,
    onRefresh: (@MainActor (WorkApplePlanCardModel) async -> Bool)? = nil,
    requestId: String? = nil,
    macName: String? = nil
  ) {
    // The person is holding the iPhone the card talks about.
    self.card = UIDevice.current.userInterfaceIdiom == .phone ? card.onThisIphone(macName: macName) : card
    self.provider = provider
    self.busy = busy
    self.maxCardHeight = maxCardHeight
    self.onAnswer = onAnswer
    self.onDecline = onDecline
    self.onClose = onClose
    self.answerError = answerError
    self.onRefresh = onRefresh
    self.pickKey = WorkApplePlanPicks.key(requestId: requestId, planId: card.planId)
    // Minimizing the card or a refused send remounts it: the pick holds.
    let kept = WorkApplePlanPicks.kept[pickKey]
    _selectedId = State(initialValue: kept?.optionId)
    _rememberChoice = State(initialValue: kept?.remember)
    _teamId = State(initialValue: kept?.teamId)
    _simModelId = State(initialValue: kept?.simModelId)
    _scopeChoice = State(initialValue: kept?.scope)
  }

  private static let padding = WorkPromptCard.padding
  private static let gap: CGFloat = 12
  private static let headGap: CGFloat = 6
  /// The least of the list worth scrolling on its own: a row and a half.
  private static let listMin: CGFloat = 88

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
    // Where work runs: what can't be picked yet comes after what can.
    if card.asksWhere != nil { return allRows.filter { $0.unavailable == nil } + allRows.filter { $0.unavailable != nil } }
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
  private var mainInk: (fill: Color, label: Color) { WorkPromptCard.mainInk(colorScheme) }
  private var askerLine: String {
    if let info = card.asksWhere, info.helper {
      return info.askerName.map { "\($0), a helper" } ?? "A helper asks"
    }
    return workCardAskerLine(scoutAvatar, provider: provider)
  }
  /// A helper is not the scout this chat belongs to: no face for it.
  private var asker: CtoBotAvatarContext? { card.asksWhere?.helper == true ? nil : scoutAvatar }
  /// The row that says who asks, when the picture isn't there to say it.
  private var askerHeight: CGFloat {
    max(card.asksWhere == nil ? 22 : 30, UIFontMetrics(forTextStyle: .footnote).scaledValue(for: 18, compatibleWith: textTraits))
  }
  private var close: (() -> Void)? {
    guard card.asksWhere != nil, let onClose else { return nil }
    return {
      ADEHaptics.light()
      guard !locked else { return }
      sending = "close"
      Task { if !(await onClose()) { sending = nil } }
    }
  }
  private func headerHeight(scene: Bool) -> CGFloat {
    (scene ? WorkPromptCard.sceneHeight : askerHeight) + Self.headGap + questionHeight
  }
  /// What stays put around the scrolling list.
  private func pinnedHeight(scene: Bool) -> CGFloat {
    headerHeight(scene: scene) + footerHeight + Self.gap * 2 + Self.padding * 2
  }
  /// The picture never costs a choice its place: it shows only when the whole
  /// card fits with it. The list's own height is the same either way.
  private var showsScene: Bool {
    guard maxCardHeight > 0, let measuredBody, !dynamicTypeSize.isAccessibilitySize else { return false }
    // Room for the price line too, so picking a paid place never drops the picture.
    let priceRoom: CGFloat = spendWords == nil && rows.contains { $0.unavailable == nil && WorkApplePlanWords.isPaid($0) } ? 44 : 0
    return measuredBody + pinnedHeight(scene: true) + priceRoom <= maxCardHeight
  }
  /// Large text, or a keyboard up: with no room for a list between the question
  /// and the buttons, the whole card scrolls and nothing is cut off.
  private var scrollsAll: Bool {
    maxCardHeight > 0 && pinnedHeight(scene: false) + Self.listMin > maxCardHeight
  }

  private var bodyHeight: CGFloat {
    let budget = maxCardHeight > 0 ? maxCardHeight : 520
    let around = headerHeight(scene: false) + footerHeight + Self.gap * 2
    let cap = max(64, budget - (scrollsAll ? Self.padding * 2 : pinnedHeight(scene: showsScene)))
    guard let measuredBody else { return cap }
    return max(1, min(measuredBody + (scrollsAll ? around : 0), cap))
  }

  var body: some View {
    if WorkApplePlanWords.isExpiredError(answerError) {
      refreshPanel
    } else {
      choices
    }
  }

  private var choices: some View {
    VStack(alignment: .leading, spacing: Self.gap) {
      if !scrollsAll { header }
      ScrollViewReader { proxy in
        ScrollView {
          VStack(alignment: .leading, spacing: Self.gap) {
            if scrollsAll { header }
            content
              .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { measuredBody = $0 }
            if scrollsAll { footer }
          }
        }
        .frame(height: bodyHeight)
        .scrollBounceBehavior(.basedOnSize)
        .scrollIndicatorsFlash(onAppear: true)
        .onScrollGeometryChange(for: Edge.Set.self) { geo in
          var hidden: Edge.Set = []
          if geo.contentOffset.y > 4 { hidden.insert(.top) }
          if geo.contentSize.height - (geo.contentOffset.y + geo.containerSize.height) > 4 { hidden.insert(.bottom) }
          return hidden
        } action: { _, next in
          hiddenEdges = next
        }
        .mask {
          // A soft fade at an edge says there is more to scroll to.
          VStack(spacing: 0) {
            LinearGradient(colors: [.black.opacity(hiddenEdges.contains(.top) ? 0 : 1), .black], startPoint: .top, endPoint: .bottom)
              .frame(height: 16)
            Rectangle()
            LinearGradient(colors: [.black, .black.opacity(hiddenEdges.contains(.bottom) ? 0 : 1)], startPoint: .top, endPoint: .bottom)
              .frame(height: 28)
          }
        }
        .animation(.easeOut(duration: 0.15), value: hiddenEdges)
        // The pick stays in sight when its price line takes room from the list.
        .onChange(of: bodyHeight) { showPick(proxy) }
        .onChange(of: selectedId) { showPick(proxy) }
      }
      if !scrollsAll { footer }
    }
    .workPromptCard(padding: Self.padding)
    .accessibilityElement(children: .contain)
    .accessibilityLabel(question)
    .dynamicTypeSize(...DynamicTypeSize.accessibility2)
  }

  /// Only for the person's own pick: a fresh card opens at its top.
  private func showPick(_ proxy: ScrollViewProxy) {
    guard !scrollsAll, let selectedId else { return }
    proxy.scrollTo(selectedId)
  }

  /// Who asks, and the question. It never scrolls away from its answers.
  private var header: some View {
    VStack(alignment: .leading, spacing: Self.headGap) {
      if showsScene {
        WorkPromptScene(asker: askerLine, provider: provider, closeLabel: "Close without answering", busy: locked, onClose: close) {
          if card.asksWhere?.kind == .mac {
            WorkMacArt()
          } else {
            WorkIphoneArt(testFlight: card.intent == "ship", android: card.asksWhere?.kind == .android)
          }
        }
        .environment(\.ctoBotAvatar, asker)
      } else {
        HStack(spacing: 8) {
          WorkPromptAsker(line: askerLine, provider: provider).environment(\.ctoBotAvatar, asker)
          Spacer(minLength: 0)
          if let close { closeButton(close) }
        }
        .frame(height: askerHeight)
      }
      questionLine
        .frame(maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { questionHeight = $0 }
    }
  }

  /// The picture's X, where there is no picture.
  private func closeButton(_ action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Image(systemName: "xmark")
        .font(.system(size: 12, weight: .bold))
        .foregroundStyle(WorkApplePlanInk.ink2)
        .frame(width: 28, height: 28)
        .background(WorkApplePlanInk.hair2, in: Circle())
        .padding(8)
        .contentShape(Rectangle())
        .padding(-8)
    }
    .buttonStyle(.plain)
    .disabled(locked)
    .accessibilityLabel("Close without answering")
  }

  /// The person's text size, for sizes the card sets by hand, up to the card's own limit.
  private var textTraits: UITraitCollection {
    UITraitCollection(preferredContentSizeCategory: UIContentSizeCategory(min(dynamicTypeSize, .accessibility2)))
  }
  private func font(_ size: CGFloat, _ weight: Font.Weight = .regular) -> Font {
    .system(size: UIFontMetrics(forTextStyle: .body).scaledValue(for: size, compatibleWith: textTraits), weight: weight)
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
            Task { refreshState = await onRefresh(card) ? .sent : .failed }
          } label: {
            Text(refreshState == .sent ? "Refresh requested" : refreshState == .asking ? "Requesting…" : "Refresh options")
              .lineLimit(1)
              .font(font(15, .semibold))
              .foregroundStyle(mainInk.label)
              .padding(.horizontal, 18)
              .frame(maxWidth: .infinity, minHeight: 44)
              .background(mainInk.fill, in: Capsule())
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
    .workPromptCard(padding: Self.padding)
  }

  private var content: some View {
    VStack(alignment: .leading, spacing: 14) {
      if hasNotes { notes }
      if !card.checklist.isEmpty { checklist }
      VStack(alignment: .leading, spacing: 8) {
        if let team { teamLine(team) }
        if !card.checklist.isEmpty { sectionTitle("Where should I build it?") }
        optionList
        if let simLine {
          simulatorLine(simLine)
            .padding(.leading, 4)
        }
        if let info = card.asksWhere, info.kind != .mac,
           let selected, selected.canAlwaysAllowChecks, !setupOnly {
          Button {
            ADEHaptics.light()
            alwaysAllowMachine.toggle()
          } label: {
            HStack(spacing: 8) {
              Image(systemName: alwaysAllowMachine ? "checkmark.square.fill" : "square")
                .font(font(18))
                .foregroundStyle(alwaysAllowMachine ? WorkApplePlanInk.accent : WorkApplePlanInk.ink3)
              Text("Always allow checks on \(WorkApplePlanWords.cleanTitle(selected.label)) when it has room")
                .font(font(13.5))
                .foregroundStyle(WorkApplePlanInk.ink2)
                .multilineTextAlignment(.leading)
            }
            .frame(minHeight: 32, alignment: .leading)
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .disabled(locked)
          .accessibilityAddTraits(alwaysAllowMachine ? .isSelected : [])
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

  /// One line at the heading's size where it fits; a long question has shorter
  /// words for a narrow phone, then takes a second line.
  private var questionLine: some View {
    ViewThatFits(in: .horizontal) {
      heading(question).fixedSize()
      if let short = narrowQuestion { heading(short).fixedSize() }
      heading(narrowQuestion ?? question).fixedSize(horizontal: false, vertical: true)
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(question)
    .accessibilityAddTraits(.isHeader)
  }

  /// The ship card keeps one line on what TestFlight is; the others are just the question.
  private var shipExplainer: String? { card.intent == "ship" ? card.explainer : nil }
  private var hasNotes: Bool {
    shipExplainer != nil || card.asksWhere?.reason != nil || card.asksWhere?.notice != nil
  }

  private var notes: some View {
    VStack(alignment: .leading, spacing: 6) {
      if let info = card.asksWhere { whereLines(info) }
      if let shipExplainer {
        Text(shipExplainer)
          .font(font(13.5))
          .foregroundStyle(WorkApplePlanInk.ink2)
          .oneLine()
      }
    }
  }

  /// Why it asks again, and what the agent wants it for.
  @ViewBuilder
  private func whereLines(_ info: WorkDevicePickCardInfo) -> some View {
    if let notice = info.notice {
      Label(notice, systemImage: "exclamationmark.triangle.fill")
        .font(font(13.5, .medium))
        .foregroundStyle(WorkApplePlanInk.warn)
        .fixedSize(horizontal: false, vertical: true)
    }
    if let reason = info.reason {
      (Text("What for: ").fontWeight(.semibold).foregroundStyle(WorkApplePlanInk.ink) + Text(reason).foregroundStyle(WorkApplePlanInk.ink2))
        .font(font(13.5))
        .lineLimit(3)
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  /// "Apple team: Acme · Change": one team's rows at a time, as on desktop.
  private func teamLine(_ team: WorkApplePlanTeam) -> some View {
    WorkApplePlanPickLine(
      title: "Apple team",
      chosen: team,
      choices: teams,
      subject: "Apple team",
      font: font(13),
      linkFont: font(13, .semibold),
      disabled: locked,
      onPick: chooseTeam
    )
  }

  /// "Simulator: iPhone 18 Pro · Change", the team line's twin: the model a new
  /// simulator will be. "Simulator: Choose a model" until the project has one.
  private func simulatorLine(_ model: WorkApplePlanSimulatorModel) -> some View {
    let chosen = simChoice(model)
    return WorkApplePlanPickLine(
      title: "Simulator",
      chosen: chosen,
      choices: model.choices,
      placeholder: "Choose a model",
      subject: "simulator model",
      spoken: chosen.map { "Simulator, \($0.label)" } ?? "Simulator, not chosen yet",
      font: font(13),
      linkFont: font(13, .semibold),
      disabled: locked,
      onPick: chooseSimModel
    )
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
    card.questionNarrow.map { card.appName == nil ? WorkApplePlanWords.friendly($0) : $0 }.flatMap { $0.isEmpty ? nil : $0 }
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
    // On a phone, a card that asks where work runs keeps each place to its name
    // and its status; the picked one also says what it is.
    let shownLine = !regular && card.asksWhere != nil && !active ? "" : line
    return VStack(alignment: .leading, spacing: 0) {
      HStack(alignment: .center, spacing: 12) {
        // Large text needs the width more than the picture does.
        if !dynamicTypeSize.isAccessibilitySize {
          WorkApplePlanTile(option: option, size: regular ? 38 : 34)
            .opacity(off ? 0.6 : 1)
        }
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
            if !shownLine.isEmpty {
              subtitleLine(shownLine, option: option, title: title)
            }
          }
          .opacity(off ? 0.6 : 1)
          // A phone: cost and time under the words, not beside them.
          if !regular { metaLine(option) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        if regular {
          costColumn(option)
          WorkApplePlanRadio(active: active)
            .opacity(off ? 0 : 1)
        } else {
          if !option.needs.isEmpty { infoTip(option, title: title) }
          if !off { WorkApplePlanRadio(active: active) }
        }
      }
      .padding(.horizontal, 14)
      .padding(.vertical, regular ? 12 : 10)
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
    let wrapped = titleText.fixedSize(horizontal: false, vertical: true)
    if recommended {
      let pill = Text("Recommended")
        .font(font(11.5, .semibold))
        .foregroundStyle(WorkApplePlanInk.accentInk)
        .padding(.horizontal, 8)
        .padding(.vertical, 1.5)
        .background(WorkApplePlanInk.accentWash, in: Capsule())
        .fixedSize()
      // A title too long for the pill beside it puts the pill under it.
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 6) { titleText.fixedSize(); pill }
        VStack(alignment: .leading, spacing: 3) { wrapped; pill }
      }
    } else {
      wrapped
    }
  }

  @ViewBuilder
  private func subtitleLine(_ line: String, option: WorkApplePlanOption, title: String) -> some View {
    let text = Text(line).font(font(13)).foregroundStyle(WorkApplePlanInk.ink2)
    if regular {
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
    } else {
      // A phone keeps the "?" at the row's end, clear of the words.
      text.fixedSize(horizontal: false, vertical: true).accessibilityHidden(true)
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
        .foregroundStyle(open ? mainInk.label : WorkApplePlanInk.ink2)
        .frame(width: 18, height: 18)
        .background(open ? mainInk.fill : WorkApplePlanInk.hair2, in: Circle())
        .padding(8)
        .contentShape(Rectangle())
        .padding(-8)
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
        Text(WorkApplePlanWords.rowCost(option))
          .font(font(13.5, .semibold))
          .foregroundStyle(WorkApplePlanWords.isPaid(option) ? WorkApplePlanInk.accentInk : WorkApplePlanInk.live)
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
        return Text(WorkApplePlanWords.rowCost(option))
          .font(font(13, .semibold))
          .foregroundStyle(WorkApplePlanWords.isPaid(option) ? WorkApplePlanInk.accentInk : WorkApplePlanInk.live)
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

  private func pillButton(_ title: String, symbol: String? = nil, spinning: Bool = false, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      HStack(spacing: 5) {
        if spinning {
          ProgressView().controlSize(.mini).tint(WorkApplePlanInk.accentInk)
        } else if let symbol {
          Image(systemName: symbol).font(font(11, .bold))
        }
        Text(title).lineLimit(1)
      }
      .font(font(12.5, .semibold))
      .foregroundStyle(WorkApplePlanInk.accentInk)
      .padding(.horizontal, 12)
      .frame(minHeight: 30)
      .background(WorkApplePlanInk.accentWash, in: Capsule())
      .fixedSize()
    }
    .buttonStyle(.plain)
    .disabled(locked)
  }

  // MARK: Footer

  private var footer: some View {
    Group {
      if regular {
        ViewThatFits(in: .horizontal) {
          HStack(spacing: 12) {
            rememberBox
            Spacer(minLength: 8)
            costLine
            actions(fill: false)
          }
          stackedFooter
        }
      } else {
        stackedFooter
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { if $0 > 0 { footerHeight = $0 } }
  }

  /// The price last, so it is what the person reads before the button.
  private var stackedFooter: some View {
    VStack(alignment: .leading, spacing: 8) {
      rememberBox
      costLine
      actions(fill: true)
    }
  }

  /// What the main button spends. Nil when it spends nothing.
  private var spendWords: String? {
    guard !setupOnly, let selected, WorkApplePlanWords.isPaid(selected) else { return nil }
    return WorkApplePlanWords.costText(selected)
  }

  @ViewBuilder
  private var costLine: some View {
    if let spendWords {
      WorkApplePlanCostLine(words: spendWords, font: font(13), wordsFont: font(13, .semibold))
    }
  }

  @ViewBuilder
  private var rememberBox: some View {
    if let info = card.asksWhere {
      if !setupOnly, WorkDevicePickScopeMenu.says(info.scopes) {
        WorkDevicePickScopeMenu(scopes: info.scopes, value: scopeChoice ?? info.defaultScope, font: font(13.5), linkFont: font(13.5, .semibold)) {
          scopeChoice = $0
          keep()
        }
        .disabled(locked)
      }
    } else if card.canRemember && !setupOnly {
      Button {
        ADEHaptics.light()
        rememberChoice = !remember
        keep()
      } label: {
        HStack(spacing: 8) {
          Image(systemName: remember ? "checkmark.square.fill" : "square")
            .font(font(18))
            .foregroundStyle(remember ? WorkApplePlanInk.accent : WorkApplePlanInk.ink3)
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

  @ViewBuilder
  private func actions(fill: Bool) -> some View {
    if fill, dynamicTypeSize.isAccessibilitySize {
      VStack(spacing: 8) {
        mainButton(fill: true)
        declineButton(fill: true)
      }
    } else {
      HStack(spacing: 8) {
        declineButton(fill: false)
        mainButton(fill: fill)
      }
    }
  }

  private func declineButton(fill: Bool) -> some View {
    Button {
      ADEHaptics.light()
      guard !locked else { return }
      sending = "decline"
      Task {
        if !(await onDecline()) { sending = nil }
      }
    } label: {
      Text(card.asksWhere == nil ? "Not now" : "No")
        .font(font(15, .semibold))
        .foregroundStyle(WorkApplePlanInk.ink)
        .fixedSize()
        .padding(.horizontal, 16)
        .frame(maxWidth: fill ? .infinity : nil, minHeight: 44)
        .overlay(Capsule().strokeBorder(WorkApplePlanInk.hair2, lineWidth: 1))
        .contentShape(Capsule())
    }
    .buttonStyle(.plain)
    .disabled(locked)
  }

  private func mainButton(fill: Bool) -> some View {
    let enabled = !locked && (setupOnly || (selected != nil && !blocked && !needsSimModel))
    return Button {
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
          ProgressView().controlSize(.small).tint(mainInk.label)
        } else if setupOnly {
          Image(systemName: "arrow.clockwise").font(font(13, .bold))
        }
        Text(mainWords)
          .lineLimit(2)
          .minimumScaleFactor(0.8)
          .multilineTextAlignment(.center)
      }
      .font(font(15, .semibold))
      .foregroundStyle(enabled ? mainInk.label : WorkApplePlanInk.offInk)
      .padding(.horizontal, 18)
      .padding(.vertical, 6)
      .frame(maxWidth: fill ? .infinity : nil, minHeight: 44)
      .background(enabled ? mainInk.fill : WorkApplePlanInk.offFill, in: Capsule())
      .contentShape(Capsule())
    }
    .buttonStyle(.plain)
    .disabled(!enabled)
    // The price is above the button; VoiceOver hears it on the button too.
    .accessibilityValue(spendWords ?? "")
    .accessibilityHint(setupOnly ? "" : blocked ? "Finish the steps above first" : needsSimModel ? "Choose a simulator model first" : "")
  }

  /// What the main button does. Its price is the line above it.
  private var mainWords: String {
    if setupOnly { return "Check again" }
    guard let selected else { return "Continue" }
    return card.asksWhere == nil ? WorkApplePlanWords.actionVerb(selected, intent: card.intent) : WorkApplePlanWords.pickVerb(selected)
  }

  private func select(_ option: WorkApplePlanOption) {
    guard option.unavailable == nil, !locked, option.id != selected?.id else { return }
    ADEHaptics.light()
    selectedId = option.id
    rememberChoice = nil
    alwaysAllowMachine = false
    keep()
  }

  private func keep() {
    WorkApplePlanPicks.kept[pickKey] = .init(optionId: selectedId, remember: rememberChoice, teamId: teamId, simModelId: simModelId, scope: scopeChoice)
  }

  // MARK: Answer

  private func answer(_ optionId: String, remember: Bool, spend: Bool) {
    guard !locked else { return }
    sending = optionId
    var answers: [String: AgentChatInputAnswerValue] = [WorkApplePlanAnswerKey.option: .string(optionId)]
    if let info = card.asksWhere {
      answers[WorkApplePlanAnswerKey.remember] = .string((scopeChoice ?? info.defaultScope).rawValue)
      if info.kind != .mac, let chosen = card.options.first(where: { $0.id == optionId }), chosen.canAlwaysAllowChecks {
        answers[WorkApplePlanAnswerKey.alwaysAllowMachine] = .string(
          alwaysAllowMachine ? WorkApplePlanAnswerKey.alwaysAllowValue : WorkApplePlanAnswerKey.alwaysAllowDeclineValue
        )
      }
    } else if card.canRemember {
      let scope = card.rememberScopeLabel.range(of: "project", options: .caseInsensitive) != nil ? "project" : "lane"
      answers[WorkApplePlanAnswerKey.remember] = .string(remember ? scope : "once")
    }
    // The price sits right above the button, so pressing it is the spend consent.
    if spend { answers[WorkApplePlanAnswerKey.spendConfirm] = .string(WorkApplePlanAnswerKey.spendConfirmValue) }
    // Only send the simulator model when the person picked or changed it on this card,
    // so confirming an untouched card never overwrites a newer Settings choice.
    if let model = card.simulatorModel, model.optionIds.contains(optionId),
       let pickedId = simModelId, let choice = model.choices.first(where: { $0.id == pickedId }) {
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

/// The dot at the end of a row that can be picked.
struct WorkApplePlanRadio: View {
  let active: Bool

  var body: some View {
    ZStack {
      Circle().strokeBorder(active ? WorkApplePlanInk.accent : WorkApplePlanInk.hair2, lineWidth: 1.5)
      if active { Circle().fill(WorkApplePlanInk.accent).padding(5) }
    }
    .frame(width: 20, height: 20)
    .accessibilityHidden(true)
  }
}

/// "Cost  4 credits a minute with ads · 5 with no ads", right above the button
/// that spends it. Too long for one line, each price takes its own.
struct WorkApplePlanCostLine: View {
  let words: String
  let font: Font
  let wordsFont: Font

  var body: some View {
    ViewThatFits(in: .horizontal) {
      line { Text(words).fixedSize() }
      line {
        VStack(alignment: .leading, spacing: 1) {
          ForEach(Array(WorkCloudSpecsLine.parts(words).enumerated()), id: \.offset) { _, part in
            Text(part).fixedSize(horizontal: false, vertical: true)
          }
        }
      }
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("Cost: \(words)")
  }

  private func line(@ViewBuilder _ price: () -> some View) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 6) {
      Text("Cost").font(font).foregroundStyle(WorkApplePlanInk.ink2).fixedSize()
      price().font(wordsFont).foregroundStyle(WorkApplePlanInk.ink)
    }
  }
}

/// One line at the usual text sizes. Larger text wraps: it is never cut off.
private struct WorkApplePlanOneLine: ViewModifier {
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  func body(content: Content) -> some View {
    let wraps = dynamicTypeSize > .xLarge
    content
      .lineLimit(wraps ? nil : 1)
      .minimumScaleFactor(wraps ? 1 : 0.8)
      .truncationMode(.tail)
      .fixedSize(horizontal: false, vertical: wraps)
  }
}

extension View {
  /// The plan cards keep a line to itself: it shrinks a little, then ends in
  /// "…". For someone who reads large text it wraps instead.
  func oneLine() -> some View { modifier(WorkApplePlanOneLine()) }
}
