import SwiftUI

/// What the Scouts page shows open: a scout or a plain chat.
enum ScoutsSelection: Hashable {
  case scout(String)
  case chat(PersonalChatRowEntry)
}

/// The Scouts page: every scout, then the chats that belong to no project
/// (desktop's Scouts rail).
///
/// This part reads the app's stores, which publish many times a second, and
/// hands the list only what it draws (`PersonalChatsInputs`): the list renders
/// again only when one of those values changed.
struct PersonalChatsScreen: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @EnvironmentObject private var machineFleet: MachineFleet
  /// False while the Scouts tab is hidden inside TabView so background polling pauses.
  var isActive = true
  /// The left column of a wide display's Scouts window (`ScoutsRoot`): a row
  /// shows its scout or chat in the detail column instead of pushing it.
  var isColumn = false
  /// What is open, and the list's search. The page around the list shows it:
  /// pushed over the list, or beside it.
  @ObservedObject var place: ScoutsPlace
  /// Back to the Hub from the Duo's Chats window; nil when the list is
  /// pushed (the ‹ then pops it).
  var onClose: (() -> Void)? = nil
  /// The scouts are read from the account on appear, after this phone's
  /// writes, when the app comes to the front and when a connected machine
  /// says they changed (`bots_event`); never on a timer.
  @ObservedObject private var bots = BotsStore.shared
  @ObservedObject private var chats = PersonalChatsModel.shared
  @Environment(\.scenePhase) private var scenePhase
  /// What the list drew last: a hidden page keeps it and reads nothing.
  @State private var drawn = DrawnInputs()
  @State private var steady = SteadyViewHolder<PersonalChatsList>()
  #if DEBUG
  /// The preview screens' plain chats; nil reads the machines.
  var fixtureChats: [AgentChatSessionSummary]? = nil
  /// The preview screens' machines: one computer of the person's own,
  /// focused, that can't be reached; false reads the real machines.
  var fixtureOwnComputerOff = false
  #endif

  private final class DrawnInputs {
    var value: PersonalChatsInputs?
  }

  var body: some View {
    steady(list(currentInputs))
      .activeTabTask(id: true) { _ in await bots.reload() }
      .onChange(of: scenePhase) { _, phase in
        guard phase == .active else { return }
        Task { await bots.reload() }
      }
      .task(id: pollKey) {
        guard isActive, scenePhase == .active else { return }
        await chats.refresh(sync: syncService, fleet: machineFleet)
        while !Task.isCancelled, !syncService.connectionState.isHostUnreachable || !machineFleet.liveMachineKeys.isEmpty {
          try? await Task.sleep(nanoseconds: 5_000_000_000)
          guard !Task.isCancelled else { return }
          await chats.refresh(sync: syncService, fleet: machineFleet)
        }
      }
  }

  /// The reads start again when any computer comes up or goes: with none up
  /// there is nothing to read, and they end.
  private var pollKey: String {
    let live = machineFleet.liveMachineKeys.joined(separator: ",")
    return "\(isActive)|\(scenePhase == .active)|\(syncService.connectionState)|\(live)"
  }

  private func list(_ inputs: PersonalChatsInputs) -> PersonalChatsList {
    PersonalChatsList(
      inputs: inputs,
      sync: syncService,
      fleet: machineFleet,
      place: place,
      listState: place.list,
      onClose: onClose
    )
  }

  // MARK: What the list draws

  private var currentInputs: PersonalChatsInputs {
    // Hidden (another tab, the Hub over it): the page stays as it was left.
    if !isActive, var last = drawn.value {
      last.isColumn = isColumn
      return last
    }
    let next = inputs()
    drawn.value = next
    return next
  }

  private func inputs() -> PersonalChatsInputs {
    let rows = chatRows
    let sync = syncService
    var actions: [String: Set<PersonalChatLifecycleAction>] = [:]
    for row in rows where actions[row.entry.machineKey ?? ""] == nil {
      let key = row.entry.machineKey
      actions[key ?? ""] = Set([.archive, .unarchive, .delete].filter { canPerform($0, on: key) })
    }
    let unreachable = focusedHostUnreachable
    let homes = Dictionary(bots.bots.map { ($0.id, homeView($0)) }, uniquingKeysWith: { first, _ in first })
    return PersonalChatsInputs(
      isColumn: isColumn,
      rows: rows,
      // Only a column shows which row is open; a phone's list is under it.
      selected: isColumn ? place.selection : nil,
      homes: homes,
      lines: Dictionary(
        bots.bots.map { ($0.id, botRowLine($0, home: homes[$0.id] ?? BotHomeView.none)) },
        uniquingKeysWith: { first, _ in first }
      ),
      legacyCtoName: legacyCtoProjectName.map { "\($0) CTO" },
      legacyCtoAwaiting: sync.ctoAttention.isAwaitingInput,
      canCreateChat: sync.presentsRemoteAction("personalChats.create")
        || machineFleet.liveMachineKeys.contains { machineFleet.connection(for: $0)?.supportsAction("personalChats.create") == true },
      actions: actions,
      // Never for DAEX Cloud alone: only one of the person's own computers
      // can be offline.
      showsSavedChats: hasOwnComputer && ownComputerFocused && unreachable,
      failedMachines: hasOwnComputer || rows.isEmpty ? chats.failedNames.values.sorted() : [],
      // Nothing to read from is an answer too; a link that is dialing is not.
      isReading: !chats.hasAnswered && !sync.personalChatsWereRead && (sync.presentedLink.showsLive || !unreachable || !machineFleet.liveMachineKeys.isEmpty),
      readError: chats.readError
    )
  }

  private var chatRows: [PersonalChatsModel.Row] {
    #if DEBUG
    if let fixtureChats { return PersonalChatsModel.fixtureRows(fixtureChats, pins: bots.pins) }
    #endif
    let focusedKey = syncService.focusedMachineKey
    let listedKeys = machineFleet.listedMachines.map(\.machineKey)
    let source = PersonalChatsModel.Source(
      accountGeneration: syncService.accountDataGeneration,
      focusedKey: focusedKey,
      focusedListsWork: syncService.focusedMachineListsWork,
      focusedChats: syncService.personalChatSessions,
      listedKeys: listedKeys,
      accountKeys: ([focusedKey] + listedKeys).map { AccountService.shared.accountMachineKey(forFleetKey: $0) },
      pins: bots.pins
    )
    return chats.rows(for: source, sync: syncService)
  }

  private func homeView(_ bot: BotSummary) -> BotHomeView {
    #if DEBUG
    if let fixture = bots.fixtureHomeViews[bot.id] { return fixture }
    #endif
    return syncService.presentedBotHomeView(bot)
  }

  /// The open project's name when its machine is from before scouts: its CTO
  /// has no scout page there. A newer machine makes the record itself.
  private var legacyCtoProjectName: String? {
    let sync = syncService
    guard !sync.supportsRemoteAction("bots.call"), sync.supportsRemoteAction("cto.getState"),
          bots.loaded || bots.lastError != nil, let project = sync.activeProject else { return nil }
    if let id = sync.activeProjectCtoBotId, bots.bot(id) != nil { return nil }
    if bots.registry.isDeleted(sync.activeProjectCtoBotId ?? "") { return nil }
    return project.displayName
  }

  private func canPerform(_ action: PersonalChatLifecycleAction, on machineKey: String?) -> Bool {
    if let machineKey, machineKey != syncService.focusedMachineKey {
      guard let connection = machineFleet.connection(for: machineKey) else { return false }
      return connection.presentedLink.showsLive && connection.supportsAction("personalChats.\(action.rawValue)")
    }
    return syncService.presentsRemoteAction("personalChats.\(action.rawValue)")
  }

  private var focusedHostUnreachable: Bool {
    #if DEBUG
    if fixtureOwnComputerOff { return true }
    #endif
    return syncService.presentedConnectionState.isHostUnreachable
  }

  private var ownComputerFocused: Bool {
    #if DEBUG
    if fixtureOwnComputerOff { return true }
    #endif
    guard let key = syncService.focusedMachineKey else { return false }
    return !syncService.cloudMachineFleetKeys.contains(key)
  }

  private var hasOwnComputer: Bool {
    ownComputerFocused || machineFleet.machines.contains { !$0.isCloud }
  }
}

/// Everything the Scouts list draws from outside itself (the scouts are the
/// `BotsStore`'s, which it observes).
struct PersonalChatsInputs: Equatable {
  var isColumn: Bool
  var rows: [PersonalChatsModel.Row]
  var selected: ScoutsSelection?
  /// Where each scout lives and whether it can be reached, by scout id.
  var homes: [String: BotHomeView]
  /// What each scout's row says under its name, by scout id.
  var lines: [String: String]
  /// The CTO of an open project whose machine is from before scouts.
  var legacyCtoName: String?
  var legacyCtoAwaiting: Bool
  var canCreateChat: Bool
  /// What each computer's app can do to a chat, by machine key ("" the focused one).
  var actions: [String: Set<PersonalChatLifecycleAction>]
  /// The focused computer is the person's own and can't be reached.
  var showsSavedChats: Bool
  var failedMachines: [String]
  /// No read or saved copy has said yet what chats there are.
  var isReading: Bool
  var readError: String?

  var failedMachinesMessage: String? {
    failedMachines.isEmpty ? nil : "Couldn’t load chats from \(failedMachines.joined(separator: ", "))."
  }
}

struct PersonalChatsList: View, Equatable {
  let inputs: PersonalChatsInputs
  /// Not observed, as `place`: read in actions.
  let sync: SyncService
  let fleet: MachineFleet
  let place: ScoutsPlace
  @ObservedObject var listState: ScoutsListState
  let onClose: (() -> Void)?

  @ObservedObject private var bots = BotsStore.shared
  @StateObject private var scoutRows = ScoutsRestingRows<BotsListSection.ListEntry>()
  @StateObject private var chatRows = ScoutsRestingRows<PersonalChatsModel.Row>()
  @Environment(\.duoLayout) private var duo
  @State private var dismiss = SteadyDismiss()
  @FocusState private var scoutSearchFocused: Bool
  @State private var actionError: String?
  @State private var deleteBorrowedConfirmRow: PersonalChatsModel.Row?

  static func == (lhs: PersonalChatsList, rhs: PersonalChatsList) -> Bool {
    lhs.inputs == rhs.inputs && lhs.sync === rhs.sync && lhs.fleet === rhs.fleet
      && lhs.place === rhs.place && lhs.listState === rhs.listState
      && (lhs.onClose == nil) == (rhs.onClose == nil)
  }

  private var needle: String {
    listState.searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  }

  private var visibleChats: [PersonalChatsModel.Row] {
    let needle = self.needle
    let showsArchived = listState.showsArchived
    let matches = inputs.rows.filter { row in
      let session = row.entry.summary
      guard showsArchived || session.archivedAt == nil else { return false }
      guard !needle.isEmpty else { return true }
      return (session.title ?? "").lowercased().contains(needle)
        || (session.lastOutputPreview ?? "").lowercased().contains(needle)
        || session.provider.lowercased().contains(needle)
        || session.model.lowercased().contains(needle)
    }
    // A chat deleted here, or made a scout, leaves at once.
    let gone = String(PersonalChatsModel.shared.goneSessionIds.count)
    return chatRows.rows(matches, for: [needle, showsArchived ? "archived" : "", gone] + bots.pins)
  }

  var body: some View {
    sections
    .fills(dismiss)
    .adeAtmosphericBackground(.subtle)
    // A refresh must not drop a row (or swap in the empty state) while
    // that row's menu is open; the list catches up when the menu closes.
    .adeMenuHold()
    // Every list column's header (Work, Lanes): ‹ ADE and the title, then
    // search with its filter inside, and New chat.
    .navigationTitle("")
    .adeAnalyticsScreen(.personalChats)
    .navigationBarTitleDisplayMode(.inline)
    .navigationBarBackButtonHidden(true)
    .adeInteractiveSwipeBack(isEnabled: !inputs.isColumn)
    // A phone draws its own one-row header (title, search, filter, new), so
    // the bar's own row is hidden there.
    .toolbar(inputs.isColumn ? .automatic : .hidden, for: .navigationBar)
    .toolbar {
      if inputs.isColumn {
        ToolbarItem(placement: .topBarLeading) {
          HStack(spacing: 6) {
            WorkHeaderProjectButton(iconDataUrl: nil) {
              if let onClose { onClose() } else { dismiss() }
            }
            .accessibilityLabel("Back to all projects")
            Text(Brand.botsTabLabel)
              .font(.system(size: 22, weight: .heavy, design: .rounded))
              .foregroundStyle(ADEColor.textPrimary)
              .lineLimit(1)
              .fixedSize()
              .accessibilityAddTraits(.isHeader)
          }
          .padding(.horizontal, 4)
        }
        .sharedBackgroundVisibility(.hidden)
      }
    }
    .safeAreaInset(edge: .top, spacing: 0) {
      if inputs.isColumn {
        HStack(spacing: 8) {
          LaneHeaderSearchField(searchText: $listState.searchText, prompt: "Search", filterLabel: "Chat filters") {
            Toggle("Show archived", isOn: $listState.showsArchived)
          } filterActive: {
            listState.showsArchived
          }
          newMenu
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 6)
        .background(ADEColor.pageBackground.opacity(0.94))
      } else {
        scoutsHeader
      }
    }
    .overlay(alignment: .bottom) {
      if let message = actionError ?? inputs.readError {
        ADENoticeCard(
          title: "Chats unavailable",
          message: message,
          icon: "exclamationmark.triangle.fill",
          tint: ADEColor.warning,
          actionTitle: "Retry",
          action: {
            actionError = nil
            Task { await PersonalChatsModel.shared.refresh(sync: sync, fleet: fleet) }
          }
        )
          .padding(16)
          .transition(.move(edge: .bottom).combined(with: .opacity))
      }
    }
    .alert(
      "Delete this chat?",
      isPresented: Binding(
        get: { deleteBorrowedConfirmRow != nil },
        set: { if !$0 { deleteBorrowedConfirmRow = nil } }
      ),
      presenting: deleteBorrowedConfirmRow
    ) { row in
      Button("Cancel", role: .cancel) { deleteBorrowedConfirmRow = nil }
      Button("Delete", role: .destructive) {
        deleteBorrowedConfirmRow = nil
        Task { await perform(.delete, on: row) }
      }
    } message: { row in
      let borrowed = borrowedComputers(row.entry)
      Text(cloudBorrowedDeleteSentence(borrowed, subject: .chat) ?? "")
    }
  }


  /// The plain chats' connection line, in their section's header (a row of its
  /// own pushed every chat down when it came and up when it went).
  private var chatsNote: ScoutsHeaderNote? {
    if inputs.showsSavedChats {
      return ScoutsHeaderNote(text: "Offline · showing saved chats", symbol: "wifi.slash")
    }
    if let message = inputs.failedMachinesMessage, !inputs.rows.isEmpty {
      return ScoutsHeaderNote(text: message, symbol: "exclamationmark.triangle")
    }
    return nil
  }

  // MARK: Scouts header

  /// One row: ‹ DAEX and the title, then search (its filter inside) and
  /// New. When the row can't hold the field, search is an icon that opens
  /// the field over the title.
  private var scoutsHeader: some View {
    HStack(spacing: 8) {
      if listState.searchOpen {
        HStack(spacing: 6) {
          Image(systemName: "magnifyingglass")
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(ADEColor.textMuted)
            .accessibilityHidden(true)
          TextField("Search \(Brand.botsNoun) and chats", text: $listState.searchText)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .font(.subheadline)
            .submitLabel(.search)
            .focused($scoutSearchFocused)
        }
        .padding(.horizontal, 10)
        .frame(minHeight: 40)
        .frame(maxWidth: .infinity)
        .background(ADEColor.composerBackground, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(ADEColor.glassBorder, lineWidth: 0.5))
        Button("Cancel") {
          listState.searchText = ""
          scoutSearchFocused = false
          withAnimation(.snappy(duration: 0.2)) { listState.searchOpen = false }
        }
        .font(.subheadline.weight(.medium))
        .fixedSize()
      } else {
        HStack(spacing: 6) {
          WorkHeaderProjectButton(iconDataUrl: nil) {
            if let onClose { onClose() } else { dismiss() }
          }
          .accessibilityLabel("Back to all projects")
          Text(Brand.botsTabLabel)
            .font(.system(size: 22, weight: .heavy, design: .rounded))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
            .fixedSize()
            .accessibilityAddTraits(.isHeader)
        }
        ViewThatFits(in: .horizontal) {
          HStack(spacing: 4) {
            LaneHeaderSearchField(searchText: $listState.searchText, prompt: "Search", filterLabel: "Chat filters") {
              Toggle("Show archived", isOn: $listState.showsArchived)
            } filterActive: {
              listState.showsArchived
            }
            .frame(minWidth: 140)
            newMenu
          }
          HStack(spacing: 0) {
            Spacer(minLength: 0)
            Button {
              withAnimation(.snappy(duration: 0.2)) { listState.searchOpen = true }
              scoutSearchFocused = true
            } label: {
              Image(systemName: "magnifyingglass")
                .font(.system(size: 17, weight: .medium))
                .foregroundStyle(listState.searchText.isEmpty ? ADEColor.textPrimary : ADEColor.accent)
                .frame(width: 40, height: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Search \(Brand.botsNoun) and chats")
            ADEMenu {
              Toggle("Show archived", isOn: $listState.showsArchived)
            } label: {
              Image(systemName: "line.3.horizontal.decrease")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(listState.showsArchived ? ADEColor.accent : ADEColor.textPrimary)
                .frame(width: 40, height: 44)
                .contentShape(Rectangle())
            }
            .accessibilityLabel("Chat filters")
            .accessibilityValue(listState.showsArchived ? "On" : "None")
            newMenu
          }
        }
      }
    }
    .padding(.leading, 16)
    .padding(.trailing, 12)
    // The Duo's outer display has no status bar above the row.
    .padding(.top, duo.hasEdgeRail ? 10 : 0)
    .padding(.bottom, 6)
    .background(ADEColor.pageBackground.opacity(0.94))
  }

  /// One button for both, as on desktop: a new scout or a new chat.
  private var newMenu: some View {
    ADEMenu {
      Button {
        place.newScoutPresented = true
      } label: {
        Label { Text("New \(Brand.botNoun)") } icon: { Image(uiImage: BotsIconArt.frontFace(size: 18)) }
      }
      Button {
        place.openNewChat()
      } label: {
        Label("New chat", systemImage: "square.and.pencil")
      }
      .disabled(!inputs.canCreateChat)
    } label: {
      Image(systemName: "plus")
        .font(.system(size: 18, weight: .medium))
        .foregroundStyle(ADEColor.textPrimary)
        .frame(width: 36, height: 44)
        .contentShape(Rectangle())
    }
    .accessibilityLabel("New \(Brand.botNoun) or chat")
  }

  // MARK: The two lists

  private var sections: some View {
    let chats = visibleChats
    return ScoutsSections(
      showsAll: !needle.isEmpty,
      scoutCount: bots.bots.count,
      needsYou: bots.needsYouCount,
      chatCount: chats.count,
      chatsNote: chatsNote,
      onRefresh: {
        async let scouts: Void = bots.reload()
        async let plain: Void = PersonalChatsModel.shared.refresh(sync: sync, fleet: fleet)
        _ = await (scouts, plain)
      },
      onMoving: { part, moving in
        if part == .scouts { scoutRows.setMoving(moving) } else { chatRows.setMoving(moving) }
      },
      place: { listState.place(of: $0) },
      rowIds: { $0 == .scouts ? scoutRows.shown.map(\.id) : chatRows.shown.map(\.id) }
    ) { onScreen in
      BotsListSection(
        store: bots,
        resting: scoutRows,
        onScreen: onScreen,
        homes: inputs.homes,
        lines: inputs.lines,
        legacyCtoName: inputs.legacyCtoName,
        legacyCtoAwaiting: inputs.legacyCtoAwaiting,
        searchText: $listState.searchText,
        isSelected: { inputs.selected == .scout($0) },
        onNewScout: { place.newScoutPresented = true },
        onOpenScout: { place.openScout($0, sync: sync, fleet: fleet, isWide: inputs.isColumn) },
        onOpenLegacyCto: { place.openLegacyCto() }
      )
    } chats: { onScreen in
      if chats.isEmpty {
        scoutsChatsEmptyLine
          .botsListRow()
      }
      ForEach(Array(chats.enumerated()), id: \.element.id) { index, row in
        chatRow(row, ruleAbove: index > 0)
          .listPlaceRow(row.id, in: onScreen)
      }
    }
    .frame(maxWidth: 680)
    .frame(maxWidth: .infinity)
  }

  /// One plain chat: opens it (beside the list on a wide display), with
  /// Pin, Archive and Delete in its menu and Pin on its leading swipe.
  @ViewBuilder
  private func chatRow(_ row: PersonalChatsModel.Row, ruleAbove: Bool) -> some View {
    let entry = row.entry
    let pinned = row.pinned
    let actions = inputs.actions[entry.machineKey ?? ""] ?? []
    Button {
      place.selection = .chat(entry)
    } label: {
      PersonalChatRow(summary: entry.summary, pinned: pinned)
        .equatable()
    }
    .scoutsRowSelected(inputs.selected == .chat(entry))
    .buttonStyle(ADEKitRowButtonStyle())
    .adeContextMenu {
      if let pinId = row.pinId {
        BotsPinButton(pinned: pinned) { Task { await bots.setPinned(pinId, !pinned) } }
      }
      Button {
        place.adoptChat = entry
      } label: {
        Label { Text("Make this a \(Brand.botNoun)") } icon: { Image(uiImage: BotsIconArt.frontFace(size: 18)) }
      }
      if entry.summary.archivedAt == nil {
        Button {
          Task { await perform(.archive, on: row) }
        } label: {
          Label("Archive", systemImage: "archivebox")
        }
        .disabled(!actions.contains(.archive))
      } else {
        Button {
          Task { await perform(.unarchive, on: row) }
        } label: {
          Label("Unarchive", systemImage: "arrow.up.bin")
        }
        .disabled(!actions.contains(.unarchive))
      }
      Button(role: .destructive) {
        if !borrowedComputers(entry).isEmpty {
          deleteBorrowedConfirmRow = row
        } else {
          Task { await perform(.delete, on: row) }
        }
      } label: {
        Label("Delete", systemImage: "trash")
      }
      .disabled(!actions.contains(.delete))
    }
    .swipeActions(edge: .leading, allowsFullSwipe: true) {
      if let pinId = row.pinId {
        BotsPinButton(pinned: pinned) { Task { await bots.setPinned(pinId, !pinned) } }
          .tint(ADEColor.accent)
      }
    }
    .botsListRow(ruleAbove: ruleAbove)
  }

  /// No plain chats: one quiet line under the header.
  private var scoutsChatsEmptyLine: some View {
    let searching = !needle.isEmpty
    let isLoading = !searching && inputs.isReading && inputs.rows.isEmpty
    let message: String
    if searching {
      message = "No matching chats"
    } else if isLoading {
      message = "Loading chats…"
    } else {
      message = inputs.failedMachinesMessage ?? "No chats yet. Chats here aren't tied to a project."
    }
    return HStack(spacing: 10) {
      if isLoading {
        ProgressView().controlSize(.small)
      }
      Text(message)
        .font(.footnote)
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 8)
      if searching {
        Button("Clear search") { listState.searchText = "" }
          .buttonStyle(ADEKitButtonStyle(tone: .accent))
          .fixedSize()
      } else if !isLoading, inputs.canCreateChat {
        Button("New chat") { place.openNewChat() }
          .buttonStyle(ADEKitButtonStyle(tone: .accent))
      }
    }
    .padding(.horizontal, ScoutsRailStyle.inset)
    .padding(.vertical, 8)
  }

  /// The cloud computers that go when this chat is deleted. The row names its
  /// side chat itself: another machine's quick chats aren't in the phone's lists.
  private func borrowedComputers(_ entry: PersonalChatRowEntry) -> [CloudServerInstance] {
    sync.cloudBorrowedInstances(deletingChats: Set([entry.summary.sessionId, entry.summary.sideChatSessionId].compactMap { $0 }))
  }

  @MainActor
  private func perform(_ action: PersonalChatLifecycleAction, on row: PersonalChatsModel.Row) async {
    let entry = row.entry
    guard inputs.actions[entry.machineKey ?? ""]?.contains(action) == true else {
      actionError = "This chat action requires a live connection to a compatible \(Brand.name) machine."
      return
    }
    do {
      try await sync.performPersonalChatAction(
        action,
        sessionId: entry.summary.sessionId,
        machineKey: entry.machineKey
      )
      PersonalChatsModel.shared.noteWrite(action, on: entry)
      // Beside the list, a deleted chat must not stay open.
      if action == .delete, place.selection == .chat(entry) { place.selection = nil }
      // A deleted chat takes its pin with it (an archived one keeps it for when it comes back).
      if action == .delete, let pinId = row.pinId, bots.isPinned(pinId) {
        await bots.setPinned(pinId, false)
      }
      await PersonalChatsModel.shared.refreshAfterWrite(sync: sync, fleet: fleet)
      actionError = nil
    } catch {
      actionError = error.localizedDescription
    }
  }
}

struct PersonalChatRowEntry: Identifiable, Hashable {
  let summary: AgentChatSessionSummary
  let machineKey: String?
  var id: String { machineKey.map { "machine:\($0)|\(summary.sessionId)" } ?? "focused|\(summary.sessionId)" }

  static func == (lhs: Self, rhs: Self) -> Bool { lhs.id == rhs.id }
  func hash(into hasher: inout Hasher) { hasher.combine(id) }
}

/// Equatable, so a read that changed one chat draws one row again.
private struct PersonalChatRow: View, Equatable {
  let summary: AgentChatSessionSummary
  var pinned = false

  static func == (lhs: PersonalChatRow, rhs: PersonalChatRow) -> Bool {
    lhs.pinned == rhs.pinned && lhs.summary == rhs.summary
  }

  private var status: String {
    normalizedWorkChatSessionStatus(session: nil, summary: summary)
  }

  /// The same attention test the list uses for ordering: a summary can say
  /// `awaiting-input` without the boolean helper being set.
  private var isAwaiting: Bool {
    summary.awaitingInput == true || summary.status == "awaiting-input" || status == "awaiting-input"
  }

  /// The normalized status, so the stale seven-day check still applies to saved chats.
  private var isActive: Bool {
    status == "active"
  }

  /// The rail's plain states: an active turn or a wait on the person.
  private var statusWord: String? {
    if isAwaiting { return "Needs you" }
    if isActive { return "Working" }
    return nil
  }

  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  private var stacksText: Bool { dynamicTypeSize.isAccessibilitySize }

  private var title: String {
    let value = summary.title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return value.isEmpty ? "New chat" : value
  }

  private var subtitle: String {
    let preview = summary.lastOutputPreview?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return preview.isEmpty ? modelContext : preview
  }

  private var modelContext: String {
    // `flatMap` on the optional-chained String resolves to Sequence.flatMap
    // (yielding [Character]), not Optional.flatMap, so the empty-string fallback
    // has to be spelled out.
    let trimmedModelId = summary.modelId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let rawModel = trimmedModelId.isEmpty ? summary.model : trimmedModelId
    let metadata = workResolvedPiModelMetadata(
      modelId: rawModel,
      profileId: summary.piProfileId,
      providerId: summary.piProviderId,
      piModelId: summary.piModelId
    )
    let modelLabel = metadata.map(workPiModelDisplayName) ?? prettyWorkChatModelName(rawModel)
    return "\(providerLabel(summary.provider)) · \(modelLabel)"
  }

  private var accessibilityStatus: String {
    if isAwaiting { return "Needs you" }
    switch status {
    case "active": return "Working"
    // "Needs you", not "Needs your input": the shared status vocabulary
    // (ActivityPhaseVocabulary, WorkSessionCanonicalState, the push titles) says
    // those two words on every other surface, and VoiceOver hearing a third
    // phrasing for the same state is the same drift in audio.
    case "awaiting-input": return "Needs you"
    case "idle": return "Ready"
    case "ended": return "Ended"
    default: return status.replacingOccurrences(of: "-", with: " ").capitalized
    }
  }

  private var accessibilityLabel: String {
    [
      title,
      accessibilityStatus,
      summary.archivedAt == nil ? nil : "Archived",
      pinned ? "Pinned" : nil,
      subtitle,
      subtitle == modelContext ? nil : modelContext,
      relativeTimestamp(summary.lastActivityAt),
    ]
      .compactMap { $0 }
      .joined(separator: ", ")
  }

  var body: some View {
    HStack(spacing: ScoutsRailStyle.avatarGap) {
      ZStack(alignment: .bottomTrailing) {
        RoundedRectangle(cornerRadius: 6, style: .continuous)
          .fill(ADEKit.track)
          .frame(width: ScoutsRailStyle.avatar, height: ScoutsRailStyle.avatar)
          .overlay(
            WorkProviderBareLogo(
              provider: summary.provider,
              fallbackSymbol: providerIcon(summary.provider),
              tint: providerTint(summary.provider),
              size: 13
            )
          )
        if statusWord != nil {
          Circle()
            .fill(isAwaiting ? ADEColor.warning : workChatStatusTint(status))
            .frame(width: ScoutsRailStyle.dot, height: ScoutsRailStyle.dot)
            .overlay(Circle().stroke(ADEColor.pageBackground, lineWidth: 1.5))
        }
      }

      VStack(alignment: .leading, spacing: 1) {
        HStack(alignment: .firstTextBaseline, spacing: 4) {
          Text(title)
            .font(.subheadline.weight(isAwaiting ? .semibold : .medium))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(stacksText ? 2 : 1)
            .layoutPriority(1)
          if pinned { BotsPinMark() }
          if summary.archivedAt != nil {
            Image(systemName: "archivebox.fill")
              .font(.system(size: 9))
              .foregroundStyle(ADEColor.textMuted)
              .accessibilityLabel("Archived")
          }
          Spacer(minLength: 4)
          // Its own clock: nothing else draws a quiet chat again.
          TimelineView(.everyMinute) { _ in
            Text(prCompactRelativeTime(summary.lastActivityAt))
              .font(.caption2.monospacedDigit())
              .foregroundStyle(ADEColor.textMuted)
              .lineLimit(1)
              .fixedSize()
          }
        }
        HStack(spacing: 4) {
          if let statusWord {
            Text(statusWord)
              .font(.caption.weight(.medium))
              .foregroundStyle(isAwaiting ? ADEColor.warning : ADEColor.accent)
              .fixedSize()
          }
          Text(subtitle)
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(stacksText ? 2 : 1)
        }
      }
    }
    .padding(.horizontal, ScoutsRailStyle.inset)
    .padding(.vertical, ScoutsRailStyle.rowVertical)
    .contentShape(Rectangle())
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(accessibilityLabel)
    .accessibilityHint("Opens this chat.")
  }
}

struct PersonalChatDestination: View {
  let summary: AgentChatSessionSummary
  /// The machine that owns the chat; nil for the focused machine.
  var machineKey: String? = nil

  var body: some View {
    WorkSessionDestinationView(
      sessionId: summary.sessionId,
      initialOpeningPrompt: nil,
      initialSession: makePersonalChatSessionStub(summary),
      initialChatSummary: summary,
      isLive: summary.archivedAt == nil,
      navigationChrome: .pushedDetail,
      showsLaneActions: false,
      navigationTitleOverride: summary.title,
      lanes: [],
      personalChat: true,
      personalChatMachineKey: machineKey
    )
  }
}

func makePersonalChatSessionStub(_ summary: AgentChatSessionSummary) -> TerminalSessionSummary {
  let status = normalizedWorkChatSessionStatus(session: nil, summary: summary)
  let runtimeState: String
  switch status {
  case "active": runtimeState = "running"
  case "awaiting-input": runtimeState = "waiting-input"
  case "ended": runtimeState = "stopped"
  default: runtimeState = "idle"
  }
  let provider = providerFamilyKey(summary.provider)
  return TerminalSessionSummary(
    id: summary.sessionId,
    laneId: summary.laneId,
    laneName: "Personal chat",
    ptyId: nil,
    tracked: true,
    // A plain chat's pin is the account's (`bots.pins`), never the machine's.
    pinned: false,
    manuallyNamed: nil,
    goal: summary.goal,
    toolType: toolTypeForProvider(provider),
    title: summary.title ?? "Chat",
    status: status,
    startedAt: summary.startedAt,
    endedAt: summary.endedAt,
    archivedAt: summary.archivedAt,
    exitCode: nil,
    transcriptPath: "",
    headShaStart: nil,
    headShaEnd: nil,
    lastOutputPreview: summary.lastOutputPreview,
    summary: summary.summary,
    runtimeState: runtimeState,
    resumeCommand: nil,
    resumeMetadata: nil,
    chatIdleSinceAt: summary.idleSinceAt,
    chatSessionId: summary.sessionId,
    pendingInputItemId: summary.pendingInputItemId
  )
}

/// A new plain chat before it starts. Apart from its page: a fold can build
/// the page again, and the words and the picks have to come along.
@MainActor
final class PersonalChatDraft: ObservableObject {
  @Published var text = ""
  @Published var provider = "claude"
  /// Empty until a saved pick, the machine's defaults or a free default fills it:
  /// a new person with no provider never sees Claude picked while catalogs load.
  @Published var modelId = ""
  @Published var runtimeMode = workDefaultRuntimeMode(provider: "claude")
  @Published var reasoningEffort = ""
  @Published var codexFastMode = false
  @Published var modelOption: WorkModelOption?
  /// The computer picked for it.
  @Published var machineKey: String?
  @Published var modelPickerPresented = false
  /// The computer whose models the picker lists.
  @Published var pickerMachineKey: String?
  @Published var busy = false
  @Published var errorMessage: String?
  /// Its chat started, or the person left its page: New chat starts another.
  var isOver = false

  init() {
    guard let saved = WorkComposerPreferences.load() else { return }
    provider = saved.provider
    modelId = saved.modelId
    runtimeMode = saved.runtimeMode
    reasoningEffort = saved.reasoningEffort
    codexFastMode = saved.codexFastMode
  }
}

/// The New chat page's model picker. On a Scouts page it sits outside the page
/// (`ScoutsPageHost`), where a fold leaves an open one alone.
struct PersonalChatModelPicker: View {
  @ObservedObject var draft: PersonalChatDraft

  var body: some View {
    Color.clear
      .frame(width: 0, height: 0)
      .accessibilityHidden(true)
      .sheet(isPresented: $draft.modelPickerPresented) {
        WorkModelPickerSheet(
          currentModelId: draft.modelId,
          currentProvider: draft.provider,
          currentReasoningEffort: draft.reasoningEffort,
          currentCodexFastMode: draft.codexFastMode,
          cursorAvailabilityMode: .chat,
          lanes: [],
          commandScope: .personal,
          personalMachineKey: draft.pickerMachineKey,
          isBusy: draft.busy,
          onSelect: { option, pickedReasoning, runtimeProvider, pickedFastMode in
            draft.modelOption = option
            draft.modelId = option.id
            draft.provider = workNormalizedChatProvider(runtimeProvider)
            let nextReasoning = pickedReasoning ?? ""
            if nextReasoning != draft.reasoningEffort { draft.reasoningEffort = nextReasoning }
            if pickedFastMode != draft.codexFastMode { draft.codexFastMode = pickedFastMode }
            WorkComposerPreferences.save(
              provider: draft.provider,
              modelId: draft.modelId,
              runtimeMode: draft.runtimeMode,
              reasoningEffort: draft.reasoningEffort,
              codexFastMode: draft.codexFastMode
            )
          }
        )
      }
  }
}

struct PersonalChatNewScreen: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @EnvironmentObject private var machineFleet: MachineFleet
  @StateObject private var draft: PersonalChatDraft
  /// Its chat started: the page around this one shows it in this one's place.
  private let onCreated: (PersonalChatRowEntry, PersonalChatDraft) -> Void
  @State private var attachments: [WorkChatInputAttachment] = []
  @State private var composerFocused = true

  private var machineOptions: [WorkNewChatMachineOption] {
    var options: [WorkNewChatMachineOption] = []
    // A DAEX Cloud computer belongs to one lane (or a CTO): a chat with no
    // project started there would strand when it sleeps, so it is no choice
    // here, as on desktop and the web. Chats already on one still list.
    // No computer known or connected: no phantom "This machine" to pick.
    if !syncService.isAccountProjectScope, !syncService.isCloudFleetKey(syncService.focusedMachineKey),
       syncService.focusedMachineKey != nil || syncService.presentedLink.showsLive {
      options.append(WorkNewChatMachineOption(
        machineKey: nil,
        name: syncService.focusedMachineDisplayName,
        symbol: machineSymbol(machineKey: syncService.focusedMachineKey, name: syncService.focusedMachineDisplayName),
        isLive: syncService.canInvokeRemoteAction("personalChats.create")
      ))
    }
    let remote = machineFleet.machines.filter {
      machineFleet.isLive($0.machineKey) && !syncService.isCloudFleetKey($0.machineKey)
    }.map { machine in
      WorkNewChatMachineOption(
        machineKey: machine.machineKey,
        name: machine.name,
        symbol: machineSymbol(machineKey: machine.machineKey, name: machine.name),
        isLive: machineFleet.connection(for: machine.machineKey)?.supportsAction("personalChats.create") == true
      )
    }
    return options + remote.filter(\.isLive)
  }

  private var selectedMachine: WorkNewChatMachineOption? {
    machineOptions.first { $0.machineKey == draft.machineKey } ?? machineOptions.first
  }

  private var canCreateChat: Bool {
    guard let target = selectedMachine else { return false }
    if let machineKey = target.machineKey {
      guard !syncService.isCloudFleetKey(machineKey),
            let connection = machineFleet.connection(for: machineKey) else { return false }
      return connection.presentedLink.showsLive && connection.supportsAction("personalChats.create")
    }
    guard !syncService.isAccountProjectScope, !syncService.isCloudFleetKey(syncService.focusedMachineKey) else { return false }
    return syncService.canInvokeRemoteAction("personalChats.create")
  }

  private var canChooseModel: Bool {
    guard let target = selectedMachine else { return false }
    if let machineKey = target.machineKey {
      guard !syncService.isCloudFleetKey(machineKey),
            let connection = machineFleet.connection(for: machineKey) else { return false }
      return connection.presentedLink.showsLive && connection.supportsAction("personalChats.modelCatalog")
    }
    guard !syncService.isAccountProjectScope, !syncService.isCloudFleetKey(syncService.focusedMachineKey) else { return false }
    return syncService.canInvokeRemoteAction("personalChats.modelCatalog")
  }

  init(
    draft: PersonalChatDraft,
    onCreated: @escaping (PersonalChatRowEntry, PersonalChatDraft) -> Void = { _, _ in }
  ) {
    self.onCreated = onCreated
    _draft = StateObject(wrappedValue: draft)
  }

  private func pickModel() {
    draft.pickerMachineKey = selectedMachine?.machineKey
    draft.modelPickerPresented = true
  }

  private var hero: some View {
    VStack(spacing: 12) {
      ZStack {
        Circle().fill(ADEColor.accent.opacity(0.12)).frame(width: 72, height: 72)
        Image(systemName: "sparkles")
          .font(.system(size: 28, weight: .semibold))
          .foregroundStyle(ADEColor.accent)
      }
      Text("What’s on your mind?")
        .font(.system(.title2, design: .rounded).weight(.bold))
        .foregroundStyle(ADEColor.textPrimary)
      Text("This chat isn’t linked to a project. Ask anything without choosing a repository or working directory.")
        .font(.subheadline)
        .foregroundStyle(ADEColor.textSecondary)
        .multilineTextAlignment(.center)
        .frame(maxWidth: 360)
    }
    .padding(.horizontal, 24)
  }

  var body: some View {
    VStack(spacing: 0) {
      // Centered while it fits; at the largest text sizes it scrolls, so the
      // words above the prompt box are never cut.
      GeometryReader { space in
        ScrollView {
          hero
            .padding(.vertical, 28)
            .frame(maxWidth: .infinity, minHeight: space.size.height)
        }
        .scrollBounceBehavior(.basedOnSize)
      }
      if let errorMessage = draft.errorMessage {
        Text(errorMessage)
          .font(.caption)
          .foregroundStyle(ADEColor.danger)
          .padding(.horizontal, 20)
          .padding(.bottom, 8)
      } else if machineOptions.isEmpty {
        // A projectless chat runs on a computer: say so instead of a Send that never lights.
        Text("Connect a computer to start a projectless chat.")
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .padding(.horizontal, 20)
          .padding(.bottom, 8)
      }
      composer
    }
    .adeScreenBackground()
    .navigationTitle("New chat")
    .navigationBarTitleDisplayMode(.inline)
    .task(id: "\(selectedMachine?.id ?? "")|\(canCreateChat)") { await fillModelFromComputerIfNeeded() }
    .onChange(of: machineOptions.map(\.id)) { _, _ in
      if !machineOptions.contains(where: { $0.machineKey == draft.machineKey }) {
        draft.machineKey = machineOptions.first?.machineKey
      }
    }
  }

  /// The app's shared glass prompt box. A personal chat has no project, so
  /// there is nothing to attach or stash; the ⋯ menu carries the model.
  private var composer: some View {
    ADEPlainGlassComposer(
      text: $draft.text,
      isFocused: $composerFocused,
      attachments: $attachments,
      placeholder: "Message \(Brand.name)…",
      acceptsPastedImages: false,
      sendEnabled: canCreateChat && !draft.busy && !draft.modelId.isEmpty && !draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      sending: draft.busy,
      sendAccessibilityLabel: "Start chat",
      disabledSendAccessibilityLabel: !canCreateChat
        ? "Connect a computer to start a projectless chat"
        : draft.modelId.isEmpty ? "Choose a model to start" : "Enter a message to start",
      dictationTargetId: "personal-new-chat",
      onSend: { Task { await create() } },
      menu: { startDictation in
        ADEMenu {
          Button { pickModel() } label: {
            Label("Model · \(modelLabel)", systemImage: "cpu")
          }
          .disabled(!canChooseModel || draft.busy)
          if SpeechDictationService.isAvailable {
            Button(action: startDictation) {
              Label("Dictate", systemImage: "mic")
            }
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
      controls: {
        if let selectedMachine {
          WorkNewChatMachineDropdown(
            options: machineOptions,
            selected: selectedMachine,
            onSelect: { draft.machineKey = $0.machineKey }
          )
          .disabled(draft.busy)
        }
        Button { pickModel() } label: {
          HStack(spacing: 7) {
            WorkProviderBareLogo(
              provider: draft.provider,
              fallbackSymbol: providerIcon(draft.provider),
              tint: providerTint(draft.provider),
              size: 15
            )
            Text(modelLabel)
              .font(.caption.weight(.semibold))
              .lineLimit(1)
            Image(systemName: "chevron.down").font(.system(size: 9, weight: .bold))
          }
          .foregroundStyle(ADEColor.textPrimary)
          .padding(.horizontal, 10)
          .frame(minHeight: workChatComposerChipRowHeight)
          .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .disabled(!canChooseModel || draft.busy)
        .accessibilityLabel("Model, \(modelLabel)")
        .accessibilityHint(canChooseModel
          ? "Opens the model picker."
          : "Connect a computer to choose a model.")
      }
    )
    .padding(.horizontal, 16)
    .padding(.bottom, 10)
  }

  /// The model chip's words: "Choose a model" until one is set.
  private var modelLabel: String {
    draft.modelId.isEmpty ? "Choose a model" : workKnownModelDisplayName(draft.modelId) ?? draft.modelId
  }

  /// No saved pick: the connected computer's own launch defaults, so the chip
  /// never shows a provider the person hasn't signed in to.
  @MainActor
  private func fillModelFromComputerIfNeeded() async {
    guard draft.modelId.isEmpty, selectedMachine?.machineKey == nil, canCreateChat else { return }
    guard let defaults = await syncService.fetchChatLaunchDefaults(), draft.modelId.isEmpty else { return }
    let nextProvider = workNormalizedChatProvider(defaults.provider)
    guard !defaults.modelId.isEmpty else { return }
    draft.provider = nextProvider
    draft.modelId = defaults.modelId
    draft.runtimeMode = workDefaultRuntimeMode(provider: nextProvider)
    draft.reasoningEffort = defaults.reasoningEffort ?? ""
  }

  @MainActor
  private func create() async {
    let draft = draft
    let prompt = draft.text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let target = selectedMachine, canCreateChat, !prompt.isEmpty, !draft.busy else { return }
    let targetMachineKey = target.machineKey
    composerFocused = false
    draft.busy = true
    draft.errorMessage = nil
    defer { draft.busy = false }
    let wire = workRuntimeWireFields(provider: draft.provider, mode: draft.runtimeMode)
    let piMetadata = workResolvedPiModelMetadata(
      modelId: draft.modelId,
      profileId: draft.modelOption?.piProfileId,
      providerId: draft.modelOption?.piProviderId,
      piModelId: draft.modelOption?.piModelId
    )
    do {
      let summary = try await syncService.createPersonalChat(
        provider: draft.provider,
        model: draft.modelId,
        kickoffText: prompt,
        reasoningEffort: draft.reasoningEffort.isEmpty ? nil : draft.reasoningEffort,
        codexFastMode: draft.codexFastMode,
        piProfileId: piMetadata?.profileId,
        piProviderId: piMetadata?.providerId,
        piModelId: piMetadata?.modelId,
        permissionMode: wire.permissionWord,
        interactionMode: wire.interactionMode,
        claudePermissionMode: wire.claudePermissionMode,
        codexApprovalPolicy: wire.codexApprovalPolicy,
        codexSandbox: wire.codexSandbox,
        codexConfigSource: wire.codexConfigSource,
        opencodePermissionMode: wire.opencodePermissionMode,
        droidPermissionMode: wire.droidPermissionMode,
        musePermissionMode: wire.musePermissionMode,
        copilotPermissionMode: wire.copilotPermissionMode,
        copilotContextTier: wire.copilotContextTier,
        copilotAutoTier: wire.copilotAutoTier,
        devinPermissionMode: wire.devinPermissionMode,
        cursorModeId: wire.cursorModeId,
        machineKey: targetMachineKey
      )
      ADEHaptics.success()
      syncService.setPersonalChatScope(sessionId: summary.sessionId, machineKey: targetMachineKey)
      let machineKey = targetMachineKey ?? syncService.focusedMachineKey
      onCreated(PersonalChatRowEntry(summary: summary, machineKey: machineKey), draft)
    } catch {
      ADEHaptics.error()
      draft.errorMessage = error.localizedDescription
    }
  }
}
