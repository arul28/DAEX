import Combine
import SwiftUI

// One scout's page (desktop `BotPage`): the CTO's calm chat, as quiet as the
// CTO's, under a header pill (its avatar, name and one status phrase). The
// pill opens its profile (Activity, Apps, Memory, Computer); the gear opens
// its settings.
//
// Every call goes to the scout's home (`SyncService.botsCall`), never to the
// project tab's machine:
// - A DAEX Cloud home that is not connected rests. Its chat is the account's
//   saved copy, a send goes to the account's queue and shows as on its way,
//   and nothing says asleep or offline. Opening it wakes nothing.
// - One of the person's own computers that isn't connected: the page connects
//   it. Until then "Not connected" when the account has it online, "Machine
//   offline" when not, and nothing is called.

/// A read of the scout's home that failed: says which one, and reads it again.
/// An empty list shows only after a read that worked.
struct BotReadFailedLine: View {
  let what: String
  let error: String
  let retry: () async -> Void
  @State private var retrying = false

  var body: some View {
    ADENoticeCard(
      title: "Couldn't load \(what)", message: error,
      icon: "exclamationmark.triangle", tint: ADEColor.danger,
      actionTitle: retrying ? "Retrying…" : "Retry",
      action: {
        guard !retrying else { return }
        retrying = true
        Task {
          await retry()
          retrying = false
        }
      },
      isBusy: retrying
    )
    .padding(.vertical, 6)
  }
}

/// The page's state that a call decides. Home states (none, offline) are
/// read from the registry and the connection, never stored here.
enum BotScreenPhase: Equatable {
  case loading
  case chat(AgentChatSessionSummary)
  /// A cloud scout with no chat yet: its first message makes its computer.
  case firstMessage
  /// The first message is on its way to a computer that is starting.
  case starting
  case failed(String)
}

/// Fixture input for the preview screens.
struct BotScreenFixture {
  var bot: BotSummary
  var phase: BotScreenPhase
  var home: BotHomeView
  /// The thread drawn for `.chat` (no host to read it from).
  var thread: AnyView? = nil
  /// Page reads already answered.
  var model: BotPageModel? = nil
  /// Opens the profile sheet on this tab.
  var profileTab: BotProfileTab? = nil
}

/// The chat the account names for a scout, taken once, before the page's first
/// frame: the page opens on that chat, not on "Opening…", and its home's answer
/// comes in behind it (`BotScreen.ensure`).
@MainActor
private final class BotOpeningChat: ObservableObject {
  let summary: AgentChatSessionSummary?

  init(botId: String, isFixture: Bool) {
    guard !isFixture, let sync = SyncService.shared,
          let bot = BotsStore.shared.bot(botId),
          !BotsStore.shared.hasHeldFirstMessage(for: bot.id),
          // The page's load puts these words in the prompt box, which reads
          // them once, when the chat comes up (`carryUnsentWords`).
          BotsStore.shared.failedSentMessages(for: bot.id).isEmpty,
          let sessionId = nonEmptyTrimmed(bot.status?.sessionId),
          let chatKey = sync.botChatFleetKey(sync.botHomeView(bot))
    else {
      summary = nil
      return
    }
    // Before the chat's first read, which goes to the scout's home by it.
    sync.setBotChatScope(sessionId: sessionId, botId: bot.id, homeFleetKey: chatKey)
    summary = botRegistrySummary(bot, sessionId: sessionId, resting: sync.botHomeView(bot).resting)
  }
}

/// What a scout's page is showing, and what the person has open and typed on
/// it. Apart from the page: a fold builds the page again at its other place
/// (pushed over the list, or beside it), and all of this has to come along.
@MainActor
final class ScoutPageState: ObservableObject {
  /// What the profile says about the chat on the page.
  struct Header: Equatable {
    var status: String?
    var working = false
    var liveStep: String?
    /// The chat on the page.
    var sessionId: String?
  }

  let botId: String
  let fixture: BotScreenFixture?
  let model: BotPageModel
  @Published fileprivate var phase: BotScreenPhase
  /// The home that answered for the chat on screen (its fleet key).
  @Published fileprivate var openedHome: String?
  /// The scout's own computer the page is dialing (`MachineFleet.ensureLive`):
  /// "Connecting…" until it is live, "offline" once the wait is over.
  @Published fileprivate var connectingHome: String?
  /// Why the last try to reach that computer failed.
  @Published fileprivate var connectFailure: String?
  @Published fileprivate var profileOpen = false
  @Published fileprivate var settingsOpen = false
  /// A tool a hand-off card in the chat opened.
  @Published fileprivate var openedTool: OpenedBotTool?
  /// Why "Set it up" (texting) couldn't reach the scout.
  @Published fileprivate var textingAskError: String?
  @Published fileprivate var header = Header()
  /// The first messages of a cloud scout and the start of its computer.
  fileprivate let cloudStart = BotCloudStartController()
  private var cloudStartChanges: AnyCancellable?

  init(botId: String, fixture: BotScreenFixture? = nil) {
    let model = fixture?.model ?? BotPageModel(botId: botId, remembers: true)
    model.isFixture = fixture != nil
    self.botId = botId
    self.fixture = fixture
    self.model = model
    phase = fixture?.phase ?? .loading
    cloudStartChanges = cloudStart.objectWillChange.sink { [weak self] in self?.objectWillChange.send() }
  }
}

struct BotScreen: View {
  let botId: String
  var fixture: BotScreenFixture? = nil
  /// Set in a wide display's detail column: the page is a column beside the
  /// Scouts list, with nothing to go back to. Called when the scout is gone.
  let onCloseColumn: (() -> Void)?
  /// Off where `ScoutsPageHost` has the page's sheets.
  let showsPanels: Bool

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @EnvironmentObject private var machineFleet: MachineFleet
  @ObservedObject private var store = BotsStore.shared
  @State private var dismiss = SteadyDismiss()
  @StateObject private var live = CtoLiveModel()
  @StateObject private var state: ScoutPageState
  @StateObject private var opening: BotOpeningChat
  @State private var attempt = 0
  @State private var heldTools = WorkHeldTools(kinds: ["browser", "screen"])
  @State private var headerClip: BotAvatarState = .signature
  @State private var headerPlayKey = 0

  /// `page` is kept by a page around this one that outlives a fold; without
  /// one, the page has its own.
  init(
    botId: String, fixture: BotScreenFixture? = nil, onCloseColumn: (() -> Void)? = nil,
    page: ScoutPageState? = nil, showsPanels: Bool = true
  ) {
    self.botId = botId
    self.onCloseColumn = onCloseColumn
    self.fixture = fixture
    self.showsPanels = showsPanels
    _state = StateObject(wrappedValue: page ?? ScoutPageState(botId: botId, fixture: fixture))
    _opening = StateObject(wrappedValue: BotOpeningChat(botId: botId, isFixture: fixture != nil))
  }

  private var phase: BotScreenPhase {
    get { state.phase }
    nonmutating set { state.phase = newValue }
  }

  private var cloudStart: BotCloudStartController { state.cloudStart }

  private var bot: BotSummary? { fixture?.bot ?? store.bot(botId) }

  private func homeView(_ bot: BotSummary) -> BotHomeView {
    fixture?.home ?? syncService.presentedBotHomeView(bot)
  }

  /// `phase`, or the chat the page opens on until its load has said more.
  private var shownPhase: BotScreenPhase {
    guard phase == .loading, let summary = opening.summary else { return phase }
    return .chat(summary)
  }

  /// A chat its home has opened stays on screen when that home goes away: it
  /// is readable, the header says it is offline, and a send says why it can't go.
  private var keepsChat: Bool {
    guard state.openedHome != nil, case .chat = phase else { return false }
    return true
  }

  var body: some View {
    Group {
      if let bot {
        page(bot)
      } else {
        CtoStateCard(
          look: nil,
          name: Brand.botsName,
          state: .idle,
          line: "This \(Brand.botNoun) was deleted",
          actionTitle: "Back",
          action: close
        )
        .navigationTitle("")
        // A column has no other way to the app's tabs.
        .toolbar { if onCloseColumn != nil { ScoutsRailToolbar() } }
      }
    }
    .fills(dismiss)
    .adeAtmosphericBackground(.ambient, accent: bot?.look.tintColor)
    .environment(\.workPageBotId, botId)
    .background {
      if showsPanels { ScoutPagePanels(page: state, onGone: close) }
    }
  }

  /// What the profile says about this page's chat.
  private func header(_ bot: BotSummary, view: BotHomeView) -> ScoutPageState.Header {
    var sessionId: String?
    if case .chat(let summary) = phase { sessionId = summary.sessionId }
    return ScoutPageState.Header(
      status: statusPhrase(bot, view: view),
      working: live.turnActive,
      liveStep: live.liveStep,
      sessionId: sessionId
    )
  }

  private func close() {
    if let onCloseColumn { onCloseColumn() } else { dismiss() }
  }

  @ViewBuilder
  private func page(_ bot: BotSummary) -> some View {
    let view = homeView(bot)
    stage(bot, view: view)
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .modifier(BotPageChrome(
        bot: bot,
        home: view,
        cloudFleetKey: view.kind == .cloud ? syncService.botChatFleetKey(view) : nil,
        live: live,
        status: statusPhrase(bot, view: view),
        clip: headerClip(bot, view: view),
        playKey: headerPlayKey,
        isColumn: onCloseColumn != nil,
        onBack: { dismiss() },
        onProfile: { state.profileOpen = true },
        onSettings: { state.settingsOpen = true }
      ))
      .environment(\.ctoBotAvatar, CtoBotAvatarContext(name: bot.name, look: bot.look, cloudHome: view.kind == .cloud, homeOffline: view.offline))
      .environment(\.ctoLiveModel, live)
      .environment(\.workHeldTools, heldTools)
      .onAppear { setHeldTools(bot) }
      .onDisappear { heldTools.clear() }
      .task(id: loadKey(bot, view: view)) {
        wireLive(bot)
        await load(bot, view: view)
      }
      .activeSceneTask(id: cloudStart.startPollKey(bot: bot, view: view, phase: phase, isActive: true, store: store)) {
        guard fixture == nil else { return }
        await cloudStart.followBotStart(
          bot,
          view: view,
          phase: phase,
          isActive: true,
          sync: syncService,
          store: store,
          machineFleet: machineFleet,
          setPhase: { phase = $0 }
        )
      }
      .activeTabTask(id: textWakeKey(view), inForegroundOnly: true) { key in
        if !key.live {
          await syncService.watchScoutTextWake(botId: key.botId, fleetKey: key.fleetKey)
        } else if key.opened, case .chat(let summary) = phase {
          syncService.scoutTextWakeOpened(botId: key.botId, chat: summary)
        }
      }
      .task(id: bot.status?.lastReplySeq ?? -1) {
        // Opening a scout marks its replies read (`bots.read.<id>`).
        guard fixture == nil else { return }
        await store.markRead(bot)
      }
      .onAppear {
        if fixture?.profileTab != nil { state.profileOpen = true }
      }
      .onChange(of: header(bot, view: view), initial: true) { _, next in
        if state.header != next { state.header = next }
      }
      .onChange(of: live.turnActive) { wasActive, active in
        if active, view.live { syncService.endScoutTextWake(of: bot.id) }
        // The header plays `done` or `failed` once when a turn ends.
        guard wasActive, !active else { return }
        headerClip = live.lastTurnFailed ? .failed : .done
        headerPlayKey += 1
      }
  }

  /// What the page follows a text's wake by (`watchScoutTextWake`).
  private struct TextWakeKey: Equatable {
    let botId: String
    let fleetKey: String
    let live: Bool
    /// Its live home opened the chat.
    let opened: Bool
  }

  private func textWakeKey(_ view: BotHomeView) -> TextWakeKey? {
    guard fixture == nil, view.kind == .cloud, let fleetKey = syncService.botChatFleetKey(view) else { return nil }
    // A signed-out cloud computer cannot wake for a text; stop polling `/cloud/scout-texts`.
    if syncService.cloudServerInstance(fleetKey: fleetKey)?.signedOut == true { return nil }
    return TextWakeKey(botId: botId, fleetKey: fleetKey, live: view.live, opened: state.openedHome == view.fleetKey)
  }

  // MARK: Tools

  private func toolLaneId(_ bot: BotSummary) -> String? {
    state.model.computer?.owner.flatMap { syncService.botToolLaneId(bot, seat: $0) }
  }

  /// What the chat's hand-off cards open: the same live views as the Computer tab.
  private func setHeldTools(_ bot: BotSummary) {
    heldTools.laneId = {
      // The page reads the computer only when its Computer tab opens.
      if toolLaneId(bot) == nil { await state.model.loadComputer(bot, sync: syncService) }
      return toolLaneId(bot)
    }
    heldTools.open = { facts in
      state.openedTool = OpenedBotTool(
        facts.kind == "browser" ? .browser : .screen,
        laneId: await heldTools.laneId(), home: homeView(bot), snapshot: state.model.computer
      )
      return state.openedTool != nil
    }
  }

  // MARK: Stage

  @ViewBuilder
  private func stage(_ bot: BotSummary, view: BotHomeView) -> some View {
    let legacy = BotRegistry.displayAvatar(for: bot.look)
    if view.kind == .none {
      CtoStateCard(
        look: legacy,
        name: bot.name,
        state: .idle,
        line: "No home yet",
        message: "Choose where this \(Brand.botNoun) lives in its settings.",
        actionTitle: "Settings",
        action: { state.settingsOpen = true }
      )
    } else if isConnecting(view), !keepsChat {
      CtoStateCard(
        look: legacy,
        name: bot.name,
        state: .thinking,
        line: "Connecting…",
        message: "Reaching \(view.label), where \(bot.name) lives."
      )
    } else if view.offline, !keepsChat {
      CtoStateCard(
        look: legacy,
        name: bot.name,
        state: .asleep,
        line: view.offlineLine,
        message: state.connectFailure ?? (view.awake
          ? "\(bot.name) lives on \(view.label). That computer is on, but it isn't connected to this iPhone."
          : "\(bot.name) lives on \(view.label). It answers once that computer is back."),
        actionTitle: view.awake ? "Connect" : "Try again",
        action: { attempt += 1 }
      )
    } else {
      switch shownPhase {
      case .loading:
        ADELoadingStateView(title: "Opening \(bot.name)…")
          .accessibilityLabel("\(bot.name), opening…")
      case .chat(let summary):
        if let thread = fixture?.thread {
          thread
        } else {
          // A cloud home that rests is not live; one dialed again after a
          // return to the app still shows as it was.
          BotChatStage(
            summary: summary, botName: bot.name,
            isLive: view.kind == .cloud ? view.live || syncService.chatHostShowsLive(sessionId: summary.sessionId) : !view.offline,
            sync: syncService
          )
            .equatable()
            .id("\(view.fleetKey ?? "none")|\(summary.sessionId)")
        }
      case .firstMessage, .starting:
        BotFirstMessageView(
          bot: bot,
          view: view,
          phase: phase,
          isFixture: fixture != nil,
          start: cloudStart,
          store: store,
          syncService: syncService,
          setPhase: { phase = $0 },
          onEnsureLive: { fresh, fleetKey in
            await ensure(fresh, fleetKey: fleetKey)
          }
        )
      case .failed(let message):
        CtoStateCard(
          look: legacy,
          name: bot.name,
          state: .error,
          line: "Couldn't open the chat",
          detail: message,
          message: "\(Brand.name) tried a few times. Nothing was lost.",
          actionTitle: "Try again",
          action: { attempt += 1 }
        )
      }
    }
  }

  // MARK: Loading

  private func loadKey(_ bot: BotSummary, view: BotHomeView) -> String {
    // The home stays live through a short link drop. A held message that the
    // drop cut off goes again on the next link.
    let held = store.hasHeldFirstMessage(for: bot.id)
    let link = held ? view.fleetKey.flatMap { syncService.botChatLink(machineKey: $0)?.generation } : nil
    // A resting chat is filed anew once this phone knows its computer as a cloud one.
    let filed = held ? nil : syncService.botChatFleetKey(view)
    return "\(view.kind)|\(view.fleetKey ?? "")|\(filed ?? "")|\(view.live)|\(bot.status?.sessionId ?? "")|\(held)|\(link ?? 0)|\(attempt)"
  }

  private func wireLive(_ bot: BotSummary) {
    let legacy = BotRegistry.displayAvatar(for: bot.look)
    if live.look != legacy { live.look = legacy }
    if live.name != bot.name { live.name = bot.name }
    let placeholder = "Message \(bot.name)…"
    if live.composerPlaceholder != placeholder { live.composerPlaceholder = placeholder }
    let sync = syncService
    live.scoutUndoLearned = { learnId, changeId in
      guard let current = BotsStore.shared.bot(bot.id) else { return CtoUndoLearnedResult(undone: false, note: "This \(Brand.botNoun) was deleted.") }
      return try await sync.botsCall(current, method: "undoLearned", args: ["learnId": learnId, "changeId": changeId], as: CtoUndoLearnedResult.self)
    }
  }

  @MainActor
  private func load(_ bot: BotSummary, view: BotHomeView) async {
    guard fixture == nil else { return }
    live.offline = view.offline
    switch view.kind {
    case .none:
      return
    case .machine:
      guard let fleetKey = view.fleetKey else { return }
      guard view.live else {
        await connectHome(fleetKey)
        return
      }
      state.connectingHome = nil
      await ensure(bot, fleetKey: fleetKey)
    case .cloud:
      if view.live, let fleetKey = view.fleetKey {
        await ensure(bot, fleetKey: fleetKey)
        return
      }
      // It works on without this phone (a text can wake it): opened again on the way back.
      state.openedHome = nil
      let heldList = store.heldFirstMessages(for: bot.id)
      if !heldList.isEmpty {
        if heldList.first?.failureMessage != nil {
          phase = .firstMessage
          return
        }
        // Its computer exists: wake it (again, after a failed wake or a
        // reopen). One still being made starts on its own.
        if view.fleetKey != nil {
          await cloudStart.wakeForHeldMessage(bot: bot, sync: syncService, store: store, setPhase: { phase = $0 })
        } else {
          phase = .starting
        }
        return
      }
      let pendingList = store.pendingFirstMessages(for: bot.id)
      if !pendingList.isEmpty {
        // A connected brain took its first message(s) and starts its computer.
        phase = pendingList.contains(where: { $0.failureMessage == nil }) ? .starting : .firstMessage
        return
      }
      if let sessionId = nonEmptyTrimmed(bot.status?.sessionId), let chatKey = syncService.botChatFleetKey(view) {
        // Resting: the saved copy, read from the account. Nothing wakes.
        syncService.setBotChatScope(sessionId: sessionId, botId: bot.id, homeFleetKey: chatKey)
        live.sessionId = sessionId
        cloudStart.carryUnsentWords(to: sessionId, botId: bot.id, store: store)
        phase = .chat(botRegistrySummary(bot, sessionId: sessionId, resting: true))
        return
      }
      phase = .firstMessage
    }
  }

  /// Dials the scout's own computer when it is not connected (it is not in
  /// the person's connected set, or this phone never connected to it: then
  /// the account pairs it first). The page's load runs again once
  /// the link is up (its key holds `live`); a dial that has not answered by
  /// then shows "offline" with Try again.
  @MainActor
  private func connectHome(_ fleetKey: String) async {
    state.connectingHome = fleetKey
    state.connectFailure = nil
    let failure = await syncService.pairBotHomeIfNew(fleetKey: fleetKey)
    guard !Task.isCancelled, state.connectingHome == fleetKey else { return }
    if let failure {
      state.connectFailure = failure
      state.connectingHome = nil
      return
    }
    machineFleet.ensureLive(machineKey: fleetKey)
    try? await Task.sleep(nanoseconds: Self.connectWaitNanoseconds)
    guard !Task.isCancelled, state.connectingHome == fleetKey else { return }
    state.connectingHome = nil
  }

  private static let connectWaitNanoseconds: UInt64 = 15_000_000_000

  /// True while this page dials the scout's computer and that dial can still
  /// answer (a machine that needs an update or the person never will).
  private func isConnecting(_ view: BotHomeView) -> Bool {
    guard view.kind == .machine, view.offline, let key = view.fleetKey, state.connectingHome == key else { return false }
    switch machineFleet.connection(for: key)?.phase {
    case .some(.needsUpdate), .some(.needsAttention): return false
    default: return true
    }
  }

  /// Opens the scout's never-ending chat on its live home, delivering a held
  /// first message first. A few quick retries cover a home that just woke.
  ///
  /// The chat its status names is on screen at once, with the conversation
  /// this phone has: the home's answer comes in behind it, and a message sent
  /// meanwhile waits for it (`BotsStore.chatOpening`).
  @MainActor
  private func ensure(_ bot: BotSummary, fleetKey: String) async {
    if state.openedHome == fleetKey, case .chat(let current) = phase, current.botId == bot.id, syncService.botChatId(for: current.sessionId) == bot.id {
      // Already open on this home.
      if live.sessionId != current.sessionId { live.sessionId = current.sessionId }
      return
    }
    state.openedHome = nil
    let heldPending = store.heldFirstMessage(for: bot.id)
    if heldPending == nil, let sessionId = nonEmptyTrimmed(bot.status?.sessionId) {
      show(botRegistrySummary(bot, sessionId: sessionId, resting: !syncService.botHomeView(bot).live), bot: bot, fleetKey: fleetKey)
    } else if heldPending != nil {
      phase = .starting
    } else {
      phase = .loading
    }
    do {
      let summary = try await store.openChat(bot, fleetKey: fleetKey, sync: syncService)
      guard !Task.isCancelled else { return }
      if store.hasHeldFirstMessage(for: bot.id) {
        // Out again: no longer failed, and not to be put back meanwhile.
        for held in store.heldFirstMessages(for: bot.id) where held.failureMessage != nil {
          store.noteFirstMessageFailure(nil, for: bot.id, messageId: held.id)
        }
        switch await cloudStart.deliverHeldMessages(bot: bot, summary: summary, sync: syncService, store: store) {
        case .delivered:
          break
        case .failed:
          if !Task.isCancelled { phase = .firstMessage }
          return
        case .restarting:
          if !Task.isCancelled { phase = store.firstMessagesStopped(for: bot.id) == false ? .starting : .firstMessage }
          return
        }
      }
      guard !Task.isCancelled else { return }
      show(summary, bot: bot, fleetKey: fleetKey)
      state.openedHome = fleetKey
    } catch {
      // A chat already on screen stays: it is readable, and a send says why it
      // can't go.
      guard !Task.isCancelled else { return }
      syncService.endScoutTextWake(of: bot.id, after: SyncService.textWakeOpenGrace)
      if store.hasHeldFirstMessage(for: bot.id) {
        store.noteFirstMessageFailure(error.localizedDescription, for: bot.id)
        phase = .firstMessage
        return
      }
      guard phase == .loading else { return }
      phase = .failed(error.localizedDescription)
    }
  }

  private func show(_ summary: AgentChatSessionSummary, bot: BotSummary, fleetKey: String) {
    syncService.setBotChatScope(sessionId: summary.sessionId, botId: bot.id, homeFleetKey: fleetKey)
    live.sessionId = summary.sessionId
    guard phase != .chat(summary) else { return }
    cloudStart.carryUnsentWords(to: summary.sessionId, botId: bot.id, store: store)
    phase = .chat(summary)
  }

  // MARK: Header

  private func statusPhrase(_ bot: BotSummary, view: BotHomeView) -> String? {
    if view.offline { return isConnecting(view) ? "Connecting…" : view.offlineLine }
    if view.kind == .none { return "No home yet" }
    if live.awaitingInput || bot.status?.needsYou == true { return "Needs you" }
    if live.turnActive { return live.liveStep ?? "Working" }
    return cloudStart.statusPhrase(bot: bot, view: view, phase: phase, store: store)
  }

  private func headerClip(_ bot: BotSummary, view: BotHomeView) -> BotAvatarState {
    if view.offline { return isConnecting(view) ? .thinking : .still }
    if live.turnActive { return .thinking }
    return headerClip
  }
}

/// A scout's profile and settings, a tool of it on show, and what "Set it up"
/// (texting) answers. On
/// a Scouts page they sit outside the page itself (`ScoutsPageHost`), where a
/// fold leaves an open one, and what is typed in it, alone.
struct ScoutPagePanels: View {
  @ObservedObject var page: ScoutPageState
  /// The scout was deleted from its settings.
  let onGone: () -> Void

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @EnvironmentObject private var machineFleet: MachineFleet
  @ObservedObject private var store = BotsStore.shared

  var body: some View {
    if let bot = page.fixture?.bot ?? store.bot(page.botId) {
      panels(bot, view: page.fixture?.home ?? syncService.presentedBotHomeView(bot))
        .environment(\.workPageBotId, page.botId)
    }
  }

  private func panels(_ bot: BotSummary, view: BotHomeView) -> some View {
    Color.clear
      .frame(width: 0, height: 0)
      .accessibilityHidden(true)
      .alert(
        "Couldn't ask \(bot.name)",
        isPresented: Binding(get: { page.textingAskError != nil }, set: { if !$0 { page.textingAskError = nil } })
      ) {
        Button("OK", role: .cancel) {}
      } message: {
        Text(page.textingAskError ?? "")
      }
      .modifier(BotToolPresenter(opened: $page.openedTool))
      .sheet(isPresented: $page.profileOpen) {
        BotProfileSheet(
          bot: bot,
          home: view,
          model: page.model,
          status: page.header.status ?? (view.kind == .cloud ? Brand.cloudName : view.label),
          working: page.header.working,
          liveStep: page.header.liveStep,
          initialTab: page.fixture?.profileTab,
          onOpenSettings: {
            page.profileOpen = false
            page.settingsOpen = true
          }
        )
        .environment(\.scoutTextingAsk, textingAsk(bot, view: view))
        .voiceCallPillOnTop()
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(ADEColor.pageBackground)
        .environmentObject(syncService)
        .environmentObject(machineFleet)
      }
      .sheet(isPresented: $page.settingsOpen) {
        BotSettingsScreen(botId: bot.id, model: page.model, fixture: page.fixture, onDeleted: {
          page.settingsOpen = false
          onGone()
        })
        .voiceCallPillOnTop()
        .environment(\.scoutTextingAsk, textingAsk(bot, view: view))
        .environmentObject(syncService)
        .environmentObject(machineFleet)
      }
  }

  /// Set up in the chat, so the profile or Settings closes.
  private func textingAsk(_ bot: BotSummary, view: BotHomeView) -> ScoutTextingAsk {
    if page.fixture != nil { return ScoutTextingAsk(run: {}) }
    return ScoutTextingAsk(bot: bot, home: view, sessionId: page.header.sessionId) { sessionId in
      page.profileOpen = false
      page.settingsOpen = false
      Task { page.textingAskError = await ScoutTextingAsk.send(sessionId, sync: syncService) }
    }
  }
}

/// The scout's chat, apart from the page: a status change of the scout (the
/// header's line, its badges) re-renders the page, never the thread.
private struct BotChatStage: View, Equatable {
  let summary: AgentChatSessionSummary
  let botName: String
  let isLive: Bool
  let sync: SyncService

  static func == (lhs: BotChatStage, rhs: BotChatStage) -> Bool {
    lhs.summary == rhs.summary && lhs.botName == rhs.botName && lhs.isLive == rhs.isLive && lhs.sync === rhs.sync
  }

  var body: some View {
    WorkSessionDestinationView(
      sessionId: summary.sessionId,
      initialOpeningPrompt: nil,
      initialSession: makePersonalChatSessionStub(summary),
      initialChatSummary: summary,
      isLive: isLive,
      navigationChrome: .embedded,
      showsLaneActions: false,
      navigationTitleOverride: botName,
      compactComposer: true,
      // One never-ending chat: new input redirects the running turn.
      liveRedirectOnlySends: true
    )
    .environmentObject(sync)
  }
}

/// The page's controls: back, the pill (avatar, name, one status phrase; it
/// opens the profile) and the settings gear. Placed as a Work chat's are:
/// - a phone: one row of glass over the thread;
/// - the Duo's outer display: back and the pill over the thread, the gear on
///   the rail;
/// - a wide display's detail column: the pill on the column's top row, the
///   gear and the app tabs on the rail (or the top bar, where there is none).
struct BotPageChrome: ViewModifier {
  let bot: BotSummary
  let home: BotHomeView
  let cloudFleetKey: String?
  @ObservedObject var live: CtoLiveModel
  let status: String?
  let clip: BotAvatarState
  let playKey: Int
  let isColumn: Bool
  let onBack: () -> Void
  let onProfile: () -> Void
  let onSettings: () -> Void

  @ObservedObject private var voice = VoicePreferencesStore.shared
  @Environment(\.duoLayout) private var duo
  @State private var columnWidth: CGFloat = 0

  private var shownStatus: String { status ?? (home.kind == .cloud ? Brand.cloudName : home.label) }

  func body(content: Content) -> some View {
    if isColumn {
      content
        .onGeometryChange(for: CGFloat.self) { $0.size.width.rounded() } action: { columnWidth = $0 }
        .safeAreaInset(edge: .top, spacing: 0) {
          if pillHasRow { pill.padding(.horizontal, 12).padding(.bottom, 6) }
        }
        .navigationTitle("")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
          ScoutsRailToolbar()
          if !pillHasRow { pillItem }
          ToolbarSpacer(.fixed, placement: .topBarTrailing)
          ToolbarItemGroup(placement: .topBarTrailing) {
            CloudLaneHeaderStateButton(fleetKey: cloudFleetKey, inToolbar: true, turnRunning: live.turnActive, displayName: bot.name, chatId: live.sessionId ?? bot.status?.sessionId)
            callItem
            settingsItem
          }
        }
    } else {
      content
        .safeAreaInset(edge: .top, spacing: 0) { row }
        .navigationTitle("")
        .navigationBarBackButtonHidden(true)
        .adeInteractiveSwipeBack()
        // With a rail, the bar's trailing items are the rail's top.
        .toolbar {
          if duo.hasSideRail {
            ToolbarItemGroup(placement: .topBarTrailing) {
              CloudLaneHeaderStateButton(fleetKey: cloudFleetKey, inToolbar: true, turnRunning: live.turnActive, displayName: bot.name, chatId: live.sessionId ?? bot.status?.sessionId)
              Button(action: onProfile) {
                Label("\(bot.name) info", systemImage: "info.circle")
              }
              callItem
              settingsItem
            }
          }
        }
        // The prompt box lines up with the rail's end, as in the other chats.
        .environment(\.workCompactEdgeRail, duo.hasEdgeRail)
        .toolbar(duo.hasEdgeRail ? .automatic : .hidden, for: .tabBar)
        .toolbar(duo.hasSideRail ? .automatic : .hidden, for: .navigationBar)
        .adeRootTabBarHidden(!duo.hasEdgeRail)
    }
  }

  @ViewBuilder
  private var callItem: some View {
    if voice.value.enabled {
      Button(action: call) {
        Label("Call \(bot.name)", systemImage: "phone")
      }
    }
  }

  private func call() { VoiceCallCenter.shared.call(.scout(botId: bot.id), title: bot.name) }

  private var settingsItem: some View {
    Button(action: onSettings) {
      Label("\(bot.name) settings", systemImage: "gearshape")
    }
  }

  /// The column's top row keeps the pill; it never turns onto the rail.
  @ToolbarContentBuilder
  private var pillItem: some ToolbarContent {
    #if compiler(>=6.4) && !ADE_IOS_SDK_27_0
    if #available(iOS 27.1, *) {
      columnPill.axisBehavior(.horizontalOnly)
    } else {
      columnPill
    }
    #else
    columnPill
    #endif
  }

  private var columnPill: some ToolbarContent {
    ToolbarItem(placement: .topBarLeading) { pill.frame(width: columnPillWidth) }
      .sharedBackgroundVisibility(.hidden)
  }

  /// Held upright, the top row has room for the tabs menu and the gear only:
  /// a pill beside them pushed all three into an overflow menu.
  private var pillHasRow: Bool { !duo.hasEdgeBar && columnWidth < 560 }

  /// Without the edge bar the top row also holds the tabs menu, cloud state and gear.
  private var columnPillWidth: CGFloat {
    let extraCloud: CGFloat = (!duo.hasEdgeBar && cloudFleetKey != nil) ? 44 : 0
    let reserved: CGFloat = (duo.hasEdgeBar ? 84 : (duo.hasFold ? 400 : 240)) + extraCloud
    return min(360, max(150, columnWidth - reserved))
  }

  private var row: some View {
    HStack(alignment: .center, spacing: 8) {
      Button(action: onBack) {
        WorkChatGlassCircleLabel(systemName: "chevron.left", glyphSize: 18)
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Back")

      pill
        .layoutPriority(1)

      if !duo.hasSideRail {
        CloudLaneHeaderStateButton(fleetKey: cloudFleetKey, turnRunning: live.turnActive, displayName: bot.name, chatId: live.sessionId ?? bot.status?.sessionId)
        if voice.value.enabled {
          Button(action: call) {
            WorkChatGlassCircleLabel(systemName: "phone", glyphSize: 17)
          }
          .buttonStyle(.plain)
          .accessibilityLabel("Call \(bot.name)")
        }
        Button(action: onSettings) {
          WorkChatGlassCircleLabel(systemName: "gearshape", glyphSize: 17)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(bot.name) settings")
      }
    }
    .frame(maxWidth: workChatReadableWidth)
    .padding(.horizontal, 12)
    .padding(.top, 2)
    .padding(.bottom, 6)
  }

  private var pill: some View {
    Button {
      ADEHaptics.light()
      onProfile()
    } label: {
      HStack(spacing: 9) {
        BotAvatarView(look: bot.look, size: 36, state: clip, playKey: playKey, offline: home.offline)
          .background { CtoAvatarHalo(color: bot.look.tintColor, diameter: 56) }
        VStack(alignment: .leading, spacing: 1) {
          Text(bot.name)
            .font(.system(.subheadline, design: .rounded).weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
          Text(shownStatus)
            .font(.caption2.weight(.medium))
            .foregroundStyle(status == "Needs you" || home.offline ? ADEColor.warningText : ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        Spacer(minLength: 0)
      }
      .padding(.leading, 5)
      .padding(.trailing, 14)
      .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
      .dynamicTypeSize(...workComposerMaxDynamicType)
      .workChatGlass(in: Capsule(style: .continuous))
      .contentShape(Capsule())
    }
    .buttonStyle(.plain)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("\(bot.name), \(shownStatus)")
    .accessibilityHint("Opens \(bot.name)'s activity, apps, memory and computer.")
    .accessibilityAddTraits(.isHeader)
  }
}

