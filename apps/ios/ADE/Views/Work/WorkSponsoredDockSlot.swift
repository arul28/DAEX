import SwiftUI

#if DEBUG
extension EnvironmentValues {
  @Entry var previewCliAd: CloudSponsoredAd? = nil
}
#endif

// MARK: - The dock above the prompt box

private let workSponsoredCardStops: Set<String> = ["off", "plan", "country", "consent", "not_cloud", "notice", "unverified"]
private let workSponsoredRoutedNotCloudTries = 3

private struct WorkSponsoredTimedPoll: Equatable {
  let turnKey: String
  let everyMinutes: Int
  let activeMinutes: Int
}

/// Reference box kept up to date with the latest `WorkSponsoredDockSlot` inputs so long-running
/// timed/routed polling tasks always read fresh transcript/turn/card state without restarting on every token.
@MainActor
private final class WorkSponsoredDockLiveContext {
  var instanceId: String?
  weak var thread: ChatThreadModel?
  var turn: CloudSponsoredTurn?
  var sentTurn: CloudSponsoredSentTurn?
  var turnActive = false
  var waitingOnPerson = false
  var isRoutedParent = false
  var hasPrimaryCard = false
  var primaryReplyPending = false
  var freeModels: CloudFreeModelsState?
}

/// Directly above the prompt box: shows
/// 1. a running turn's mid-turn timed card (`phase: "timed"`), OR
/// 2. a card claimed at Send or the latest finished reply’s docked card, OR
/// 3. a parent chat's routed card (`phase: "routed"`, yielding to any workspace card) when its agent spun up a DAEX Cloud lane.
struct WorkSponsoredDockSlot: View {
  /// The ADE Cloud lane computer of a chat that may show cards; nil elsewhere.
  let instanceId: String?
  let sessionId: String
  /// A turn runs now: the previous reply's card stays, and a long turn polls `phase: "timed"`.
  let turnActive: Bool
  /// A question, approval or permission waits on the person: no card.
  var waitingOnPerson = false
  /// The latest finished turn (fresh), or nil while one runs.
  let turn: CloudSponsoredTurn?
  @ObservedObject var slot: WorkSponsoredSlotModel
  /// Set in an ADE Free Models chat that may show cards, on any machine.
  var freeModels: CloudFreeModelsState? = nil
  /// Pricing v3: this chat holds (or recently held) the live cloud iPhone.
  var holdsPhone = false
  /// Human-readable title for the "Why am I seeing this?" sheet.
  var chatTitle: String? = nil
  /// Reference to the chat thread model, read lazily via `untrackedFrame` in
  /// `phase: "timed"` / `phase: "routed"` tasks without storing `[WorkChatEnvelope]`
  /// on the SwiftUI `View` struct (prevents AttributeGraph deep array diffs).
  var thread: ChatThreadModel? = nil
  /// Running turn with `turnId` for `phase: "timed"`.
  var sentTurn: CloudSponsoredSentTurn? = nil
  var cli = false
  #if DEBUG
  @Environment(\.previewCliAd) private var previewCliAd
  #endif
  @ObservedObject private var store = CloudSponsoredStore.shared
  @ObservedObject private var accountStore = AccountCloudStore.shared
  /// The latest finished reply's card, kept while the next turn runs.
  @State private var kept: WorkSponsoredPlacedAd?
  /// A mid-turn timed card (`phase: "timed"`), cleared when hidden or when the turn ends.
  @State private var timedCard: (key: String, ad: CloudSponsoredAd)?
  /// A routed card (`phase: "routed"`) for a chat whose agent spun up a DAEX Cloud lane.
  @State private var routedCard: (key: String, ad: CloudSponsoredAd, routed: CloudSponsoredRouted, proved: Bool, receivedAt: Date)?
  /// Latest live view inputs for async polling tasks (`pollTimedCards` / `pollRoutedCards`).
  @State private var liveContext = WorkSponsoredDockLiveContext()
  /// True only while a primary reply-end ask is actively in flight (clears on `unavailable` so routed cards are never stuck).
  @State private var primaryAskInFlight = false

  private var placeId: String { CloudSponsoredStore.placeId(sessionId: sessionId, format: .abovePrompt) }
  private var routedPlaceId: String { "\(sessionId)#routed" }
  private var turnKey: String? { turn.map { CloudSponsoredStore.turnKey(chatId: sessionId, turnId: $0.turnId) } }
  private var cardRules: CloudSponsoredCardRules? { accountStore.account?.sponsoredCards }
  private var hasPrimaryTarget: Bool {
    #if DEBUG
    // The fixture has no live computer. Keep presence and warm-up requests off the network.
    if previewCliAd != nil { return true }
    #endif
    return instanceId != nil || holdsPhone || freeModels != nil
  }

  private var timedPoll: WorkSponsoredTimedPoll? {
    guard turnActive, !waitingOnPerson, hasPrimaryTarget, store.appActive, slot.chatVisible,
          let sentTurn, store.stoppedTimedTurnByChat[sessionId] != sentTurn.turnId,
          freeModels?.granted ?? cloudChatAdsOn() else { return nil }
    let key = CloudSponsoredStore.turnKey(chatId: sessionId, turnId: sentTurn.turnId)
    if let rules = cardRules, let timed = rules.timed {
      return WorkSponsoredTimedPoll(turnKey: key, everyMinutes: timed.everyMinutes, activeMinutes: rules.activeMinutes)
    }
    // Free Models can receive timed cards even outside the general rollout.
    guard freeModels != nil else { return nil }
    return WorkSponsoredTimedPoll(turnKey: key, everyMinutes: 15, activeMinutes: 5)
  }

  /// The account shows docked reply cards here: its yes, in the docked format.
  private var docked: Bool {
    guard hasPrimaryTarget, freeModels?.granted ?? cloudChatAdsOn() else { return false }
    let format = freeModels?.format ?? cloudChatAdsFormat()
    // A Send that claimed the dock stays there through reply-end, including its proof after X.
    return cli || format == .abovePrompt || (format != .inline && turnKey.map { store.displayedAtSend.contains($0) } == true)
  }

  private var wanted: Bool {
    guard !waitingOnPerson, docked, let turn, let turnKey, store.noticeTurns[turnKey] == nil else { return false }
    guard turn.isFresh(), !store.sendInFlight.contains(turnKey), store.appActive, slot.chatVisible else { return false }
    return store.displayedAtSend.contains(turnKey) || (!store.hiddenTurns.contains(turnKey) && store.placeFree(forChat: sessionId))
  }

  private var replyWhyContext: WorkSponsoredWhyContext {
    WorkSponsoredWhyContext.resolve(
      freeModels: freeModels,
      holdsPhone: holdsPhone,
      instanceId: instanceId,
      chatId: sessionId,
      chatTitle: chatTitle,
      timed: false
    )
  }

  private var timedWhyContext: WorkSponsoredWhyContext {
    WorkSponsoredWhyContext.resolve(
      freeModels: freeModels,
      holdsPhone: holdsPhone,
      instanceId: instanceId,
      chatId: sessionId,
      chatTitle: chatTitle,
      timed: true
    )
  }

  private var shownTimed: (key: String, ad: CloudSponsoredAd)? {
    guard !waitingOnPerson, turnActive, hasPrimaryTarget, store.appActive, slot.chatVisible,
          let timedCard, !store.hiddenTurns.contains(CloudSponsoredStore.turnKey(chatId: sessionId, turnId: timedCard.key)),
          freeModels?.granted == true || cloudChatAdsOn() else { return nil }
    return timedCard
  }

  private var shownReply: WorkSponsoredPlacedAd? {
    guard !waitingOnPerson, hasPrimaryTarget, shownTimed == nil else { return nil }
    let candidate: WorkSponsoredPlacedAd
    if let id = sentTurn?.turnId ?? turn?.turnId,
       let ad = store.displayAd(for: CloudSponsoredStore.turnKey(chatId: sessionId, turnId: id), format: .abovePrompt) {
      candidate = WorkSponsoredPlacedAd(turnKey: CloudSponsoredStore.turnKey(chatId: sessionId, turnId: id), turnId: id, ad: ad, format: .abovePrompt)
    } else if let kept, turnActive {
      candidate = kept
    } else {
      return nil
    }
    guard workSponsoredPlacedAllowed(candidate, slot: slot, store: store, account: accountStore, freeModels: freeModels, cli: cli) else { return nil }
    return candidate
  }

  /// Both local AND cloud parent chats in `routed.parentChats` can host routed cards for their cloud lanes.
  private var isRoutedParent: Bool {
    guard let routed = cardRules?.routed else { return false }
    return routed.parentChats.contains(sessionId)
  }

  // A local routed parent has no own reply slot. The account answer runs
  // through the normal consent card, without an own-computer ad request.
  private var routedNotice: Bool? {
    guard cli, !hasPrimaryTarget, isRoutedParent, !waitingOnPerson,
          store.appActive, slot.chatVisible, !store.adsNoticeAnswered,
          let ads = accountStore.account?.pricing?.ads, ads.available, !ads.noticeSeen,
          !ads.serverDeliversNotice || ads.noticeDue == true else { return nil }
    return ads.startsOn
  }

  private var shownRouted: (key: String, ad: CloudSponsoredAd, routed: CloudSponsoredRouted, proved: Bool)? {
    guard !waitingOnPerson, isRoutedParent, shownTimed == nil, shownReply == nil,
          store.appActive, slot.chatVisible, cloudChatAdsOn(),
          let routedCard,
          !store.hiddenTurns.contains(CloudSponsoredStore.turnKey(chatId: routedCard.routed.chatId.isEmpty ? sessionId : routedCard.routed.chatId, turnId: routedCard.key)) else { return nil }
    let windowSec = Double(max(1, accountStore.account?.pricing?.ads.windowMinutes ?? 60)) * 60
    guard Date().timeIntervalSince(routedCard.receivedAt) < windowSec else { return nil }
    return (routedCard.key, routedCard.ad, routedCard.routed, routedCard.proved)
  }

  private var activeCardId: String? {
    if let timed = shownTimed { return "timed:\(timed.key)" }
    if let reply = shownReply { return "reply:\(reply.turnKey)" }
    if let routed = shownRouted { return "routed:\(routed.key)" }
    return nil
  }

  var body: some View {
    let timed = shownTimed
    let timedPoll = timedPoll
    let reply = shownReply
    let routed = shownRouted
    let wanted = wanted
    let testFlag = workSponsoredTest(freeModels: freeModels, account: accountStore)
    let _ = syncLiveContext(hasPrimaryCard: timed != nil || reply != nil, primaryReplyPending: primaryAskInFlight)
    VStack(spacing: 0) {
      if let notice = routedNotice, store.holder == routedPlaceId {
        WorkSponsoredConsentCard(
          confirmYes: accountStore.account?.sponsored?.confirmYes == true, format: .abovePrompt,
          words: CloudBalanceWords(accountStore.account), notice: notice, adWords: CloudAdPriceWords(accountStore.account)
        )
      } else if let timed, store.placeFree(forChat: sessionId) {
        dockCardView(
          ad: timed.ad,
          test: testFlag,
          whyContext: timedWhyContext,
          feedback: CloudSponsoredFeedbackTarget(chatId: sessionId, turnId: timed.key),
          onHide: {
            timedCard = nil
            store.hide(chatId: sessionId, turnId: timed.key)
          }
        )
      } else if let reply, store.placeFree(forChat: sessionId) {
        dockCardView(
          ad: reply.ad,
          test: testFlag,
          whyContext: replyWhyContext,
          feedback: CloudSponsoredFeedbackTarget(chatId: sessionId, turnId: reply.turnId),
          onHide: { store.hide(chatId: sessionId, turnId: reply.turnId) }
        )
        .id(reply.turnKey)
      } else if let routed, store.placeFree(forChat: sessionId, yields: true), store.holder == routedPlaceId || store.holder == nil {
        dockCardView(
          ad: routed.ad,
          test: testFlag,
          whyContext: WorkSponsoredWhyContext(
            kind: .routed,
            chatId: routed.routed.chatId,
            chatTitle: cloudSponsoredLaneDisplayName(routed.routed.laneName),
            isCurrentChat: routed.routed.chatId == sessionId,
            proved: routed.proved
          ),
          feedback: CloudSponsoredFeedbackTarget(chatId: routed.routed.chatId.isEmpty ? sessionId : routed.routed.chatId, turnId: routed.key),
          onHide: {
            routedCard = nil
            store.hide(chatId: routed.routed.chatId.isEmpty ? sessionId : routed.routed.chatId, turnId: routed.key)
          }
        )
      }
    }
    .frame(maxWidth: .infinity)
    .animation(.easeInOut(duration: 0.18), value: activeCardId)
    #if DEBUG
    .onAppear {
      if isRoutedParent, let previewCliAd {
        routedCard = ("preview-routed", previewCliAd, CloudSponsoredRouted(instanceId: "child", laneName: "Checkout", chatId: "child-cli"), true, Date())
      }
    }
    #endif
    .task(id: "\(activeCardId ?? "")|\(routedNotice != nil)|\(store.holder ?? "")") {
      if timed != nil || reply != nil {
        store.release(routedPlaceId)
        store.hold(placeId, yields: false)
      } else if routed != nil || routedNotice != nil {
        store.release(placeId)
        store.hold(routedPlaceId, yields: true)
      } else {
        store.release(placeId)
        store.release(routedPlaceId)
      }
    }
    // Clear any mid-turn timed card once the turn finishes.
    .onChange(of: turnActive) { _, active in
      if !active { timedCard = nil }
    }
    // Replace the previous card as soon as Send fills. X must not uncover an older card.
    .onChange(of: reply?.key, initial: true) { _, _ in
      if let reply { kept = reply }
      else if !turnActive { kept = nil }
    }
    // Confirm the reply-end docked card on screen (writes proof & marks `shown_by`, 0 ms paint if pre-fetched).
    .task(id: "\(turnKey ?? "")|\(wanted)") {
      guard wanted, let turn, let turnKey, !store.hasConfirmedTurn(turnKey) else { return }
      primaryAskInFlight = true
      liveContext.primaryReplyPending = true
      defer {
        primaryAskInFlight = false
        liveContext.primaryReplyPending = false
      }
      await workSponsoredAsk(instanceId: instanceId, sessionId: sessionId, turn: turn, format: .abovePrompt, freeModels: freeModels, store: store, cli: cli)
    }
    // Mid-turn timed card polling while a long cloud / Cloud iPhone / Free Models turn runs.
    .task(id: timedPoll) {
      if let timedPoll, let sentTurn { await pollTimedCards(timedPoll, turn: sentTurn) }
    }
    // Routed card polling for a parent chat (local or cloud) whose agent started a DAEX Cloud lane.
    .task(id: "\(sessionId)|\(instanceId ?? "")|\(isRoutedParent)|\(routedNotice != nil)|\(cloudChatAdsOn())|\(cardRules?.routed?.gapMinutes ?? 0)|\(waitingOnPerson)|\(slot.chatVisible)|\(store.appActive)") {
      if routedNotice == nil { await pollRoutedCards() }
    }
    .onDisappear {
      store.release(placeId)
      store.release(routedPlaceId)
    }
  }

  @ViewBuilder
  private func dockCardView(
    ad: CloudSponsoredAd,
    test: Bool,
    whyContext: WorkSponsoredWhyContext,
    feedback: CloudSponsoredFeedbackTarget?,
    onHide: @escaping () -> Void
  ) -> some View {
    Group {
      if let gravity = ad.gravity {
        WorkSponsoredGravityCard(ad: ad, gravity: gravity, sessionId: sessionId, place: .dock, whyContext: whyContext, feedback: feedback, onHide: onHide)
      } else {
        WorkSponsoredDockCard(ad: ad, test: test, whyContext: whyContext, onHide: onHide)
      }
    }
    // Keep the shared glass card readable above moving terminal text.
    .background {
      if cli {
        RoundedRectangle(cornerRadius: 14, style: .continuous)
          .fill(ADEColor.cardBackground)
          .allowsHitTesting(false)
      }
    }
    .padding(.bottom, 8)
    .transition(.opacity)
  }

  private func syncLiveContext(hasPrimaryCard: Bool, primaryReplyPending: Bool) {
    liveContext.instanceId = instanceId
    liveContext.thread = thread
    liveContext.turn = turn
    liveContext.sentTurn = sentTurn
    liveContext.turnActive = turnActive
    liveContext.waitingOnPerson = waitingOnPerson
    liveContext.isRoutedParent = isRoutedParent
    liveContext.hasPrimaryCard = hasPrimaryCard
    liveContext.primaryReplyPending = primaryReplyPending
    liveContext.freeModels = freeModels
  }

  private func pollTimedCards(_ poll: WorkSponsoredTimedPoll, turn: CloudSponsoredSentTurn) async {
    let everySec = Double(max(1, poll.everyMinutes)) * 60
    let activeSec = Double(max(1, poll.activeMinutes)) * 60
    // Wait until `everyMinutes` have elapsed since the turn started.
    let elapsed = turn.startedAt.map { max(0, Date().timeIntervalSince($0)) } ?? 0
    var waitSec = max(5, everySec - elapsed)
    var noTurnCount = 0
    while !Task.isCancelled {
      try? await Task.sleep(for: .seconds(waitSec))
      guard !Task.isCancelled, liveContext.turnActive, !liveContext.waitingOnPerson, store.appActive, slot.chatVisible else { return }
      // Wait for the turn's `phase: "send"` ask to finish before asking for a timed card (`ask:<turn>` mark).
      await store.waitForSend(turnKey: poll.turnKey)
      guard !Task.isCancelled, liveContext.turnActive, !liveContext.waitingOnPerson, store.appActive, slot.chatVisible else { return }
      guard store.personActiveWithin(seconds: activeSec) else {
        waitSec = 30
        continue
      }
      guard store.placeFree(forChat: sessionId) else {
        waitSec = 60
        continue
      }
      guard let client = await SyncMenuSafePublisher.shared.service.cloudServerClient() else {
        waitSec = 60
        continue
      }
      let messages = cloudSponsoredRunningTurnMessages(
        liveContext.thread?.untrackedFrame?.transcript ?? [],
        turnId: turn.turnId
      )
      guard cli || !messages.isEmpty else {
        waitSec = 30
        continue
      }
      let phoneId = await cloudPhoneIdForAd(sessionId: sessionId)
      guard !Task.isCancelled, liveContext.sentTurn?.turnId == turn.turnId else { return }
      let answer: CloudSponsoredAdAnswer
      do {
        answer = try await client.sponsoredAd(
          instanceId: liveContext.instanceId,
          phoneId: phoneId,
          chatId: sessionId,
          turnId: turn.turnId,
          phase: "timed",
          messages: messages,
          device: .current,
          format: .abovePrompt,
          cli: cli
        )
      } catch {
        cloudSponsoredLog.notice("sponsored timed ask failed error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
        waitSec = 60
        continue
      }
      guard !Task.isCancelled else { return }
      if let ad = answer.shownAd, let key = answer.key {
        timedCard = (key, ad)
        if liveContext.freeModels != nil,
           let accountFree = AccountCloudStore.shared.account?.freeModels,
           accountFree.throttle != nil || accountFree.hold != nil {
          SyncMenuSafePublisher.shared.service.refreshCloudServerIfStale(force: true)
        }
        waitSec = max(everySec, (answer.retryInMs ?? 0) / 1000)
      } else if answer.reason == "no_turn" {
        noTurnCount += 1
        if noTurnCount >= 3 { return }
        waitSec = 60
      } else if let reason = answer.reason, workSponsoredCardStops.contains(reason) {
        // `unverified` and `country` are network/location-scoped and recoverable when eligibility changes or the chat reopens.
        if reason != "unverified" && reason != "country" {
          store.stoppedTimedTurnByChat[sessionId] = turn.turnId
        }
        timedCard = nil
        return
      } else {
        waitSec = max(60, (answer.retryInMs ?? 0) / 1000)
      }
    }
  }

  private func routedContextMessages() -> [CloudSponsoredMessage] {
    if let turn = liveContext.turn, !turn.messages.isEmpty { return turn.messages }
    if let sent = liveContext.sentTurn, !sent.messages.isEmpty { return sent.messages }
    return cloudSponsoredLastContextMessages(liveContext.thread?.untrackedFrame?.transcript ?? [])
  }

  private func pollRoutedCards() async {
    #if DEBUG
    if previewCliAd != nil { return }
    #endif
    guard liveContext.isRoutedParent, !liveContext.waitingOnPerson, store.appActive, slot.chatVisible, cloudChatAdsOn(),
          let rules = cardRules, let routed = rules.routed else { return }
    let gapSec = Double(max(1, routed.gapMinutes)) * 60
    let activeSec = Double(max(1, rules.activeMinutes)) * 60
    var waitSec: TimeInterval = 5
    var notCloudCount = 0
    while !Task.isCancelled {
      try? await Task.sleep(for: .seconds(waitSec))
      guard !Task.isCancelled, liveContext.isRoutedParent, !liveContext.waitingOnPerson, store.appActive, slot.chatVisible else { return }
      guard store.personActiveWithin(seconds: activeSec) else {
        waitSec = 30
        continue
      }
      // Match the exact renderer gate so we never request/prove a routed card while a workspace card holds or is pending for this chat's dock.
      guard !liveContext.hasPrimaryCard,
            !liveContext.primaryReplyPending,
            store.placeFree(forChat: sessionId, yields: true),
            store.holder == nil || store.holder == routedPlaceId else {
        waitSec = 60
        continue
      }
      guard let client = await SyncMenuSafePublisher.shared.service.cloudServerClient() else {
        waitSec = 60
        continue
      }
      let activeTurnId = liveContext.turn?.turnId ?? liveContext.sentTurn?.turnId ?? "routed"
      do {
        var answer = try await client.sponsoredAd(
          instanceId: liveContext.instanceId,
          phoneId: nil,
          chatId: sessionId,
          turnId: activeTurnId,
          phase: "routed",
          messages: [],
          device: .current,
          format: .abovePrompt
        )
        if answer.reason == "needs_text" {
          // Re-check workspace card gate before the proof-writing context request.
          guard !liveContext.hasPrimaryCard,
                !liveContext.primaryReplyPending,
                store.placeFree(forChat: sessionId, yields: true),
                store.holder == nil || store.holder == routedPlaceId else {
            waitSec = 60
            continue
          }
          let context = routedContextMessages()
          guard cli || !context.isEmpty else {
            waitSec = 60
            continue
          }
          let freshTurnId = liveContext.turn?.turnId ?? liveContext.sentTurn?.turnId ?? activeTurnId
          answer = try await client.sponsoredAd(
            instanceId: liveContext.instanceId,
            phoneId: nil,
            chatId: sessionId,
            turnId: freshTurnId,
            phase: "routed",
            messages: context,
            device: .current,
            format: .abovePrompt,
            cli: cli
          )
        }
        guard !Task.isCancelled else { return }
        if let ad = answer.shownAd, let key = answer.key, let info = answer.routed {
          notCloudCount = 0
          routedCard = (key, ad, info, answer.proved == true, Date())
          waitSec = max(gapSec, (answer.retryInMs ?? 0) / 1000)
        } else if answer.reason == "not_cloud" {
          notCloudCount += 1
          let inFirstTurn = cloudSponsoredInFirstTurn(
            liveContext.thread?.untrackedFrame?.transcript ?? [],
            cli: cli,
            sentTurn: liveContext.sentTurn,
            turn: liveContext.turn
          )
          if notCloudCount <= workSponsoredRoutedNotCloudTries || inFirstTurn {
            waitSec = 60
          } else {
            return
          }
        } else if let reason = answer.reason, workSponsoredCardStops.contains(reason) {
          return
        } else {
          notCloudCount = 0
          waitSec = max(90, (answer.retryInMs ?? 0) / 1000)
        }
      } catch {
        cloudSponsoredLog.notice("sponsored routed ask failed error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
        waitSec = 90
      }
    }
  }
}
