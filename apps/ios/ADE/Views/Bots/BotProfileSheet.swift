import SwiftUI

// MARK: - Profile (Activity, Apps, Memory, Computer)

enum BotProfileTab: String, CaseIterable, Hashable {
  case activity, apps, memory, computer
  var title: String {
    switch self {
    case .activity: return "Activity"
    case .apps: return "Apps"
    case .memory: return "Memory"
    case .computer: return "Computer"
    }
  }
}

struct BotProfileSheet: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  let bot: BotSummary
  let home: BotHomeView
  @ObservedObject var model: BotPageModel
  let status: String
  let working: Bool
  let liveStep: String?
  var initialTab: BotProfileTab? = nil
  let onOpenSettings: () -> Void
  @State private var tab: BotProfileTab = .activity
  @State private var previewProof: BotOutputProof?
  @State private var openedTool: OpenedBotTool?
  @State private var toolReads = 0
  @Environment(\.openURL) private var openURL
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    ScrollView {
      VStack(spacing: 0) {
        VStack(spacing: 6) {
          BotAvatarView(look: bot.look, size: 96, state: home.offline ? .still : (working ? .thinking : .still), offline: home.offline, label: "\(bot.name), \(status.lowercased())")
            .background { CtoAvatarHalo(color: bot.look.tintColor, diameter: 210) }
          Text(bot.name)
            .font(.system(.title2, design: .rounded).weight(.bold))
            .foregroundStyle(ADEColor.textPrimary)
            .fixedSize(horizontal: false, vertical: true)
          Text(status)
            .font(.subheadline.weight(.medium))
            .foregroundStyle(home.offline || status == "Needs you" ? ADEColor.warningText : ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        .multilineTextAlignment(.center)
        .padding(.top, 24)
        ADEKitSegmented(selection: $tab, options: BotProfileTab.allCases.map { ($0, $0.title) })
          .padding(.top, 16)
        VStack(alignment: .leading, spacing: 0) {
          switch tab {
          case .activity: activity
          case .apps: BotAppsPart(bot: bot, home: home, isFixture: model.isFixture)
          case .memory: memory
          case .computer: computer
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, 12)
      }
      .frame(maxWidth: ADESettingsPageLayout.readingWidth)
      .frame(maxWidth: .infinity)
      .padding(.horizontal, 20)
      .padding(.bottom, 44)
    }
    .adeAtmosphericBackground(.sheet, accent: bot.look.tintColor)
    .scrollBounceBehavior(.basedOnSize)
    .onAppear { if let initialTab { tab = initialTab } }
    // Read again when its computer comes up: until then a read answers nothing.
    .task(id: "\(tab)|\(home.live)") { await load(tab) }
    // What it has open changes with its steps: read it again a moment after each.
    .task(id: "\(tab == .computer)|\(liveStep ?? "")") {
      guard tab == .computer, liveStep != nil else { return }
      try? await Task.sleep(for: .milliseconds(1_500))
      guard !Task.isCancelled else { return }
      await model.loadComputer(bot, sync: syncService)
    }
    // "Open lane" in a pull request opened from here moves the app under this sheet.
    .onReceive(workNavigationRequests(syncService)) { dismiss() }
    .sheet(item: $previewProof) { proof in
      BotProofPreviewSheet(bot: bot, home: home, proof: proof)
    }
    .modifier(BotToolPresenter(opened: $openedTool) {
      toolReads += 1
      Task { await model.loadComputer(bot, sync: syncService) }
    })
  }

  @MainActor
  private func load(_ tab: BotProfileTab) async {
    switch tab {
    case .activity:
      async let texting: Void = readTexting()
      async let activity: Void = model.loadActivity(bot, sync: syncService)
      async let memory: Void = model.loadMemory(bot, sync: syncService)
      _ = await (texting, activity, memory)
    case .memory:
      await model.loadMemory(bot, sync: syncService)
    case .computer:
      await model.loadComputer(bot, sync: syncService)
    case .apps:
      break
    }
  }

  /// For the note alone: once closed it asks nothing.
  private func readTexting() async {
    if !UserDefaults.standard.bool(forKey: BotTextingNote.dismissedKey) { await model.texting.read() }
  }

  /// One sentence for a part the home has to answer while it can't.
  private var unreachableLine: String? {
    if home.offline { return "Its work is on \(home.label). It shows here once that computer is \(home.awake ? "connected" : "back")." }
    if home.resting { return "Its chats and routines show here while its computer is awake." }
    return nil
  }

  @ViewBuilder
  private var activity: some View {
    if let unreachableLine, home.offline {
      ADEEmptyStateView(symbol: "desktopcomputer", title: home.offlineLine, message: unreachableLine, tint: bot.look.tintColor)
    } else {
      BotTextingNote(bot: bot, texts: model.texting.texts)
      CtoSectionTitle(title: "Now")
      // While its computer rests, what the last read said is over.
      let needs = home.resting ? [] : model.needs
      let open = (home.resting ? [] : model.children)
        .filter { $0.endedAt == nil && $0.status != "ended" && ($0.status == "active" || $0.awaitingInput == true) }
      if working {
        HStack(spacing: 10) {
          BotAvatarView(look: bot.look, size: 36)
            .background { CtoAvatarHalo(color: bot.look.tintColor, diameter: 62) }
          Text(liveStep ?? "Working")
            .font(.subheadline)
            .foregroundStyle(ADEColor.textPrimary)
            .fixedSize(horizontal: false, vertical: true)
        }
        .adeKitCard(padding: 12)
        .padding(.bottom, 8)
      }
      if !open.isEmpty {
        ADESettingsRows {
          ForEach(open.prefix(6), id: \.sessionId) { child in
            HStack(spacing: 10) {
              WorkProviderBareLogo(provider: child.provider, fallbackSymbol: providerIcon(child.provider), tint: providerTint(child.provider), size: 15)
                .frame(width: 36, height: 36)
              Text(child.title?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmptyOrNil ?? "Untitled chat")
                .font(.subheadline)
                .foregroundStyle(ADEColor.textPrimary)
                .fixedSize(horizontal: false, vertical: true)
              Spacer(minLength: 8)
              ADEKitTag(text: child.awaitingInput == true ? "Needs you" : "Working", tone: child.awaitingInput == true ? .warn : .ok)
            }
            .padding(.horizontal, ADEKit.inset)
            .frame(minHeight: 44)
          }
        }
      } else if let readError = model.errors["children"], !working, !home.resting {
        BotReadFailedLine(what: "what's running", error: readError) { await model.loadActivity(bot, sync: syncService) }
      } else if !working {
        // Also while its computer is still being dialed: not known yet is not
        // "nothing".
        if home.kind != .none && !home.resting && !model.knows("children") {
          ADESettingsLoadingRow(title: "Loading activity…").adeKitCard(padding: nil)
        } else {
          ADEEmptyStateView(
            symbol: "cup.and.saucer", title: "Nothing running",
            message: "Tasks appear here as \(bot.name) works.", tint: bot.look.tintColor
          ) {
            if home.live || home.resting {
              Button("Back to chat") { dismiss() }
                .buttonStyle(ADEKitButtonStyle(prominent: true, brand: ADEColor.accentDeep))
            }
          }
        }
      }
      if needs.isEmpty, !home.resting, model.errors["children"] == nil, let readError = model.errors["needs"] {
        BotReadFailedLine(what: "what's waiting on you", error: readError) { await model.loadActivity(bot, sync: syncService) }
      }
      if !needs.isEmpty {
        CtoSectionTitle(title: "Waiting on you", count: needs.count)
        ADESettingsRows {
          ForEach(needs) { need in
            VStack(alignment: .leading, spacing: 2) {
              Text(need.line)
                .font(.subheadline)
                .foregroundStyle(ADEColor.textPrimary)
                .fixedSize(horizontal: false, vertical: true)
              Text(need.childTitle)
                .font(.footnote)
                .foregroundStyle(ADEColor.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, ADEKit.inset)
            .padding(.vertical, 9)
          }
        }
      }
      outputs
      if home.live {
        CtoSectionTitle(title: "Open work")
        let items = (model.memory?.openWork ?? []).filter { $0.doneAt == nil }
        if model.memory == nil, let readError = model.errors["memory"] {
          BotReadFailedLine(what: "open work", error: readError) { await model.loadMemory(bot, sync: syncService) }
        } else if model.memory == nil {
          ADESettingsLoadingRow(title: "Loading open work…").adeKitCard(padding: nil)
        } else if items.isEmpty {
          Label("Nothing open", systemImage: "checkmark.circle")
            .font(.subheadline)
            .foregroundStyle(ADEColor.textSecondary)
            .adeKitCard()
        } else {
          ADESettingsRows {
            ForEach(items.prefix(6)) { item in
              Text(item.title ?? item.text)
                .font(.subheadline)
                .foregroundStyle(ADEColor.textPrimary)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, ADEKit.inset)
                .padding(.vertical, 10)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
          }
        }
      } else if let unreachableLine {
        Text(unreachableLine)
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
          .padding(.top, 12)
      }
    }
  }

  /// Its open PRs and its proof, as the desktop's Activity shows them.
  @ViewBuilder
  private var outputs: some View {
    if model.outputs == nil, let readError = model.errors["outputs"] {
      BotReadFailedLine(what: "its PRs and proof", error: readError) { await model.loadActivity(bot, sync: syncService) }
    }
    let openPrs = model.outputs?.openPrs ?? []
    if !openPrs.isEmpty {
      CtoSectionTitle(title: "PRs", count: openPrs.count)
      ADESettingsRows {
        ForEach(openPrs) { pr in
          Button {
            if let link = pr.githubUrl, let url = URL(string: link), !workOpenGitHubLink(url) { openURL(url) }
          } label: {
            outputRow(
              symbol: "arrow.triangle.pull",
              title: pr.title?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmptyOrNil ?? "PR #\(pr.githubPrNumber ?? 0)",
              detail: "\(pr.state == "draft" ? "Draft" : "Open") · #\(pr.githubPrNumber ?? 0)",
              when: pr.updatedAt)
          }
          .buttonStyle(ADEKitRowButtonStyle(dimsWhenDisabled: false))
          .disabled(pr.githubUrl == nil)
          .accessibilityHint("Opens the pull request")
        }
      }
    }
    let proof = model.outputs?.proof ?? []
    if !proof.isEmpty {
      CtoSectionTitle(title: "Proof", count: proof.count)
      ADESettingsRows {
        ForEach(proof.prefix(6)) { item in
          Button { previewProof = item } label: {
            outputRow(symbol: item.symbol, title: item.title?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmptyOrNil ?? item.kindWord, detail: item.kindWord, when: item.createdAt)
          }
          .buttonStyle(ADEKitRowButtonStyle())
        }
      }
      if proof.count > 6 {
        Text("+\(proof.count - 6) more")
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
          .padding(.top, 6)
      }
    }
  }

  private func outputRow(symbol: String, title: String, detail: String, when: String?) -> some View {
    HStack(spacing: 10) {
      ADESettingsIconTile(symbol: symbol, size: 36)
      VStack(alignment: .leading, spacing: 1) {
        Text(title)
          .font(.subheadline)
          .foregroundStyle(ADEColor.textPrimary)
          .fixedSize(horizontal: false, vertical: true)
        Text(detail)
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      Spacer(minLength: 8)
      if let when {
        Text(relativeTimestampCompact(when))
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
      }
    }
    .padding(.horizontal, ADEKit.inset)
    .frame(minHeight: 48)
    .contentShape(Rectangle())
  }

  @ViewBuilder
  private var memory: some View {
    if let unreachableLine, !home.live {
      ADEEmptyStateView(
        symbol: "bookmark", title: home.offline ? home.offlineLine : "Memory is resting",
        message: unreachableLine, tint: bot.look.tintColor
      )
    } else {
      let lines = (model.memory?.memory ?? "")
        .split(separator: "\n")
        .map { $0.trimmingCharacters(in: .whitespaces) }
        .filter { !$0.isEmpty && !$0.hasPrefix("#") }
        .map { $0.hasPrefix("- ") ? String($0.dropFirst(2)) : $0 }
      if model.memory == nil, let readError = model.errors["memory"] {
        BotReadFailedLine(what: "notes", error: readError) { await model.loadMemory(bot, sync: syncService) }
      } else if model.memory == nil {
        ADELoadingStateView(title: "Loading memory…")
      } else if lines.isEmpty {
        ADEEmptyStateView(
          symbol: "bookmark", title: "No notes yet",
          message: "Tell \(bot.name) something worth keeping, or add a note in settings.",
          tint: bot.look.tintColor
        ) {
          Button("Edit", action: onOpenSettings)
            .buttonStyle(ADEKitButtonStyle(prominent: true, brand: ADEColor.accentDeep))
        }
      } else {
        CtoSectionTitle(title: "Notes") {
          Button("Edit", action: onOpenSettings)
            .buttonStyle(ADEKitButtonStyle())
        }
        ADESettingsRows {
          ForEach(Array(lines.prefix(30).enumerated()), id: \.offset) { _, line in
            Text(line)
              .font(.subheadline)
              .foregroundStyle(ADEColor.textPrimary)
              .padding(.horizontal, ADEKit.inset)
              .padding(.vertical, 9)
              .frame(maxWidth: .infinity, alignment: .leading)
          }
        }
      }
      if model.memory != nil, let error = model.errors["memory"] {
        BotReadFailedLine(what: "notes", error: error) { await model.loadMemory(bot, sync: syncService) }
          .padding(.top, 10)
      }
    }
  }

  @ViewBuilder
  private var computer: some View {
    if home.offline {
      ADEEmptyStateView(
        symbol: "display", title: "\(home.offlineSentence).",
        message: "Its windows will appear here when it reconnects.", tint: bot.look.tintColor
      )
    } else if home.resting || model.computer?.resting == true {
      BotToolRows(bot: bot, home: home, snapshot: nil, laneId: nil, reads: 0, onOpen: { _ in })
      savedComputer
    } else if !home.live {
      emptyComputer
    } else if model.computer == nil, let error = model.errors["computer"] {
      BotReadFailedLine(what: "what it has open", error: error) { await model.loadComputer(bot, sync: syncService) }
    } else if let snapshot = model.computer {
      let uses = snapshot.listedUses
      let laneId = snapshot.owner.flatMap { syncService.botToolLaneId(bot, seat: $0) }
      if laneId != nil || (model.isFixture && snapshot.owner != nil) {
        BotToolRows(bot: bot, home: home, snapshot: snapshot, laneId: laneId, reads: toolReads) {
          openedTool = OpenedBotTool($0, laneId: laneId, home: home, snapshot: snapshot)
        }
        if !snapshot.otherUses.isEmpty {
          CtoSectionTitle(title: "Also open")
          toolRows(snapshot.otherUses, saved: false)
        }
      } else if snapshot.screen == nil && uses.isEmpty {
        emptyComputer
      } else {
        if let screen = snapshot.screen {
          BotScreenWatchSection(
            bot: bot,
            homeLabel: home.label,
            screen: screen,
            machineKey: syncService.botScreenMachineKey(bot),
            isLinkUp: isScreenLinkUp,
            fixture: model.isFixture
          )
          // A rebuilt screen (another owner, a new size) is a new viewer.
          .id("\(screen.ownerId)|\(screen.width)x\(screen.height)")
        }
        if !uses.isEmpty {
          CtoSectionTitle(title: "Open now")
          toolRows(uses, saved: false)
        }
      }
    } else {
      ADELoadingStateView(title: "Loading computer…")
    }
  }

  /// The socket to its computer is up this instant (its page says "live" also
  /// while that link is dialed again after a return to the app).
  private var isScreenLinkUp: Bool {
    guard let key = home.fleetKey else { return false }
    return key == syncService.focusedMachineKey
      ? syncService.canSendLiveRequests()
      : syncService.machineFleet?.hasLink(key) == true
  }

  private var emptyComputer: some View {
    ADEEmptyStateView(
      symbol: "display", title: "Nothing open",
      message: "Windows and tools appear here when \(bot.name) uses its computer.",
      tint: bot.look.tintColor
    )
  }

  /// A resting DAEX Cloud scout: what its computer had open at its last save,
  /// from the account copy. A record, never live, and it never wakes it.
  @ViewBuilder
  private var savedComputer: some View {
    if let uses = model.savedToolUse, !uses.isEmpty {
      CtoSectionTitle(title: "Last had open")
      toolRows(uses, saved: true)
    } else if let readError = model.errors["saved"] {
      BotReadFailedLine(what: "what it last had open", error: readError) { await model.loadComputer(bot, sync: syncService) }
    } else if model.savedToolUse == nil {
      ADELoadingStateView(title: "Loading saved activity…")
    }
  }

  private func toolRows(_ uses: [SessionToolUse], saved: Bool) -> some View {
    ADESettingsRows {
      ForEach(uses, id: \.self) { use in
        HStack(spacing: 10) {
          Group {
            switch sessionToolUseGlyph(use) {
            case .symbol(let name): Image(systemName: name)
            case .asset(let name): Image(name).renderingMode(.template).resizable().scaledToFit().frame(width: 15, height: 15)
            case .simulator, .cloudPhone: Image(systemName: "iphone")
            }
          }
          .font(.system(size: 14))
          .foregroundStyle(ADEColor.textSecondary)
          .frame(width: 36, height: 36)
          VStack(alignment: .leading, spacing: 1) {
            Text(sessionToolUseLabel(use))
              .font(.subheadline)
              .foregroundStyle(ADEColor.textPrimary)
              .fixedSize(horizontal: false, vertical: true)
            Text(!saved && use.held ? "Held now" : "Used \(relativeTimestamp(use.lastUsedAt))")
              .font(.footnote)
              .foregroundStyle(ADEColor.textSecondary)
          }
          Spacer(minLength: 0)
        }
        .padding(.horizontal, ADEKit.inset)
        .frame(minHeight: 48)
      }
    }
  }
}

/// Marks the last picture while the stream is away.
private struct BotScreenHeldPictureTag: View {
  @ObservedObject var session: MacDesktopLiveSession

  var body: some View {
    if session.hasFrame, session.phase == .connecting || session.phase == .waitingForKeyframe {
      LiveHeldPictureTag()
    }
  }
}

/// A scout's tool with a live view on the phone.
enum BotTool: String {
  case browser, screen
}

/// A tool on show, with where it is. It holds these itself: the page's own
/// reads are empty while the link comes back, and a trip to a password app
/// must not close the page the person signs in on.
struct OpenedBotTool: Identifiable {
  let tool: BotTool
  /// `SyncService.botToolLaneId`.
  let laneId: String
  let chatSessionId: String?
  let onScreen: Bool
  var id: String { tool.rawValue }

  init?(_ tool: BotTool, laneId: String?, home: BotHomeView, snapshot: BotComputerSnapshot?) {
    guard let laneId else { return nil }
    self.tool = tool
    self.laneId = laneId
    chatSessionId = snapshot?.sessionId
    onScreen = tool == .screen || botBrowsesOnItsScreen(home: home, snapshot: snapshot)
  }
}

/// A scout without a project on a cloud computer browses in a window on its own screen.
func botBrowsesOnItsScreen(home: BotHomeView, snapshot: BotComputerSnapshot?) -> Bool {
  home.kind == .cloud && snapshot?.owner?.isOwn != false
}

/// Shows a scout's tool live, full size: a tab of its browser, or its screen.
/// It goes on a view that stays while the scout's home reconnects.
struct BotToolPresenter: ViewModifier {
  @Binding var opened: OpenedBotTool?
  var onClosed: () -> Void = {}

  func body(content: Content) -> some View {
    content
      .fullScreenCover(item: $opened, onDismiss: onClosed) { tool in
        if tool.onScreen {
          MacDesktopViewer(laneId: tool.laneId, initialState: nil, chatSessionId: tool.chatSessionId)
        } else {
          WorkToolsSheet(
            laneId: tool.laneId,
            tool: .browser,
            stage: WorkToolsBrowserStageHost(chatSessionId: tool.chatSessionId)
          )
        }
      }
  }
}

/// Browser and Private screen: always there, open or not, as in a Work chat.
/// Each opens the lane tools' own live view on the scout's home, with Start and
/// Take over; opening one starts nothing.
private struct BotToolRows: View {
  let bot: BotSummary
  let home: BotHomeView
  /// Nil while its cloud computer rests: the rows stay, dimmed, with the reason.
  let snapshot: BotComputerSnapshot?
  /// `SyncService.botToolLaneId`.
  let laneId: String?
  /// Goes up when a tool's view closes: who holds it may have changed there.
  let reads: Int
  let onOpen: (BotTool) -> Void

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @ObservedObject private var holds = WorkChatToolHoldsStore.shared
  /// The scout handed a page of its browser over for a sign-in. The browser
  /// itself says so: such a hold is in no list of the brain.
  @State private var signInWaits = false

  private var browsesOnItsScreen: Bool { botBrowsesOnItsScreen(home: home, snapshot: snapshot) }

  private func holdWord(_ kind: String) -> String? {
    guard let sessionId = snapshot?.sessionId, let hold = holds.hold(sessionId: sessionId, kind: kind) else { return nil }
    return hold.isHeld ? "You have it" : "Needs you"
  }

  private var browserState: String {
    holdWord("browser") ?? (signInWaits ? "Needs you" : snapshot?.browserUse != nil ? "In use now" : "Ready")
  }

  private var screenState: String {
    if let word = holdWord("screen") { return word }
    guard let screen = snapshot?.screen else { return "Off" }
    let count = screen.windows.count
    return count == 0 ? "On" : count == 1 ? "1 window" : "\(count) windows"
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      ADESettingsRows {
        row(
          .browser, symbol: "globe", title: "Browser",
          detail: browsesOnItsScreen ? "Has its own sign-ins" : home.kind == .cloud ? "Pages it opens" : "Sign-ins on \(home.label)",
          state: browserState
        )
        row(
          .screen, symbol: "display", title: snapshot?.screen?.seat == "windows-shared" ? "PC screen" : "Private screen",
          detail: snapshot?.screen?.seat == "windows-shared" ? "The PC's main desktop" : "Apart from yours",
          state: screenState
        )
      }
      if snapshot == nil {
        Text("These open while its \(Brand.cloudName) computer works. Send \(bot.name) a message to start it.")
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .task(id: "\(snapshot?.sessionId ?? "")|\(laneId ?? "")|\(reads)") {
      await readHolds()
    }
  }

  private func readHolds() async {
    guard let laneId, let sessionId = snapshot?.sessionId else { return }
    await holds.refresh(sessionId: sessionId, laneId: laneId, using: syncService)
    guard !browsesOnItsScreen, let state = try? await syncService.fetchWorkToolsLaneState(laneId: laneId) else { return }
    signInWaits = state.browser?.tabs.contains { $0.handoffReason != nil } == true
  }

  private func row(_ tool: BotTool, symbol: String, title: String, detail: String, state: String) -> some View {
    Button {
      ADEHaptics.light()
      onOpen(tool)
    } label: {
      HStack(spacing: 10) {
        ADESettingsIconTile(symbol: symbol, size: 36)
        VStack(alignment: .leading, spacing: 1) {
          Text(title)
            .font(.subheadline)
            .foregroundStyle(ADEColor.textPrimary)
            .fixedSize(horizontal: false, vertical: true)
          Text(detail)
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        Spacer(minLength: 8)
        if snapshot != nil {
          Text(state)
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
          ADESettingsChevron()
        }
      }
      .padding(.horizontal, ADEKit.inset)
      .padding(.vertical, 8)
      .frame(minHeight: 52)
      .contentShape(Rectangle())
    }
    .buttonStyle(ADEKitRowButtonStyle())
    .disabled(laneId == nil)
    .accessibilityHint("Opens \(bot.name)'s \(title.lowercased()) live")
  }
}

/// The scout's screen on a home that predates `bots.toolCall`: its windows, and Watch for the live view.
/// Watching never starts a screen (the home refuses one with none open); the
/// viewer unsubscribes when this leaves the screen, the app goes to the
/// background or the link drops. Still watching, it keeps the last picture,
/// marked as not live, and subscribes again once it can.
private struct BotScreenWatchSection: View {
  let bot: BotSummary
  let homeLabel: String
  let screen: BotComputerScreen
  /// The home's live link; nil while it can't be reached.
  let machineKey: String?
  /// Its socket is up: a stream ends with it and starts again on the next one.
  let isLinkUp: Bool
  /// The preview screens: Watch shows, nothing is called.
  var fixture = false

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @Environment(\.scenePhase) private var scenePhase
  @State private var watching = false
  @State private var session: MacDesktopLiveSession?
  @State private var subscriptionId = "bot-screen-\(UUID().uuidString.lowercased())"
  @State private var confirmClose = false
  @State private var closeError: String?

  private var canWatch: Bool {
    fixture || (machineKey.map { syncService.supportsBotScreen(machineKey: $0) } ?? false)
  }

  private var stateLine: String {
    var parts = ["\(screen.width) × \(screen.height)"]
    if screen.streaming { parts.append("Live") }
    if screen.recording { parts.append("Recording") }
    return parts.joined(separator: ", ")
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      CtoSectionTitle(title: screen.product) {
        if canWatch {
          Button(watching ? "Stop watching" : "Watch") { toggle() }
            .buttonStyle(ADEKitButtonStyle())
            .accessibilityHint(watching ? "Stops the live view." : "Shows \(bot.name)'s screen live.")
        }
      }
      Text(stateLine)
        .font(.footnote)
        .foregroundStyle(ADEColor.textSecondary)
        .padding(.bottom, 8)
      if watching {
        Group {
          if let session {
            MacDesktopLivePicture(session: session)
              .overlay(alignment: .topTrailing) { BotScreenHeldPictureTag(session: session).padding(8) }
          } else {
            // No picture yet to keep while the app is away.
            RoundedRectangle(cornerRadius: 12, style: .continuous)
              .fill(Color.black.opacity(0.12))
              .aspectRatio(screen.height > 0 ? CGFloat(screen.width) / CGFloat(screen.height) : 16 / 9, contentMode: .fit)
          }
        }
        .accessibilityLabel("\(bot.name)'s screen")
        .padding(.bottom, 10)
      }
      if screen.windows.isEmpty {
        ADEEmptyStateView(
          symbol: "macwindow", title: "No windows open",
          message: "Open windows will appear here.", tint: bot.look.tintColor
        )
      } else {
        ADESettingsRows {
          ForEach(screen.windows) { window in
            HStack(spacing: 10) {
              Image(systemName: "macwindow")
                .font(.system(size: 14))
                .foregroundStyle(ADEColor.textSecondary)
                .frame(width: 36, height: 36)
              VStack(alignment: .leading, spacing: 1) {
                Text(window.shownTitle)
                  .font(.subheadline)
                  .foregroundStyle(ADEColor.textPrimary)
                  .fixedSize(horizontal: false, vertical: true)
                Text(window.minimized ? "\(window.appName), minimized" : window.appName)
                  .font(.footnote)
                  .foregroundStyle(ADEColor.textSecondary)
                  .fixedSize(horizontal: false, vertical: true)
              }
              Spacer(minLength: 0)
            }
            .padding(.horizontal, ADEKit.inset)
            .frame(minHeight: 48)
          }
        }
      }
      if !canWatch {
        Text(machineKey == nil
          ? "Its live view opens while \(homeLabel) is connected."
          : "Watching its screen from the phone needs a newer \(Brand.name) on \(homeLabel).")
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
          .padding(.top, 8)
      } else if watching, !fixture {
        Button("Close its screen", role: .destructive) { confirmClose = true }
          .font(.footnote.weight(.medium))
          .padding(.top, 10)
      }
      if let closeError {
        ADENoticeCard(
          title: "Couldn't close the screen", message: closeError,
          icon: "exclamationmark.triangle", tint: ADEColor.danger,
          actionTitle: "Try again", action: { confirmClose = true },
          onDismiss: { self.closeError = nil }
        )
        .padding(.top, 10)
      }
    }
    .alert("Close \(bot.name)'s screen?", isPresented: $confirmClose) {
      Button("Close screen", role: .destructive) { Task { await closeScreen() } }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text("Its windows close on \(homeLabel).")
    }
    .onDisappear {
      watching = false
      stopSession()
    }
    .onChange(of: scenePhase) { _, phase in
      if phase == .active {
        if watching { startSession() }
      } else if phase == .background {
        pauseSession()
      }
    }
    .onChange(of: isLinkUp) { _, up in
      if !up { pauseSession() } else if watching { startSession() }
    }
    .onChange(of: machineKey) { _, _ in
      // Another computer has the screen now: watch it there.
      stopSession()
      if watching { startSession() }
    }
    .dropsHeldPicture(using: syncService) {
      if session?.isPaused == true { stopSession() }
    }
  }

  private func toggle() {
    ADEHaptics.light()
    if watching {
      watching = false
      stopSession()
    } else {
      watching = true
      startSession()
    }
  }

  private func startSession() {
    guard !fixture, scenePhase == .active, let machineKey else { return }
    if let session {
      if session.isPaused { Task { await session.start(using: syncService) } }
      return
    }
    let mounted = mountBotScreenLiveSession(
      screen: .init(botId: bot.id, machineKey: machineKey, width: screen.width, height: screen.height),
      ownerId: screen.ownerId,
      subscriptionId: subscriptionId,
      hostName: homeLabel,
      using: syncService
    )
    session = mounted
    Task { await mounted.start(using: syncService) }
  }

  private func pauseSession() {
    guard let session, session.hasFrame else { return stopSession() }
    session.pause(using: syncService)
  }

  private func stopSession() {
    guard let session else { return }
    session.stop(using: syncService)
    self.session = nil
  }

  @MainActor
  private func closeScreen() async {
    guard let machineKey else { return }
    closeError = nil
    do {
      try await syncService.botScreenStop(botId: bot.id, machineKey: machineKey)
      watching = false
      stopSession()
    } catch {
      closeError = error.localizedDescription
    }
  }
}

private extension String {
  var nonEmptyOrNil: String? { isEmpty ? nil : self }
}

// MARK: - Proof preview

/// One proof item opened in place: a screenshot read from the home that filed
/// it (`chat.getImageDataUrl`, only while that home is live), else what it is.
struct BotProofPreviewSheet: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  let bot: BotSummary
  let home: BotHomeView
  let proof: BotOutputProof
  @State private var image: UIImage?
  @State private var failed = false
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 12) {
          if let image {
            Image(uiImage: image)
              .resizable()
              .scaledToFit()
              .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
              .accessibilityLabel(proof.title ?? "Screenshot")
          } else if proof.isPicture && home.live && !failed {
            ADELoadingStateView(title: "Loading screenshot…")
          } else if failed {
            ADEEmptyStateView(
              symbol: "photo", title: "Couldn't load the screenshot",
              message: "The screenshot is stored on \(home.label).", tint: ADEColor.warning
            ) {
              Button("Try again") {
                failed = false
                Task { await loadPicture() }
              }
              .buttonStyle(ADEKitButtonStyle(prominent: true, brand: ADEColor.accentDeep))
            }
          } else {
            Text("\(proof.kindWord) filed on \(home.label).")
              .font(.subheadline)
              .foregroundStyle(ADEColor.textSecondary)
          }
          if let description = proof.description?.nonEmptyOrNil {
            Text(description)
              .font(.footnote)
              .foregroundStyle(ADEColor.textSecondary)
          }
        }
        .frame(maxWidth: ADESettingsPageLayout.readingWidth, alignment: .leading)
        .frame(maxWidth: .infinity)
        .padding(20)
        .padding(.bottom, 24)
      }
      .adeAtmosphericBackground(.sheet, accent: bot.look.tintColor)
      .navigationTitle(proof.title?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmptyOrNil ?? proof.kindWord)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
      }
    }
    .presentationDetents([.medium, .large])
    .task(id: proof.id) { await loadPicture() }
  }

  @MainActor
  private func loadPicture() async {
    guard proof.isPicture, home.live, let path = proof.uri else { return }
    do {
      let answer = try await syncPublishes.service.botsCall(bot, method: "chat.getImageDataUrl", args: ["path": path])
      guard let dataUrl = (answer as? [String: Any])?["dataUrl"] as? String,
            let data = WorkToolsSheet.decodeDataUrl(dataUrl),
            let decoded = UIImage(data: data) else {
        failed = true
        return
      }
      image = decoded
    } catch {
      failed = true
    }
  }
}
