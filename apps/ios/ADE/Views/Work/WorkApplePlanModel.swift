import Foundation

// The Apple plan card's model, its parser (`readApplePlanCard` on the
// desktop) and the words the card shows (`ApplePlanCard.tsx`). The view is
// `WorkApplePlanCard.swift`.

// MARK: - Model

struct WorkApplePlanOption: Hashable, Identifiable {
  let id: String
  var label: String
  var subtitle: String
  /// "What you'll need", step by step. Empty from an older brain.
  var needs: [String] = []
  /// Roughly how long it takes ("About a minute"). Nil from an older brain.
  var eta: String? = nil
  /// "free" or "credits".
  let costKind: String
  let costBadge: String
  /// The badge names a paid outside account (Apple's developer membership).
  var costOutside = false
  var recommended: Bool
  let requiresSpendConsent: Bool
  /// Shown but not pickable yet, with why in plain words ("Not connected").
  var unavailable: String? = nil
  /// Step-by-step setup for an unavailable option, behind "Set it up".
  var setup: [String] = []
  /// Whether the outside account the badge names is connected. Nil when the
  /// brain did not say (an older brain): nothing claims it is missing.
  var outsideReady: Bool? = nil
  /// The account machine this option runs on, for its usual icon and color.
  var machineKey: String? = nil
  /// When true, card shows an explicit unchecked opt-in to auto-allow checks on this local peer.
  var canAlwaysAllowChecks = false
  /// That machine's system (`darwin`, `win32`, `linux`), when it may not be a Mac.
  var platform: String? = nil
  /// The brain's words for the person holding the iPhone (`onPhone`). Nil
  /// from an older brain: the card then derives them from the row's kind.
  var onPhone: WorkApplePlanPhoneText? = nil
  /// Ship with several Apple teams: the team this row signs with. The card
  /// shows one team's rows at a time under "Apple team: <label> · Change".
  var team: WorkApplePlanTeam? = nil
  /// A checklist line's fix ("Fix it for me"), not a place to run.
  var fix = false
  /// Others can open what it makes (a link, a build): "Use this next time" never starts ticked.
  var publishes = false
}

struct WorkApplePlanTeam: Hashable {
  let id: String
  let label: String
}

/// A row's words when the person answers on the iPhone itself.
struct WorkApplePlanPhoneText: Hashable {
  var label: String?
  var subtitle: String?
  var needs: [String] = []
  var setup: [String] = []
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
  /// The brain's shorter question for a narrow phone (`questionNarrow`).
  var questionNarrow: String? = nil
  /// The app the agent chose, when the repository can hold more than one.
  var appName: String? = nil
  /// What must be true first; the main button stays off while a line is not ok.
  var checklist: [WorkApplePlanCheck] = []
  var options: [WorkApplePlanOption]
  let canRemember: Bool
  let rememberScopeLabel: String
  /// The model a new lane simulator will be (`simulatorModel`). Nil from an
  /// older brain and whenever no option would make a new simulator.
  var simulatorModel: WorkApplePlanSimulatorModel? = nil
  /// The card asks where one kind of work runs, for every build, run and test
  /// after it. Nil on the other cards, and from an older brain.
  var asksWhere: WorkDevicePickCardInfo? = nil
}

/// One simulator model the person can pick ("iPhone 18 Pro").
struct WorkApplePlanSimulatorChoice: Hashable {
  /// The device type identifier the brain stores (`sim_model`).
  let id: String
  let label: String
}

/// "Simulator: iPhone 18 Pro · Change", under the options that make a new simulator.
struct WorkApplePlanSimulatorModel: Hashable {
  /// The options the line belongs to.
  let optionIds: Set<String>
  /// What a new simulator would be; nil until the person has chosen one for
  /// this project, and then the main button waits for a pick. Always one of `choices`.
  let current: WorkApplePlanSimulatorChoice?
  /// Already ordered by the brain, at most `workApplePlanSimModelChoicesMax`.
  let choices: [WorkApplePlanSimulatorChoice]
}

/// The answer keys the brain reads (`APPLE_PLAN_*_QUESTION_ID` in `shared/applePlan.ts`).
enum WorkApplePlanAnswerKey {
  static let option = "apple_plan_option"
  static let remember = "apple_plan_remember"
  static let spendConfirm = "apple_plan_spend_confirm"
  static let spendConfirmValue = "confirm"
  /// The simulator model's device type id, sent only with an option in `simulatorModel.optionIds`.
  static let simModel = "apple_plan_sim_model"
  /// Explicit opt-in to enable automatic checks on a verified local peer computer.
  static let alwaysAllowMachine = "apple_plan_always_allow_machine"
  static let alwaysAllowValue = "allow"
  static let alwaysAllowDeclineValue = "no"
}

private let workApplePlanIntents: Set<String> = ["preview", "my-iphone", "share", "ship", "test"]

private func planText(_ value: Any?) -> String? {
  guard let text = (value as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return nil }
  return text
}

/// A JSON `true`, nothing else: `"yes"` or `1` never unlocks a checklist line,
/// as `=== true` holds on the desktop.
private func planTrue(_ value: Any?) -> Bool {
  guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else { return false }
  return number.boolValue
}

/// A JSON boolean, or nil when the field is absent or anything else.
private func planFlag(_ value: Any?) -> Bool? {
  guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else { return nil }
  return number.boolValue
}

private func planSteps(_ value: Any?, limit: Int) -> [String] {
  Array(((value as? [Any]) ?? []).compactMap(planText).prefix(limit))
}

private func planSimChoice(_ value: Any?) -> WorkApplePlanSimulatorChoice? {
  guard let entry = value as? [String: Any], let id = planText(entry["id"]), let label = planText(entry["label"]) else { return nil }
  return WorkApplePlanSimulatorChoice(id: id, label: label)
}

/// The most simulator models the line offers (`APPLE_PLAN_SIM_MODEL_CHOICES_MAX`).
private let workApplePlanSimModelChoicesMax = 40

/// `simulatorModel`, leniently: anything malformed, no options or no choices
/// means no line, never a lost card. A `current` that isn't `{id, label}`, or
/// isn't among the offered choices, reads as not chosen yet, as on desktop.
private func planSimulatorModel(_ value: Any?) -> WorkApplePlanSimulatorModel? {
  guard let raw = value as? [String: Any] else { return nil }
  let optionIds = Set(((raw["optionIds"] as? [Any]) ?? []).compactMap(planText))
  var seen = Set<String>()
  let choices = Array(((raw["choices"] as? [Any]) ?? []).compactMap(planSimChoice).filter { seen.insert($0.id).inserted }
    .prefix(workApplePlanSimModelChoicesMax))
  guard !optionIds.isEmpty, !choices.isEmpty else { return nil }
  let current = planSimChoice(raw["current"]).flatMap { current in choices.contains { $0.id == current.id } ? current : nil }
  return WorkApplePlanSimulatorModel(optionIds: optionIds, current: current, choices: choices)
}

/// Parses `providerMetadata.applePlanChoice`, as `readApplePlanCard` does on
/// the desktop. Every field the v2 card added is optional, so an older brain's
/// card still draws.
func workReadApplePlanCard(_ request: [String: Any]) -> WorkApplePlanCardModel? {
  guard let metadata = request["providerMetadata"] as? [String: Any],
        let raw = metadata["applePlanChoice"] as? [String: Any],
        let version = raw["v"] as? NSNumber, CFGetTypeID(version) != CFBooleanGetTypeID(), version.doubleValue == 1,
        let planId = planText(raw["planId"]),
        let intent = raw["intent"] as? String, workApplePlanIntents.contains(intent),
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
      costOutside: planTrue(entry["costOutside"]),
      recommended: planTrue(entry["recommended"]),
      requiresSpendConsent: planTrue(entry["requiresSpendConsent"]),
      unavailable: planText(entry["unavailable"]),
      setup: planSteps(entry["setup"], limit: 10),
      outsideReady: planFlag(entry["outsideReady"]),
      machineKey: planText(entry["machineKey"]),
      canAlwaysAllowChecks: planTrue(entry["canAlwaysAllowChecks"]),
      platform: planText(entry["platform"]),
      onPhone: (entry["onPhone"] as? [String: Any]).flatMap { phone in
        let text = WorkApplePlanPhoneText(
          label: planText(phone["label"]),
          subtitle: planText(phone["subtitle"]),
          needs: planSteps(phone["needs"], limit: 8),
          setup: planSteps(phone["setup"], limit: 10)
        )
        return text == WorkApplePlanPhoneText() ? nil : text
      },
      team: (entry["team"] as? [String: Any]).flatMap { team in
        guard let id = planText(team["id"]), let label = planText(team["label"]) else { return nil }
        return WorkApplePlanTeam(id: id, label: label)
      },
      fix: planTrue(entry["fix"]),
      publishes: planTrue(entry["publishes"])
    )
  }
  guard !options.isEmpty else { return nil }

  let checklist: [WorkApplePlanCheck] = ((raw["checklist"] as? [Any]) ?? []).prefix(8).compactMap { item in
    guard let entry = item as? [String: Any], let label = planText(entry["label"]) else { return nil }
    return WorkApplePlanCheck(
      label: label,
      ok: planTrue(entry["ok"]),
      fixOptionId: planText(entry["fixOptionId"]),
      fixLabel: planText(entry["fixLabel"])
    )
  }

  return WorkApplePlanCardModel(
    planId: planId,
    intent: intent,
    question: question,
    explainer: planText(raw["explainer"]),
    questionNarrow: planText(raw["questionNarrow"]),
    appName: planText(raw["appName"]),
    checklist: checklist,
    options: options,
    canRemember: planTrue(raw["canRemember"]),
    rememberScopeLabel: planText(raw["rememberScopeLabel"]) ?? "Remember for this workspace",
    simulatorModel: planSimulatorModel(raw["simulatorModel"]),
    asksWhere: WorkDevicePickCardInfo(raw["where"])
  )
}

/// The pick and the "Use this next time" box of each open card, by request
/// and plan, so minimizing the card or a refused send never swaps the
/// person's choice. A sent answer forgets it: a later card asks fresh.
@MainActor
enum WorkApplePlanPicks {
  /// The team is kept on its own: a team with no ready place has no option to keep.
  struct Pick {
    var optionId: String?
    var remember: Bool?
    var teamId: String? = nil
    var simModelId: String? = nil
    var scope: WorkDevicePickScope? = nil
  }
  static var kept: [String: Pick] = [:]
  static func key(requestId: String?, planId: String) -> String { "\(requestId ?? ""):\(planId)" }
}

// MARK: - On this iPhone

extension WorkApplePlanCardModel {
  /// The card as the person holding the iPhone reads it: "this iPhone", the
  /// Mac by name, no code to scan. The brain's `onPhone` words win; an older
  /// brain's rows get words from their kind.
  func onThisIphone(macName: String?) -> WorkApplePlanCardModel {
    var card = self
    // Sharing is for friends: Expo Go only opens on your own phone while your
    // computer runs it, so the phone's share card is the link and TestFlight.
    let shown = intent == "share" ? options.filter { WorkApplePlanWords.tileKind($0) != .expo } : options
    let options = shown.isEmpty ? options : shown
    let phones = options.filter { WorkApplePlanWords.tileKind($0) == .phone && $0.id != "physical-iphone" }.count
    card.options = options.map { option in
      var option = option
      if let phone = option.onPhone {
        option.label = phone.label ?? option.label
        option.subtitle = phone.subtitle ?? option.subtitle
        if !phone.needs.isEmpty { option.needs = phone.needs }
        if !phone.setup.isEmpty { option.setup = phone.setup }
        return option
      }
      // Several ready phones keep their names, as the brain sends them.
      if WorkApplePlanWords.tileKind(option) == .phone, option.id != "physical-iphone", phones > 1 { return option }
      WorkApplePlanPhoneWords.derive(&option, intent: intent, mac: macName)
      return option
    }
    // On this iPhone, streaming from the Mac needs zero install or setup:
    // lead with it whenever it is ready, keeping every other option in order below.
    if intent == "my-iphone",
       let watchIndex = card.options.firstIndex(where: { WorkApplePlanWords.tileKind($0) == .watch && $0.unavailable == nil }) {
      let watchId = card.options[watchIndex].id
      var reordered = card.options.map { option -> WorkApplePlanOption in
        var updated = option
        updated.recommended = option.id == watchId
        return updated
      }
      let watch = reordered.remove(at: watchIndex)
      reordered.insert(watch, at: 0)
      card.options = reordered
    }
    return card
  }
}

/// Phone words for an older brain's rows, by kind.
enum WorkApplePlanPhoneWords {
  static func derive(_ option: inout WorkApplePlanOption, intent: String, mac: String?) {
    // "Arul's Mac Studio" reads as is; "Mac Studio" becomes "your Mac Studio".
    let place = mac.map { $0.range(of: #"['’]s\b"#, options: .regularExpression) == nil ? "your \($0)" : $0 } ?? "your Mac"
    switch WorkApplePlanWords.tileKind(option) {
    case .phone:
      // The plugged-in phone may not be the one in hand, so it's "your iPhone", never "this iPhone".
      let ready = option.id.hasPrefix("physical-iphone:")
      option.label = ready ? "Install from \(place)" : "Plug into \(place)"
      option.subtitle = ready ? "Installs right onto your iPhone." : "Installs on your iPhone by cable."
      option.needs = [
        "Installs like Xcode does. Free.",
        "A free Apple ID lasts 7 days.",
        "Then I reinstall it for you.",
      ]
      if option.unavailable != nil, !option.setup.isEmpty {
        option.setup = [
          "Plug your iPhone into \(place).",
          "Later, the same Wi‑Fi is enough.",
          "Unlock it. Tap Trust if asked.",
          "Open Settings › Privacy & Security.",
          "Turn on Developer Mode at the end.",
          "Restart, unlock, tap Turn On.",
          "Keep it unlocked, then Check again.",
        ]
      }
    case .link where intent == "my-iphone":
      option.label = "Install with a link"
      option.subtitle = "Opens in Safari. No cable."
      option.needs = [
        "Turn on Developer Mode once.",
        "Add AppDrop’s VPN profile.",
        "Sign in with any Apple ID.",
        "A free ID needs a refresh weekly.",
      ] + publishWarnings(option.needs)
    case .expo:
      option.label = "Open in Expo Go on this iPhone"
      option.subtitle = "Changes show up instantly."
      option.needs = [
        "Get Expo Go from the App Store.",
        "Opens here. No code to scan.",
        "Works while your computer is on.",
      ] + publishWarnings(option.needs)
    case .watch:
      option.label = "Stream it here"
      option.subtitle = "Live from your Mac. Nothing to install."
    default:
      break
    }
  }

  /// The brain's warnings before something is published ("Anyone with the
  /// link…", "Sharing again updates the same link.") stay on the card.
  private static func publishWarnings(_ needs: [String]) -> [String] {
    needs.filter { $0.range(of: "anyone with the link|sharing again", options: [.regularExpression, .caseInsensitive]) != nil }
  }
}

// MARK: - Words (desktop `ApplePlanCard.tsx`)

enum WorkApplePlanTileKind {
  case mac, cloud, flight, link, expo, phone, shot, setup, watch
}

enum WorkApplePlanWords {
  static func tileKind(_ option: WorkApplePlanOption) -> WorkApplePlanTileKind {
    let id = option.id
    if id == "appdrop" { return .link }
    if id == "check-again" || id == "connect-asc" || id.hasPrefix("fix-") { return .setup }
    if id.hasPrefix("peer-mac:") || id.hasPrefix("local") || id.hasPrefix("release-local") || id.hasPrefix("release-peer-mac:") { return .mac }
    // `release-cloud:team:<id>` when the account has several Apple teams.
    if id == "cloud-iphone" || id == "cloud-linux" || id.hasPrefix("cloud-mac") || id == "release-cloud" || id.hasPrefix("release-cloud:") { return .cloud }
    if id.contains("testflight") || id.hasPrefix("release-") { return .flight }
    if id.hasPrefix("share-static-proof") { return .shot }
    if id.hasPrefix("expo-go") { return .expo }
    if id == "watch-in-mobile" { return .watch }
    return id == "physical-iphone" || id.hasPrefix("physical-iphone:") ? .phone : .mac
  }

  /// The brain refused an answer because the plan changed under the card.
  static func isExpiredError(_ text: String?) -> Bool {
    guard let text else { return false }
    return text.range(of: "plan expired|options have expired|plan_stale", options: [.regularExpression, .caseInsensitive]) != nil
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

  /// Steps as one-line pieces: a step of several sentences becomes one line
  /// per sentence, so nothing on the card wraps.
  static func lines(_ steps: [String]) -> [String] {
    steps.flatMap { step in
      step.replacingOccurrences(of: #"(?<=[.!?])\s+(?=[A-Z“"‘'])"#, with: "\n", options: .regularExpression)
        .split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    }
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
    // An app's own name can hold a filtered word ("slot-machine"): never hide it.
    if card.appName != nil { return card.question }
    // An older brain's simulator question, in the person's words.
    if card.question == "Where should I run the iPhone Simulator?" { return "Where should I open your app?" }
    return friendly(card.question, fallback: "Which option would you like to use?")
  }

  /// The message that asks the chat for fresh choices. It names the app when
  /// the repository can hold several. Desktop twin: `optionsOf` in `ApplePlanCard.tsx`.
  static func refreshRequest(_ card: WorkApplePlanCardModel) -> String {
    let subject = card.appName.map { "the \($0) app" } ?? "this request"
    return "Please refresh the Apple \(card.intent) options for \(subject). Show me the choices before continuing."
  }

  /// A question's shorter words, for when the full one doesn't fit one line.
  static func shortQuestion(_ question: String) -> String? {
    let short = [
      "How do you want to test the app on your phone?": "How do you want to test on your phone?",
    ]
    return short[question]
  }

  static func costText(_ option: WorkApplePlanOption) -> String {
    friendly(option.costBadge, fallback: option.costKind == "free" ? "Free" : "Uses credits")
  }

  /// A row's cost: a paid place only says so. Its price is above the button, once.
  static func rowCost(_ option: WorkApplePlanOption) -> String {
    isPaid(option) ? "Uses credits" : costText(option)
  }

  static func isPaid(_ option: WorkApplePlanOption) -> Bool {
    option.requiresSpendConsent || option.costKind == "credits"
  }

  /// Choices that publish, spend credits, or stream to this phone never start
  /// remembered; the person ticks "Use this next time" themselves.
  static func startsUnticked(_ option: WorkApplePlanOption?, intent: String) -> Bool {
    guard let option else { return false }
    let kind = tileKind(option)
    // Mirrors desktop's `startsUnticked`, plus `.watch` so a quick phone tap
    // never silently locks the Mac into streaming later.
    return option.publishes || intent == "ship" || isPaid(option) || kind == .flight || kind == .link || kind == .expo || kind == .watch
  }

  /// "Use Mac Studio": the main button of a card that asks where work runs.
  static func pickVerb(_ option: WorkApplePlanOption) -> String {
    if tileKind(option) == .expo { return "Use Expo Go" }
    let name = place(cleanTitle(option.label))
      .replacingOccurrences(of: #"^This\b"#, with: "this", options: .regularExpression)
      .replacingOccurrences(of: #"^Your\b"#, with: "your", options: .regularExpression)
    return "Use \(name)"
  }

  /// What the main button does, without the price.
  static func actionVerb(_ option: WorkApplePlanOption, intent: String) -> String {
    let title = cleanTitle(option.label)
    let where_ = place(title)
    let verb: String
    switch tileKind(option) {
    // A setup step (connect the Apple account, check again) says what it does.
    case .setup: verb = option.id == "connect-asc" ? "Connect Apple account" : title
    case _ where option.costOutside && option.outsideReady == false: verb = "Connect Apple account"
    case _ where intent == "ship": verb = "Send to TestFlight"
    case .link: verb = title == "Install with a link" ? title : "Create install link"
    case .flight: verb = "Send to TestFlight"
    case .expo: verb = "Open in Expo Go"
    case .shot: verb = "Make screenshots"
    // The plugged-in phone may not be the one in hand: never "this iPhone".
    case .phone: verb = "Install on my iPhone"
    // Answered here: the stream opens on this phone.
    case .watch: verb = "Stream it here"
    case .cloud where intent == "preview": verb = "Open on \(Brand.cloudName) iPhone"
    case _ where intent == "test": verb = "Run tests on \(where_)"
    case _ where title.range(of: #"^(?:Upload|Run|Open|Create|Send|Check|Connect|Build|Install|Scan)\b"#, options: .regularExpression) != nil:
      verb = title
    default: verb = "Open on \(where_)"
    }
    return verb
  }

  /// A computer's shape: a Mac's from its name, another one's from its system.
  static func computerSymbol(_ name: String, platform: String?) -> String {
    switch platform?.lowercased() {
    case nil, "darwin", "macos": return macSymbol(name)
    default: return macSymbol(name) == "laptopcomputer" ? "laptopcomputer" : "pc"
    }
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
    "subtitle": "A virtual iPhone in the cloud.",
    "needs": [
      "5 credits a minute while it runs.",
      "10 minutes is about 50 credits.",
      "Stops by itself when idle.",
    ],
    "eta": "1–2 min",
    "costKind": "credits",
    "costBadge": "5 credits/min",
    "requiresSpendConsent": true,
  ])

  private static let cloudReleaseNeeds = ["Uses your default App Store Connect team.", "Shares the monthly build limit with install links.", "Then Apple checks it."]
  private static let testflightNeeds = ["Needs a paid Apple Developer account.", "Apple checks each build in about 5–30 min."]

  static func card(_ variant: String) -> [String: Any] {
    let base: [String: Any] = ["v": 1, "canRemember": true, "rememberScopeLabel": "Remember for this project", "defaultSpendCapMinutes": 60]
    var card: [String: Any]
    switch variant {
    case "where": card = WorkDevicePickFixtures.card(.ios)
    case "where-crowded": card = WorkDevicePickFixtures.crowdedCard()
    case "where-chat-only": card = WorkDevicePickFixtures.crowdedCard(chatOnly: true)
    case "where-helper": card = WorkDevicePickFixtures.card(.ios, helper: true)
    case "where-android": card = WorkDevicePickFixtures.card(.android)
    case "where-mac": card = WorkDevicePickFixtures.card(.mac)
    case "test":
      card = ["planId": "ap_mock_test", "intent": "test", "question": "Where should I run the tests?", "options": [
        opt(["id": "peer-mac:studio", "machineKey": studio, "label": "Mac Studio", "subtitle": "Results show up here.", "eta": "2–4 min", "recommended": true]),
        opt(["id": "peer-mac:macbook", "machineKey": macbook, "label": "MacBook", "subtitle": "Runs on your MacBook.", "eta": "2–4 min"]),
        cloudIphone.merging(["id": "cloud-mac:test", "label": "\(Brand.cloudName) Mac", "subtitle": "Runs on a Mac in the cloud.", "eta": "3–5 min"]) { _, new in new },
      ]]
    // A repository with several apps: the title names the one the agent chose.
    case "named", "named-long":
      let app = variant == "named" ? "admin-ios" : "customer-companion-ios-enterprise"
      return Self.card("test").merging([
        "appName": app, "question": "Where should I test the \(app) app?", "questionNarrow": "Where should I test \(app)?",
      ]) { _, new in new }
    case "my-iphone":
      card = ["planId": "ap_mock_phone", "intent": "my-iphone", "question": "How do you want to test the app on your phone?", "options": [
        // The brain's own phone words (`onPhone`); the other rows are derived on the phone.
        opt(["id": "physical-iphone", "label": "Plug in your iPhone",
             "onPhone": ["label": "Plug into your Mac Studio",
                         "subtitle": "Installs on your iPhone by cable.",
                         "setup": [
                           "Plug your iPhone into your Mac Studio.",
                           "Later, the same Wi‑Fi is enough.",
                           "Unlock it. Tap Trust if asked.",
                           "Open Settings › Privacy & Security.",
                           "Turn on Developer Mode at the end.",
                           "Restart, unlock, tap Turn On.",
                           "Keep it unlocked, then Check again.",
                         ]], "subtitle": "Installs straight from your Mac.",
             "needs": ["Installs like Xcode does. Free.", "A free Apple ID lasts 7 days."],
             "unavailable": "Not connected",
             "setup": ["Plug your iPhone into this Mac.", "Unlock it. Tap Trust if asked.", "Turn on Developer Mode.", "Keep it unlocked, then Check again."]]),
        opt(["id": "appdrop", "label": "Install link", "subtitle": "Opens a link to install it.",
             "needs": ["Turn on Developer Mode once.", "Add AppDrop’s VPN profile.", "Sign in with any Apple ID.", "Anyone with the link can install it."],
             "eta": "5–10 min the first time", "recommended": true]),
        opt(["id": "expo-go-phone", "label": "Expo Go", "subtitle": "Scan a code to open it.",
             "needs": ["Get Expo Go from the App Store.", "Scan the code with your camera.", "Anyone with the link can open it."],
             "eta": "About 1 min"]),
        opt(["id": "watch-in-mobile", "label": "Stream to \(Brand.name) Mobile", "subtitle": "Live from your Mac. Nothing to install.",
             "onPhone": ["label": "Stream it here", "subtitle": "Live from your Mac. Nothing to install.",
                         "needs": ["Your Mac’s simulator, streamed here.", "Tap and type on it like a phone.", "Camera and haptics act like a simulator.", "Keep your Mac on while you watch."]],
             "needs": ["Your Mac’s simulator, streamed to \(Brand.name) on your iPhone.", "Tap and type on it like a phone."],
             "eta": "About 1 min"]),
        opt(["id": "testflight", "label": "TestFlight", "subtitle": "From Apple’s TestFlight app.",
             "needs": testflightNeeds, "eta": "15–30 min", "costBadge": "Needs paid Apple account", "costOutside": true, "outsideReady": true]),
        opt(["id": "check-again", "label": "Check again", "subtitle": "Looks for your iPhone again."]),
      ]]
    case "share":
      card = ["planId": "ap_mock_share", "intent": "share", "question": "How do you want to share your app?", "options": [
        opt(["id": "appdrop", "label": "Install link", "subtitle": "Send friends a link.",
             "needs": ["Each friend turns on Developer Mode.", "Then adds AppDrop’s VPN profile.", "A free Apple ID needs a weekly refresh.", "Anyone with the link can install it."],
             "eta": "5–10 min per friend", "recommended": true]),
        opt(["id": "testflight", "label": "TestFlight", "subtitle": "No setup on their phones.",
             "needs": testflightNeeds, "eta": "15–30 min", "costBadge": "Needs paid Apple account", "costOutside": true, "outsideReady": true]),
      ]]
    case "ship":
      card = ["planId": "ap_mock_ship", "intent": "ship", "question": "Send your app to TestFlight",
              "explainer": "TestFlight is Apple’s app for test builds.",
              "checklist": [
                ["label": "Apple Developer account connected", "ok": true],
                ["label": "Needs its own app ID", "ok": false, "fixOptionId": "fix-bundle-id", "fixLabel": "Fix it for me"],
                ["label": "Not on App Store Connect", "ok": false, "fixOptionId": "fix-asc-app", "fixLabel": "Set it up"],
              ],
              "options": [
                opt(["id": "release-cloud", "label": "\(Brand.name) builds it for you",
                     "subtitle": "No Mac needed.", "needs": cloudReleaseNeeds, "eta": "Under 30 min", "costBadge": "No credits", "recommended": true]),
                opt(["id": "release-peer-mac:\(studio)", "machineKey": studio, "label": "On your Mac Studio", "subtitle": "Builds and uploads. Keep it on.",
                     "needs": ["About 15–30 minutes.", "Then Apple checks it."], "eta": "15–30 min"]),
              ]]
    case "ship-teams":
      // Several Apple teams: each build place once per team, one team on show.
      let acme = ["id": "TEAM1ACME", "label": "Acme Studio"], arul = ["id": "TEAM2SELF", "label": "Personal"]
      card = ["planId": "ap_mock_ship_teams", "intent": "ship", "question": "Send your app to TestFlight",
              "explainer": "TestFlight is Apple’s app for test builds.",
              "checklist": [["label": "Apple Developer account connected", "ok": true]],
              "options": [
                opt(["id": "release-cloud:team:TEAM1ACME", "team": acme, "label": "\(Brand.name) builds it for you",
                     "subtitle": "No Mac needed.", "needs": cloudReleaseNeeds, "eta": "Under 30 min", "costBadge": "No credits"]),
                opt(["id": "release-peer-mac:\(studio):team:TEAM1ACME", "machineKey": studio, "team": acme, "label": "On your Mac Studio", "subtitle": "Builds and uploads. Keep it on.", "eta": "15–30 min"]),
                opt(["id": "release-cloud:team:TEAM2SELF", "team": arul, "label": "\(Brand.name) builds it for you",
                     "subtitle": "No Mac needed.", "needs": cloudReleaseNeeds, "eta": "Under 30 min", "costBadge": "No credits",
                     "unavailable": "Default team only", "setup": ["Open Settings › Integrations.", "Make Personal the default."]]),
                opt(["id": "release-peer-mac:\(studio):team:TEAM2SELF", "machineKey": studio, "team": arul, "label": "On your Mac Studio", "subtitle": "Builds and uploads. Keep it on.", "eta": "15–30 min"]),
              ]]
    case "setup":
      // Nothing can run yet: every row is set up first, then Check again.
      card = ["planId": "ap_mock_setup", "intent": "preview", "question": "Where should I open your app?", "options": [
        opt(["id": "peer-mac:studio", "machineKey": studio, "label": "Mac Studio", "subtitle": "Streams here, live.", "eta": "About 1 min",
             "unavailable": "Offline", "setup": ["Turn on your Mac Studio.", "Open \(Brand.name) on it.", "Then tap Check again."]]),
        opt(["id": "peer-mac:macbook", "machineKey": macbook, "label": "MacBook", "subtitle": "A simulator on your MacBook.", "eta": "About 1 min",
             "unavailable": "Asleep", "setup": ["Wake your MacBook.", "Then tap Check again."]]),
        opt(["id": "check-again", "label": "Check again", "subtitle": "Looks for your Macs again."]),
      ]]
    case "sim-model", "sim-model-choose":
      // A new lane simulator: "Simulator: <model> · Change" under the Mac rows,
      // and with no model chosen yet for this project, a pick before Open.
      let models: [[String: Any]] = [
        ["id": "com.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro", "label": "iPhone 18 Pro"],
        ["id": "com.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro-Max", "label": "iPhone 18 Pro Max"],
        ["id": "com.apple.CoreSimulator.SimDeviceType.iPhone-18", "label": "iPhone 18"],
        ["id": "com.apple.CoreSimulator.SimDeviceType.iPhone-Duo", "label": "iPhone Duo"],
        ["id": "com.apple.CoreSimulator.SimDeviceType.iPad-Pro-13-inch-M6-12GB", "label": "iPad Pro 13-inch (M6) with an unusually long name"],
      ]
      card = ["planId": "ap_mock_\(variant)", "intent": "preview", "question": "Where should I open your app?",
              "simulatorModel": [
                "optionIds": ["peer-mac:studio", "peer-mac:macbook"],
                "current": variant == "sim-model" ? models[0] as Any : NSNull(),
                "choices": models,
              ],
              "options": [
                opt(["id": "peer-mac:studio", "machineKey": studio, "label": "Mac Studio", "subtitle": "Streams here, live.",
                     "needs": ["Opens in a simulator on your Mac Studio.", "It streams here, so you can tap around."], "eta": "About 1 min", "recommended": true]),
                opt(["id": "peer-mac:macbook", "machineKey": macbook, "label": "MacBook", "subtitle": "A simulator on your MacBook.", "eta": "About 1 min"]),
                cloudIphone,
              ]]
    case "legacy":
      // An older brain: no needs, eta, unavailable, setup, checklist or machine key.
      card = ["planId": "ap_mock_legacy", "intent": "preview", "question": "Where should I run the iPhone Simulator?", "options": [
        ["id": "peer-mac:studio", "label": "Mac Studio · Free", "subtitle": "Runs on your Mac Studio.", "costKind": "free", "costBadge": "Free", "recommended": true, "requiresSpendConsent": false],
        ["id": "cloud-iphone", "label": "\(Brand.cloudName) iPhone", "subtitle": "A virtual iPhone in the cloud.", "costKind": "credits", "costBadge": "5 credits/min", "recommended": false, "requiresSpendConsent": true],
      ]]
    default:
      card = ["planId": "ap_mock_preview", "intent": "preview", "question": "Where should I open your app?", "options": [
        opt(["id": "peer-mac:studio", "machineKey": studio, "label": "Mac Studio", "subtitle": "Streams here, live.",
             "needs": ["Opens in a simulator on your Mac Studio.", "It streams here, so you can tap around.", "Your Mac just needs to be on."],
             "eta": "About 1 min", "recommended": true]),
        opt(["id": "peer-mac:macbook", "machineKey": macbook, "label": "MacBook", "subtitle": "A simulator on your MacBook.",
             "needs": ["Opens in a simulator on your MacBook.", "Your MacBook needs to be on."], "eta": "About 1 min",
             // An offline Mac is a row with its reason, not a line under the question.
             "unavailable": "Offline", "setup": ["Turn on your MacBook.", "Open \(Brand.name) on it.", "Then ask me again."]]),
        opt(["id": "expo-go", "label": "Your iPhone, with Expo Go", "subtitle": "Scan a code to open it.",
             "needs": ["Get Expo Go from the App Store.", "Scan the code with your camera.", "Works while your computer is on."],
             "eta": "About 1 min"]),
        cloudIphone,
      ]]
    }
    return base.merging(card) { _, new in new }
  }

  /// The open card's `approval_request` detail, as the brain sends it.
  static func detailText(_ variant: String, blocking: Bool? = nil) -> (question: String, detail: String?) {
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
      // The question about where work runs leaves the text box open.
      "blocking": blocking ?? (card["where"] == nil),
      "allowsFreeform": false,
      "providerMetadata": ["applePlanChoice": card],
      "questions": [["id": WorkApplePlanAnswerKey.option, "header": "Apple target", "question": question, "allowsFreeform": false, "options": options]],
    ]]
    return (question, (try? JSONSerialization.data(withJSONObject: detail)).flatMap { String(data: $0, encoding: .utf8) })
  }
}
#endif
