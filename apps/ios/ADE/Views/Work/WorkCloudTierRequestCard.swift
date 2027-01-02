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
// agent is idle, so the phone offers the change now and "Keep the size".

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
  /// The failed move left only the new computer: there is nothing to try again. The card has a
  /// `tier_request_kept_target` row only then, whatever its detail says.
  let keptTarget: Bool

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
    keptTarget = row("tier_request_kept_target") != nil
  }

  /// A yes whose change failed, here (`run`) or as the card says, can run again: never once a
  /// failed move left only the new computer, since the one to change is gone.
  func canRetry(after run: WorkCloudTierRequestRun?) -> Bool {
    guard !keptTarget, answer == "now" || answer == "idle" else { return false }
    switch run {
    case .failed: return true
    case nil: return outcome == "failed"
    default: return false
    }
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
  /// The chats being told how their change ended, by request. A new answer to the request ends
  /// its telling: a late "failed" must not land on the change that runs then. A tap that changes
  /// nothing leaves it.
  private var tellings: [String: Task<Void, Never>] = [:]

  /// A chat the phone couldn't tell how its change ended is tried again after
  /// these waits: its computer restarts, or (a move) the new computer still
  /// pairs or isn't in the phone's lists yet.
  private let tellRetrySeconds: [UInt64] = [15, 30, 60, 120, 180, 240]
  private let pollSeconds: UInt64 = 5
  private let moveWaitMaxSeconds: Double = 30 * 60
  /// A failed move the server undoes can take about an hour more: its own bound, not the move's.
  private let undoWaitMaxSeconds: Double = 75 * 60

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

  private static let busySentence = "Another action is still running on this computer. Try again when it's done."

  private func refuse(_ facts: WorkCloudTierRequestFacts, _ sentence: String) {
    runs[facts.requestId] = .failed(sentence)
    ADEHaptics.error()
  }

  /// Keep the size: the agent is told, on the chat's own machine. Not while
  /// that computer changes, from any screen or device: the answer would be untrue.
  func keepSize(_ facts: WorkCloudTierRequestFacts, sessionId: String) async {
    guard !isWorking(facts.requestId), let sync = SyncService.shared else { return }
    guard !CloudComputerActions.shared.isRunning(facts.instanceId) else { return refuse(facts, Self.busySentence) }
    runs[facts.requestId] = .working("Telling the agent…")
    // The server runs a move on its own: only it knows of one started elsewhere. Unread, the answer goes on.
    if let moves = try? await sync.cloudServerClient()?.moves(), cloudMove(of: facts.instanceId, in: moves)?.isSettled == false {
      return refuse(facts, "\(facts.computerName) is moving to a new computer now. Answer again when it's done.")
    }
    tellings.removeValue(forKey: facts.requestId)?.cancel()
    do {
      try await sync.answerCloudTierRequest(chatSessionId: sessionId, requestId: facts.requestId, answer: "dismiss")
      runs[facts.requestId] = .done("You kept \(facts.computerName) at its size.")
      ADEHaptics.success()
    } catch {
      tierRequestLog.notice("tier_request answer=dismiss failed error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
      refuse(facts, "\(Brand.name) couldn't tell the agent: \(cloudWithoutStop(error.localizedDescription)).")
    }
  }

  /// How one tap on the change ended.
  private enum ChangeResult {
    /// Nothing changed, and the agent heard no yes: why.
    case refused(String)
    /// Still going on the server when this stopped following it.
    case running
    /// `landed`: a move ended on the new computer; `moved`: the asking chat went there with it.
    case ended(CloudTierRequestEnd, tier: CloudPhoneTier, landed: Bool, moved: CloudTierRequestMovedChat?)
  }

  /// Do it now: the change runs on the account server with the phone's sign-in
  /// (a restart at the new size, or a move to the other kind), one action per
  /// computer across every screen; the agent hears the yes, and then how it
  /// ended, on its chat's machine. Again after a failed change: the card's yes
  /// stands, and the new end is told. `said` is what the card called the
  /// change when it was tapped: a move the person didn't confirm never starts.
  func changeNow(_ facts: WorkCloudTierRequestFacts, sessionId: String, said: CloudSizeChange?) async {
    guard !isWorking(facts.requestId), let sync = SyncService.shared else { return }
    runs[facts.requestId] = .working("Starting the change…")

    var result = ChangeResult.refused(Self.busySentence)
    // `run` ends with the restart or the move: telling the chat can take minutes more, and holds nothing.
    let outcome = await CloudComputerActions.shared.run(instanceId: facts.instanceId, using: sync) { client in
      result = await change(facts, sessionId: sessionId, said: said, sync: sync, client: client)
      // Before the card says it's done: until the scouts are read, a scout's new computer reads as nobody's.
      if case .ended(_, tier: _, landed: true, moved: _) = result { await cloudReadAfterMove(sync: sync) }
      return CloudComputerOutcome(ok: true, message: "")
    }
    if let outcome, !outcome.ok { result = .refused(cloudPhoneWords(outcome.message) ?? "\(Brand.cloudName) couldn't change this computer.") }

    switch result {
    case .refused(let sentence):
      refuse(facts, sentence)
    case .running:
      // Nothing to tell yet; whoever follows it there tells the chat.
      runs[facts.requestId] = .done("The move is still running. Follow it on the \(Brand.cloudName) page.")
    case .ended(let end, let tier, let landed, let moved):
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
      tellings[facts.requestId] = Task {
        await tellEnd(sync: sync, facts: facts, sessionId: sessionId, end: end, landed: landed, moved: moved)
      }
    }
  }

  /// The change itself, from reading the computer to its end.
  private func change(_ facts: WorkCloudTierRequestFacts, sessionId: String, said: CloudSizeChange?, sync: SyncService, client: CloudServerClient) async -> ChangeResult {
    let account: CloudPhoneAccount?
    if let known = AccountCloudStore.shared.account {
      account = known
    } else {
      account = try? await client.account()
    }
    guard let tier = cloudPhoneTiers(account?.catalog).first(where: { $0.id == facts.toSizeKey }) else {
      return .refused("\(Brand.cloudName) doesn't offer that size now.")
    }
    let box: CloudServerInstance
    do {
      box = try await client.instance(facts.instanceId)
    } catch {
      return .refused(cloudPhoneWords(cloudServerFailureMessage(error)) ?? "\(Brand.cloudName) couldn't read this computer.")
    }
    computers[facts.instanceId] = box
    if box.isMac { return .refused(CloudMacWords.unsupportedSentence("resize")) }
    // A move already running from another screen or device owns this computer: no competing restart or move.
    if let moves = try? await client.moves(), cloudMove(of: facts.instanceId, in: moves)?.isSettled == false {
      return .refused("\(facts.computerName) is moving to a new computer now. Try again when it's done.")
    }
    guard let change = cloudSizeChange(to: tier.kind, computerType: box.type, fromKey: facts.fromSizeKey) else {
      return .refused("\(cloudUnknownKindSentence) Change its size on the \(Brand.cloudName) page.")
    }
    // A move deletes this computer: the card says so first, and the person confirms it.
    if change == .move, said != .move {
      return .refused("Nothing changed yet: this turned out to be a move, not a restart.")
    }
    // A restart can't shrink the disk: refused before anything stops.
    let from = box.resources.map { CloudComputerShape(type: box.type, cpu: $0.cpu, memoryGb: $0.memory) }
    if let refusal = cloudSizeDiskRefusal(tier, change: change, diskGb: box.resources?.disk, from: from) { return .refused(refusal) }

    // From here the change runs: what the chat was still being told of the last one is over.
    func sayYes() async {
      tellings.removeValue(forKey: facts.requestId)?.cancel()
      do {
        try await sync.answerCloudTierRequest(chatSessionId: sessionId, requestId: facts.requestId, answer: "now")
      } catch {
        // As the desktop: the person said yes, so the change goes on; the end is told after it.
        tierRequestLog.notice("tier_request answer=now failed error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
      }
    }

    if change == .restart {
      runs[facts.requestId] = .working("Changing \(facts.computerName) to \(tier.label). It restarts on the new size.")
      // The yes first, while the chat's computer is still up.
      await sayYes()
      // An earlier try may have worked after the phone stopped looking: then only its restart is left to follow.
      let isThere = box.hasSize(tier)
      let result = isThere
        ? CloudComputerOutcome(ok: true, message: "")
        : await client.changeSize(instanceId: facts.instanceId, to: tier, fromKey: facts.fromSizeKey)
      guard result.ok else {
        return .ended(CloudTierRequestEnd(outcome: "failed", error: cloudPhoneWords(result.message)), tier: tier, landed: false, moved: nil)
      }
      let end = await cloudWaitForSize(
        tier,
        wasAwake: isThere ? box.status != "sleeping" && box.status != "stopped" : box.status == "running",
        pause: { try? await Task.sleep(nanoseconds: self.pollSeconds * 1_000_000_000) },
        read: { try? await client.instance(facts.instanceId) }
      )
      return .ended(end, tier: tier, landed: false, moved: nil)
    }

    runs[facts.requestId] = .working("Moving \(facts.computerName) to \(tier.withArticle). It takes a few minutes.")
    // Read before the move: after it, the chat's computer is another one.
    let chat = sync.cloudTierRequestChat(sessionId: sessionId)
    // The request rides on the move's record, so the desktop and the web tell the chat too.
    let request = chat?.pin.map { CloudMoveChatRequest(requestId: facts.requestId, chatSessionId: sessionId, pin: $0) }
    let moveId = UUID().uuidString.lowercased()
    var record: CloudServerMove
    do {
      record = try await client.startMove(instanceId: facts.instanceId, to: tier.full ? "full" : "standard", size: cloudSizeFields(tier.id, in: [tier]), moveId: moveId, request: request)
    } catch CloudServerClient.Failure.noAccess {
      return .refused(cloudPhoneKindChangeReason(to: tier))
    } catch {
      // The server may have taken it and only its answer got lost.
      guard let taken = try? await client.move(moveId) else {
        return .refused(cloudPhoneWords(cloudServerFailureMessage(error)) ?? "\(Brand.cloudName) couldn't start the move.")
      }
      record = taken
    }
    // The server answers a move already running for this computer instead: not this request's.
    guard record.moveId.lowercased() == moveId else {
      return .refused("Another change of this computer is already running. Follow it on the \(Brand.cloudName) page.")
    }
    // The yes only now that the server took the move: a refused one leaves the question open.
    await sayYes()
    record = await followMove(record, client: client, facts: facts)
    guard let end = CloudTierRequestEnd(record) else { return .running }
    return .ended(end, tier: tier, landed: record.landed, moved: CloudTierRequestMovedChat(record, sourceKey: box.machineKey, chat: chat))
  }

  /// The server's move to the other kind, followed until it ends, and a failed
  /// one until the server settled which computer stays; still unsettled when
  /// it takes longer. A move that waits on the person's approval shows on the
  /// DAEX Cloud page.
  private func followMove(_ started: CloudServerMove, client: CloudServerClient, facts: WorkCloudTierRequestFacts) async -> CloudServerMove {
    var record = started
    var movedFor = 0.0, undoneFor = 0.0
    while !record.isSettled, movedFor < moveWaitMaxSeconds, undoneFor < undoWaitMaxSeconds {
      if record.isUndoing {
        runs[facts.requestId] = .working("The move stopped. \(Brand.name) is cleaning up…")
      } else if record.approval != nil {
        runs[facts.requestId] = .working("The move waits for you. Finish it on the \(Brand.cloudName) page.")
      }
      let undoing = record.isUndoing
      let since = Date()
      try? await Task.sleep(nanoseconds: pollSeconds * 1_000_000_000)
      if let fresh = try? await client.move(record.moveId) { record = fresh }
      let passed = Date().timeIntervalSince(since)
      if undoing { undoneFor += passed } else { movedFor += passed }
    }
    return record
  }

  /// How the change ended, to the chat's own machine, tried again while that
  /// computer comes back from its restart. A chat that moved is told on the new
  /// computer, which the phone's lists must have first: they are read again before
  /// every other try. Ends when the request is answered again (`tellings`).
  private func tellEnd(
    sync: SyncService,
    facts: WorkCloudTierRequestFacts,
    sessionId: String,
    end: CloudTierRequestEnd,
    landed: Bool,
    moved: CloudTierRequestMovedChat?
  ) async {
    await cloudKeptRunning("ade.cloud.tier-request") {
      var attempt = 0
      while !Task.isCancelled {
        if landed, attempt > 0 { await cloudReadAfterMove(sync: sync) }
        guard !Task.isCancelled else { return }
        do {
          return try await sync.answerCloudTierRequest(chatSessionId: sessionId, requestId: facts.requestId, answer: "now", end: end, moved: moved)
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
}

/// An agent's size request in its chat: what it asks for and why, the rates
/// now and after, and two buttons. A change asks once more first, as on the
/// computer's own page: a restart stops what runs, a move also deletes the old
/// computer. Answered (here or anywhere), it is one line with the answer; after
/// a failed change it is the card again, with "Try again".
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
  @ObservedObject private var botsStore = BotsStore.shared
  @State private var ask: Ask?

  /// The change a tap asked for, as the card called it then; nil while its kind isn't known.
  private struct Ask { let change: CloudSizeChange? }

  var body: some View {
    if let facts = WorkCloudTierRequestFacts(card), !sessionId.isEmpty {
      Group {
        if facts.answer != nil || card.isTerminal {
          answered(facts)
        } else {
          asking(facts)
        }
      }
      .alert(
        "\(ask?.change == .move ? "Move" : "Change") \(facts.computerName) to \(facts.toLabel)?",
        isPresented: Binding(get: { ask != nil }, set: { if !$0 { ask = nil } }),
        presenting: ask
      ) { asked in
        Button(changeLabel(facts, asked.change), role: asked.change == .move ? .destructive : nil) {
          Task { await runs.changeNow(facts, sessionId: sessionId, said: asked.change) }
        }
        Button("Cancel", role: .cancel) {}
      } message: { asked in
        Text(question(facts, asked.change))
      }
    } else {
      Text(card.fallbackText)
        .font(.footnote)
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  @ViewBuilder
  private func answered(_ facts: WorkCloudTierRequestFacts) -> some View {
    let run = runs.runs[facts.requestId]
    let canRetry = canAct && facts.canRetry(after: run)
    if canRetry || (facts.outcome == "failed" && runs.isWorking(facts.requestId)) {
      VStack(alignment: .leading, spacing: 8) {
        title(facts)
        answer(facts, run)
        if canRetry {
          changeLines(facts)
          changeButton(facts, title: "Try again: \(changeLabel(facts, change(facts), sentence: false))")
        }
      }
      .cloudTierRequestCard()
    } else {
      answer(facts, run)
    }
  }

  private func answer(_ facts: WorkCloudTierRequestFacts, _ run: WorkCloudTierRequestRun?) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(card.subtitle.flatMap { nonEmptyTrimmed($0) } ?? card.fallbackText)
        .font(.footnote)
        .foregroundStyle(ADEColor.textMuted)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 4)
      // This phone's change still runs (a move waiting on approval), ended
      // before the card says so, or stopped: say so under the answer.
      switch run {
      case .working(let text): line(text)
      case .done(let text) where facts.outcome == nil: line(text)
      case .failed(let text): line(text, tone: ADEColor.warningText)
      default: EmptyView()
      }
    }
  }

  private func line(_ text: String, tone: Color = ADEColor.textSecondary) -> some View {
    Text(text)
      .font(.caption)
      .foregroundStyle(tone)
      .fixedSize(horizontal: false, vertical: true)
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

  /// The kind it is now; nil while the phone can't tell, and for a Mac.
  private func kindNow(_ facts: WorkCloudTierRequestFacts) -> CloudSizeKind? {
    cloudSizeKindNow(computerType: computer(facts)?.type, fromKey: facts.fromSizeKey)
  }

  /// Its kind and shape now, by its own row, else by the size the request names.
  private func shapeNow(_ facts: WorkCloudTierRequestFacts) -> CloudComputerShape? {
    computer(facts)?.resources.map { CloudComputerShape(type: kindNow(facts)?.rawValue, cpu: $0.cpu, memoryGb: $0.memory) }
      ?? facts.fromSizeKey.flatMap(cloudShape(ofKey:))
  }

  /// Restart or move; nil while the computer's kind isn't known.
  private func change(_ facts: WorkCloudTierRequestFacts) -> CloudSizeChange? {
    cloudSizeChange(
      to: target(facts)?.kind ?? cloudSizeKind(key: facts.toSizeKey),
      computerType: computer(facts)?.type,
      fromKey: facts.fromSizeKey
    )
  }

  /// "Its memory goes down from 16 GB to 8 GB.", unless the row the agent's machine wrote says it already.
  private func memoryDown(_ facts: WorkCloudTierRequestFacts) -> String? {
    let to = target(facts)?.memoryGb ?? cloudShape(ofKey: facts.toSizeKey)?.memoryGb
    guard let sentence = cloudMemoryDownSentence(fromGb: shapeNow(facts)?.memoryGb, toGb: to),
          rates(facts)?.contains(sentence) != true else { return nil }
    return sentence
  }

  /// What the question says before the change runs. One whose kind isn't known yet never starts a move.
  private func question(_ facts: WorkCloudTierRequestFacts, _ change: CloudSizeChange?) -> String {
    let box = computer(facts)
    let lines = [memoryDown(facts), rates(facts)]
    switch change {
    case .restart: return cloudRestartQuestion(then: lines)
    case .move:
      return cloudMoveQuestion(
        carries: cloudMoveCarries(
          scout: box?.botId != nil || botsStore.cloudScout(instanceId: facts.instanceId, machineKey: box?.machineKey) != nil,
          noLane: box.map { !$0.isBorrowed && $0.laneId == nil } ?? false
        ),
        from: kindNow(facts),
        then: lines
      )
    case nil: return ([changeSentence(facts, nil)] + lines.compactMap { $0 }).joined(separator: "\n\n")
    }
  }

  /// What the change does to the computer, always beside the button that does it.
  @ViewBuilder
  private func changeLines(_ facts: WorkCloudTierRequestFacts) -> some View {
    let kind = change(facts)
    if let memoryDown = memoryDown(facts) { line(memoryDown, tone: ADEColor.warningText) }
    line(changeSentence(facts, kind), tone: ADEColor.textMuted)
      .task(id: kind == nil) {
        if kind == nil, canAct { await runs.readComputer(facts.instanceId) }
      }
  }

  private func changeSentence(_ facts: WorkCloudTierRequestFacts, _ change: CloudSizeChange?) -> String {
    switch change {
    case .restart:
      return "It restarts on the new size in about 2 minutes: files and chats stay, the running turn stops."
    case .move:
      let disk = target(facts).flatMap { cloudSizeDiskLine($0, diskGb: computer(facts)?.resources?.disk, from: shapeNow(facts)) }
        ?? cloudMoveLeavesSentence(from: kindNow(facts))
      return "This is a move: files and chats are copied to a new computer in a few minutes, then this one is deleted. The running turn stops. \(disk)"
    case nil:
      if computer(facts)?.isMac == true { return CloudMacWords.unsupportedSentence("resize") }
      return "\(Brand.name) hasn't read this computer yet. If the new size only needs a restart, it starts when you tap, and the running turn stops. If it needs a move to a new computer, \(Brand.name) asks you again first."
    }
  }

  /// "Move to Large"; `sentence` false inside another label ("Try again: move to Large").
  private func changeLabel(_ facts: WorkCloudTierRequestFacts, _ change: CloudSizeChange?, sentence: Bool = true) -> String {
    switch change {
    case .restart: return "\(sentence ? "Restart" : "restart") on \(facts.toLabel)"
    case .move: return "\(sentence ? "Move" : "move") to \(facts.toLabel)"
    case nil: return "\(sentence ? "Change" : "change") to \(facts.toLabel)"
    }
  }

  /// Amber for a move, which deletes the old computer: a solid button reads as the safe way on.
  private func changeButton(_ facts: WorkCloudTierRequestFacts, title: String) -> some View {
    let said = change(facts)
    return Button(title) { ask = Ask(change: said) }
      .buttonStyle(ADEKitButtonStyle(prominent: said != .move, tone: said == .move ? .warn : .neutral, adaptive: true))
      .disabled(computer(facts)?.isMac == true)
      .adeInspectable("Cloud.TierRequest.Change")
  }

  private func asking(_ facts: WorkCloudTierRequestFacts) -> some View {
    let run = runs.runs[facts.requestId]
    let now = facts.fromLabel ?? computer(facts)?.cloudTier(accountCloud.account?.catalog)?.label
    return VStack(alignment: .leading, spacing: 8) {
      // The note goes under a title that needs the whole width.
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 8) { title(facts); Spacer(minLength: 0); askedBy }
        VStack(alignment: .leading, spacing: 2) { title(facts); askedBy }
      }
      Text("\(now ?? "Now") \(Image(systemName: "arrow.right")) \(Text(facts.toLabel).fontWeight(.semibold))")
        .font(.footnote)
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityLabel("From \(now ?? "its size") to \(facts.toLabel)")
      if let rates = rates(facts) {
        Text(rates)
          .font(.caption.monospacedDigit())
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      if !facts.reason.isEmpty { line("Why: \(facts.reason)", tone: ADEColor.textMuted) }
      switch run {
      case .working(let text), .done(let text):
        line(text)
      case .failed(let text):
        line(text, tone: ADEColor.warningText)
        changeLines(facts)
      case nil:
        changeLines(facts)
      }
      if canAct && !isDone(run) {
        ViewThatFits(in: .horizontal) {
          HStack(spacing: 8) { buttons(facts) }
          VStack(alignment: .leading, spacing: 8) { buttons(facts) }
        }
        .disabled(runs.isWorking(facts.requestId))
        .padding(.top, 2)
      }
    }
    .cloudTierRequestCard()
  }

  private func title(_ facts: WorkCloudTierRequestFacts) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 6) {
      Image(systemName: "cloud")
        .font(.caption2.weight(.semibold))
        .foregroundStyle(ADEColor.accent)
        .accessibilityHidden(true)
      Text(card.title.isEmpty ? "Change \(facts.computerName) to \(facts.toLabel)?" : card.title)
        .font(.footnote.weight(.semibold))
        .foregroundStyle(ADEColor.textPrimary)
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  private var askedBy: some View {
    Text("The agent asks")
      .font(.caption2)
      .foregroundStyle(ADEColor.textMuted)
  }

  @ViewBuilder
  private func buttons(_ facts: WorkCloudTierRequestFacts) -> some View {
    changeButton(facts, title: runs.isWorking(facts.requestId) ? "Working…" : changeLabel(facts, change(facts)))
    Button("Keep the size") { Task { await runs.keepSize(facts, sessionId: sessionId) } }
      .buttonStyle(ADEKitButtonStyle(adaptive: true))
      .adeInspectable("Cloud.TierRequest.Keep")
  }

  private func isDone(_ run: WorkCloudTierRequestRun?) -> Bool {
    if case .done = run { return true }
    return false
  }
}

private extension View {
  /// The box of a size request that waits for the person: asked, or to try again.
  func cloudTierRequestCard() -> some View {
    padding(12)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(ADEColor.cardBackground.opacity(0.45), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(ADEColor.accent.opacity(0.26), lineWidth: 1))
      .accessibilityElement(children: .contain)
  }
}
