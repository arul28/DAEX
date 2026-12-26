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
  /// Previews only: the scout isn't in the store.
  private let fixtureLook: BotLook?

  @StateObject private var texting: ScoutTextsModel
  @ObservedObject private var store = BotsStore.shared
  @Environment(\.openURL) private var openURL
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var phone = ""
  @State private var changingNumber = false
  @FocusState private var phoneFocused: Bool

  init(card: WorkScoutTextingCardModel, busy: Bool, onDecline: @escaping @MainActor () async -> Void, texting: ScoutTextsModel? = nil, fixtureLook: BotLook? = nil) {
    self.card = card
    self.busy = busy
    self.onDecline = onDecline
    self.fixtureLook = fixtureLook
    _texting = StateObject(wrappedValue: texting ?? ScoutTextsModel())
  }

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
    switch texting.texts {
    case nil: return .loading
    case .hidden: return .closed
    case .off: return .number
    case .on(let line): return line.botId == card.botId ? .on : .elsewhere(line)
    case .pending(let line):
      if line.botId != card.botId { return .elsewhere(line) }
      return changingNumber ? .number : .firstText(line)
    }
  }

  /// Why the last try didn't work, until they start another.
  private var problem: ScoutTexts.Problem? {
    switch step {
    case .firstText(let line): return line.problem
    case .number:
      if phone.isEmpty, case .off(let problem) = texting.texts { return problem }
      return nil
    default: return nil
    }
  }

  /// What the scout says now. Nil: typing.
  private var words: String? {
    if let error = texting.error { return error }
    if texting.busy { return nil }
    if let problem { return problem.line }
    switch step {
    case .loading: return nil
    case .closed: return "Texting isn't open to new people right now."
    case .on: return "There you are! Text me any time."
    case .number: return "What's your number? I'll only answer you."
    case .firstText: return "Now hit send in Messages."
    case .elsewhere(let line): return "You're texting \(store.bot(line.botId)?.name ?? "another \(Brand.botNoun)"). Want me instead?"
    }
  }

  private var mood: BotAvatarState {
    if step == .on { return .done }
    if texting.error != nil || problem != nil { return .failed }
    return texting.busy ? .thinking : .idle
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
    .watchesTexting(texting)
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
          .disabled(texting.busy)
          .accessibilityLabel("Your iPhone's number")
          .onChange(of: phone) { before, next in
            let shaped = workTypedPhoneNumber(before: before, next: next)
            if shaped != next { phone = shaped }
            texting.changeError = nil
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

  private var canSend: Bool { !texting.busy && !phone.trimmingCharacters(in: .whitespaces).isEmpty }

  private func sentNumber(_ line: ScoutTexts.Line) -> some View {
    HStack(spacing: 10) {
      Button("Change") {
        texting.changeError = nil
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
      .disabled(texting.busy)
      .textBubbleArrival(mine: true, reduceMotion: reduceMotion)
  }

  /// One tap: sets it up, then opens Messages with the first text typed.
  private func setUp(phone: String?) {
    Task {
      guard let answer = await texting.setUp(botId: card.botId, name: name, look: look, phone: phone) else { return }
      changingNumber = false
      if case .pending(let line) = answer, let link = line.link { openURL(link) }
    }
  }
}
