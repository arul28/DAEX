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
  let recommended: Bool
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
  /// The brain's words for the person holding the iPhone (`onPhone`). Nil
  /// from an older brain: the card then derives them from the row's kind.
  var onPhone: WorkApplePlanPhoneText? = nil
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
  /// What must be true first; the main button stays off while a line is not ok.
  var checklist: [WorkApplePlanCheck] = []
  var options: [WorkApplePlanOption]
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
      onPhone: (entry["onPhone"] as? [String: Any]).flatMap { phone in
        let text = WorkApplePlanPhoneText(
          label: planText(phone["label"]),
          subtitle: planText(phone["subtitle"]),
          needs: planSteps(phone["needs"], limit: 8),
          setup: planSteps(phone["setup"], limit: 10)
        )
        return text == WorkApplePlanPhoneText() ? nil : text
      }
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
    checklist: checklist,
    options: options,
    canRemember: planTrue(raw["canRemember"]),
    rememberScopeLabel: planText(raw["rememberScopeLabel"]) ?? "Remember for this workspace"
  )
}

/// The pick and the "Use this next time" box of each open card, by request
/// and plan, so minimizing the card or a refused send never swaps the
/// person's choice. A sent answer forgets it: a later card asks fresh.
@MainActor
enum WorkApplePlanPicks {
  struct Pick { var optionId: String?; var remember: Bool? }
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
    return card
  }
}

/// Phone words for an older brain's rows, by kind.
enum WorkApplePlanPhoneWords {
  static func derive(_ option: inout WorkApplePlanOption, intent: String, mac: String?) {
    // "Arul's Mac Studio" reads as is; "Mac Studio" becomes "your Mac Studio".
    let place = mac.map { $0.range(of: #"['’]s\b"#, options: .regularExpression) == nil ? "your \($0)" : $0 } ?? "your Mac"
    let placeTitle = place.prefix(1).uppercased() + place.dropFirst()
    switch WorkApplePlanWords.tileKind(option) {
    case .phone:
      // The brain's words: a ready phone installs from the Mac, one that isn't plugs in.
      let ready = option.id.hasPrefix("physical-iphone:")
      option.label = ready ? "Install from \(place)" : "Plug into \(place)"
      option.subtitle = ready ? "\(placeTitle) installs it on this iPhone." : "\(placeTitle) installs it on this iPhone over a cable."
      option.needs = [
        "\(placeTitle) installs the app on this iPhone directly, like Xcode does.",
        "Free. With a free Apple ID the app works for 7 days, then I reinstall it.",
      ]
      if option.unavailable != nil, !option.setup.isEmpty {
        option.setup = [
          "Plug this iPhone into \(place) with a cable. After the first time, being on the same Wi‑Fi is enough.",
          "Unlock this iPhone. If it asks “Trust This Computer?”, tap Trust and enter your passcode.",
          "First time only: on this iPhone open Settings › Privacy & Security, scroll to the bottom, and turn on Developer Mode. If you don’t see it, keep it plugged in for a minute, then look again.",
          "This iPhone asks to restart. After it restarts, unlock it, tap Turn On, then enter your passcode.",
          "Keep this iPhone unlocked, then tap Check again.",
        ]
      }
    case .link where intent == "my-iphone":
      option.label = "Install with a link"
      option.subtitle = "Opens right here in Safari. No cable needed."
      option.needs = [
        "First time only: turn on Developer Mode on this iPhone (it restarts).",
        "Install AppDrop’s VPN profile when Safari asks. It stays on this iPhone and is only used to install the app.",
        "Sign in with any Apple ID. With a free one, the app needs refreshing every 7 days.",
      ] + publishWarnings(option.needs)
    case .expo:
      option.label = "Open in Expo Go on this iPhone"
      option.subtitle = "Changes show up instantly."
      option.needs = [
        "Install Expo Go from the App Store (free).",
        "Your app opens in Expo Go on this iPhone. There's no code to scan.",
        "Your computer sends the app to this iPhone, so it works while your computer is on.",
      ] + publishWarnings(option.needs)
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
  case mac, cloud, flight, link, expo, phone, shot, setup
}

enum WorkApplePlanWords {
  static func tileKind(_ option: WorkApplePlanOption) -> WorkApplePlanTileKind {
    let id = option.id
    if id == "appdrop" { return .link }
    if id == "check-again" || id == "connect-asc" || id.hasPrefix("fix-") { return .setup }
    if id.hasPrefix("peer-mac:") || id.hasPrefix("local") || id.hasPrefix("release-local") || id.hasPrefix("release-peer-mac:") { return .mac }
    // `release-cloud:team:<id>` when the account has several Apple teams.
    if id == "cloud-iphone" || id.hasPrefix("cloud-mac:") || id == "release-cloud" || id.hasPrefix("release-cloud:") { return .cloud }
    if id.contains("testflight") || id.hasPrefix("release-") { return .flight }
    if id.hasPrefix("share-static-proof") { return .shot }
    if id.hasPrefix("expo-go") { return .expo }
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
    // The resolver marks Expo Go on a phone as publishing: it puts the app on a public relay.
    return intent == "ship" || kind == .flight || kind == .link || option.id == "expo-go-phone"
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
    // A setup step (connect the Apple account, check again) says what it does.
    case .setup: verb = option.id == "connect-asc" ? "Connect Apple account" : title
    case _ where option.costOutside && option.outsideReady == false: verb = "Connect Apple account"
    case _ where intent == "ship": verb = "Send to TestFlight"
    case .link: verb = title == "Install with a link" ? title : "Create install link"
    case .flight: verb = "Send to TestFlight"
    case .expo: verb = "Open in Expo Go"
    case .shot: verb = "Make screenshots"
    // On the phone itself ("Plug into…", "Install from…") it installs on this iPhone.
    case .phone: verb = title.hasPrefix("Plug into ") || title.hasPrefix("Install from ") ? "Install on this iPhone" : "Install on my iPhone"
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
        // The brain's own phone words (`onPhone`); the other rows are derived on the phone.
        opt(["id": "physical-iphone", "label": "Plug in your iPhone",
             "onPhone": ["label": "Plug into your Mac Studio",
                         "subtitle": "Your Mac Studio installs it on this iPhone over a cable.",
                         "setup": [
                           "Plug this iPhone into your Mac Studio with a cable. After the first time, being on the same Wi‑Fi is enough.",
                           "Unlock this iPhone. If it asks “Trust This Computer?”, tap Trust and enter your passcode.",
                           "First time only: on this iPhone open Settings › Privacy & Security, scroll to the bottom, and turn on Developer Mode.",
                           "This iPhone asks to restart. After it restarts, unlock it, tap Turn On, then enter your passcode.",
                           "Keep this iPhone unlocked, then tap Check again.",
                         ]], "subtitle": "Installs straight from your Mac. The quickest way to try changes.",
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
        opt(["id": "expo-go-phone", "label": "Expo Go", "subtitle": "Scan a code to open it in the Expo Go app. Changes show up instantly.",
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
                opt(["id": "release-peer-mac:\(studio)", "machineKey": studio, "label": "On your Mac Studio", "subtitle": "Your Mac builds it and sends it to Apple. Keep it on until it’s done.",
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
             "needs": ["Your app opens on an iPhone simulator on your MacBook and streams here.", "Your MacBook just needs to be on and awake."], "eta": "About 1 min",
             // An offline Mac is a row with its reason, not a line under the question.
             "unavailable": "Offline", "setup": ["Turn on your MacBook and open \(Brand.name) on it.", "Then ask me again."]]),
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
