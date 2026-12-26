import SwiftUI

/// Outcome of delivering held first messages once a cloud scout's computer is live.
enum BotHeldDeliveryOutcome {
  case delivered
  case failed
  /// Its computer was deleted meanwhile: the rest waits here for the new one.
  case restarting
}

/// First-message and cloud-start state and lifecycle for `BotScreen`.
/// Keeps up to `BotsStore.maxHeldFirstMessagesPerBot` queued messages in order
/// while a new or relaunching cloud scout computer starts, polls only while the
/// app is active, and delivers held messages one by one when the home is live.
@MainActor
final class BotCloudStartController: ObservableObject {
  @Published var firstDraft = ""
  /// One stable `clientSendId` per draft so retries and double taps never send twice.
  @Published var firstDraftSendId: String?
  @Published var firstAttachments: [WorkChatInputAttachment] = []
  @Published var firstSending = false
  @Published var firstError: String?
  @Published var carriedTailTurns: [BotCopyTailTurn] = []
  @Published var carriedFromName: String?
  /// Latest server record for an active or recently failed `kind: "bot"` launch.
  @Published var activeLaunchRecord: CloudLaunchRecord?
  @Published var launchCancelling = false
  @Published var cancellingMessageIds: Set<String> = []
  @Published var launchCancelError: String?
  /// A Cancel is not done yet. A message sent now would go to the start that ends.
  var isCancelling: Bool { launchCancelling || !cancellingMessageIds.isEmpty }
  @Published var startPollEpoch = 0

  /// A wake for a held first message is running (one at a time).
  private var heldWaking = false
  private var launchCancelGeneration = 0
  /// Messages the person took back (Cancel, Put back, Dismiss) by id.
  private var withdrawnIds: Set<String> = []
  /// The running delivery of a scout's held messages, by scout id.
  private var heldDeliveries: [String: Task<BotHeldDeliveryOutcome, Never>] = [:]
  /// Cumulative foreground time spent polling the current start attempt (capped at 12 min).
  private var activePollSeconds: TimeInterval = 0

  private static let maxPollWindow: TimeInterval = 12 * 60

  func startPollKey(bot: BotSummary, view: BotHomeView, phase: BotScreenPhase, isActive: Bool, store: BotsStore) -> String {
    let hasActivePending = store.pendingFirstMessages(for: bot.id).contains { $0.failureMessage == nil }
    return "\(bot.id)|\(view.kind)|\(view.live)|\(view.fleetKey ?? "")|\(hasActivePending)|\(phase == .firstMessage || phase == .starting)|\(isActive)|\(startPollEpoch)"
  }

  func statusPhrase(bot: BotSummary, view: BotHomeView, phase: BotScreenPhase, store: BotsStore) -> String? {
    guard view.kind == .cloud, !view.live else { return nil }
    if let stopped = store.firstMessagesStopped(for: bot.id) {
      if stopped { return "Couldn't start" }
      return botCloudStartingPhrase(botName: bot.name, hasComputer: view.fleetKey != nil, launchState: activeLaunchRecord?.state, isLive: false)
    }
    if phase == .starting || activeLaunchRecord?.inProgress == true || activeLaunchRecord?.reachedRunning == true {
      return botCloudStartingPhrase(botName: bot.name, hasComputer: view.fleetKey != nil, launchState: activeLaunchRecord?.state, isLive: false)
    }
    return nil
  }

  func loadCarriedConversation(bot: BotSummary, sync: SyncService) async {
    guard let client = await sync.cloudServerClient() else { return }
    let origin = bot.kind == .cto ? bot.project?.origin : nil
    do {
      let summary = try await client.botCopyToolUse(botId: bot.id, origin: origin)
      guard !Task.isCancelled else { return }
      carriedTailTurns = summary.available ? parseBotCopyTailTurns(summary.copy?.tail) : []
      carriedFromName = summary.available ? nonEmptyTrimmed(summary.copy?.ownerName) : nil
    } catch {
      if Task.isCancelled { return }
      CrashReporting.breadcrumb("scouts.start", message: "copy_tail_read_failed", data: ["error": CrashReporting.redactedErrorDescription(error)])
      carriedTailTurns = []
      carriedFromName = nil
    }
  }

  /// Delivers phone-held first messages in order one by one once the cloud
  /// computer is live, stopping at the first message that is not taken. The
  /// delivery is a task of its own: the page's load starts again while it runs
  /// (the scout's status changes with each message), and then joins it.
  func deliverHeldMessages(bot: BotSummary, summary: AgentChatSessionSummary, sync: SyncService, store: BotsStore) async -> BotHeldDeliveryOutcome {
    if let running = heldDeliveries[bot.id] { return await running.value }
    let delivery = Task { @MainActor in
      let outcome = await self.runHeldDelivery(bot: bot, summary: summary, sync: sync, store: store)
      self.heldDeliveries[bot.id] = nil
      return outcome
    }
    heldDeliveries[bot.id] = delivery
    return await delivery.value
  }

  private func runHeldDelivery(bot: BotSummary, summary: AgentChatSessionSummary, sync: SyncService, store: BotsStore) async -> BotHeldDeliveryOutcome {
    var hasHistory = nonEmptyTrimmed(bot.status?.sessionId) != nil || (bot.status?.lastReplySeq ?? 0) > 0
    var targetSessionId = summary.sessionId

    // Read again for each one: a message can be cancelled or added meanwhile.
    while let pending = store.heldFirstMessage(for: bot.id) {
      let sendId = nonEmptyTrimmed(pending.clientSendId) ?? UUID().uuidString.lowercased()
      do {
        if hasHistory {
          guard try await sendHeld(pending.text, sendId: sendId, to: targetSessionId, bot: bot, sync: sync) else { return restarting(after: pending, store: store) }
        } else {
          let raw = try await sync.botsCall(bot, method: "chat.startScout", args: ["text": pending.text, "clientSendId": sendId])
          // A scout moved from another home already has history once its transcript
          // imports, so `chat.startScout` answers `{ started: false }` without sending.
          if let dict = raw as? [String: Any], dict["started"] as? Bool == false {
            targetSessionId = (dict["sessionId"] as? String).flatMap(nonEmptyTrimmed) ?? targetSessionId
            guard try await sendHeld(pending.text, sendId: sendId, to: targetSessionId, bot: bot, sync: sync) else { return restarting(after: pending, store: store) }
          } else if let dict = raw as? [String: Any], let sid = (dict["sessionId"] as? String).flatMap(nonEmptyTrimmed) {
            targetSessionId = sid
          }
          hasHistory = true
        }
        store.clearFirstMessage(for: bot.id, messageId: pending.id)
      } catch {
        // Keep this and any later held messages on disk in order with their stable clientSendIds.
        store.noteFirstMessageFailure(error.localizedDescription, for: bot.id, messageId: pending.id)
        return .failed
      }
    }

    activeLaunchRecord = nil
    return .delivered
  }

  /// Sends one held message to the scout's chat. False when its computer was
  /// deleted: a new one starts, and this phone still holds the message for it.
  private func sendHeld(_ text: String, sendId: String, to sessionId: String, bot: BotSummary, sync: SyncService) async throws -> Bool {
    let raw = try await sync.botsCall(bot, method: "chat.send", args: ["sessionId": sessionId, "text": text, "clientSendId": sendId])
    if case .dropped = syncChatMessageDelivery(from: raw) {
      throw BotRegistryRefusal(message: "Message not sent — the queue is full. Wait for the current turn to finish, then try again.")
    }
    return (raw as? [String: Any])?["heldForNewComputer"] as? Bool != true
  }

  /// The page follows the new computer's start from the beginning. A message
  /// the person took back while it was out does not wait for it.
  private func restarting(after pending: HeldFirstMessage, store: BotsStore) -> BotHeldDeliveryOutcome {
    if withdrawnIds.contains(pending.id) { store.clearFirstMessage(for: pending.botId, messageId: pending.id) }
    activeLaunchRecord = nil
    activePollSeconds = 0
    startPollEpoch += 1
    return .restarting
  }

  /// Sends a new cloud scout's first (or follow-up) message while its computer
  /// starts. A connected brain takes each message via `chat.startScout` with its
  /// own `clientSendId`; with no brain, the phone starts the computer and holds
  /// the messages in order until it is up.
  func sendFirstMessage(
    _ bot: BotSummary,
    view: BotHomeView,
    overrideText: String? = nil,
    overrideSendId: String? = nil,
    retryingFailed: Bool = false,
    sync: SyncService,
    store: BotsStore,
    setPhase: @escaping @MainActor (BotScreenPhase) -> Void,
    onUnfocus: @MainActor () -> Void
  ) async {
    let text = (overrideText ?? firstDraft).trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty, !firstSending, !isCancelling else { return }
    let sendId = nonEmptyTrimmed(overrideSendId) ?? firstDraftSendId ?? UUID().uuidString.lowercased()
    if overrideText == nil { firstDraftSendId = sendId }
    withdrawnIds.remove(sendId)
    firstSending = true
    firstError = nil
    launchCancelError = nil
    let launchHadFailed = activeLaunchRecord?.state == "failed" || activeLaunchRecord?.state == "cancelled"
    if launchHadFailed { activeLaunchRecord = nil }
    let cancelGen = launchCancelGeneration
    let launchId = UUID().uuidString.lowercased()
    defer { firstSending = false }

    let existingPending = store.pendingFirstMessages(for: bot.id)
    let phoneHeldIds = Set(store.heldFirstMessages(for: bot.id).map(\.id))
    let existingLaunchId = activeLaunchRecord?.launchId ?? existingPending.compactMap(\.launchId).first
    let hasActiveLaunch = !retryingFailed && !launchHadFailed && (
      activeLaunchRecord?.inProgress == true
        || activeLaunchRecord?.reachedRunning == true
        || (existingLaunchId != nil && existingPending.contains { $0.failureMessage == nil })
    )
    // A connected brain still keeps an earlier message for the computer that
    // starts now: this one goes behind it there, never before it from here.
    let keepsEarlier = sync.startingBrainKeepsEarlier(bot)
    let followsOnBrain = hasActiveLaunch && phoneHeldIds.isEmpty && keepsEarlier != nil
      && existingPending.contains { $0.failureMessage == nil }

    if view.kind == .cloud, view.fleetKey != nil, !view.live, !followsOnBrain {
      store.holdFailedSentMessages(for: bot.id)
      guard store.holdFirstMessage(text, for: bot.id, launchId: nil, clientSendId: sendId) else {
        firstError = "At most \(BotsStore.maxHeldFirstMessagesPerBot) messages can wait while the computer starts."
        ADEHaptics.error()
        return
      }
      // This wake sends every held message, also one that failed before.
      store.noteFirstMessageFailure(nil, for: bot.id)
      if overrideText == nil { firstDraft = ""; firstDraftSendId = nil }
      onUnfocus()
      ADEHaptics.success()
      setPhase(.starting)
      activePollSeconds = 0
      startPollEpoch += 1
      await store.reload()
      await wakeForHeldMessage(bot: bot, sync: sync, store: store, setPhase: setPhase)
      return
    }

    // While a start runs, a message waits where the earlier ones wait: behind
    // those this phone holds, also when a brain has connected since.
    if view.fleetKey == nil && (!sync.hasLiveBotsBrain || (hasActiveLaunch && !phoneHeldIds.isEmpty)) {
      if !hasActiveLaunch { store.holdFailedSentMessages(for: bot.id) }
      guard store.holdFirstMessage(text, for: bot.id, launchId: hasActiveLaunch ? existingLaunchId : launchId, clientSendId: sendId) else {
        firstError = "At most \(BotsStore.maxHeldFirstMessagesPerBot) messages can wait while the computer starts."
        ADEHaptics.error()
        return
      }
      if !hasActiveLaunch { store.noteNewFirstMessageStart(launchId: launchId, for: bot.id) }
      if overrideText == nil { firstDraft = ""; firstDraftSendId = nil }
      onUnfocus()
      ADEHaptics.success()
      setPhase(.starting)
      if hasActiveLaunch { return }
      activePollSeconds = 0
      startPollEpoch += 1
      do {
        let record = try await sync.startBotCloudComputer(bot, launchId: launchId, clientSendId: sendId)
        if cancelGen != launchCancelGeneration || !store.hasHeldFirstMessage(for: bot.id) {
          if let client = await sync.cloudServerClient() { await cancelLaunchQuietly(record.launchId, client: client) }
          return
        }
        activeLaunchRecord = record
        store.updateFirstMessageLaunchId(record.launchId, for: bot.id)
        if record.state == "failed" {
          store.noteFirstMessageFailure(cloudPhoneWords(nonEmptyTrimmed(record.error)) ?? "\(Brand.cloudName) couldn't start the computer.", for: bot.id)
        }
        await store.reload()
      } catch {
        guard cancelGen == launchCancelGeneration else { return }
        if case .computerLimit(let limit)? = error as? CloudServerClient.Failure {
          CloudLaneActions.shared.showComputerLimit(limit)
        }
        ADEHaptics.error()
        store.noteFirstMessageFailure(cloudServerFailureMessage(error), for: bot.id)
      }
      return
    }

    // A connected brain queues each message and starts the scout's computer.
    let effectiveLaunchId = (hasActiveLaunch ? existingLaunchId : nil) ?? launchId
    // It keeps no message this phone holds, and none whose start failed: with a
    // new start each of those goes too, in the order on screen (the brain takes
    // one id once). The earlier ones go again too when the brain that keeps them
    // is away: the account's queue takes one id once, from whichever brain.
    let resendsEarlier = followsOnBrain && keepsEarlier == false
    var outgoing = existingPending
      .filter {
        $0.id == sendId || (hasActiveLaunch
          ? resendsEarlier && $0.failureMessage == nil
          : $0.failureMessage != nil || phoneHeldIds.contains($0.id))
      }
      .map { (id: $0.id, text: $0.id == sendId ? text : $0.text) }
    if !outgoing.contains(where: { $0.id == sendId }) { outgoing.append((id: sendId, text: text)) }
    guard store.noteFirstMessageSent(text, for: bot.id, launchId: effectiveLaunchId, clientSendId: sendId) else {
      firstError = "At most \(BotsStore.maxHeldFirstMessagesPerBot) messages can wait while the computer starts."
      ADEHaptics.error()
      return
    }
    if overrideText == nil { firstDraft = ""; firstDraftSendId = nil }
    onUnfocus()
    ADEHaptics.success()
    setPhase(.starting)
    if !hasActiveLaunch {
      store.noteNewFirstMessageStart(launchId: effectiveLaunchId, for: bot.id)
      // The page sorts them by time: noted again in the order they go.
      for message in outgoing {
        store.noteFirstMessageSent(message.text, for: bot.id, launchId: effectiveLaunchId, clientSendId: message.id)
      }
      activePollSeconds = 0
      startPollEpoch += 1
    }
    for (index, message) in outgoing.enumerated() {
      guard cancelGen == launchCancelGeneration else { return }
      guard !withdrawnIds.contains(message.id) else { continue }
      let failure = await startOnBrain(
        bot, text: message.text, sendId: message.id, launchId: effectiveLaunchId,
        // If the brain link dropped on the initial launch, the server says whether it still started.
        asksServerOnFailure: !hasActiveLaunch && index == 0,
        followsOnBrain: followsOnBrain,
        cancelGen: cancelGen, sync: sync, store: store
      )
      guard let failure else { continue }
      // The later ones stay behind it: Retry sends them all again in order.
      ADEHaptics.error()
      for unsent in outgoing[index...] {
        store.noteFirstMessageFailure(failure, for: bot.id, messageId: unsent.id)
      }
      break
    }
    await store.reload()
  }

  /// Hands one message to the connected brain, which keeps it and starts the
  /// computer. A message taken back meanwhile is taken back there too: only
  /// what the person did counts, never that the bubble left the page (the
  /// scout's chat may just be ready). Answers why the brain did not take it, or nil.
  private func startOnBrain(
    _ bot: BotSummary,
    text: String,
    sendId: String,
    launchId: String,
    asksServerOnFailure: Bool,
    followsOnBrain: Bool,
    cancelGen: Int,
    sync: SyncService,
    store: BotsStore
  ) async -> String? {
    do {
      let raw = try await sync.botsCall(bot, method: "chat.startScout", args: ["text": text, "clientSendId": sendId, "launchId": launchId], toStartingBrain: followsOnBrain)
      let startedLaunchId = ((raw as? [String: Any])?["launchId"] as? String).flatMap(nonEmptyTrimmed)
      let allCancelled = cancelGen != launchCancelGeneration
      if allCancelled || withdrawnIds.contains(sendId) {
        if allCancelled, let startedLaunchId, let client = await sync.cloudServerClient() {
          await cancelLaunchQuietly(startedLaunchId, client: client)
        }
        await cancelStartOnBrainQuietly(bot, clientSendId: sendId, sync: sync)
        return nil
      }
      if let startedLaunchId { store.updateFirstMessageLaunchId(startedLaunchId, for: bot.id) }
      return nil
    } catch {
      guard cancelGen == launchCancelGeneration, !withdrawnIds.contains(sendId) else { return nil }
      if asksServerOnFailure, let client = await sync.cloudServerClient(),
         let started = await discoverActiveBotLaunch(botId: bot.id, client: client),
         started.inProgress || started.reachedRunning {
        guard cancelGen == launchCancelGeneration else { return nil }
        activeLaunchRecord = started
        store.updateFirstMessageLaunchId(started.launchId, for: bot.id)
        return nil
      }
      return error.localizedDescription
    }
  }

  /// The scout's chat opens: words that never went (typed here, or in a
  /// message the brain did not take) go with it, as its composer's draft.
  func carryUnsentWords(to sessionId: String, botId: String, store: BotsStore) {
    let typed = firstDraft.trimmingCharacters(in: .whitespacesAndNewlines)
    let unsent = store.takeFailedSentMessages(for: botId).map(\.text) + (typed.isEmpty ? [] : [typed])
    guard !unsent.isEmpty else { return }
    let key = WorkComposerDraftStore.chatKey(sessionId: sessionId)
    let saved = WorkComposerDraftStore.load(key)
    WorkComposerDraftStore.save((saved.isEmpty ? unsent : [saved] + unsent).joined(separator: "\n\n"), for: key)
    firstDraft = ""
    firstDraftSendId = nil
  }

  /// Retries one failed first message or failed delivery without losing the text
  /// or minting a second `clientSendId`.
  func retryFirstMessage(
    _ bot: BotSummary,
    view: BotHomeView,
    pending: HeldFirstMessage,
    sync: SyncService,
    store: BotsStore,
    setPhase: @escaping @MainActor (BotScreenPhase) -> Void,
    onEnsureLive: @escaping @MainActor (BotSummary, String) async -> Void
  ) async {
    let fresh = store.bot(bot.id) ?? bot
    let freshView = sync.botHomeView(fresh)
    if freshView.live, let fleetKey = freshView.fleetKey {
      store.holdFailedSentMessages(for: fresh.id)
      store.noteFirstMessageFailure(nil, for: fresh.id, messageId: pending.id)
      await onEnsureLive(fresh, fleetKey)
      return
    }
    await sendFirstMessage(
      fresh, view: freshView, overrideText: pending.text,
      overrideSendId: pending.clientSendId ?? pending.id, retryingFailed: true,
      sync: sync, store: store, setPhase: setPhase, onUnfocus: {}
    )
  }

  /// Moves one failed message back into the composer immediately and cancels it
  /// on a connected brain in the background without waiting.
  func putBackFirstMessage(
    _ bot: BotSummary,
    pending: HeldFirstMessage,
    sync: SyncService,
    store: BotsStore,
    setPhase: @escaping @MainActor (BotScreenPhase) -> Void,
    onFocus: @MainActor () -> Void
  ) {
    // Words typed meanwhile stay, after the ones that come back.
    let typed = !firstDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    firstDraft = typed ? "\(pending.text)\n\n\(firstDraft)" : pending.text
    firstDraftSendId = typed ? nil : pending.clientSendId
    onFocus()
    removeFailedLocallyAndCancelOnBrain(bot, pending: pending, sync: sync, store: store, setPhase: setPhase)
  }

  /// Dismisses one failed message immediately and cancels it on a connected
  /// brain in the background without waiting.
  func dismissFirstMessage(
    _ bot: BotSummary,
    pending: HeldFirstMessage,
    sync: SyncService,
    store: BotsStore,
    setPhase: @escaping @MainActor (BotScreenPhase) -> Void
  ) {
    removeFailedLocallyAndCancelOnBrain(bot, pending: pending, sync: sync, store: store, setPhase: setPhase)
  }

  private func removeFailedLocallyAndCancelOnBrain(
    _ bot: BotSummary,
    pending: HeldFirstMessage,
    sync: SyncService,
    store: BotsStore,
    setPhase: @escaping @MainActor (BotScreenPhase) -> Void
  ) {
    withdrawnIds.insert(pending.id)
    store.clearFirstMessage(for: bot.id, messageId: pending.id)
    let remainingEmpty = store.pendingFirstMessages(for: bot.id).isEmpty
    if remainingEmpty {
      activeLaunchRecord = nil
      setPhase(.firstMessage)
    }
    if nonEmptyTrimmed(pending.clientSendId) != nil || remainingEmpty {
      cancelOnBrainWithoutWaiting(bot, clientSendId: pending.clientSendId, sync: sync)
    }
  }

  /// Cancels either one queued message (leaving other queued messages and the
  /// launch running unless it was the last one) or a rediscovered launch when
  /// `pending` is nil.
  func cancelFirstMessage(
    _ bot: BotSummary,
    pending: HeldFirstMessage?,
    sync: SyncService,
    store: BotsStore,
    setPhase: @escaping @MainActor (BotScreenPhase) -> Void
  ) async {
    if let pending {
      guard !cancellingMessageIds.contains(pending.id) else { return }
      cancellingMessageIds.insert(pending.id)
      launchCancelError = nil
      defer { cancellingMessageIds.remove(pending.id) }

      // One that failed waits for no computer.
      let isLast = !store.pendingFirstMessages(for: bot.id).contains { $0.id != pending.id && $0.failureMessage == nil }
      if isLast {
        launchCancelGeneration += 1
        if let launchId = activeLaunchRecord?.launchId ?? pending.launchId,
           activeLaunchRecord?.state != "done",
           !(await cancelLaunchOrReport(launchId, sync: sync)) {
          return
        }
      }
      withdrawnIds.insert(pending.id)
      if sync.hasLiveBotsBrain, (nonEmptyTrimmed(pending.clientSendId) != nil || isLast) {
        await cancelStartOnBrainQuietly(bot, clientSendId: pending.clientSendId, sync: sync)
      }
      store.clearFirstMessage(for: bot.id, messageId: pending.id)
      if isLast {
        activeLaunchRecord = nil
        setPhase(.firstMessage)
      }
      ADEHaptics.light()
      return
    }

    guard !launchCancelling else { return }
    launchCancelling = true
    launchCancelError = nil
    launchCancelGeneration += 1
    defer { launchCancelling = false }
    if let launchId = activeLaunchRecord?.launchId, !(await cancelLaunchOrReport(launchId, sync: sync)) {
      return
    }
    if sync.hasLiveBotsBrain {
      await cancelStartOnBrainQuietly(bot, clientSendId: nil, sync: sync)
    }
    activeLaunchRecord = nil
    store.clearFirstMessage(for: bot.id)
    setPhase(.firstMessage)
    ADEHaptics.light()
  }

  func dismissFailedLaunch(setPhase: @MainActor (BotScreenPhase) -> Void) {
    activeLaunchRecord = nil
    setPhase(.firstMessage)
  }

  /// Rediscovers an active or recently failed `kind: "bot"` launch and polls
  /// its record + the scouts list only while the app is active. The 12-minute
  /// poll budget counts active foreground time only.
  func followBotStart(
    _ bot: BotSummary,
    view: BotHomeView,
    phase: BotScreenPhase,
    isActive: Bool,
    sync: SyncService,
    store: BotsStore,
    machineFleet: MachineFleet,
    setPhase: @escaping @MainActor (BotScreenPhase) -> Void
  ) async {
    guard isActive, view.kind == .cloud, !view.live else { return }
    guard phase == .firstMessage || phase == .starting || !store.pendingFirstMessages(for: bot.id).isEmpty else { return }
    guard activePollSeconds < Self.maxPollWindow else { return }

    let sliceStartedAt = Date()
    defer { activePollSeconds += max(0, Date().timeIntervalSince(sliceStartedAt)) }

    var currentLaunchId = store.pendingFirstMessages(for: bot.id).compactMap(\.launchId).first ?? activeLaunchRecord?.launchId
    if currentLaunchId == nil, let client = await sync.cloudServerClient(),
       let discovered = await discoverActiveBotLaunch(botId: bot.id, client: client) {
      guard !Task.isCancelled else { return }
      activeLaunchRecord = discovered
      currentLaunchId = discovered.launchId
      if !store.pendingFirstMessages(for: bot.id).isEmpty {
        store.updateFirstMessageLaunchId(discovered.launchId, for: bot.id)
      }
      if discovered.state == "failed" {
        store.noteFirstMessageFailure(cloudPhoneWords(nonEmptyTrimmed(discovered.error)) ?? "\(Brand.cloudName) couldn't start the computer.", for: bot.id)
        setPhase(.firstMessage)
        return
      }
      if discovered.inProgress || discovered.reachedRunning { setPhase(.starting) }
    }

    while !Task.isCancelled, (activePollSeconds + Date().timeIntervalSince(sliceStartedAt)) < Self.maxPollWindow {
      let pendingList = store.pendingFirstMessages(for: bot.id)
      let stillActive = pendingList.contains(where: { $0.failureMessage == nil })
        || (activeLaunchRecord?.inProgress == true || activeLaunchRecord?.reachedRunning == true)
      guard stillActive else { return }

      currentLaunchId = pendingList.compactMap(\.launchId).first ?? activeLaunchRecord?.launchId
      if let client = await sync.cloudServerClient() {
        if let id = currentLaunchId {
          do {
            let record = try await client.launch(id)
            guard !Task.isCancelled else { return }
            activeLaunchRecord = record
            if record.state == "failed" {
              store.noteFirstMessageFailure(cloudPhoneWords(nonEmptyTrimmed(record.error)) ?? "\(Brand.cloudName) couldn't start the computer.", for: bot.id)
              setPhase(.firstMessage)
              return
            }
            if record.state == "cancelled" {
              withdrawnIds.formUnion(store.pendingFirstMessages(for: bot.id).map(\.id))
              store.clearFirstMessage(for: bot.id)
              activeLaunchRecord = nil
              setPhase(.firstMessage)
              return
            }
          } catch CloudServerClient.Failure.noAccess {
            if let discovered = await discoverActiveBotLaunch(botId: bot.id, client: client) {
              activeLaunchRecord = discovered
              store.updateFirstMessageLaunchId(discovered.launchId, for: bot.id)
            }
          } catch {
            if !Task.isCancelled { CloudPollFailures.report(error, area: "scouts.start") }
          }
        } else if let discovered = await discoverActiveBotLaunch(botId: bot.id, client: client) {
          activeLaunchRecord = discovered
          store.updateFirstMessageLaunchId(discovered.launchId, for: bot.id)
        }
      }

      guard !Task.isCancelled else { return }
      await store.reload()
      await sync.refreshCloudServerInstances()
      guard !Task.isCancelled else { return }
      let freshBot = store.bot(bot.id) ?? bot
      let freshView = sync.botHomeView(freshBot)
      if freshView.live { return }
      if let fleetKey = freshView.fleetKey {
        if activeLaunchRecord?.reachedRunning == true || sync.cloudServerInstance(fleetKey: fleetKey)?.isAwake == true {
          _ = await sync.pairBotHomeIfNew(fleetKey: fleetKey)
          machineFleet.ensureLive(machineKey: fleetKey)
        } else if nonEmptyTrimmed(freshBot.status?.sessionId) != nil, !store.hasHeldFirstMessage(for: bot.id) {
          return
        }
      }
      let elapsedActive = activePollSeconds + Date().timeIntervalSince(sliceStartedAt)
      let delaySeconds: UInt64 = elapsedActive < 60 ? 3 : 5
      do { try await Task.sleep(nanoseconds: delaySeconds * 1_000_000_000) } catch { return }
    }
  }

  /// Wakes a cloud scout's computer for its held first message(s) and waits.
  func wakeForHeldMessage(bot: BotSummary, sync: SyncService, store: BotsStore, setPhase: @escaping @MainActor (BotScreenPhase) -> Void) async {
    guard !heldWaking else { return }
    heldWaking = true
    defer { heldWaking = false }
    setPhase(.starting)
    let view = sync.botHomeView(bot)
    let woke: Bool
    if let fleetKey = view.fleetKey {
      // Its own task: a wake that is cut short by a fold reads as a failed one.
      let wake = Task { @MainActor in
        await Self.waitForComputerList(naming: fleetKey)
        // Its computer may be newer than this phone's list of cloud computers.
        if !sync.cloudMachineFleetKeys.contains(fleetKey) { await sync.refreshCloudServerInstances() }
        // Taken back meanwhile: nothing to wake it for.
        guard store.hasHeldFirstMessage(for: bot.id) else { return false }
        return await sync.wakeCloudComputer(fleetKey: fleetKey, reason: .userMessage)
      }
      woke = await wake.value
    } else {
      woke = false
    }
    if !woke {
      let current = store.bot(bot.id) ?? bot
      guard store.hasHeldFirstMessage(for: bot.id), !sync.botHomeView(current).live else { return }
      let failure = view.fleetKey.flatMap { sync.cloudWakeFailure(fleetKey: $0) } ?? "Try again in a minute."
      store.noteFirstMessageFailure("\(bot.name)'s \(Brand.cloudName) computer didn't start: \(failure)", for: bot.id)
      setPhase(.firstMessage)
    }
  }

  // MARK: Private helpers

  /// A launch opens the page before the account and its computers are read,
  /// and without them no computer can be woken.
  private static func waitForComputerList(naming fleetKey: String) async {
    let account = AccountService.shared
    let clock = ContinuousClock()
    let end = clock.now + .seconds(15)
    while clock.now < end {
      switch account.phase {
      case .loading:
        break
      case .signedIn where account.machine(forFleetKey: fleetKey) == nil
        && (account.machinesState == .idle || account.machinesState == .loading):
        break
      default:
        return
      }
      try? await Task.sleep(for: .milliseconds(100))
    }
  }

  private func cancelLaunchOrReport(_ launchId: String, sync: SyncService) async -> Bool {
    guard let client = await sync.cloudServerClient() else { return true }
    do {
      _ = try await client.cancelLaunch(launchId)
      return true
    } catch CloudServerClient.Failure.noAccess {
      // Not created on the server yet: safe to clear locally.
      return true
    } catch {
      launchCancelError = cloudServerFailureMessage(error)
      ADEHaptics.error()
      return false
    }
  }

  private func cancelOnBrainWithoutWaiting(_ bot: BotSummary, clientSendId: String?, sync: SyncService) {
    guard sync.hasLiveBotsBrain else { return }
    Task { @MainActor in
      await self.cancelStartOnBrainQuietly(bot, clientSendId: clientSendId, sync: sync)
    }
  }

  private func cancelStartOnBrainQuietly(_ bot: BotSummary, clientSendId: String?, sync: SyncService) async {
    let args: [String: Any] = nonEmptyTrimmed(clientSendId).map { ["clientSendId": $0] } ?? [:]
    do {
      _ = try await sync.botsCall(bot, method: "chat.cancelStart", args: args, toStartingBrain: true)
    } catch {
      if !Task.isCancelled {
        CrashReporting.breadcrumb("scouts.start", message: "cancel_start_failed", data: ["error": CrashReporting.redactedErrorDescription(error)])
      }
    }
  }

  private func cancelLaunchQuietly(_ launchId: String, client: CloudServerClient) async {
    do {
      _ = try await client.cancelLaunch(launchId)
    } catch CloudServerClient.Failure.noAccess {
      // Already gone or never created on the server.
    } catch {
      if !Task.isCancelled {
        CrashReporting.breadcrumb("scouts.start", message: "late_cancel_launch_failed", data: ["error": CrashReporting.redactedErrorDescription(error)])
      }
    }
  }

  private func discoverActiveBotLaunch(botId: String, client: CloudServerClient) async -> CloudLaunchRecord? {
    do {
      return try await client.activeBotLaunches(botId: botId).first
    } catch {
      if !Task.isCancelled { CloudPollFailures.report(error, area: "scouts.start") }
      return nil
    }
  }
}

/// A cloud scout with no live chat yet: normal chat screen with carried
/// conversation (if moved or replacing a deleted computer), queued bubbles,
/// one normal waiting line or failed rows, and an open composer at the bottom.
struct BotFirstMessageView: View {
  let bot: BotSummary
  let view: BotHomeView
  let phase: BotScreenPhase
  let isFixture: Bool
  @ObservedObject var start: BotCloudStartController
  @ObservedObject var store: BotsStore
  let syncService: SyncService
  let setPhase: @MainActor (BotScreenPhase) -> Void
  let onEnsureLive: @MainActor (BotSummary, String) async -> Void

  @State private var firstFocused = false
  @State private var firstMessagePosition = ScrollPosition()

  var body: some View {
    let pendingMessages = store.pendingFirstMessages(for: bot.id)
    let launchError = start.activeLaunchRecord?.state == "failed"
      ? (cloudPhoneWords(nonEmptyTrimmed(start.activeLaunchRecord?.error)) ?? "\(Brand.cloudName) couldn't start the computer.")
      : nil
    let hasPendingOrLaunch = !pendingMessages.isEmpty || start.activeLaunchRecord != nil || phase == .starting
    let hasActiveMessage = pendingMessages.contains { ($0.failureMessage ?? launchError) == nil }
    let isStarting = hasActiveMessage
      || (pendingMessages.isEmpty && launchError == nil && (start.activeLaunchRecord != nil || phase == .starting))
    let latestFailure = pendingMessages.last?.failureMessage ?? launchError

    VStack(spacing: 0) {
      ScrollView {
        VStack(alignment: .leading, spacing: 14) {
          if !start.carriedTailTurns.isEmpty {
            carriedConversation
          } else if !hasPendingOrLaunch {
            emptyState
          }

          if !pendingMessages.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
              ForEach(pendingMessages) { pending in
                firstMessageBubbleRow(
                  pending: pending,
                  failureReason: pending.failureMessage ?? launchError,
                  isLast: !pendingMessages.contains { $0.id != pending.id && ($0.failureMessage ?? launchError) == nil }
                )
              }
              if isStarting {
                startingWaitLine(showsCancel: false)
              } else if let cancelError = start.launchCancelError {
                Text(cancelError)
                  .font(.caption2)
                  .foregroundStyle(ADEColor.danger)
                  .fixedSize(horizontal: false, vertical: true)
              }
            }
          } else if let launchError {
            failedLaunchNoticeRow(reason: launchError)
          } else if isStarting {
            startingWaitLine(showsCancel: true)
          }

          if let firstError = start.firstError {
            ADENoticeCard(
              title: "Couldn't send your message", message: firstError,
              icon: "exclamationmark.triangle", tint: ADEColor.danger,
              actionTitle: start.firstDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : "Try again",
              action: { sendCurrentDraft() },
              onDismiss: { start.firstError = nil }
            )
          }
        }
        .frame(maxWidth: ADESettingsPageLayout.readingWidth)
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 16)
        .padding(.vertical, 20)
      }
      .defaultScrollAnchor(start.carriedTailTurns.isEmpty && !hasPendingOrLaunch ? .center : .bottom, for: .alignment)
      .scrollBounceBehavior(.basedOnSize)
      .scrollDismissesKeyboard(.interactively)
      .scrollPosition($firstMessagePosition)
      .onChange(of: start.firstError) { _, error in if error != nil { firstMessagePosition.scrollTo(edge: .bottom) } }
      .onChange(of: latestFailure) { _, reason in if reason != nil { firstMessagePosition.scrollTo(edge: .bottom) } }
      .onChange(of: pendingMessages.count) { _, count in if count > 0 { firstMessagePosition.scrollTo(edge: .bottom) } }
      .task(id: "\(bot.id)|\(bot.home?.chosenAt ?? "")") {
        guard !isFixture else { return }
        await start.loadCarriedConversation(bot: bot, sync: syncService)
      }

      ADEPlainGlassComposer(
        text: $start.firstDraft,
        isFocused: $firstFocused,
        attachments: $start.firstAttachments,
        placeholder: "Message \(bot.name)…",
        acceptsPastedImages: false,
        sendEnabled: !start.firstSending && !start.isCancelling && !start.firstDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
        sending: start.firstSending,
        sendAccessibilityLabel: "Send to \(bot.name)",
        dictationTargetId: "bot-first-\(bot.id)",
        onSend: { sendCurrentDraft() },
        menu: { startDictation in
          ADEMenu {
            if SpeechDictationService.isAvailable {
              Button(action: startDictation) { Label("Dictate", systemImage: "mic") }
            }
          } label: {
            Image(systemName: "ellipsis")
              .font(.system(size: 15, weight: .semibold))
              .foregroundStyle(ADEColor.textSecondary)
              .frame(width: 36, height: 36)
              .contentShape(Circle())
              .frame(minWidth: 44, minHeight: 44)
          }
          .accessibilityLabel("Composer options")
        },
        controls: { EmptyView() }
      )
      .frame(maxWidth: ADESettingsPageLayout.readingWidth)
      .padding(.horizontal, 16)
      .padding(.bottom, 12)
    }
  }

  private var emptyState: some View {
    VStack(spacing: 20) {
      BotAvatarView(look: bot.look, size: 112, state: .signature, label: bot.name)
        .background { CtoAvatarHalo(color: bot.look.tintColor, diameter: 244) }
      ADEEmptyStateView(
        symbol: "bubble.left.and.text.bubble.right",
        title: "What should \(bot.name) do?",
        message: "Tell it its job. Its \(Brand.cloudName) computer starts with this first message.",
        tint: bot.look.tintColor
      ) {
        if !firstFocused && start.firstError == nil {
          Button { firstFocused = true } label: {
            Label("Write a message", systemImage: "square.and.pencil")
              .frame(minHeight: 44)
          }
          .buttonStyle(ADEKitButtonStyle(prominent: true, brand: ADEColor.accentDeep))
        }
      }
      .frame(maxWidth: 500)
    }
    .frame(maxWidth: .infinity)
  }

  private func sendCurrentDraft() {
    Task {
      await start.sendFirstMessage(bot, view: view, sync: syncService, store: store, setPhase: setPhase, onUnfocus: { firstFocused = false })
    }
  }

  private func inlineActionButton(_ title: String, color: Color, disabled: Bool = false, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Text(title)
        .font(.caption.weight(.semibold))
        .foregroundStyle(color)
        .padding(.horizontal, 6)
        .frame(minWidth: 44, minHeight: 44)
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(disabled)
  }

  /// One queued or failed user bubble with its own Cancel (while waiting) or
  /// Try again / Put back / Dismiss (when failed).
  private func firstMessageBubbleRow(pending: HeldFirstMessage, failureReason: String?, isLast: Bool) -> some View {
    let cancelling = start.cancellingMessageIds.contains(pending.id)
    let canCancel = failureReason == nil && (!isLast || start.activeLaunchRecord?.state != "done")
    return VStack(alignment: .trailing, spacing: 2) {
      WorkChatMessageBubble(
        message: WorkChatMessage(
          id: "bot-first-\(pending.id)",
          role: "user",
          markdown: pending.text,
          timestamp: pending.heldAt,
          turnId: nil,
          itemId: nil,
          deliveryState: failureReason != nil ? "failed" : nil
        ),
        maxUserBubbleWidth: 320,
        onOpenFullOutput: {}
      )
      if let failureReason {
        VStack(alignment: .trailing, spacing: 2) {
          Text(failureReason)
            .font(.caption2)
            .foregroundStyle(ADEColor.danger)
            .multilineTextAlignment(.trailing)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 2)
            .padding(.top, 2)
          HStack(spacing: 4) {
            inlineActionButton("Try again", color: ADEColor.accent, disabled: start.firstSending || start.isCancelling) {
              Task {
                await start.retryFirstMessage(bot, view: view, pending: pending, sync: syncService, store: store, setPhase: setPhase, onEnsureLive: onEnsureLive)
              }
            }
            inlineActionButton("Put back", color: ADEColor.accent) {
              start.putBackFirstMessage(bot, pending: pending, sync: syncService, store: store, setPhase: setPhase, onFocus: { firstFocused = true })
            }
            inlineActionButton("Dismiss", color: ADEColor.textSecondary) {
              start.dismissFirstMessage(bot, pending: pending, sync: syncService, store: store, setPhase: setPhase)
            }
          }
        }
        .frame(maxWidth: 320, alignment: .trailing)
        .frame(maxWidth: .infinity, alignment: .trailing)
      } else if canCancel {
        Button {
          Task { await start.cancelFirstMessage(bot, pending: pending, sync: syncService, store: store, setPhase: setPhase) }
        } label: {
          Text(cancelling ? "Cancelling…" : "Cancel")
            .font(.caption2.weight(.semibold))
            .foregroundStyle(ADEColor.textMuted)
            .padding(.horizontal, 4)
            .frame(minWidth: 44, minHeight: 44, alignment: .trailing)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(cancelling)
        .accessibilityLabel("Cancel this message")
        .frame(maxWidth: .infinity, alignment: .trailing)
      }
    }
  }

  /// One normal waiting line matching a regular cloud chat, with Cancel when
  /// tracking a launch rediscovered without local bubbles.
  private func startingWaitLine(showsCancel: Bool) -> some View {
    let phrase = botCloudStartingPhrase(botName: bot.name, hasComputer: view.fleetKey != nil, launchState: start.activeLaunchRecord?.state, isLive: view.live)
    let canCancel = showsCancel && start.activeLaunchRecord?.state != "done" && start.activeLaunchRecord != nil
    return VStack(alignment: .leading, spacing: 4) {
      HStack(spacing: 8) {
        ProgressView().controlSize(.small)
        Text(phrase)
          .font(.subheadline)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 8)
        if canCancel {
          inlineActionButton(start.launchCancelling ? "Cancelling…" : "Cancel", color: ADEColor.textMuted, disabled: start.launchCancelling) {
            Task { await start.cancelFirstMessage(bot, pending: nil, sync: syncService, store: store, setPhase: setPhase) }
          }
          .accessibilityLabel("Cancel starting \(bot.name)")
        }
      }
      if let cancelError = start.launchCancelError {
        Text(cancelError)
          .font(.caption2)
          .foregroundStyle(ADEColor.danger)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
  }

  /// Shown when a launch rediscovered after reopen failed without a local held bubble.
  private func failedLaunchNoticeRow(reason: String) -> some View {
    ADENoticeCard(
      title: "Couldn't start \(bot.name)'s computer",
      message: reason,
      icon: "exclamationmark.triangle",
      tint: ADEColor.danger,
      actionTitle: start.firstDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : "Try again",
      action: { sendCurrentDraft() },
      onDismiss: { start.dismissFailedLaunch(setPhase: setPhase) }
    )
  }

  private var carriedConversation: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 10) {
        BotAvatarView(look: bot.look, size: 36, state: .still, label: bot.name)
          .background { CtoAvatarHalo(color: bot.look.tintColor, diameter: 66) }
        Text(start.carriedFromName.map { "Moved from \($0) · Send a message to wake \(bot.name) on \(Brand.cloudName)." }
          ?? "Send a message to wake \(bot.name) on \(Brand.cloudName).")
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      .adeKitCard(padding: 12)
      ForEach(start.carriedTailTurns) { turn in
        HStack {
          if turn.isUser { Spacer(minLength: 40) }
          Text(turn.text)
            .font(.body)
            .foregroundStyle(turn.isUser ? Color.white : ADEColor.textPrimary)
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(
              turn.isUser ? ADEColor.accentDeep : ADEKit.surface,
              in: RoundedRectangle(cornerRadius: 16, style: .continuous)
            )
          if !turn.isUser { Spacer(minLength: 40) }
        }
      }
    }
  }
}
