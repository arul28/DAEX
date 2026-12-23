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
  case off
  case pending(Line)
  case on(Line)

  private enum CodingKeys: String, CodingKey { case state, botId, number, phoneLast4, link, problem }
  private struct RawProblem: Decodable { var kind: String }

  /// A state this app doesn't know shows nothing.
  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    func line() throws -> Line {
      Line(
        botId: try c.decode(String.self, forKey: .botId),
        number: try c.decode(String.self, forKey: .number),
        phoneLast4: try c.decode(String.self, forKey: .phoneLast4),
        link: URL(string: try c.decode(String.self, forKey: .link)),
        problem: (try? c.decodeIfPresent(RawProblem.self, forKey: .problem)).flatMap { Problem(rawValue: $0.kind) }
      )
    }
    switch try c.decode(String.self, forKey: .state) {
    case "off": self = .off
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

  @MainActor
  static func contact(_ bot: BotSummary, number: String) -> CNContact {
    let contact = CNMutableContact()
    contact.givenName = bot.name
    contact.organizationName = Brand.name
    contact.phoneNumbers = [CNLabeledValue(label: CNLabelPhoneNumberiPhone, value: CNPhoneNumber(stringValue: number))]
    contact.imageData = photo(bot.look)
    return contact
  }
}

/// Apple's own New Contact card, filled in.
private struct NewContactSheet: UIViewControllerRepresentable {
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
  @ObservedObject var model: BotPageModel
  /// Asks the scout in its chat, and shows the chat.
  @Environment(\.askScoutForTexting) private var ask
  @Environment(\.scoutTextingBlocked) private var blocked

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var store = BotsStore.shared
  @Environment(\.openURL) private var openURL
  @Environment(\.scenePhase) private var scenePhase
  @State private var busy = false
  @State private var error: String?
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
      if let error { ADESettingsNotice(message: error, tone: .crit) }
    }
    .task(id: scenePhase) { await watch() }
    .sheet(isPresented: $addingContact) {
      if let line = model.texts?.line {
        NewContactSheet(contact: ScoutContact.contact(bot, number: line.number)) { addingContact = false }
          .ignoresSafeArea()
      }
    }
    .alert("Turn off texting?", isPresented: $confirmingOff) {
      Button("Cancel", role: .cancel) {}
      Button("Turn off", role: .destructive) { run { try await $0.turnOffScoutTexts() } }
    } message: {
      Text("This number stops working. You can set it up again.")
    }
  }

  private func inChat(_ title: String) -> some View {
    ADESettingsSection("Text \(bot.name) from iMessage", hint: blocked ?? "\(bot.name) sets it up with you in the chat.") {
      wideButton(title, symbol: "message.fill", disabled: ask == nil) { ask?() }
    }
  }

  private func turnedOn(_ line: ScoutTexts.Line) -> some View {
    VStack(alignment: .leading, spacing: 20) {
      wideButton("Text \(bot.name)", symbol: "message.fill") { if let link = line.link { openURL(link) } }
      ADESettingsRows {
        ADESettingsValueRow(title: "Number", value: Self.shown(line.number), hint: "Works from your number ending in \(line.phoneLast4)")
        ADESettingsActionRow(title: "Add to Contacts", symbol: "person.crop.circle.badge.plus") { addingContact = true }
        ADESettingsActionRow(title: busy ? "Turning off…" : "Turn off", symbol: "xmark.circle", destructive: true, disabled: busy) { confirmingOff = true }
      }
    }
  }

  private func otherScout(_ line: ScoutTexts.Line) -> some View {
    let name = store.bot(line.botId)?.name ?? "another \(Brand.botNoun)"
    return ADESettingsSection("You text \(name)", hint: blocked ?? "One \(Brand.botNoun) at a time. The number stays the same.") {
      wideButton(busy ? "Switching…" : "Text \(bot.name) instead", disabled: blocked != nil) { moveHere() }
    }
  }

  private func wideButton(_ title: String, symbol: String? = nil, disabled: Bool = false, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      HStack(spacing: 8) {
        if busy { ProgressView().controlSize(.small).tint(.white) } else if let symbol { Image(systemName: symbol) }
        Text(title)
      }
    }
    .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true, brand: bot.look.tintColor))
    .disabled(disabled || busy)
  }

  /// Reads when the page opens or the app comes back, and every 3 s while the first text is awaited.
  private func watch() async {
    guard scenePhase == .active, !model.isFixture else { return }
    await model.loadTexts(sync: syncPublishes.service)
    while !Task.isCancelled, case .pending = model.texts {
      try? await Task.sleep(nanoseconds: 3_000_000_000)
      if !Task.isCancelled { await model.loadTexts(sync: syncPublishes.service) }
    }
  }

  private func moveHere() {
    let photo = ScoutContact.photo(bot.look)
    run { try await $0.setUpScoutTexts(botId: bot.id, name: bot.name, phone: nil, photo: photo) }
  }

  private func run(_ call: @escaping (CloudServerClient) async throws -> ScoutTexts) {
    guard !busy, !model.isFixture else { return }
    busy = true
    error = nil
    Task { @MainActor in
      defer { busy = false }
      do {
        guard let client = await syncPublishes.service.cloudServerClient() else {
          error = "Sign in to \(Brand.name) first."
          return
        }
        model.texts = try await call(client)
        if case .pending = model.texts { await watch() }
      } catch let failure as CloudServerClient.Failure {
        error = failure.scoutTextsSentence
      } catch let failure {
        error = failure.localizedDescription
      }
    }
  }

  /// `+14155550142` as `+1 (415) 555-0142`; any other country as it is.
  static func shown(_ number: String) -> String {
    let digits = Array(number.dropFirst(2))
    guard number.hasPrefix("+1"), digits.count == 10 else { return number }
    return "+1 (\(String(digits[0..<3]))) \(String(digits[3..<6]))-\(String(digits[6...]))"
  }
}

extension CloudServerClient.Failure {
  /// The server's own sentence, or what to do without one.
  var scoutTextsSentence: String {
    switch self {
    case .refused(_, let message, _): return message
    case .server(_, let message): return message ?? "Couldn't reach your \(Brand.name) account. Try again."
    case .unauthorized: return "Sign in to \(Brand.name) again."
    default: return "Couldn't reach your \(Brand.name) account. Try again."
    }
  }
}

// MARK: - Asking the scout

private struct AskScoutForTextingKey: EnvironmentKey {
  static let defaultValue: (@MainActor () -> Void)? = nil
}

private struct ScoutTextingBlockedKey: EnvironmentKey {
  static let defaultValue: String? = nil
}

extension EnvironmentValues {
  /// Why texting can't be set up here now, in a few words. Nil when it can.
  var scoutTextingBlocked: String? {
    get { self[ScoutTextingBlockedKey.self] }
    set { self[ScoutTextingBlockedKey.self] = newValue }
  }

  /// Sends the scout "Set up texting…" as the person and shows its chat. Nil where its chat can't take it.
  var askScoutForTexting: (@MainActor () -> Void)? {
    get { self[AskScoutForTextingKey.self] }
    set { self[AskScoutForTextingKey.self] = newValue }
  }
}

/// The one-time note at the top of a scout's profile, until texting is on or it
/// is closed: a lock screen with the scout's first text on it.
struct BotTextingNote: View {
  let bot: BotSummary
  let texts: ScoutTexts?
  @Environment(\.askScoutForTexting) private var ask
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @AppStorage("ade.scouts.textingNote.dismissed") private var dismissed = false
  @State private var arrived = false

  var body: some View {
    if let ask, !dismissed, texts == .off {
      VStack(spacing: 10) {
        TimelineView(.everyMinute) { timeline in
          Text(timeline.date, format: .dateTime.hour(.defaultDigits(amPM: .omitted)).minute())
            .font(.system(size: 60, weight: .semibold))
            .foregroundStyle(.white)
            .accessibilityHidden(true)
        }
        Button(action: ask) {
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
