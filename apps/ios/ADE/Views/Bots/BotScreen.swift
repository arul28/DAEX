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

struct BotScreen: View {
  let botId: String
  var fixture: BotScreenFixture? = nil
  /// Set in a wide display's detail column: the page is a column beside the
  /// Scouts list, with nothing to go back to. Called when the scout is gone.
  let onCloseColumn: (() -> Void)?

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @EnvironmentObject private var machineFleet: MachineFleet
  @ObservedObject private var store = BotsStore.shared
  @Environment(\.dismiss) private var dismiss
  @Environment(\.scenePhase) private var scenePhase
  @StateObject private var live = CtoLiveModel()
  @StateObject private var model: BotPageModel
  @State private var phase: BotScreenPhase = .loading
  @State private var attempt = 0
  /// The home that answered for the chat on screen (its fleet key).
  @State private var openedHome: String?
  /// A wake for a held first message is running (one at a time).
  @State private var heldWaking = false
  /// The scout's own computer this page is dialing (`MachineFleet.ensureLive`):
  /// "Connecting…" until it is live, "offline" once the wait is over.
  @State private var connectingHome: String?
  /// Why the last try to reach that computer failed.
  @State private var connectFailure: String?
  @State private var profileOpen = false
  /// A tool a hand-off card in the chat opened.
  @State private var openedTool: OpenedBotTool?
  @State private var heldTools = WorkHeldTools(kinds: ["browser", "screen"])
  @State private var settingsOpen = false
  /// Why "Set it up" (texting) couldn't reach the scout.
  @State private var textingAskError: String?
  @State private var headerClip: BotAvatarState = .signature
  @State private var headerPlayKey = 0
  @State private var firstDraft = ""
  /// One stable `clientSendId` per draft so retries and double taps never send twice.
  @State private var firstDraftSendId: String?
  @State private var firstFocused = false
  @State private var firstAttachments: [WorkChatInputAttachment] = []
  @State private var firstSending = false
  @State private var firstError: String?
  @State private var firstMessagePosition = ScrollPosition()
  @State private var carriedTailTurns: [BotCopyTailTurn] = []
  @State private var carriedFromName: String?
  /// Latest server record for an active or recently failed `kind: "bot"` launch.
  @State private var activeLaunchRecord: CloudLaunchRecord?
  @State private var launchCancelling = false
  @State private var launchCancelError: String?
  @State private var launchCancelGeneration = 0
  @State private var deliveringHeldBotId: String?
  @State private var startPollEpoch = 0

  init(botId: String, fixture: BotScreenFixture? = nil, onCloseColumn: (() -> Void)? = nil) {
    self.botId = botId
    self.onCloseColumn = onCloseColumn
    self.fixture = fixture
    let model = fixture?.model ?? BotPageModel(botId: botId)
    model.isFixture = fixture != nil
    _model = StateObject(wrappedValue: model)
    if let fixture { _phase = State(initialValue: fixture.phase) }
  }

  private var bot: BotSummary? { fixture?.bot ?? store.bot(botId) }

  private func homeView(_ bot: BotSummary) -> BotHomeView {
    fixture?.home ?? syncService.botHomeView(bot)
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
  }

  /// Set up in the chat, so the profile or Settings closes.
  private func textingAsk(_ bot: BotSummary, view: BotHomeView) -> ScoutTextingAsk {
    if fixture != nil { return ScoutTextingAsk(run: {}) }
    var sessionId: String?
    if case .chat(let summary) = phase { sessionId = summary.sessionId }
    return ScoutTextingAsk(bot: bot, home: view, sessionId: sessionId) { sessionId in
      profileOpen = false
      settingsOpen = false
      Task { textingAskError = await ScoutTextingAsk.send(sessionId, sync: syncService) }
    }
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
        onProfile: { profileOpen = true },
        onSettings: { settingsOpen = true }
      ))
      .environment(\.ctoBotAvatar, CtoBotAvatarContext(name: bot.name, look: bot.look, cloudHome: view.kind == .cloud, homeOffline: view.offline))
      .environment(\.ctoLiveModel, live)
      .environment(\.workHeldTools, heldTools)
      .modifier(BotToolPresenter(opened: $openedTool))
      .onAppear { setHeldTools(bot) }
      .onDisappear { heldTools.clear() }
      .task(id: loadKey(bot, view: view)) {
        wireLive(bot)
        await load(bot, view: view)
      }
      .task(id: startPollKey(bot, view: view)) {
        await followBotStart(bot, view: view)
      }
      .task(id: bot.status?.lastReplySeq ?? -1) {
        // Opening a scout marks its replies read (`bots.read.<id>`).
        guard fixture == nil else { return }
        await store.markRead(bot)
      }
      .onAppear {
        if fixture?.profileTab != nil { profileOpen = true }
      }
      .onChange(of: live.turnActive) { wasActive, active in
        // The header plays `done` or `failed` once when a turn ends.
        guard wasActive, !active else { return }
        headerClip = live.lastTurnFailed ? .failed : .done
        headerPlayKey += 1
      }
      .alert("Couldn't ask \(bot.name)", isPresented: Binding(get: { textingAskError != nil }, set: { if !$0 { textingAskError = nil } })) {
        Button("OK", role: .cancel) {}
      } message: {
        Text(textingAskError ?? "")
      }
      .sheet(isPresented: $profileOpen) {
        BotProfileSheet(
          bot: bot,
          home: view,
          model: model,
          status: statusPhrase(bot, view: view) ?? (view.kind == .cloud ? Brand.cloudName : view.label),
          working: live.turnActive,
          liveStep: live.liveStep,
          initialTab: fixture?.profileTab,
          onOpenSettings: {
            profileOpen = false
            settingsOpen = true
          }
        )
        .environment(\.scoutTextingAsk, textingAsk(bot, view: view))
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(ADEColor.pageBackground)
        .environmentObject(syncService)
        .environmentObject(machineFleet)
      }
      .sheet(isPresented: $settingsOpen) {
        BotSettingsScreen(botId: bot.id, model: model, fixture: fixture, onDeleted: {
          settingsOpen = false
          close()
        })
        .environment(\.scoutTextingAsk, textingAsk(bot, view: view))
        .environmentObject(syncService)
        .environmentObject(machineFleet)
      }
  }

  // MARK: Tools

  private func toolLaneId(_ bot: BotSummary) -> String? {
    model.computer?.owner.flatMap { syncService.botToolLaneId(bot, seat: $0) }
  }

  /// What the chat's hand-off cards open: the same live views as the Computer tab.
  private func setHeldTools(_ bot: BotSummary) {
    heldTools.laneId = {
      // The page reads the computer only when its Computer tab opens.
      if toolLaneId(bot) == nil { await model.loadComputer(bot, sync: syncService) }
      return toolLaneId(bot)
    }
    heldTools.open = { facts in
      openedTool = OpenedBotTool(
        facts.kind == "browser" ? .browser : .screen,
        laneId: await heldTools.laneId(), home: homeView(bot), snapshot: model.computer
      )
      return openedTool != nil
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
        action: { settingsOpen = true }
      )
    } else if isConnecting(view) {
      CtoStateCard(
        look: legacy,
        name: bot.name,
        state: .thinking,
        line: "Connecting…",
        message: "Reaching \(view.label), where \(bot.name) lives."
      )
    } else if view.offline {
      CtoStateCard(
        look: legacy,
        name: bot.name,
        state: .asleep,
        line: view.offlineLine,
        message: connectFailure ?? (view.awake
          ? "\(bot.name) lives on \(view.label). That computer is on, but it isn't connected to this iPhone."
          : "\(bot.name) lives on \(view.label). It answers once that computer is back."),
        actionTitle: view.awake ? "Connect" : "Try again",
        action: { attempt += 1 }
      )
    } else {
      switch phase {
      case .loading:
        ADELoadingStateView(title: "Opening \(bot.name)…")
          .accessibilityLabel("\(bot.name), opening…")
      case .chat(let summary):
        if let thread = fixture?.thread {
          thread
        } else {
          BotChatStage(summary: summary, botName: bot.name, isLive: view.live, sync: syncService)
            .equatable()
            .id("\(view.fleetKey ?? "none")|\(summary.sessionId)")
        }
      case .firstMessage, .starting:
        firstMessagePage(bot, view: view)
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

  /// A cloud scout with no live chat yet: normal chat screen with carried
  /// conversation (if moved or replacing a deleted computer), the person's
  /// bubble, one normal waiting line or failed row, and the composer at the bottom.
  private func firstMessagePage(_ bot: BotSummary, view: BotHomeView) -> some View {
    let pending = store.pendingFirstMessage(for: bot.id)
    let launchError = activeLaunchRecord?.state == "failed"
      ? (nonEmptyTrimmed(activeLaunchRecord?.error) ?? "\(Brand.cloudName) couldn't start the computer.")
      : nil
    let failureReason = pending?.failureMessage ?? launchError
    let hasPendingOrLaunch = pending != nil || activeLaunchRecord != nil || phase == .starting
    let isStarting = failureReason == nil && hasPendingOrLaunch
    return VStack(spacing: 0) {
      ScrollView {
        VStack(alignment: .leading, spacing: 14) {
          if !carriedTailTurns.isEmpty {
            carriedConversation(bot)
          } else if !hasPendingOrLaunch {
            VStack(spacing: 20) {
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
            }
            .frame(maxWidth: .infinity)
          }
          if let pending {
            firstMessageThreadRow(bot: bot, view: view, pending: pending, failureReason: failureReason)
          } else if let failureReason {
            failedLaunchNoticeRow(bot: bot, view: view, reason: failureReason)
          } else if isStarting {
            startingWaitLine(bot: bot, view: view, pending: nil)
          }
          if let firstError, pending == nil {
            ADENoticeCard(
              title: "Couldn't send your message", message: firstError,
              icon: "exclamationmark.triangle", tint: ADEColor.danger,
              actionTitle: firstDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : "Try again",
              action: { Task { await sendFirstMessage(bot, view: view) } },
              onDismiss: { self.firstError = nil }
            )
          }
        }
        .frame(maxWidth: ADESettingsPageLayout.readingWidth)
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 16)
        .padding(.vertical, 20)
      }
      .defaultScrollAnchor(carriedTailTurns.isEmpty && !hasPendingOrLaunch ? .center : .bottom, for: .alignment)
      .scrollBounceBehavior(.basedOnSize)
      .scrollDismissesKeyboard(.interactively)
      .scrollPosition($firstMessagePosition)
      .onChange(of: firstError) { _, error in
        if error != nil { firstMessagePosition.scrollTo(edge: .bottom) }
      }
      .onChange(of: failureReason) { _, reason in
        if reason != nil { firstMessagePosition.scrollTo(edge: .bottom) }
      }
      .task(id: "\(bot.id)|\(bot.home?.chosenAt ?? "")") {
        guard fixture == nil else { return }
        guard let client = await syncService.cloudServerClient() else { return }
        let origin = bot.kind == .cto ? bot.project?.origin : nil
        if let summary = try? await client.botCopyToolUse(botId: bot.id, origin: origin), summary.available {
          carriedTailTurns = parseBotCopyTailTurns(summary.copy?.tail)
          carriedFromName = nonEmptyTrimmed(summary.copy?.ownerName)
        } else {
          carriedTailTurns = []
          carriedFromName = nil
        }
      }
      ADEPlainGlassComposer(
        text: $firstDraft,
        isFocused: $firstFocused,
        attachments: $firstAttachments,
        placeholder: "Message \(bot.name)…",
        acceptsPastedImages: false,
        sendEnabled: !firstSending && !isStarting && !firstDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
        sending: firstSending,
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

  /// The person's sent bubble and either one normal waiting line with Cancel,
  /// or a normal failed row with the reason, Try again, Put back, and Dismiss.
  private func firstMessageThreadRow(
    bot: BotSummary,
    view: BotHomeView,
    pending: HeldFirstMessage,
    failureReason: String?
  ) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      VStack(alignment: .trailing, spacing: 2) {
        WorkChatMessageBubble(
          message: WorkChatMessage(
            id: "bot-first-\(pending.clientSendId ?? pending.botId)",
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
              Button {
                Task { await retryFirstMessage(bot, view: view, pending: pending) }
              } label: {
                Text("Try again")
                  .font(.caption.weight(.semibold))
                  .foregroundStyle(ADEColor.accent)
                  .padding(.horizontal, 6)
                  .frame(minWidth: 44, minHeight: 44)
                  .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
              .disabled(firstSending)
              Button {
                firstDraft = pending.text
                firstDraftSendId = pending.clientSendId
                firstFocused = true
                activeLaunchRecord = nil
                store.clearFirstMessage(for: bot.id)
                phase = .firstMessage
              } label: {
                Text("Put back")
                  .font(.caption.weight(.semibold))
                  .foregroundStyle(ADEColor.accent)
                  .padding(.horizontal, 6)
                  .frame(minWidth: 44, minHeight: 44)
                  .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
              Button {
                activeLaunchRecord = nil
                store.clearFirstMessage(for: bot.id)
                phase = .firstMessage
              } label: {
                Text("Dismiss")
                  .font(.caption.weight(.semibold))
                  .foregroundStyle(ADEColor.textSecondary)
                  .padding(.horizontal, 6)
                  .frame(minWidth: 44, minHeight: 44)
                  .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
            }
          }
          .frame(maxWidth: 320, alignment: .trailing)
          .frame(maxWidth: .infinity, alignment: .trailing)
        }
      }
      if failureReason == nil {
        startingWaitLine(bot: bot, view: view, pending: pending)
      }
    }
  }

  /// One normal waiting line matching a regular cloud chat, with Cancel while
  /// the launch can still be cancelled.
  private func startingWaitLine(bot: BotSummary, view: BotHomeView, pending: HeldFirstMessage?) -> some View {
    let phrase = botCloudStartingPhrase(
      botName: bot.name,
      hasComputer: view.fleetKey != nil,
      launchState: activeLaunchRecord?.state,
      isLive: view.live
    )
    let canCancel = activeLaunchRecord?.state != "done" && (activeLaunchRecord != nil || pending != nil)
    return VStack(alignment: .leading, spacing: 4) {
      HStack(spacing: 8) {
        ProgressView()
          .controlSize(.small)
        Text(phrase)
          .font(.subheadline)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 8)
        if canCancel {
          Button {
            Task { await cancelFirstMessageLaunch(bot, pending: pending) }
          } label: {
            Text(launchCancelling ? "Cancelling…" : "Cancel")
              .font(.caption.weight(.semibold))
              .foregroundStyle(ADEColor.textMuted)
              .padding(.horizontal, 6)
              .frame(minWidth: 44, minHeight: 44)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .disabled(launchCancelling)
          .accessibilityLabel("Cancel starting \(bot.name)")
        }
      }
      if let launchCancelError {
        Text(launchCancelError)
          .font(.caption2)
          .foregroundStyle(ADEColor.danger)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
  }

  /// Shown when a launch rediscovered after reopen failed without a local held bubble.
  private func failedLaunchNoticeRow(bot: BotSummary, view: BotHomeView, reason: String) -> some View {
    ADENoticeCard(
      title: "Couldn't start \(bot.name)'s computer",
      message: reason,
      icon: "exclamationmark.triangle",
      tint: ADEColor.danger,
      actionTitle: firstDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : "Try again",
      action: { Task { await sendFirstMessage(bot, view: view) } },
      onDismiss: {
        activeLaunchRecord = nil
        phase = .firstMessage
      }
    )
  }

  private func carriedConversation(_ bot: BotSummary) -> some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 10) {
        BotAvatarView(look: bot.look, size: 36, state: .still, label: bot.name)
          .background { CtoAvatarHalo(color: bot.look.tintColor, diameter: 66) }
        Text(carriedFromName.map { "Moved from \($0) · Send a message to wake \(bot.name) on \(Brand.cloudName)." }
          ?? "Send a message to wake \(bot.name) on \(Brand.cloudName).")
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      .adeKitCard(padding: 12)
      ForEach(carriedTailTurns) { turn in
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
    "\(view.kind)|\(view.fleetKey ?? "")|\(view.live)|\(bot.status?.sessionId ?? "")|\(store.hasHeldFirstMessage(for: bot.id))|\(attempt)"
  }

  private func startPollKey(_ bot: BotSummary, view: BotHomeView) -> String {
    let pending = store.pendingFirstMessage(for: bot.id)
    let hasActivePending = pending != nil && pending?.failureMessage == nil
    return "\(bot.id)|\(view.kind)|\(view.live)|\(view.fleetKey ?? "")|\(hasActivePending)|\(phase == .firstMessage || phase == .starting)|\(startPollEpoch)"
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
      connectingHome = nil
      await ensure(bot, fleetKey: fleetKey)
    case .cloud:
      if view.live, let fleetKey = view.fleetKey {
        await ensure(bot, fleetKey: fleetKey)
        return
      }
      if let pending = store.heldFirstMessage(for: bot.id) {
        if pending.failureMessage != nil {
          phase = .firstMessage
          return
        }
        // Its computer exists: wake it (again, after a failed wake or a
        // reopen). One still being made starts on its own.
        if view.fleetKey != nil {
          await wakeForHeldMessage(bot)
        } else {
          phase = .starting
        }
        return
      }
      if let pending = store.pendingFirstMessage(for: bot.id) {
        // A connected brain took its first message and starts its computer.
        phase = pending.failureMessage == nil ? .starting : .firstMessage
        return
      }
      if let sessionId = nonEmptyTrimmed(bot.status?.sessionId), let chatKey = syncService.botChatFleetKey(view) {
        // Resting: the saved copy, read from the account. Nothing wakes.
        syncService.setBotChatScope(sessionId: sessionId, botId: bot.id, homeFleetKey: chatKey)
        live.sessionId = sessionId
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
    connectingHome = fleetKey
    connectFailure = nil
    let failure = await syncService.pairBotHomeIfNew(fleetKey: fleetKey)
    guard !Task.isCancelled, connectingHome == fleetKey else { return }
    if let failure {
      connectFailure = failure
      connectingHome = nil
      return
    }
    machineFleet.ensureLive(machineKey: fleetKey)
    try? await Task.sleep(nanoseconds: Self.connectWaitNanoseconds)
    guard !Task.isCancelled, connectingHome == fleetKey else { return }
    connectingHome = nil
  }

  private static let connectWaitNanoseconds: UInt64 = 15_000_000_000

  /// True while this page dials the scout's computer and that dial can still
  /// answer (a machine that needs an update or the person never will).
  private func isConnecting(_ view: BotHomeView) -> Bool {
    guard view.kind == .machine, view.offline, let key = view.fleetKey, connectingHome == key else { return false }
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
    if openedHome == fleetKey, case .chat(let current) = phase, current.botId == bot.id, syncService.botChatId(for: current.sessionId) == bot.id {
      // Already open on this home.
      return
    }
    openedHome = nil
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
      if let pending = store.heldFirstMessage(for: bot.id) {
        guard deliveringHeldBotId != bot.id else { return }
        deliveringHeldBotId = bot.id
        defer { if deliveringHeldBotId == bot.id { deliveringHeldBotId = nil } }
        let sendId = nonEmptyTrimmed(pending.clientSendId) ?? UUID().uuidString.lowercased()
        let hasHistory = nonEmptyTrimmed(bot.status?.sessionId) != nil || (bot.status?.lastReplySeq ?? 0) > 0
        do {
          if hasHistory {
            _ = try await syncService.botsCall(
              bot,
              method: "chat.send",
              args: ["sessionId": summary.sessionId, "text": pending.text, "clientSendId": sendId]
            )
          } else {
            let raw = try await syncService.botsCall(
              bot,
              method: "chat.startScout",
              args: ["text": pending.text, "clientSendId": sendId]
            )
            // A scout moved from another home already has history once its transcript
            // imports, so `chat.startScout` answers `{ started: false }` without sending.
            if let dict = raw as? [String: Any], dict["started"] as? Bool == false {
              let targetSessionId = (dict["sessionId"] as? String).flatMap(nonEmptyTrimmed) ?? summary.sessionId
              _ = try await syncService.botsCall(
                bot,
                method: "chat.send",
                args: ["sessionId": targetSessionId, "text": pending.text, "clientSendId": sendId]
              )
            }
          }
          store.clearFirstMessage(for: bot.id)
          activeLaunchRecord = nil
        } catch {
          // Keep the held message on disk with its stable clientSendId so Retry never drops or doubles it.
          store.noteFirstMessageFailure(error.localizedDescription, for: bot.id)
          phase = .firstMessage
          return
        }
      }
      guard !Task.isCancelled else { return }
      show(summary, bot: bot, fleetKey: fleetKey)
      openedHome = fleetKey
    } catch {
      // A chat already on screen stays: it is readable, and a send says why it
      // can't go.
      guard !Task.isCancelled else { return }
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
    if phase != .chat(summary) { phase = .chat(summary) }
  }

  /// A new cloud scout's first message. A connected brain takes it (it
  /// queues the message and starts the computer); with none, the phone
  /// starts the computer itself and holds the message until it is up.
  @MainActor
  private func sendFirstMessage(
    _ bot: BotSummary,
    view: BotHomeView,
    overrideText: String? = nil,
    overrideSendId: String? = nil
  ) async {
    let text = (overrideText ?? firstDraft).trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty, !firstSending else { return }
    let sendId = nonEmptyTrimmed(overrideSendId) ?? firstDraftSendId ?? UUID().uuidString.lowercased()
    firstDraftSendId = sendId
    firstSending = true
    firstError = nil
    launchCancelError = nil
    if activeLaunchRecord?.state == "failed" || activeLaunchRecord?.state == "cancelled" {
      activeLaunchRecord = nil
    }
    let cancelGen = launchCancelGeneration
    let launchId = UUID().uuidString.lowercased()
    defer { firstSending = false }
    if view.kind == .cloud, view.fleetKey != nil, !view.live {
      // Its computer exists but is not up yet: hold on disk first, then wake.
      store.holdFirstMessage(text, for: bot.id, launchId: nil, clientSendId: sendId)
      if overrideText == nil { firstDraft = "" }
      firstDraftSendId = nil
      firstFocused = false
      ADEHaptics.success()
      phase = .starting
      startPollEpoch += 1
      await store.reload()
      await wakeForHeldMessage(bot)
      return
    }
    if view.fleetKey == nil && !syncService.hasLiveBotsBrain {
      store.holdFirstMessage(text, for: bot.id, launchId: launchId, clientSendId: sendId)
      if overrideText == nil { firstDraft = "" }
      firstDraftSendId = nil
      firstFocused = false
      ADEHaptics.success()
      phase = .starting
      startPollEpoch += 1
      do {
        let record = try await syncService.startBotCloudComputer(bot, launchId: launchId, clientSendId: sendId)
        if cancelGen != launchCancelGeneration {
          if let client = await syncService.cloudServerClient() {
            _ = try? await client.cancelLaunch(record.launchId)
          }
          return
        }
        activeLaunchRecord = record
        store.updateFirstMessageLaunchId(record.launchId, for: bot.id)
        if record.state == "failed" {
          store.noteFirstMessageFailure(nonEmptyTrimmed(record.error) ?? "\(Brand.cloudName) couldn't start the computer.", for: bot.id)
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
    // A connected brain queues the message and starts the scout's computer.
    // Show the bubble and waiting line immediately while the Mac creates the VM.
    store.noteFirstMessageSent(text, for: bot.id, launchId: launchId, clientSendId: sendId)
    if overrideText == nil { firstDraft = "" }
    firstDraftSendId = nil
    firstFocused = false
    ADEHaptics.success()
    phase = .starting
    startPollEpoch += 1
    do {
      let raw = try await syncService.botsCall(
        bot,
        method: "chat.startScout",
        args: ["text": text, "clientSendId": sendId, "launchId": launchId]
      )
      if cancelGen != launchCancelGeneration {
        if let dict = raw as? [String: Any], let id = (dict["launchId"] as? String).flatMap(nonEmptyTrimmed),
           let client = await syncService.cloudServerClient() {
          _ = try? await client.cancelLaunch(id)
        }
        _ = try? await syncService.botsCall(bot, method: "chat.cancelStart")
        return
      }
      if let dict = raw as? [String: Any], let returnedLaunchId = (dict["launchId"] as? String).flatMap(nonEmptyTrimmed) {
        store.updateFirstMessageLaunchId(returnedLaunchId, for: bot.id)
      }
      await store.reload()
    } catch {
      // The link to that computer can drop (a phone that slept) while it still starts the scout: ask the server.
      let client = await syncService.cloudServerClient()
      let started = (try? await client?.activeBotLaunches(botId: bot.id))?.first
      guard cancelGen == launchCancelGeneration else { return }
      if let started, started.inProgress || started.reachedRunning {
        activeLaunchRecord = started
        store.updateFirstMessageLaunchId(started.launchId, for: bot.id)
        return
      }
      ADEHaptics.error()
      store.noteFirstMessageFailure(error.localizedDescription, for: bot.id)
    }
  }

  /// Retries a failed first message or failed delivery without losing the text
  /// or minting a second `clientSendId`.
  @MainActor
  private func retryFirstMessage(_ bot: BotSummary, view: BotHomeView, pending: HeldFirstMessage) async {
    let fresh = store.bot(bot.id) ?? bot
    let freshView = syncService.botHomeView(fresh)
    if freshView.live, let fleetKey = freshView.fleetKey {
      store.noteFirstMessageFailure(nil, for: fresh.id)
      await ensure(fresh, fleetKey: fleetKey)
      return
    }
    await sendFirstMessage(fresh, view: freshView, overrideText: pending.text, overrideSendId: pending.clientSendId)
  }

  /// Cancels an active `kind: "bot"` launch and clears any held/queued first message.
  @MainActor
  private func cancelFirstMessageLaunch(_ bot: BotSummary, pending: HeldFirstMessage?) async {
    guard !launchCancelling else { return }
    launchCancelling = true
    launchCancelError = nil
    launchCancelGeneration += 1
    defer { launchCancelling = false }
    let launchId = activeLaunchRecord?.launchId ?? pending?.launchId
    if let launchId, let client = await syncService.cloudServerClient() {
      do {
        _ = try await client.cancelLaunch(launchId)
      } catch CloudServerClient.Failure.noAccess {
        // Not created on the server yet: safe to clear locally.
      } catch {
        launchCancelError = cloudServerFailureMessage(error)
        ADEHaptics.error()
        return
      }
    }
    if syncService.hasLiveBotsBrain {
      _ = try? await syncService.botsCall(bot, method: "chat.cancelStart")
    }
    activeLaunchRecord = nil
    store.clearFirstMessage(for: bot.id)
    phase = .firstMessage
    ADEHaptics.light()
  }

  /// Rediscovers an active or recently failed `kind: "bot"` launch (C2) and
  /// polls its record + the scouts list (bounded) while the screen is open.
  @MainActor
  private func followBotStart(_ bot: BotSummary, view: BotHomeView) async {
    guard fixture == nil, view.kind == .cloud, !view.live else { return }
    guard phase == .firstMessage || phase == .starting || store.pendingFirstMessage(for: bot.id) != nil else { return }

    // Rediscover a launch after reopening the app or starting on another device.
    var currentLaunchId = store.pendingFirstMessage(for: bot.id)?.launchId ?? activeLaunchRecord?.launchId
    if currentLaunchId == nil, let client = await syncService.cloudServerClient() {
      if let discovered = (try? await client.activeBotLaunches(botId: bot.id))?.first {
        guard !Task.isCancelled else { return }
        activeLaunchRecord = discovered
        currentLaunchId = discovered.launchId
        if store.pendingFirstMessage(for: bot.id) != nil {
          store.updateFirstMessageLaunchId(discovered.launchId, for: bot.id)
        }
        if discovered.state == "failed" {
          store.noteFirstMessageFailure(nonEmptyTrimmed(discovered.error) ?? "\(Brand.cloudName) couldn't start the computer.", for: bot.id)
          phase = .firstMessage
          return
        }
        if discovered.inProgress || discovered.reachedRunning {
          phase = .starting
        }
      }
    }

    let startedAt = Date()
    let maxPollWindow: TimeInterval = 12 * 60
    while !Task.isCancelled, Date().timeIntervalSince(startedAt) < maxPollWindow {
      let pending = store.pendingFirstMessage(for: bot.id)
      let stillActive = (pending != nil && pending?.failureMessage == nil)
        || (activeLaunchRecord?.inProgress == true || activeLaunchRecord?.reachedRunning == true)
      guard stillActive else { return }
      if scenePhase != .active {
        try? await Task.sleep(nanoseconds: 3_000_000_000)
        continue
      }
      currentLaunchId = pending?.launchId ?? activeLaunchRecord?.launchId
      if let client = await syncService.cloudServerClient() {
        if let id = currentLaunchId {
          do {
            let record = try await client.launch(id)
            guard !Task.isCancelled else { return }
            activeLaunchRecord = record
            if record.state == "failed" {
              store.noteFirstMessageFailure(nonEmptyTrimmed(record.error) ?? "\(Brand.cloudName) couldn't start the computer.", for: bot.id)
              phase = .firstMessage
              return
            }
            if record.state == "cancelled" {
              store.clearFirstMessage(for: bot.id)
              activeLaunchRecord = nil
              phase = .firstMessage
              return
            }
          } catch CloudServerClient.Failure.noAccess {
            // An older Mac brain may have minted its own launch id, or not created it yet.
            if let discovered = (try? await client.activeBotLaunches(botId: bot.id))?.first {
              activeLaunchRecord = discovered
              store.updateFirstMessageLaunchId(discovered.launchId, for: bot.id)
            }
          } catch {
            // Transient poll error: keep waiting until the bounded window expires.
          }
        } else if let discovered = (try? await client.activeBotLaunches(botId: bot.id))?.first {
          activeLaunchRecord = discovered
          store.updateFirstMessageLaunchId(discovered.launchId, for: bot.id)
        }
      }
      guard !Task.isCancelled else { return }
      await store.reload()
      await syncService.refreshCloudServerInstances()
      guard !Task.isCancelled else { return }
      let freshBot = store.bot(bot.id) ?? bot
      let freshView = syncService.botHomeView(freshBot)
      if freshView.live { return }
      if let fleetKey = freshView.fleetKey {
        if activeLaunchRecord?.reachedRunning == true || syncService.cloudServerInstance(fleetKey: fleetKey)?.isAwake == true {
          _ = await syncService.pairBotHomeIfNew(fleetKey: fleetKey)
          machineFleet.ensureLive(machineKey: fleetKey)
        } else if nonEmptyTrimmed(freshBot.status?.sessionId) != nil, !store.hasHeldFirstMessage(for: bot.id) {
          return
        }
      }
      let delaySeconds: UInt64 = Date().timeIntervalSince(startedAt) < 60 ? 3 : 5
      try? await Task.sleep(nanoseconds: delaySeconds * 1_000_000_000)
    }
  }

  /// Wakes a cloud scout's computer for its held first message and waits (a
  /// resting computer never wakes on its own). Once it is up, `load` sees the
  /// live home and `ensure` delivers the message. A refused wake surfaces as a
  /// normal failed row with Try again; the message stays held on the phone.
  @MainActor
  private func wakeForHeldMessage(_ bot: BotSummary) async {
    guard !heldWaking else { return }
    heldWaking = true
    defer { heldWaking = false }
    phase = .starting
    let view = syncService.botHomeView(bot)
    let woke: Bool
    if let fleetKey = view.fleetKey {
      woke = await syncService.wakeCloudComputer(fleetKey: fleetKey, reason: .userMessage)
    } else {
      woke = false
    }
    if !woke {
      let current = store.bot(bot.id) ?? bot
      guard store.hasHeldFirstMessage(for: bot.id), !syncService.botHomeView(current).live else { return }
      let failure = view.fleetKey.flatMap { syncService.cloudWakeFailure(fleetKey: $0) }
        ?? "Try again in a minute."
      store.noteFirstMessageFailure("\(bot.name)'s \(Brand.cloudName) computer didn't start: \(failure)", for: bot.id)
      phase = .firstMessage
    }
  }

  // MARK: Header

  private func statusPhrase(_ bot: BotSummary, view: BotHomeView) -> String? {
    if view.offline { return isConnecting(view) ? "Connecting…" : view.offlineLine }
    if view.kind == .none { return "No home yet" }
    if live.awaitingInput || bot.status?.needsYou == true { return "Needs you" }
    if live.turnActive { return live.liveStep ?? "Working" }
    if view.kind == .cloud, !view.live {
      if let pending = store.pendingFirstMessage(for: bot.id) {
        if pending.failureMessage != nil { return "Couldn't start" }
        return botCloudStartingPhrase(botName: bot.name, hasComputer: view.fleetKey != nil, launchState: activeLaunchRecord?.state, isLive: false)
      }
      if phase == .starting || activeLaunchRecord?.inProgress == true || activeLaunchRecord?.reachedRunning == true {
        return botCloudStartingPhrase(botName: bot.name, hasComputer: view.fleetKey != nil, launchState: activeLaunchRecord?.state, isLive: false)
      }
    }
    return nil
  }

  private func headerClip(_ bot: BotSummary, view: BotHomeView) -> BotAvatarState {
    if view.offline { return isConnecting(view) ? .thinking : .still }
    if live.turnActive { return .thinking }
    return headerClip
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
      transitionNamespace: nil,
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

  @Environment(\.duoLayout) private var duo
  @Environment(\.duoRailRetired) private var retired
  @State private var displayHasEdgeRail = false
  @State private var displayHasSideRail = false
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
          if !retired {
            if !pillHasRow { pillItem }
            ToolbarSpacer(.fixed, placement: .topBarTrailing)
            ToolbarItemGroup(placement: .topBarTrailing) {
              CloudLaneHeaderStateButton(fleetKey: cloudFleetKey, inToolbar: true, turnRunning: live.turnActive)
              settingsItem
            }
          }
        }
    } else {
      content
        .onGeometryChange(for: [Bool].self) { proxy in
          [workDisplayHasEdgeRail(proxy), workDisplayHasSideRail(proxy)]
        } action: { next in
          if displayHasEdgeRail != next[0] { displayHasEdgeRail = next[0] }
          if displayHasSideRail != next[1] { displayHasSideRail = next[1] }
        }
        .safeAreaInset(edge: .top, spacing: 0) { row }
        .navigationTitle("")
        .navigationBarBackButtonHidden(true)
        // With a rail, the bar's trailing items are the rail's top.
        .toolbar {
          if displayHasSideRail {
            ToolbarItemGroup(placement: .topBarTrailing) {
              CloudLaneHeaderStateButton(fleetKey: cloudFleetKey, inToolbar: true, turnRunning: live.turnActive)
              Button(action: onProfile) {
                Label("\(bot.name) info", systemImage: "info.circle")
              }
              settingsItem
            }
          }
        }
        // The prompt box lines up with the rail's end, as in the other chats.
        .environment(\.workCompactEdgeRail, displayHasEdgeRail)
        .toolbar(displayHasEdgeRail ? .automatic : .hidden, for: .tabBar)
        .toolbar(displayHasSideRail ? .automatic : .hidden, for: .navigationBar)
        .adeRootTabBarHidden(!displayHasEdgeRail)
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

      if !displayHasSideRail {
        CloudLaneHeaderStateButton(fleetKey: cloudFleetKey, turnRunning: live.turnActive)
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

