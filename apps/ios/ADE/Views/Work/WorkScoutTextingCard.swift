import SwiftUI

// The texting setup card a scout raises (`daex scouts texting setup`; desktop
// `ScoutTextingCard.tsx`, `shared/scoutTexting.ts`), drawn as the text thread
// it turns into. The scout asks, and the person types their number into their
// own bubble, then sends the first text from this iPhone. Both go from this app
// to the account, never through the scout. The scout's computer closes the card
// once the first text is in.

struct WorkScoutTextingCardModel: Hashable {
  let botId: String
  let name: String
}

func workReadScoutTextingCard(_ request: [String: Any]) -> WorkScoutTextingCardModel? {
  guard let metadata = request["providerMetadata"] as? [String: Any],
        let raw = metadata["scoutTextingRequest"] as? [String: Any],
        let botId = raw["botId"] as? String, !botId.isEmpty,
        let name = raw["name"] as? String, !name.isEmpty
  else { return nil }
  return WorkScoutTextingCardModel(botId: botId, name: name)
}

struct WorkScoutTextingCard: View {
  let card: WorkScoutTextingCardModel
  let busy: Bool
  let onDecline: @MainActor () async -> Void
  /// Previews only: shown as it is, nothing is read or sent.
  var fixture: ScoutTexts? = nil
  var fixtureLook: BotLook? = nil

  @ObservedObject private var store = BotsStore.shared
  @Environment(\.openURL) private var openURL
  @Environment(\.scenePhase) private var scenePhase
  @State private var texts: ScoutTexts?
  @State private var phone = ""
  @State private var changingNumber = false
  @State private var working = false
  @State private var error: String?
  @FocusState private var phoneFocused: Bool

  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var bot: BotSummary? { store.bot(card.botId) }
  private var look: BotLook? { fixtureLook ?? bot?.look }
  private var name: String { bot?.name ?? card.name }

  private enum Step: Equatable {
    case loading, closed, on
    case number
    case firstText(ScoutTexts.Line)
    case elsewhere(ScoutTexts.Line)
  }

  private var step: Step {
    switch fixture ?? texts {
    case nil: return .loading
    case .hidden: return .closed
    case .off: return .number
    case .on(let line): return line.botId == card.botId ? .on : .elsewhere(line)
    case .pending(let line):
      if line.botId != card.botId { return .elsewhere(line) }
      return changingNumber ? .number : .firstText(line)
    }
  }

  /// What the scout says now. Nil: typing.
  private var words: String? {
    if let error { return error }
    if working { return nil }
    switch step {
    case .loading: return nil
    case .closed: return "Texting isn't open to new people right now."
    case .on: return "There you are! Text me any time."
    case .number: return "What's your number? I'll only answer you."
    case .firstText(let line): return line.problem?.line ?? "Now hit send in Messages."
    case .elsewhere(let line): return "You're texting \(store.bot(line.botId)?.name ?? "another \(Brand.botNoun)"). Want me instead?"
    }
  }

  private var mood: BotAvatarState {
    if step == .on { return .done }
    if error != nil { return .failed }
    if case .firstText(let line) = step, line.problem != nil { return .failed }
    return working ? .thinking : .idle
  }

  var body: some View {
    VStack(alignment: .trailing, spacing: 12) {
      if case .firstText(let line) = step { sentNumber(line) }
      HStack(alignment: .bottom, spacing: 4) {
        if let look {
          BotAvatarView(look: look, size: 138, state: mood, playKey: step == .on ? 1 : 0)
            .background { if step == .on { TextingBurst() } }
            .accessibilityHidden(true)
        }
        ScoutBubble(words: words).padding(.bottom, 36)
        Spacer(minLength: 0)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      reply
    }
    .animation(reduceMotion ? nil : .spring(response: 0.42, dampingFraction: 0.74), value: step)
    .padding(.leading, 10)
    .padding(.trailing, 18)
    .padding(.top, sentRowShown ? 44 : 18)
    .padding(.bottom, 18)
    .background { TextingSky() }
    .clipShape(RoundedRectangle(cornerRadius: 28, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 28, style: .continuous).strokeBorder(.white.opacity(0.16), lineWidth: 1))
    .overlay(alignment: .topTrailing) {
      TextingCloseButton(label: "Not now") { Task { await onDecline() } }.disabled(busy).padding(4)
    }
    .sensoryFeedback(.success, trigger: step == .on) { _, on in on }
    .task(id: scenePhase) { await watch() }
    .accessibilityElement(children: .contain)
    .accessibilityLabel("Text \(name) from iMessage")
  }

  /// The person's side of the thread: the number, or the one thing to tap.
  @ViewBuilder
  private var reply: some View {
    switch step {
    case .number:
      HStack(spacing: 8) {
        TextField("", text: $phone, prompt: Text("Your iPhone's number").foregroundStyle(.white.opacity(0.72)))
          .keyboardType(.phonePad)
          .textContentType(.telephoneNumber)
          .focused($phoneFocused)
          .tint(.white)
          .disabled(working)
          .accessibilityLabel("Your iPhone's number")
          .onChange(of: phone) { before, next in
            let shaped = workTypedPhoneNumber(before: before, next: next)
            if shaped != next { phone = shaped }
            error = nil
          }
        Button {
          phoneFocused = false
          setUp(phone: phone.trimmingCharacters(in: .whitespaces))
        } label: {
          Image(systemName: "arrow.up")
            .font(.system(size: 16, weight: .bold))
            .foregroundStyle(TextingColor.mine)
            .frame(width: 34, height: 34)
            .background(.white.opacity(canSend ? 1 : 0.45), in: Circle())
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!canSend)
        .accessibilityLabel("Send")
        .padding(.vertical, -6)
        .padding(.trailing, -10)
      }
      .textBubble(mine: true)
      .contentShape(Rectangle())
      .onTapGesture { phoneFocused = true }
      .textBubbleArrival(mine: true, reduceMotion: reduceMotion)
    case .firstText(let line):
      bubbleButton("Open Messages") { if let link = line.link { openURL(link) } }
    case .elsewhere:
      bubbleButton("Switch to \(name)") { setUp(phone: nil) }
    case .loading, .closed, .on:
      EmptyView()
    }
  }

  /// The sent number sits at the top right, under the close button.
  private var sentRowShown: Bool {
    if case .firstText = step { return true }
    return false
  }

  private var canSend: Bool { !working && !phone.trimmingCharacters(in: .whitespaces).isEmpty }

  private func sentNumber(_ line: ScoutTexts.Line) -> some View {
    HStack(spacing: 10) {
      Button("Change") {
        error = nil
        changingNumber = true
      }
      .buttonStyle(.plain)
      .font(.subheadline.weight(.medium))
      .foregroundStyle(.white.opacity(0.85))
      .frame(minWidth: 44, minHeight: 44)
      Text("••• ••• \(line.phoneLast4)")
        .textBubble(mine: true)
        .accessibilityLabel("Your number ends in \(line.phoneLast4)")
    }
    .textBubbleArrival(mine: true, reduceMotion: reduceMotion)
  }

  private func bubbleButton(_ title: String, action: @escaping () -> Void) -> some View {
    Button(action: action) { Text(title).textBubble(mine: true) }
      .buttonStyle(.plain)
      .disabled(working)
      .textBubbleArrival(mine: true, reduceMotion: reduceMotion)
  }

  /// Reads when the card shows or the app comes back, and every 3 s while the first text is awaited.
  private func watch() async {
    guard fixture == nil, scenePhase == .active else { return }
    await read()
    while !Task.isCancelled, case .pending = texts {
      try? await Task.sleep(nanoseconds: 3_000_000_000)
      if !Task.isCancelled { await read() }
    }
  }

  private func read() async {
    do {
      guard let client = await SyncService.shared?.cloudServerClient() else {
        error = "Sign in to \(Brand.name) first."
        return
      }
      guard let answer = try await client.scoutTexts() else {
        error = "Update \(Brand.name) to text a \(Brand.botNoun)."
        return
      }
      if !working { texts = answer }
      error = nil
    } catch is CancellationError {
      return
    } catch let failure {
      // A failed re-read keeps the step on screen.
      if texts == nil, !Task.isCancelled { error = Self.sentence(failure) }
    }
  }

  /// One tap: sets it up, then opens Messages with the first text typed.
  private func setUp(phone: String?) {
    guard !working, fixture == nil else { return }
    working = true
    error = nil
    let photo = look.flatMap { ScoutContact.photo($0) }
    Task { @MainActor in
      defer { working = false }
      do {
        guard let client = await SyncService.shared?.cloudServerClient() else {
          error = "Sign in to \(Brand.name) first."
          return
        }
        let answer = try await client.setUpScoutTexts(botId: card.botId, name: name, phone: phone, photo: photo)
        texts = answer
        changingNumber = false
        if case .pending(let line) = answer, let link = line.link {
          openURL(link)
          Task { await watch() }
        }
      } catch let failure {
        error = Self.sentence(failure)
      }
    }
  }

  private static func sentence(_ error: Error) -> String {
    (error as? CloudServerClient.Failure)?.scoutTextsSentence ?? error.localizedDescription
  }
}
