import OSLog
import SwiftUI
import UIKit

// An agent's size request in its chat (`cloud_tier_request`,
// `shared/cloudTierRequest.ts`): the phone's side of the desktop's
// `CloudTierRequestCard`. The person answers here; the answer goes to the
// chat's own machine (`cloud.tier_request_answer`), which marks the card
// answered for every surface and tells the agent. The change itself runs with
// the phone's own sign-in on the account server (`CloudServerClient`), as the
// ADE Cloud page's size change does. The server can't hold a resize until the
// agent is idle, so the phone offers "Do it now" and "Keep the size".

private let tierRequestLog = Logger(subsystem: "com.ade.ios", category: "cloud-tier-request")

let cloudTierRequestVariant = "cloud_tier_request"

/// The request a `cloud_tier_request` card carries (`cloudTierRequestOfCard`),
/// or nil for any other card or one missing its ids.
struct WorkCloudTierRequestFacts: Equatable {
  let requestId: String
  let instanceId: String
  let computerName: String
  /// Keys of the two sizes (`cloudSizeKey`): a tier, or a shape id for a size with none, as the rows' details say.
  /// The machine leaves out a size it doesn't know the computer by: `cloudSizeChange` then goes by the computer.
  let fromSizeKey: String?
  let fromLabel: String?
  let toSizeKey: String
  let toLabel: String
  let reason: String
  /// The size row's words as the agent's machine wrote them: "1 credit an hour on Medium (4 now)".
  let rateText: String?
  /// What the card says the person answered (`idle`, `now`, `dismiss`); nil while it still asks.
  let answer: String?
  /// How the change ended as the card says (`online`, `failed`, `cancelled`); nil before it ends.
  let outcome: String?

  init?(_ card: WorkAdeCardModel) {
    guard card.variant == cloudTierRequestVariant, card.id.hasPrefix("cloud-tier-request:") else { return nil }
    func row(_ key: String) -> WorkAdeCardRow? { card.rows.first { $0.key == key } }
    let requestId = String(card.id.dropFirst("cloud-tier-request:".count))
    guard !requestId.isEmpty,
          let computer = row("tier_request_computer"), let instanceId = computer.detail.flatMap({ nonEmptyTrimmed($0) }),
          let size = row("tier_request_size"), let sizeId = size.detail.flatMap({ nonEmptyTrimmed($0) }) else { return nil }
    self.requestId = requestId
    self.instanceId = instanceId
    computerName = computer.text
    toSizeKey = cloudSizeKey(shapeId: nil, sizeId: sizeId) ?? sizeId
    toLabel = row("tier_request_to_label").flatMap { nonEmptyTrimmed($0.text) } ?? sizeId
    let from = row("tier_request_from")
    fromSizeKey = cloudSizeKey(shapeId: nil, sizeId: from?.detail)
    fromLabel = from.map { $0.text.hasPrefix("Now ") ? String($0.text.dropFirst(4)) : $0.text }
    reason = row("tier_request_reason")?.text ?? ""
    // An older machine's row starts "To Medium, …"; the rates are then in the label only.
    rateText = size.text.hasPrefix("To ") ? nil : nonEmptyTrimmed(size.text)
    let answered = row("tier_request_answer")?.detail
    answer = ["idle", "now", "dismiss"].contains(answered ?? "") ? answered : nil
    let ended = row("tier_request_outcome")?.detail
    outcome = ["online", "failed", "cancelled"].contains(ended ?? "") ? ended : nil
  }
}

/// What the phone did with one request, while the card's own answer is on its way.
enum WorkCloudTierRequestRun: Equatable {
  /// The answer or the change is on its way; the sentence says which.
  case working(String)
  /// It went through here: the sentence until the card says so itself.
  case done(String)
  case failed(String)
}

/// The phone's answers to size requests, by request: a change runs on after
/// its card scrolls away, and two taps never start two changes.
@MainActor
final class WorkCloudTierRequestRuns: ObservableObject {
  static let shared = WorkCloudTierRequestRuns()

  @Published private(set) var runs: [String: WorkCloudTierRequestRun] = [:]
  /// The computers read here, by id: for a card whose computer isn't in the phone's list.
  @Published private(set) var computers: [String: CloudServerInstance] = [:]
  /// The computers a change of this phone runs on: one change of a computer at a time.
  private var changing: Set<String> = []
  /// How often the person answered each request here: a report of an older answer stops at a newer one.
  private var answerCounts: [String: Int] = [:]

  /// A chat the phone couldn't tell how its change ended is tried again after
  /// these waits: its computer restarts, or (a move) the chat shows up on the
  /// new computer once the phone's machine list has it.
  private let tellRetrySeconds: [UInt64] = [15, 30, 60, 120, 180, 240]
  private let pollSeconds: UInt64 = 5
  private let moveWaitMaxSeconds: Double = 30 * 60
  private let resizeWaitMaxSeconds: Double = 10 * 60

  func isWorking(_ requestId: String) -> Bool {
    if case .working = runs[requestId] { return true }
    return false
  }

  /// Reads a computer whose kind a card can't tell, so it can say restart or move.
  func readComputer(_ instanceId: String) async {
    guard computers[instanceId] == nil, let client = await SyncService.shared?.cloudServerClient(),
          let box = try? await client.instance(instanceId) else { return }
    computers[instanceId] = box
  }

  /// Keep the size: the agent is told, on the chat's own machine.
  func keepSize(_ facts: WorkCloudTierRequestFacts, sessionId: String) async {
    guard !isWorking(facts.requestId), let sync = SyncService.shared else { return }
    answerCounts[facts.requestId, default: 0] += 1
    runs[facts.requestId] = .working("Telling the agent…")
    do {
      try await sync.answerCloudTierRequest(chatSessionId: sessionId, requestId: facts.requestId, answer: "dismiss")
      runs[facts.requestId] = .done("You kept \(facts.computerName) at its size.")
      ADEHaptics.success()
    } catch {
      tierRequestLog.notice("tier_request answer=dismiss failed error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
      runs[facts.requestId] = .failed("\(Brand.name) couldn't tell the agent: \(cloudWithoutStop(error.localizedDescription)).")
      ADEHaptics.error()
    }
  }

  /// Do it now: the agent hears the yes on its chat's machine, the change runs
  /// on the account server with the phone's sign-in (a resize, or a move to
  /// the other kind), and the chat hears how it ended. Again after a failed
  /// change: the card's yes stands, and the new end is told. `said` is what the
  /// card called the change when it was tapped: a move it didn't announce never starts.
  func changeNow(_ facts: WorkCloudTierRequestFacts, sessionId: String, said: CloudSizeChange?) async {
    guard !isWorking(facts.requestId), let sync = SyncService.shared else { return }
    guard !changing.contains(facts.instanceId) else {
      runs[facts.requestId] = .failed("Another change of this computer is already running. Follow it on the \(Brand.cloudName) page.")
      return
    }
    var background = UIBackgroundTaskIdentifier.invalid
    background = UIApplication.shared.beginBackgroundTask(withName: "ade.cloud.tier-request") {
      UIApplication.shared.endBackgroundTask(background)
      background = .invalid
    }
    defer {
      if background != .invalid { UIApplication.shared.endBackgroundTask(background) }
    }
    changing.insert(facts.instanceId)
    let ended = await runChange(facts, sessionId: sessionId, said: said, sync: sync)
    // Free for another try at once: the report below can take minutes.
    changing.remove(facts.instanceId)
    guard let ended else { return }
    let answerCount = answerCounts[facts.requestId]
    await tellEnd(sync: sync, facts: facts, sessionId: sessionId, end: ended) { [weak self] in
      self?.answerCounts[facts.requestId] == answerCount
    }
  }

  /// The change itself, and what the card says of it. Nil when there is no end to tell the chat:
  /// nothing started, or the server still works on it.
  private func runChange(_ facts: WorkCloudTierRequestFacts, sessionId: String, said: CloudSizeChange?, sync: SyncService) async -> CloudTierRequestEnd? {
    runs[facts.requestId] = .working("Starting the change…")
    func refuse(_ sentence: String) -> CloudTierRequestEnd? {
      runs[facts.requestId] = .failed(sentence)
      ADEHaptics.error()
      return nil
    }

    guard let client = await sync.cloudServerClient() else { return refuse("Sign in to \(Brand.name), then try again.") }
    let account: CloudPhoneAccount?
    if let known = AccountCloudStore.shared.account {
      account = known
    } else {
      account = try? await client.account()
    }
    guard let tier = cloudPhoneTiers(account?.catalog).first(where: { $0.id == facts.toSizeKey }) else {
      return refuse("\(Brand.cloudName) doesn't offer that size now.")
    }
    let box: CloudServerInstance
    do {
      box = try await client.instance(facts.instanceId)
    } catch {
      return refuse(cloudPhoneWords(cloudServerFailureMessage(error)) ?? "\(Brand.cloudName) couldn't read this computer.")
    }
    computers[facts.instanceId] = box
    guard let change = cloudSizeChange(to: tier.kind, computerType: box.type, fromKey: facts.fromSizeKey) else {
      return refuse("\(Brand.cloudName) didn't say what kind of computer this is, so nothing changed. Change its size on the \(Brand.cloudName) page.")
    }
    // A move deletes this computer: the card says so first, and the person taps again.
    if change == .move, said != .move {
      return refuse("Nothing changed yet: this turned out to be a move, not a restart.")
    }
    // A resize can't shrink the disk: refused before anything stops.
    let from = box.resources.map { CloudComputerShape(type: box.type, cpu: $0.cpu, memoryGb: $0.memory) }
    if let refusal = cloudSizeDiskRefusal(tier, diskGb: box.resources?.disk, from: from) { return refuse(refusal) }

    // Only now: a try that is refused above leaves the report of the one before it running.
    answerCounts[facts.requestId, default: 0] += 1
    // The yes first, while the chat's computer is still up: a resize restarts it.
    do {
      try await sync.answerCloudTierRequest(chatSessionId: sessionId, requestId: facts.requestId, answer: "now")
    } catch {
      // As the desktop: the person said yes, so the change goes on; the end is told below.
      tierRequestLog.notice("tier_request answer=now failed error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
    }

    /// Nil: still going on the server when this stopped following it.
    let ended: CloudTierRequestEnd?
    if change == .move {
      runs[facts.requestId] = .working("Moving \(facts.computerName) to \(tier.withArticle). It takes a few minutes.")
      let request = sync.cloudTierRequestChatPin(sessionId: sessionId).map {
        CloudMoveChatRequest(requestId: facts.requestId, chatSessionId: sessionId, pin: $0)
      }
      ended = await runMove(client: client, facts: facts, tier: tier, request: request)
    } else {
      runs[facts.requestId] = .working("Changing \(facts.computerName) to \(tier.label). It restarts on the new size.")
      let result = await client.changeSize(instanceId: facts.instanceId, to: tier)
      ended = result.ok
        ? await waitForSize(client: client, facts: facts, tier: tier, wasAwake: box.status == "running")
        : CloudTierRequestEnd(outcome: "failed", error: cloudPhoneWords(result.message) ?? result.message)
    }
    guard let end = ended else {
      // Nothing to tell yet; whoever follows it there tells the chat.
      runs[facts.requestId] = .done("The move is still running. Follow it on the \(Brand.cloudName) page.")
      return nil
    }
    switch end.outcome {
    case "online":
      runs[facts.requestId] = .done("\(facts.computerName) is on \(tier.label) now.")
      ADEHaptics.success()
    case "cancelled":
      runs[facts.requestId] = .done("The change was cancelled. \(facts.computerName) kept its size.")
    default:
      let stopped = "The change to \(tier.label) stopped\(end.error.map { ": \(cloudWithoutStop($0))" } ?? "")."
      // Only the new computer is left: nothing to try again.
      runs[facts.requestId] = end.keptTarget ? .done("\(stopped) \(facts.computerName) is on the new computer now.") : .failed(stopped)
      ADEHaptics.error()
    }
    return end
  }

  /// A resize the server took, followed until the computer reads the new CPU
  /// and memory (and runs again, when it was awake): then it is online.
  private func waitForSize(client: CloudServerClient, facts: WorkCloudTierRequestFacts, tier: CloudPhoneTier, wasAwake: Bool) async -> CloudTierRequestEnd {
    let since = Date()
    while Date().timeIntervalSince(since) < resizeWaitMaxSeconds {
      if let box = try? await client.instance(facts.instanceId), let size = box.resources,
         size.cpu == tier.cpu, size.memory == tier.memoryGb, !wasAwake || box.status == "running" {
        return CloudTierRequestEnd(outcome: "online")
      }
      try? await Task.sleep(nanoseconds: pollSeconds * 1_000_000_000)
    }
    return CloudTierRequestEnd(outcome: "failed", error: "It isn't back on \(tier.label) after 10 minutes. Check it on the \(Brand.cloudName) page")
  }

  /// The server's move to the other kind, followed until it ends, and a failed
  /// one until the server settled which computer stays; nil when it takes longer. A move that
  /// waits on the person's approval shows on the ADE Cloud page. The request
  /// rides on the move's record, so the desktop and ADE Web tell the chat too.
  private func runMove(client: CloudServerClient, facts: WorkCloudTierRequestFacts, tier: CloudPhoneTier, request: CloudMoveChatRequest?) async -> CloudTierRequestEnd? {
    let moveId = UUID().uuidString.lowercased()
    var record: CloudServerMove
    do {
      record = try await client.startMove(instanceId: facts.instanceId, to: tier.full ? "full" : "standard", size: cloudSizeFields(tier.id, in: [tier]), moveId: moveId, request: request)
    } catch CloudServerClient.Failure.noAccess {
      return CloudTierRequestEnd(outcome: "failed", error: cloudPhoneKindChangeReason(to: tier))
    } catch {
      return CloudTierRequestEnd(outcome: "failed", error: cloudPhoneWords(cloudServerFailureMessage(error)) ?? "\(Brand.cloudName) couldn't start the move")
    }
    // The server answers a move already running for this computer instead: not this request's.
    guard record.moveId.lowercased() == moveId else {
      return CloudTierRequestEnd(outcome: "failed", error: "Another change of this computer is already running. Follow it on the \(Brand.cloudName) page")
    }
    let since = Date()
    while !record.isSettled, Date().timeIntervalSince(since) < moveWaitMaxSeconds {
      if record.isUndoing {
        runs[facts.requestId] = .working("The move stopped. \(Brand.name) is cleaning up…")
      } else if record.approval != nil {
        runs[facts.requestId] = .working("The move waits for you. Finish it on the \(Brand.cloudName) page.")
      }
      try? await Task.sleep(nanoseconds: pollSeconds * 1_000_000_000)
      if let fresh = try? await client.move(record.moveId) { record = fresh }
    }
    return CloudTierRequestEnd(record)
  }

  /// How the change ended, to the chat's own machine, tried again while that
  /// computer comes back from its restart (or the chat shows up on the new
  /// computer after a move: the route is read again on every try). It stops when
  /// `isNewest` says that the person answered again: that answer tells its own end.
  private func tellEnd(
    sync: SyncService,
    facts: WorkCloudTierRequestFacts,
    sessionId: String,
    end: CloudTierRequestEnd,
    isNewest: () -> Bool
  ) async {
    var attempt = 0
    while isNewest() {
      do {
        try await sync.answerCloudTierRequest(chatSessionId: sessionId, requestId: facts.requestId, answer: "now", end: end)
        return
      } catch {
        guard attempt < tellRetrySeconds.count else {
          tierRequestLog.notice("tier_request tell_end failed outcome=\(end.outcome, privacy: .public) error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
          return
        }
        try? await Task.sleep(nanoseconds: tellRetrySeconds[attempt] * 1_000_000_000)
        attempt += 1
      }
    }
  }
}

/// An agent's size request in its chat: what it asks for and why, the rates
/// now and after, and two buttons. Answered (here or anywhere), it is one
/// line with the answer, and "Try again" after a failed change.
struct WorkCloudTierRequestCard: View {
  let card: WorkAdeCardModel
  let sessionId: String
  /// False where the phone can't reach the chat's machine to answer (a
  /// cross-project quick look): the card reads, with no buttons.
  var canAct: Bool = true
  @ObservedObject private var runs = WorkCloudTierRequestRuns.shared
  @ObservedObject private var accountCloud = AccountCloudStore.shared
  /// Who borrowed the computer can come after the card, and changes its prices.
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared

  var body: some View {
    if let facts = WorkCloudTierRequestFacts(card), !sessionId.isEmpty {
      if facts.answer != nil || card.isTerminal {
        let run = runs.runs[facts.requestId]
        VStack(alignment: .leading, spacing: 2) {
          answeredLine(card.subtitle.flatMap { nonEmptyTrimmed($0) } ?? card.fallbackText)
          // This phone's change still runs (a move waiting on approval), ended
          // before the card says so, or stopped: say so under the answer.
          switch run {
          case .working(let text): runLine(text, tone: ADEColor.textSecondary)
          case .done(let text) where facts.outcome == nil: runLine(text, tone: ADEColor.textSecondary)
          case .failed(let text): runLine(text, tone: ADEColor.warning)
          default: EmptyView()
          }
          if canRetry(facts, run: run) {
            changeLine(facts)
            Button {
              let said = change(facts)
              Task { await runs.changeNow(facts, sessionId: sessionId, said: said) }
            } label: {
              Text("Try again")
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(ADEColor.accentBright)
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(ADEColor.accent.opacity(0.12), in: Capsule(style: .continuous))
                .overlay(Capsule(style: .continuous).stroke(ADEColor.accent.opacity(0.36), lineWidth: 1))
            }
            .buttonStyle(.plain)
            .padding(.top, 4)
          }
        }
      } else {
        asking(facts)
      }
    } else {
      Text(card.fallbackText)
        .font(.system(size: 12.5))
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  private func runLine(_ text: String, tone: Color) -> some View {
    Text(text)
      .font(.system(size: 12))
      .foregroundStyle(tone)
      .fixedSize(horizontal: false, vertical: true)
  }

  private func answeredLine(_ text: String) -> some View {
    Text(text)
      .font(.system(size: 12.5))
      .foregroundStyle(ADEColor.textMuted)
      .fixedSize(horizontal: false, vertical: true)
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(.vertical, 4)
  }

  /// The rates now → after from the account's catalog when the phone has it,
  /// else the size row the agent's machine wrote.
  private func rates(_ facts: WorkCloudTierRequestFacts) -> String? {
    let sizes = accountCloud.allSizes
    let words = CloudBalanceWords(accountCloud.account)
    guard let to = sizes.first(where: { $0.id == facts.toSizeKey }) else { return facts.rateText }
    let from = facts.fromSizeKey.flatMap { key in sizes.first { $0.id == key } } ?? computer(facts)?.cloudTier(accountCloud.account?.catalog)
    // Pricing v3: the computer's own price now, and both prices of the new size.
    // One borrowed by a chat that runs on a cloud computer itself has the full price: no ad pays for it.
    let pricing = cloudPricing()
    let fullPrice = computer(facts)?.borrowedByCloudChat == true
    func atPriceNow(_ tier: CloudPhoneTier) -> CloudPhoneTier { fullPrice ? tier : tier.atPriceNow(pricing) }
    let line = CloudAdPriceWords(accountCloud.account)?
      .forComputer(borrowedByCloudChat: fullPrice)
      .changeRates(nowMilli: pricing?.computer(facts.instanceId)?.rateMilli, to: to, words: words)
      ?? words.changeRates(from: from.map(atPriceNow), to: atPriceNow(to))
    let hours = accountCloud.account?.displayHoursLeftMilli.flatMap { words.hoursOn(atPriceNow(to), leftMilli: $0) }
    return hours.map { "\(line). \($0)" } ?? line
  }

  /// The computer as the phone knows it now; nil until it is read.
  private func computer(_ facts: WorkCloudTierRequestFacts) -> CloudServerInstance? {
    syncPublishes.service.cloudServerInstances.first { $0.id == facts.instanceId } ?? runs.computers[facts.instanceId]
  }

  /// The size asked for, as the account's catalog has it.
  private func target(_ facts: WorkCloudTierRequestFacts) -> CloudPhoneTier? {
    accountCloud.allSizes.first { $0.id == facts.toSizeKey }
  }

  /// Restart or move; nil while the computer's kind isn't known.
  private func change(_ facts: WorkCloudTierRequestFacts) -> CloudSizeChange? {
    cloudSizeChange(
      to: target(facts)?.kind ?? cloudSizeKind(key: facts.toSizeKey),
      computerType: computer(facts)?.type,
      fromKey: facts.fromSizeKey
    )
  }

  /// What "Do it now" does to the computer, always beside the button that does it.
  private func changeLine(_ facts: WorkCloudTierRequestFacts) -> some View {
    let kind = change(facts)
    return Text(changeSentence(facts, kind))
      .font(.system(size: 11.5))
      .foregroundStyle(ADEColor.textMuted)
      .fixedSize(horizontal: false, vertical: true)
      .task(id: kind == nil) {
        if kind == nil, canAct { await runs.readComputer(facts.instanceId) }
      }
  }

  private func changeSentence(_ facts: WorkCloudTierRequestFacts, _ change: CloudSizeChange?) -> String {
    switch change {
    case .restart:
      return "It restarts on the new size in about 2 minutes: files and chats stay, the running turn stops."
    case .move:
      let to = target(facts)
      // Kept to the two kinds, as the change itself is judged.
      let now = computer(facts)
      let shape = now?.resources.map { CloudComputerShape(type: now?.type == "vm" ? "vm" : "default", cpu: $0.cpu, memoryGb: $0.memory) }
        ?? facts.fromSizeKey.flatMap(cloudShape(ofKey:))
      let leaves = (to?.kind ?? cloudSizeKind(key: facts.toSizeKey)) == .standard ? cloudMoveLeavesSentence : nil
      let disk = to.flatMap { size in shape.flatMap { cloudSizeDiskLine(size, diskGb: now?.resources?.disk, from: $0) } } ?? leaves
      return [
        "This is a move: files and chats are copied to a new computer in a few minutes, then this one is deleted. The running turn stops.",
        disk,
      ].compactMap { $0 }.joined(separator: " ")
    case nil:
      return "\(Brand.name) hasn't read this computer yet. If the new size only needs a restart, it starts when you tap, and the running turn stops. If it needs a move to a new computer, \(Brand.name) asks you again first."
    }
  }

  private func asking(_ facts: WorkCloudTierRequestFacts) -> some View {
    let run = runs.runs[facts.requestId]
    let now = facts.fromLabel ?? computer(facts)?.cloudTier(accountCloud.account?.catalog)?.label
    let working = runs.isWorking(facts.requestId)
    return VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 6) {
        Image(systemName: "cloud")
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(ADEColor.accent)
        Text(card.title.isEmpty ? "Change \(facts.computerName) to \(facts.toLabel)?" : card.title)
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 0)
        Text("The agent asks")
          .font(.system(size: 11))
          .foregroundStyle(ADEColor.textMuted)
      }
      HStack(spacing: 6) {
        Text(now ?? "Now")
        Image(systemName: "arrow.right").font(.system(size: 10, weight: .semibold))
        Text(facts.toLabel).fontWeight(.semibold)
      }
      .font(.system(size: 12.5))
      .foregroundStyle(ADEColor.textSecondary)
      .accessibilityElement(children: .combine)
      .accessibilityLabel("From \(now ?? "its size") to \(facts.toLabel)")
      if let rates = rates(facts) {
        Text(rates)
          .font(.system(size: 12).monospacedDigit())
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      if !facts.reason.isEmpty {
        Text("Why: \(facts.reason)")
          .font(.system(size: 12))
          .foregroundStyle(ADEColor.textMuted)
          .fixedSize(horizontal: false, vertical: true)
      }
      switch run {
      case .working(let text), .done(let text):
        Text(text)
          .font(.system(size: 12))
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      case .failed(let text):
        Text(text)
          .font(.system(size: 12))
          .foregroundStyle(ADEColor.warning)
          .fixedSize(horizontal: false, vertical: true)
        changeLine(facts)
      case nil:
        changeLine(facts)
      }
      if canAct && !isDone(run) {
        HStack(spacing: 8) {
          Button {
            let said = change(facts)
            Task { await runs.changeNow(facts, sessionId: sessionId, said: said) }
          } label: {
            Text(working ? "Working…" : "Do it now")
              .font(.system(size: 12.5, weight: .semibold))
              .foregroundStyle(ADEColor.accentBright)
              .padding(.horizontal, 12)
              .padding(.vertical, 7)
              .background(ADEColor.accent.opacity(0.12), in: Capsule(style: .continuous))
              .overlay(Capsule(style: .continuous).stroke(ADEColor.accent.opacity(0.36), lineWidth: 1))
          }
          .buttonStyle(.plain)
          .disabled(working)
          Button {
            Task { await runs.keepSize(facts, sessionId: sessionId) }
          } label: {
            Text("Keep the size")
              .font(.system(size: 12.5, weight: .medium))
              .foregroundStyle(ADEColor.textSecondary)
              .padding(.horizontal, 12)
              .padding(.vertical, 7)
              .overlay(Capsule(style: .continuous).stroke(ADEColor.glassBorder, lineWidth: 1))
          }
          .buttonStyle(.plain)
          .disabled(working)
          Spacer(minLength: 0)
        }
        .padding(.top, 2)
      }
    }
    .padding(12)
    .background(ADEColor.cardBackground.opacity(0.45), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(ADEColor.accent.opacity(0.26), lineWidth: 1))
    .accessibilityElement(children: .contain)
  }

  /// A yes whose change failed, here or as the card says: the same change again.
  private func canRetry(_ facts: WorkCloudTierRequestFacts, run: WorkCloudTierRequestRun?) -> Bool {
    guard canAct, facts.answer == "now" || facts.answer == "idle" else { return false }
    switch run {
    case .failed: return true
    case nil: return facts.outcome == "failed"
    default: return false
    }
  }

  private func isDone(_ run: WorkCloudTierRequestRun?) -> Bool {
    if case .done = run { return true }
    return false
  }
}
