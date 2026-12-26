import ContactsUI
import SwiftUI

// Texting a scout from Messages (desktop `BotTexting.tsx`, docs/features/bots
// "Texting a scout"). Setup happens in the scout's chat: the note on its
// profile and this page both ask the scout, and it raises the card
// (`WorkScoutTextingCard`). The account server decides what this account sees:
// `hidden` (no spot left, or not offered) draws nothing at all.

// MARK: - The account server's answer (`CloudScoutTexts` in contract.ts)

enum ScoutTexts: Equatable, Decodable {
  struct Line: Equatable {
    var botId: String
    var number: String
    var phoneLast4: String
    /// Opens the chat in Messages; before the first text, with that text typed.
    var link: URL?
    var problem: Problem?
    /// The person's last text, once texting is on.
    var lastTextAt: Date? = nil
  }

  /// Why the first text (or the last one) didn't count. Desktop twin:
  /// `SCOUT_TEXTING_PROBLEM_LINES`.
  enum Problem: String {
    case notIMessage = "not_imessage"
    case wrongCode = "wrong_code"
    case wrongSender = "wrong_sender"
    case expired
    case limit

    var line: String {
      switch self {
      case .notIMessage: return "That came in green. Turn on iMessage and resend."
      case .wrongCode: return "That had no code. Send the text we typed for you."
      case .wrongSender: return "That wasn't your number. Switch it in Messages settings."
      case .expired: return "That took too long. Let's start again."
      case .limit: return "That's all the texts for today."
      }
    }
  }

  /// What the app sends as the person when they tap "Set it up". Desktop twin: `SCOUT_TEXTING_ASK`.
  static let ask = "Set up texting so I can message you from iMessage."

  case hidden
  case off(Problem?)
  case pending(Line)
  case on(Line)

  private enum CodingKeys: String, CodingKey { case state, botId, number, phoneLast4, link, problem, lastTextAt }
  private struct RawProblem: Decodable { var kind: String }

  /// A state this app doesn't know shows nothing.
  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let problem = (try? c.decodeIfPresent(RawProblem.self, forKey: .problem)).flatMap { Problem(rawValue: $0.kind) }
    func line() throws -> Line {
      Line(
        botId: try c.decode(String.self, forKey: .botId),
        number: try c.decode(String.self, forKey: .number),
        phoneLast4: try c.decode(String.self, forKey: .phoneLast4),
        link: URL(string: try c.decode(String.self, forKey: .link)),
        problem: problem,
        lastTextAt: (try? c.decodeIfPresent(Double.self, forKey: .lastTextAt)).flatMap { $0 }.map { Date(timeIntervalSince1970: $0 / 1000) }
      )
    }
    switch try c.decode(String.self, forKey: .state) {
    case "off": self = .off(problem)
    case "pending": self = .pending(try line())
    case "on": self = .on(try line())
    default: self = .hidden
    }
  }

  var line: Line? {
    switch self {
    case .pending(let line), .on(let line): return line
    default: return nil
    }
  }

  var isOff: Bool { if case .off = self { return true } else { return false } }
  var awaitsFirstText: Bool { if case .pending = self { return true } else { return false } }

  /// The settings row's value for one scout.
  func rowValue(botId: String) -> String {
    switch self {
    case .on(let line) where line.botId == botId: return "On"
    case .pending(let line) where line.botId == botId: return "Send first text"
    default: return "Off"
    }
  }
}

extension CloudServerClient {
  /// Nil from an older server without the route (404).
  func scoutTexts() async throws -> ScoutTexts? {
    do {
      return try decode(ScoutTexts.self, from: try await send("GET", "cloud/scout-texts"))
    } catch Failure.noAccess {
      return nil
    }
  }

  /// Sets texting up, or moves it to another scout (`phone` nil keeps the number).
  func setUpScoutTexts(botId: String, name: String, phone: String?, photo: Data?) async throws -> ScoutTexts {
    var fields: [String: Any] = ["botId": botId, "name": name]
    if let phone { fields["phone"] = phone }
    if let photo { fields["photo"] = photo.base64EncodedString() }
    let body = try JSONSerialization.data(withJSONObject: fields)
    return try decode(ScoutTexts.self, from: try await send("POST", "cloud/scout-texts", body: body, timeout: 30))
  }

  func turnOffScoutTexts() async throws -> ScoutTexts {
    try decode(ScoutTexts.self, from: try await send("DELETE", "cloud/scout-texts", timeout: 30))
  }
}

// MARK: - A text that wakes its computer

/// A text from the person's phone is waking `botId`'s DAEX Cloud computer.
struct ScoutTextWake: Equatable {
  let botId: String
  /// The computer as the scout's resting chat is filed (`botChatFleetKey`).
  let fleetKey: String
  /// By the server's clock.
  let textedAt: Date
  /// By this phone's clock.
  let since: Date
}

extension SyncService {
  /// A computer wakes in about 7 s, so a text has to be seen sooner than that.
  private static let textRead: Duration = .seconds(3)
  /// The same read while another scout is the one texted, or none is.
  private static let textReadIdle: Duration = .seconds(60)
  /// A page opened this soon after a text still says so.
  private static let freshText: TimeInterval = 60
  /// A wake that takes longer was refused or failed: the line ends without a word.
  private static let textWakeLimit: Duration = .seconds(90)
  /// From its open chat to the scout's turn, which says the rest itself.
  static let textWakeOpenGrace: Duration = .seconds(5)

  /// Whether `fleetKey` names the same cloud computer as the active text wake,
  /// matching across `"cloud-saved:<accountKey>"` and `"device:<id>"` transitions
  /// while the scout's computer wakes and joins the account.
  func scoutTextWakeMatches(fleetKey: String?) -> Bool {
    guard let fleetKey, let wake = scoutTextWake else { return false }
    if wake.fleetKey == fleetKey { return true }
    guard let wakeAccountKey = cloudAccountMachineKey(fleetKey: wake.fleetKey)?.lowercased(),
          let targetAccountKey = cloudAccountMachineKey(fleetKey: fleetKey)?.lowercased()
    else { return false }
    return wakeAccountKey == targetAccountKey
  }

  /// The account server wakes a DAEX Cloud scout for a text, and no app is
  /// told: the open page of a resting scout reads when it was last texted,
  /// says it wakes, and follows its computer until it is up. Reading wakes nothing.
  /// Desktop twin: `useScoutTextWake`.
  func watchScoutTextWake(botId: String, fleetKey: String) async {
    // If the scout's key transitioned mid-wake (e.g. "cloud-saved:<key>" -> "device:<id>"),
    // re-key the active wake while preserving its original `textedAt` and `since`.
    if let wake = scoutTextWake, wake.botId == botId, wake.fleetKey != fleetKey {
      scoutTextWake = ScoutTextWake(botId: wake.botId, fleetKey: fleetKey, textedAt: wake.textedAt, since: wake.since)
    }
    var before: ScoutTexts?
    var beforeAccount: UInt64?
    while !Task.isCancelled {
      // A computer that lost its sign-in doesn't answer a text; its own banner says so.
      var signedOut: Bool { cloudServerInstance(fleetKey: fleetKey)?.signedOut == true }
      let account = cloudWakeAccountEpoch
      if beforeAccount != account {
        before = nil
        beforeAccount = account
      }
      if let client = await cloudServerClient(), let texts = try? await client.scoutTexts() {
        guard !Task.isCancelled else { return }
        guard account == cloudWakeAccountEpoch else {
          before = nil
          beforeAccount = nil
          continue
        }
        if !signedOut, let textedAt = newText(before: before, now: texts, botId: botId) {
          // This phone's clock can be off from the server's.
          let since = min(.now, max(textedAt, .now - Self.freshText))
          clearCloudWakeFailure(fleetKey: fleetKey)
          scoutTextWake = ScoutTextWake(botId: botId, fleetKey: fleetKey, textedAt: textedAt, since: since)
          endScoutTextWake(of: botId, after: Self.textWakeLimit - .seconds(Date.now.timeIntervalSince(since)))
        }
        before = texts
      }
      if scoutTextWake?.botId == botId {
        // The chat joins its computer once the account's list says it is up (`CloudLaneAutoConnect`).
        if cloudServerInstance(fleetKey: fleetKey)?.isAwake != true { await refreshCloudServerInstances() }
        if signedOut { endScoutTextWake(of: botId) }
      }
      try? await Task.sleep(for: before?.line?.botId == botId ? Self.textRead : Self.textReadIdle)
    }
  }

  /// When the text that is new in `now` came, or nil.
  private func newText(before: ScoutTexts?, now texts: ScoutTexts, botId: String) -> Date? {
    guard case .on(let line) = texts, line.botId == botId, let textedAt = line.lastTextAt,
          textedAt > scoutTextsDone[botId] ?? .distantPast else { return nil }
    if case .on(let last) = before, last.botId == botId { return textedAt > last.lastTextAt ?? .distantPast ? textedAt : nil }
    return -textedAt.timeIntervalSinceNow < Self.freshText ? textedAt : nil
  }

  /// Its computer opened the chat: the scout's own turn says the rest. It can
  /// have answered already.
  func scoutTextWakeOpened(botId: String, chat: AgentChatSessionSummary) {
    guard let wake = scoutTextWake, wake.botId == botId else { return }
    let answered = chat.status != "active" && (workParsedDate(chat.lastActivityAt) ?? .distantPast) > wake.since
    endScoutTextWake(of: botId, after: answered ? nil : Self.textWakeOpenGrace)
  }

  /// `botId` nil ends it whoever is waking.
  func endScoutTextWake(of botId: String? = nil, after wait: Duration? = nil) {
    guard let wake = scoutTextWake, botId == nil || wake.botId == botId else { return }
    scoutTextWakeEnd?.cancel()
    scoutTextWakeEnd = nil
    guard let wait else {
      scoutTextsDone[wake.botId] = wake.textedAt
      scoutTextWake = nil
      return
    }
    scoutTextWakeEnd = Task { [weak self] in
      try? await Task.sleep(for: wait)
      guard !Task.isCancelled else { return }
      self?.endScoutTextWake()
    }
  }
}

// MARK: - Reading and changing it

/// Texting as the account server answers it: read, watched while the first
/// text is awaited, and changed. Account data: no computer is asked or woken.
@MainActor
final class ScoutTextsModel: ObservableObject {
  /// Nil until read.
  @Published var texts: ScoutTexts?
  /// A change (set up, switch, turn off) is on its way.
  @Published private(set) var busy = false
  /// Why the last change was refused, until the next one.
  @Published var changeError: String?
  /// Why there is nothing to show yet.
  @Published private var readError: String?
  /// The preview screens: nothing is read or sent.
  var isFixture = false
  /// Changes begun, so a read that started before one can't undo its answer.
  private var changes = 0

  var error: String? { changeError ?? (texts == nil ? readError : nil) }

  /// A failed read keeps what was known.
  func read() async {
    guard !isFixture, !busy else { return }
    let before = changes
    do {
      let client = try await accountClient()
      let answer = try await client.scoutTexts()
      guard before == changes else { return }
      if let answer {
        if answer != texts { texts = answer }
      } else {
        readError = "Update \(Brand.name) to text a \(Brand.botNoun)."
      }
    } catch {
      if !Task.isCancelled, texts == nil { readError = Self.sentence(error) }
    }
  }

  /// Reads now, then every 3 s while the first text is awaited.
  func watch() async {
    await read()
    while !isFixture, texts?.awaitsFirstText == true {
      try? await Task.sleep(for: .seconds(3))
      if Task.isCancelled { return }
      await read()
    }
  }

  /// `phone` nil moves texting to this scout and keeps the number. Nil when it was refused (`changeError`).
  @discardableResult
  func setUp(botId: String, name: String, look: BotLook?, phone: String?) async -> ScoutTexts? {
    let photo = look.flatMap { ScoutContact.photo($0) }
    return await change { try await $0.setUpScoutTexts(botId: botId, name: name, phone: phone, photo: photo) }
  }

  func turnOff() async {
    await change { try await $0.turnOffScoutTexts() }
  }

  @discardableResult
  private func change(_ call: (CloudServerClient) async throws -> ScoutTexts) async -> ScoutTexts? {
    guard !isFixture, !busy else { return nil }
    changes += 1
    busy = true
    changeError = nil
    defer { busy = false }
    do {
      let answer = try await call(try await accountClient())
      texts = answer
      return answer
    } catch {
      changeError = Self.sentence(error)
      return nil
    }
  }

  private struct SignedOut: Error {}

  private func accountClient() async throws -> CloudServerClient {
    guard let client = await SyncService.shared?.cloudServerClient() else { throw SignedOut() }
    return client
  }

  /// The server's own sentence, or what to do without one.
  private static func sentence(_ error: Error) -> String {
    switch error {
    case is SignedOut: return "Sign in to \(Brand.name) first."
    case CloudServerClient.Failure.refused(_, let message, _): return message
    case CloudServerClient.Failure.server(_, let message?): return message
    case CloudServerClient.Failure.unauthorized: return "Sign in to \(Brand.name) again."
    default: return "Couldn't reach your \(Brand.name) account. Try again."
    }
  }
}

private struct TextingWatch: ViewModifier {
  @ObservedObject var model: ScoutTextsModel
  @Environment(\.scenePhase) private var scenePhase

  private struct Key: Hashable { let active: Bool; let awaiting: Bool }

  func body(content: Content) -> some View {
    content.task(id: Key(active: scenePhase == .active, awaiting: model.texts?.awaitsFirstText == true)) {
      if scenePhase == .active { await model.watch() }
    }
  }
}

extension View {
  /// Reads texting when this shows or the app comes back, and every 3 s while the first text is awaited.
  func watchesTexting(_ model: ScoutTextsModel) -> some View { modifier(TextingWatch(model: model)) }
}

// MARK: - The contact

enum ScoutContact {
  /// The scout's face on its own softened colour, as a square JPEG: the
  /// contact photo. Nil when it can't be drawn or is over the server's limit.
  @MainActor
  static func photo(_ look: BotLook) -> Data? {
    guard let still = BotArt.still(look.animal, skin: look.skin, small: false) else { return nil }
    let side: CGFloat = 320
    // Room around the face, so a round crop keeps the ears.
    let face = side * 0.78
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    format.opaque = true
    let image = UIGraphicsImageRenderer(size: CGSize(width: side, height: side), format: format).image { context in
      let whole = CGRect(x: 0, y: 0, width: side, height: side)
      UIColor.white.setFill()
      context.fill(whole)
      UIColor(look.tintColor).withAlphaComponent(0.35).setFill()
      context.fill(whole, blendMode: .normal)
      still.draw(in: CGRect(x: (side - face) / 2, y: (side - face) / 2, width: face, height: face))
    }
    guard let data = image.jpegData(compressionQuality: 0.88), data.count <= 96 * 1024 else { return nil }
    return data
  }

  /// The scout's card. Its address and link are its own, so an old card still
  /// calls the same scout; the number is the one texting line and moves.
  @MainActor
  static func contact(_ bot: BotSummary, number: String?) -> CNContact {
    let contact = CNMutableContact()
    contact.givenName = bot.name
    contact.organizationName = Brand.name
    if let number {
      contact.phoneNumbers = [CNLabeledValue(label: CNLabelPhoneNumberiPhone, value: CNPhoneNumber(stringValue: number))]
    }
    contact.emailAddresses = [
      CNLabeledValue(label: Brand.name, value: VoiceCallAddress.address(scoutId: bot.id, name: bot.name) as NSString),
    ]
    contact.urlAddresses = [
      CNLabeledValue(label: "Call in \(Brand.name)", value: VoiceCallTarget.scout(botId: bot.id).webLink.absoluteString as NSString),
    ]
    contact.imageData = photo(bot.look)
    return contact
  }
}

/// Apple's own New Contact card, filled in.
struct NewContactSheet: UIViewControllerRepresentable {
  let contact: CNContact
  let onDone: () -> Void

  func makeCoordinator() -> Coordinator { Coordinator(onDone: onDone) }

  func makeUIViewController(context: Context) -> UINavigationController {
    let card = CNContactViewController(forNewContact: contact)
    card.contactStore = CNContactStore()
    card.delegate = context.coordinator
    return UINavigationController(rootViewController: card)
  }

  func updateUIViewController(_ controller: UINavigationController, context: Context) {}

  final class Coordinator: NSObject, CNContactViewControllerDelegate {
    let onDone: () -> Void
    init(onDone: @escaping () -> Void) { self.onDone = onDone }
    func contactViewController(_ viewController: CNContactViewController, didCompleteWith contact: CNContact?) { onDone() }
  }
}

// MARK: - The page

struct BotTextingPage: View {
  let bot: BotSummary
  @ObservedObject var model: ScoutTextsModel
  @Environment(\.scoutTextingAsk) private var ask

  @ObservedObject private var store = BotsStore.shared
  @Environment(\.openURL) private var openURL
  @State private var confirmingOff = false
  @State private var addingContact = false

  var body: some View {
    ADESettingsPage(title: BotSettingsRoute.texting.title, subtitle: BotSettingsRoute.texting.subtitle) {
      switch model.texts {
      case .off: inChat("Set it up")
      case .pending(let line) where line.botId == bot.id: inChat("Finish in chat")
      case .on(let line) where line.botId == bot.id: turnedOn(line)
      case .pending(let line), .on(let line): otherScout(line)
      case .hidden, nil: EmptyView()
      }
      if let error = model.error { ADESettingsNotice(message: error, tone: .crit) }
    }
    .watchesTexting(model)
    .sheet(isPresented: $addingContact) {
      if let line = model.texts?.line {
        NewContactSheet(contact: ScoutContact.contact(bot, number: line.number)) { addingContact = false }
          .ignoresSafeArea()
      }
    }
    .alert("Turn off texting?", isPresented: $confirmingOff) {
      Button("Cancel", role: .cancel) {}
      Button("Turn off", role: .destructive) { Task { await model.turnOff() } }
    } message: {
      Text("This number stops working. You can set it up again.")
    }
  }

  private func inChat(_ title: String) -> some View {
    ADESettingsSection("Text \(bot.name) from iMessage", hint: ask.blocked ?? "\(bot.name) sets it up with you in the chat.") {
      wideButton(title, symbol: "message.fill", disabled: ask.run == nil) { ask.run?() }
    }
  }

  private func turnedOn(_ line: ScoutTexts.Line) -> some View {
    VStack(alignment: .leading, spacing: 20) {
      wideButton("Text \(bot.name)", symbol: "message.fill") { if let link = line.link { openURL(link) } }
      ADESettingsRows {
        ADESettingsValueRow(title: "Number", value: Self.shown(line.number), hint: line.problem?.line ?? "Works from your number ending in \(line.phoneLast4)")
        ADESettingsActionRow(title: "Add to Contacts", symbol: "person.crop.circle.badge.plus") { addingContact = true }
        ADESettingsActionRow(title: model.busy ? "Turning off…" : "Turn off", symbol: "xmark.circle", destructive: true, disabled: model.busy) { confirmingOff = true }
      }
    }
  }

  private func otherScout(_ line: ScoutTexts.Line) -> some View {
    let name = store.bot(line.botId)?.name ?? "another \(Brand.botNoun)"
    return ADESettingsSection("You text \(name)", hint: ask.blocked ?? "One \(Brand.botNoun) at a time. The number stays the same.") {
      wideButton(model.busy ? "Switching…" : "Text \(bot.name) instead", disabled: ask.blocked != nil) {
        Task { await model.setUp(botId: bot.id, name: bot.name, look: bot.look, phone: nil) }
      }
    }
  }

  private func wideButton(_ title: String, symbol: String? = nil, disabled: Bool = false, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      HStack(spacing: 8) {
        if model.busy { ProgressView().controlSize(.small).tint(.white) } else if let symbol { Image(systemName: symbol) }
        Text(title)
      }
    }
    .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true, brand: bot.look.tintColor))
    .disabled(disabled || model.busy)
  }

  /// `+14155550142` as `+1 (415) 555-0142`; any other country as it is.
  private static func shown(_ number: String) -> String {
    let digits = Array(number.dropFirst(2))
    guard number.hasPrefix("+1"), digits.count == 10 else { return number }
    return "+1 (\(String(digits[0..<3]))) \(String(digits[3..<6]))-\(String(digits[6...]))"
  }
}

// MARK: - Asking the scout

/// Asking the scout, in its chat, to set texting up: its card comes there.
struct ScoutTextingAsk {
  /// Nil while it can't be asked.
  var run: (@MainActor () -> Void)?
  /// Why not, in a few words.
  var blocked: String?
}

extension ScoutTextingAsk {
  /// `sessionId`: the scout's open chat. Not before its first chat, and not on
  /// a computer whose DAEX is too old to text. Desktop twin: `useScoutTextingAsk`.
  init(bot: BotSummary, home: BotHomeView, sessionId: String?, send: @escaping @MainActor (String) -> Void) {
    let texts = bot.status?.texts == true
    if home.offline {
      blocked = "\(home.label) is off"
    } else if sessionId == nil || (home.kind == .cloud && !texts) {
      blocked = "Say hi to \(bot.name) first"
    } else if !texts {
      blocked = "Update \(Brand.name) on \(home.label) first"
    } else if let sessionId {
      run = { send(sessionId) }
    }
  }

  /// Sends it as the person. The sentence to show when that didn't work.
  @MainActor
  static func send(_ sessionId: String, sync: SyncService) async -> String? {
    do {
      do {
        try await sync.sendChatMessage(sessionId: sessionId, text: ScoutTexts.ask)
      } catch where workChatErrorIndicatesActiveTurn(error) {
        try await sync.steerChatSession(sessionId: sessionId, text: ScoutTexts.ask)
      }
      ADEHaptics.success()
      return nil
    } catch {
      ADEHaptics.error()
      return error.localizedDescription
    }
  }
}

private struct ScoutTextingAskKey: EnvironmentKey {
  static let defaultValue = ScoutTextingAsk()
}

extension EnvironmentValues {
  var scoutTextingAsk: ScoutTextingAsk {
    get { self[ScoutTextingAskKey.self] }
    set { self[ScoutTextingAskKey.self] = newValue }
  }
}

/// The one-time note at the top of a scout's profile, until texting is on or it
/// is closed: a lock screen with the scout's first text on it.
struct BotTextingNote: View {
  /// Set once it is closed: then nothing is read for it either.
  static let dismissedKey = "ade.scouts.textingNote.dismissed"

  let bot: BotSummary
  let texts: ScoutTexts?
  @Environment(\.scoutTextingAsk) private var ask
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @SavedSetting(Self.dismissedKey) private var dismissed = false
  @State private var arrived = false

  var body: some View {
    if let run = ask.run, !dismissed, texts?.isOff == true {
      VStack(spacing: 10) {
        TimelineView(.everyMinute) { timeline in
          Text(timeline.date, format: .dateTime.hour(.defaultDigits(amPM: .omitted)).minute())
            .font(.system(size: 60, weight: .semibold))
            .foregroundStyle(.white)
            .accessibilityHidden(true)
        }
        Button(action: run) {
          VStack(alignment: .trailing, spacing: 10) {
            push
            Text("Set it up").textBubble(mine: true).padding(.trailing, 8)
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Set up texting \(bot.name) from iMessage")
        .accessibilityAddTraits(.isButton)
      }
      .padding(.horizontal, 12)
      .padding(.top, 10)
      .padding(.bottom, 14)
      .frame(maxWidth: .infinity)
      .background { TextingSky() }
      .clipShape(RoundedRectangle(cornerRadius: 30, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 30, style: .continuous).strokeBorder(.white.opacity(0.16), lineWidth: 1))
      .overlay(alignment: .topTrailing) { TextingCloseButton(label: "Close") { dismissed = true }.padding(4) }
      .padding(.bottom, 18)
      .onAppear {
        withAnimation(reduceMotion ? nil : .spring(response: 0.5, dampingFraction: 0.68).delay(0.35)) { arrived = true }
      }
    }
  }

  /// The notification, as iOS draws one.
  private var push: some View {
    HStack(spacing: 10) {
      BotAvatarView(look: bot.look, size: 42, state: .idle)
        .overlay(alignment: .bottomTrailing) {
          Image(systemName: "message.fill")
            .font(.system(size: 9))
            .foregroundStyle(.white)
            .frame(width: 18, height: 18)
            .background(Color.green.gradient, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
            .offset(x: 4, y: 3)
        }
      VStack(alignment: .leading, spacing: 1) {
        Text(bot.name).font(.subheadline.weight(.semibold)).lineLimit(1)
        Text("I'm on iMessage now!").font(.subheadline)
      }
      Spacer(minLength: 0)
      Text("now").font(.footnote).opacity(0.55).frame(maxHeight: .infinity, alignment: .top)
    }
    .fixedSize(horizontal: false, vertical: true)
    .foregroundStyle(TextingColor.ink)
    .padding(.horizontal, 14)
    .padding(.vertical, 12)
    .background(.white.opacity(0.82), in: RoundedRectangle(cornerRadius: 24, style: .continuous))
    .scaleEffect(arrived ? 1 : 0.86)
    .offset(y: arrived ? 0 : -26)
    .opacity(arrived ? 1 : 0)
  }
}
