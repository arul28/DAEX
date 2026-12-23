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
// - One of the person's own computers that can't be reached: "Machine
//   offline", and nothing is called until it is back.

/// What `bots.call` `computerView` answers. `screen` is its own screen (or a
/// project CTO's lane screen) from homes that know it; `resting` is the
/// answer for a DAEX Cloud home that was not woken to answer.
/// One PR of a scout's chat or a chat it started (`chat.listOutputs`, the desktop's `PrSummary`).
struct BotOutputPr: Decodable, Identifiable, Equatable {
  var id: String
  var title: String?
  var githubPrNumber: Int?
  var githubUrl: String?
  var state: String?
  var updatedAt: String?
}

/// One proof item it filed (`chat.listOutputs`, the desktop's `ComputerUseArtifactView`).
struct BotOutputProof: Decodable, Identifiable, Equatable {
  var id: String
  var title: String?
  var kind: String?
  var uri: String?
  var storageKind: String?
  var description: String?
  var createdAt: String?

  var kindWord: String {
    switch kind {
    case "screenshot": return "Screenshot"
    case "video_recording": return "Recording"
    case "browser_trace": return "Browser trace"
    case "browser_verification": return "Browser check"
    case "console_logs": return "Console log"
    default: return "Proof"
    }
  }
  var symbol: String {
    switch kind {
    case "screenshot": return "photo"
    case "video_recording": return "video"
    default: return "doc.text"
    }
  }
  /// A picture the home can send back (`chat.getImageDataUrl`).
  var isPicture: Bool { kind == "screenshot" && storageKind == "file" && (uri?.isEmpty == false) }
}

/// What `chat.listOutputs` answers: the PRs and proof of the scout's chat and the chats it started.
struct BotOutputs: Decodable, Equatable {
  var prs: [BotOutputPr]
  var proof: [BotOutputProof]

  init(prs: [BotOutputPr] = [], proof: [BotOutputProof] = []) {
    self.prs = prs
    self.proof = proof
  }

  private enum CodingKeys: String, CodingKey { case prs, proof }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    prs = (try? container.decodeIfPresent([BotOutputPr].self, forKey: .prs)) ?? []
    proof = (try? container.decodeIfPresent([BotOutputProof].self, forKey: .proof)) ?? []
  }

  /// Open and draft PRs, as the desktop's Activity lists them.
  var openPrs: [BotOutputPr] { prs.filter { $0.state == "open" || $0.state == "draft" } }
}

struct BotComputerSnapshot: Decodable, Equatable {
  var botId: String
  var sessionId: String?
  var laneId: String?
  var toolUse: [SessionToolUse]
  var screen: BotComputerScreen?
  /// The home names its screen (null or not); an older home leaves it out.
  var knowsScreen: Bool
  var resting: Bool

  private enum CodingKeys: String, CodingKey { case botId, sessionId, laneId, toolUse, screen, resting }

  init(botId: String, sessionId: String?, laneId: String?, toolUse: [SessionToolUse], screen: BotComputerScreen? = nil, knowsScreen: Bool = false, resting: Bool = false) {
    self.botId = botId
    self.sessionId = sessionId
    self.laneId = laneId
    self.toolUse = toolUse
    self.screen = screen
    self.knowsScreen = knowsScreen || screen != nil
    self.resting = resting
  }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    botId = (try? container.decode(String.self, forKey: .botId)) ?? ""
    sessionId = try? container.decodeIfPresent(String.self, forKey: .sessionId)
    laneId = try? container.decodeIfPresent(String.self, forKey: .laneId)
    toolUse = (try? container.decodeIfPresent([SessionToolUse].self, forKey: .toolUse)) ?? []
    knowsScreen = container.contains(.screen)
    screen = try? container.decodeIfPresent(BotComputerScreen.self, forKey: .screen)
    resting = (try? container.decodeIfPresent(Bool.self, forKey: .resting)) ?? false
  }

  /// The tools open now, less its own screen when that has a section of its own.
  var listedUses: [SessionToolUse] {
    guard knowsScreen else { return toolUse }
    return toolUse.filter { !($0.tool == "desktop" && nonEmptyTrimmed($0.machineKey) == nil) }
  }
}

/// The chat summary from the home's `ensureSession` answer (a summary, or the
/// session itself), with the fields the chat views need filled in.
func botSessionSummary(from raw: Any, bot: BotSummary) -> AgentChatSessionSummary? {
  guard var object = raw as? [String: Any] else { return nil }
  let sessionId = (object["sessionId"] as? String) ?? (object["id"] as? String)
  guard let sessionId = nonEmptyTrimmed(sessionId) else { return nil }
  object["sessionId"] = sessionId
  if !(object["laneId"] is String) { object["laneId"] = "" }
  if !(object["provider"] is String) { object["provider"] = "claude" }
  if !(object["model"] is String) { object["model"] = bot.brain?.modelId ?? "" }
  if !(object["status"] is String) { object["status"] = "idle" }
  if !(object["startedAt"] is String) { object["startedAt"] = (object["createdAt"] as? String) ?? bot.record.createdAt }
  if !(object["lastActivityAt"] is String) { object["lastActivityAt"] = bot.record.createdAt }
  object["botId"] = bot.id
  guard let data = try? JSONSerialization.data(withJSONObject: object) else { return nil }
  return try? JSONDecoder().decode(AgentChatSessionSummary.self, from: data)
}

/// The chat a scout's account status names, without asking its home: what a
/// resting home shows, and a live one until it answers.
func botRegistrySummary(_ bot: BotSummary, sessionId: String) -> AgentChatSessionSummary {
  AgentChatSessionSummary(
    sessionId: sessionId,
    laneId: "",
    provider: chatLaunchInferredProvider(modelId: bot.brain?.modelId),
    model: bot.brain?.modelId ?? "",
    modelId: bot.brain?.modelId,
    title: bot.name,
    goal: nil,
    reasoningEffort: bot.brain?.reasoningEffort,
    botId: bot.id,
    status: bot.status?.working == true ? "active" : "idle",
    startedAt: bot.record.createdAt,
    lastActivityAt: bot.status?.lastReplyAt ?? bot.record.createdAt
  )
}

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
          let sessionId = nonEmptyTrimmed(bot.status?.sessionId),
          let chatKey = sync.botChatFleetKey(sync.botHomeView(bot))
    else {
      summary = nil
      return
    }
    // Before the chat's first read, which goes to the scout's home by it.
    sync.setBotChatScope(sessionId: sessionId, botId: bot.id, homeFleetKey: chatKey)
    summary = botRegistrySummary(bot, sessionId: sessionId)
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
  @Published fileprivate var profileOpen = false
  @Published fileprivate var settingsOpen = false
  /// Why "Set it up" (texting) couldn't reach the scout.
  @Published fileprivate var textingAskError: String?
  @Published fileprivate var firstDraft = ""
  @Published fileprivate var firstSending = false
  @Published fileprivate var firstError: String?
  @Published fileprivate var carriedTailTurns: [BotCopyTailTurn] = []
  @Published fileprivate var carriedFromName: String?
  @Published fileprivate var header = Header()
  /// A wake for a held first message is running (one at a time).
  fileprivate var heldWaking = false

  init(botId: String, fixture: BotScreenFixture? = nil) {
    let model = fixture?.model ?? BotPageModel(botId: botId, remembers: true)
    model.isFixture = fixture != nil
    self.botId = botId
    self.fixture = fixture
    self.model = model
    phase = fixture?.phase ?? .loading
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
  @Environment(\.dismiss) private var dismiss
  @StateObject private var live = CtoLiveModel()
  @StateObject private var state: ScoutPageState
  @StateObject private var opening: BotOpeningChat
  @State private var attempt = 0
  @State private var headerClip: BotAvatarState = .signature
  @State private var headerPlayKey = 0
  @State private var firstFocused = false
  @State private var firstAttachments: [WorkChatInputAttachment] = []
  @State private var firstMessagePosition = ScrollPosition()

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
      working: live.turnActive || (view.resting && bot.status?.working == true),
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
        live: live,
        status: statusPhrase(bot, view: view),
        clip: headerClip(bot, view: view),
        playKey: headerPlayKey,
        isColumn: onCloseColumn != nil,
        onBack: { dismiss() },
        onProfile: { state.profileOpen = true },
        onSettings: { state.settingsOpen = true }
      ))
      .environment(\.ctoBotAvatar, CtoBotAvatarContext(look: bot.look, cloudHome: view.kind == .cloud, homeOffline: view.offline))
      .environment(\.ctoLiveModel, live)
      .task(id: loadKey(bot, view: view)) {
        wireLive(bot)
        await load(bot, view: view)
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
        // The header plays `done` or `failed` once when a turn ends.
        guard wasActive, !active else { return }
        headerClip = live.lastTurnFailed ? .failed : .done
        headerPlayKey += 1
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
        line: "Machine offline",
        message: "\(bot.name) lives on \(view.label). It answers once that computer is back.",
        actionTitle: "Try again",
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
          BotChatStage(summary: summary, botName: bot.name, isLive: !view.offline, sync: syncService)
            .equatable()
            .id("\(view.fleetKey ?? "none")|\(summary.sessionId)")
        }
      case .firstMessage:
        firstMessagePage(bot, view: view)
      case .starting:
        // The held message itself, from where it is kept (this phone, or the
        // note of what a brain took), so it is there again after a reopen.
        CtoStateCard(
          look: legacy,
          name: bot.name,
          state: .thinking,
          line: "On its way",
          detail: store.firstMessageOnItsWay(for: bot.id).map { "“\(ctoClipWords($0, max: 140))”" },
          message: "\(bot.name)'s \(Brand.cloudName) computer is starting. Your message goes to it as soon as it's up."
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

  /// A cloud scout with no computer yet: shows its carried conversation if it
  /// moved here from another home, or asks for its first message if brand new.
  private func firstMessagePage(_ bot: BotSummary, view: BotHomeView) -> some View {
    let firstError = state.firstError
    let carriesTurns = !state.carriedTailTurns.isEmpty
    return VStack(spacing: 0) {
      ScrollView {
        VStack(spacing: 20) {
          if !carriesTurns {
            BotAvatarView(look: bot.look, size: 112, state: .signature, label: bot.name)
              .background { CtoAvatarHalo(color: bot.look.tintColor, diameter: 244) }
            ADEEmptyStateView(
              symbol: "bubble.left.and.text.bubble.right",
              title: "What should \(bot.name) do?",
              message: "Tell it its job. Its \(Brand.cloudName) computer starts with this first message.",
              tint: bot.look.tintColor
            ) {
              if !firstFocused && firstError == nil {
                Button { firstFocused = true } label: {
                  Label("Write a message", systemImage: "square.and.pencil")
                    .frame(minHeight: 44)
                }
                .buttonStyle(ADEKitButtonStyle(prominent: true, brand: ADEColor.accentDeep))
              }
            }
            .frame(maxWidth: 500)
          } else {
            carriedConversation(bot)
          }
          if let firstError {
            ADENoticeCard(
              title: "Couldn't send your message", message: firstError,
              icon: "exclamationmark.triangle", tint: ADEColor.danger,
              actionTitle: state.firstDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : "Try again",
              action: { Task { await sendFirstMessage(bot, view: view) } },
              onDismiss: { state.firstError = nil }
            )
          }
        }
        .frame(maxWidth: ADESettingsPageLayout.readingWidth)
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 16)
        .padding(.vertical, 24)
      }
      .defaultScrollAnchor(carriesTurns ? .top : .center, for: .alignment)
      .scrollBounceBehavior(.basedOnSize)
      .scrollDismissesKeyboard(.interactively)
      .scrollPosition($firstMessagePosition)
      .onChange(of: firstError) { _, error in
        if error != nil { firstMessagePosition.scrollTo(edge: .bottom) }
      }
      .task(id: "\(bot.id)|\(bot.home?.chosenAt ?? "")") {
        guard fixture == nil else { return }
        guard let client = await syncService.cloudServerClient() else { return }
        let origin = bot.kind == .cto ? bot.project?.origin : nil
        let summary = try? await client.botCopyToolUse(botId: bot.id, origin: origin)
        // The page moved on a fold: its new place reads it too.
        guard !Task.isCancelled else { return }
        if let summary, summary.available {
          state.carriedTailTurns = parseBotCopyTailTurns(summary.copy?.tail)
          state.carriedFromName = nonEmptyTrimmed(summary.copy?.ownerName)
        } else {
          state.carriedTailTurns = []
          state.carriedFromName = nil
        }
      }
      ADEPlainGlassComposer(
        text: $state.firstDraft,
        isFocused: $firstFocused,
        attachments: $firstAttachments,
        placeholder: "Message \(bot.name)…",
        acceptsPastedImages: false,
        sendEnabled: !state.firstSending && !state.firstDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
        sending: state.firstSending,
        sendAccessibilityLabel: "Send to \(bot.name)",
        dictationTargetId: "bot-first-\(bot.id)",
        onSend: { Task { await sendFirstMessage(bot, view: view) } },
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

  private func carriedConversation(_ bot: BotSummary) -> some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 10) {
        BotAvatarView(look: bot.look, size: 36, state: .still, label: bot.name)
          .background { CtoAvatarHalo(color: bot.look.tintColor, diameter: 66) }
        Text(state.carriedFromName.map { "Moved from \($0) · Send a message to wake \(bot.name) on \(Brand.cloudName)." }
          ?? "Send a message to wake \(bot.name) on \(Brand.cloudName).")
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      .adeKitCard(padding: 12)
      ForEach(state.carriedTailTurns) { turn in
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

  // MARK: Loading

  private func loadKey(_ bot: BotSummary, view: BotHomeView) -> String {
    "\(view.kind)|\(view.fleetKey ?? "")|\(view.live)|\(bot.status?.sessionId ?? "")|\(attempt)"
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
      if store.hasHeldFirstMessage(for: bot.id) {
        // Its computer exists: wake it (again, after a failed wake or a
        // reopen). One still being made starts on its own.
        if view.fleetKey != nil {
          await wakeForHeldMessage(bot)
        } else {
          phase = .starting
        }
        return
      }
      if nonEmptyTrimmed(bot.status?.sessionId) == nil, store.firstMessageOnItsWay(for: bot.id) != nil {
        // A connected brain took its first message and starts its computer:
        // on its way, never the first-message page again (it would send twice).
        phase = .starting
        return
      }
      if let sessionId = nonEmptyTrimmed(bot.status?.sessionId), let chatKey = syncService.botChatFleetKey(view) {
        // Resting: the saved copy, read from the account. Nothing wakes.
        syncService.setBotChatScope(sessionId: sessionId, botId: bot.id, homeFleetKey: chatKey)
        live.sessionId = sessionId
        phase = .chat(botRegistrySummary(bot, sessionId: sessionId))
        return
      }
      phase = .firstMessage
    }
  }

  /// Dials the scout's own computer when it is paired but not connected (it
  /// is not in the person's connected set). The page's load runs again once
  /// the link is up (its key holds `live`); a dial that has not answered by
  /// then shows "offline" with Try again.
  @MainActor
  private func connectHome(_ fleetKey: String) async {
    state.connectingHome = fleetKey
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
    if !store.hasHeldFirstMessage(for: bot.id), let sessionId = nonEmptyTrimmed(bot.status?.sessionId) {
      show(botRegistrySummary(bot, sessionId: sessionId), bot: bot, fleetKey: fleetKey)
    } else {
      phase = .loading
    }
    if let pending = store.takeFirstMessage(for: bot.id) {
      do {
        // Its own task: a fold or a newer load ends this one, and must not cut
        // the send short.
        let send = Task { @MainActor in
          _ = try await syncService.botsCall(bot, method: "chat.startScout", args: ["text": pending])
        }
        try await send.value
      } catch let refusal as BotRegistryRefusal {
        // Refused on the phone: nothing was sent, so it is held again.
        store.holdFirstMessage(pending, for: bot.id)
        phase = .failed(refusal.message)
        return
      } catch {
        // It may have arrived: never send it twice. The person sees it here.
        phase = .failed("Your first message may not have reached \(bot.name): “\(ctoClipWords(pending, max: 60))”. Open the chat and send it again if it isn't there.")
        return
      }
    }
    do {
      let summary = try await store.openChat(bot, fleetKey: fleetKey, sync: syncService)
      guard !Task.isCancelled else { return }
      show(summary, bot: bot, fleetKey: fleetKey)
      state.openedHome = fleetKey
    } catch {
      // A chat already on screen stays: it is readable, and a send says why it
      // can't go.
      guard !Task.isCancelled, phase == .loading else { return }
      phase = .failed(error.localizedDescription)
    }
  }

  private func show(_ summary: AgentChatSessionSummary, bot: BotSummary, fleetKey: String) {
    syncService.setBotChatScope(sessionId: summary.sessionId, botId: bot.id, homeFleetKey: fleetKey)
    live.sessionId = summary.sessionId
    if phase != .chat(summary) { phase = .chat(summary) }
  }

  /// A new cloud scout's first message. A connected brain takes it (it
  /// queues the message and starts the computer); with none, the phone
  /// starts the computer itself and holds the message until it is up.
  @MainActor
  private func sendFirstMessage(_ bot: BotSummary, view: BotHomeView) async {
    let text = state.firstDraft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty, !state.firstSending else { return }
    state.firstSending = true
    state.firstError = nil
    defer { state.firstSending = false }
    do {
      var wakeHome = false
      if view.kind == .cloud, view.fleetKey != nil, !view.live {
        // Its computer exists but is not up yet: the message goes on disk
        // first, so a quit while it starts loses nothing, and `ensure`
        // delivers it once the home is live.
        store.holdFirstMessage(text, for: bot.id)
        wakeHome = true
      } else if view.fleetKey == nil && !syncService.hasLiveBotsBrain {
        try await syncService.startBotCloudComputer(bot)
        store.holdFirstMessage(text, for: bot.id)
      } else {
        _ = try await syncService.botsCall(bot, method: "chat.startScout", args: ["text": text])
        // That brain keeps it now; the phone only remembers it to show it.
        store.noteFirstMessageSent(text, for: bot.id)
      }
      state.firstDraft = ""
      firstFocused = false
      ADEHaptics.success()
      phase = .starting
      // The brain writes the scout's chat and home rows: read them.
      await store.reload()
      if wakeHome { await wakeForHeldMessage(bot) }
    } catch {
      ADEHaptics.error()
      state.firstError = error.localizedDescription
    }
  }

  /// Wakes a cloud scout's computer for its held first message and waits (a
  /// resting computer never wakes on its own). Once it is up, `load` sees the
  /// live home and `ensure` delivers the message. A refused wake says so, with
  /// Try again (which wakes again); the message stays held on the phone.
  @MainActor
  private func wakeForHeldMessage(_ bot: BotSummary) async {
    guard !state.heldWaking else { return }
    state.heldWaking = true
    defer { state.heldWaking = false }
    phase = .starting
    let view = syncService.botHomeView(bot)
    let woke: Bool
    if let fleetKey = view.fleetKey {
      // Its own task: a wake that is cut short by a fold reads as a failed one.
      let wake = Task { @MainActor in
        await syncService.wakeCloudComputer(fleetKey: fleetKey, reason: .userMessage)
      }
      woke = await wake.value
    } else {
      woke = false
    }
    if !woke {
      let current = store.bot(bot.id) ?? bot
      guard store.hasHeldFirstMessage(for: bot.id), !syncService.botHomeView(current).live else { return }
      let failure = view.fleetKey.flatMap { syncService.cloudWakeFailure(fleetKey: $0) }
        ?? "Try again in a minute."
      phase = .failed("\(bot.name)'s \(Brand.cloudName) computer didn't start: \(failure) Your first message is saved on this phone and goes as soon as it's up.")
    }
  }

  // MARK: Header

  private func statusPhrase(_ bot: BotSummary, view: BotHomeView) -> String? {
    if view.offline { return isConnecting(view) ? "Connecting…" : "Machine offline" }
    if view.kind == .none { return "No home yet" }
    if live.awaitingInput || bot.status?.needsYou == true { return "Needs you" }
    if live.turnActive || (view.resting && bot.status?.working == true) { return live.liveStep ?? "Working" }
    if phase == .starting || store.firstMessageOnItsWay(for: bot.id) != nil { return "On its way" }
    return nil
  }

  private func headerClip(_ bot: BotSummary, view: BotHomeView) -> BotAvatarState {
    if view.offline { return isConnecting(view) ? .thinking : .still }
    if live.turnActive || (view.resting && bot.status?.working == true) { return .thinking }
    return headerClip
  }
}

/// A scout's profile and settings, and what "Set it up" (texting) answers. On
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
  @ObservedObject var live: CtoLiveModel
  let status: String?
  let clip: BotAvatarState
  let playKey: Int
  let isColumn: Bool
  let onBack: () -> Void
  let onProfile: () -> Void
  let onSettings: () -> Void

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
          ToolbarItem(placement: .topBarTrailing) { settingsItem }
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
              Button(action: onProfile) {
                Label("\(bot.name) info", systemImage: "info.circle")
              }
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

  /// Without the edge bar the top row also holds the tabs menu and the gear.
  private var columnPillWidth: CGFloat {
    let reserved: CGFloat = duo.hasEdgeBar ? 84 : (duo.hasFold ? 400 : 240)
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

