import SwiftUI

// The Hub (Home) on the Duo's inner display, and the pieces it shares with
// the phone's Hub.
//
//   Projects (left page / top half)   status filters · agent list · composer
//   ---------------------------------------------------------------------
//   the same project grid             the chats in one status across every
//                                     project; Activity takes this page over
//
// The pages are the components the phone draws — `HubProjectTile`,
// `HubInlineComposer`, `HubToolbar` — so a project or a chat row means the
// same thing in either posture. Nothing here fetches: the agent list reads
// the presentations the Hub already built, and the title's machines menu the
// fleet the connection menu already shows.

// MARK: - Needs you

/// One roster row filed under Needs you, with the project and lane it belongs
/// to so a tap can open it the ordinary Hub way.
struct DuoNeedsYouItem: Identifiable, Equatable {
  let project: MobileProjectSummary
  let lane: RemoteRosterLane?
  let row: HubChatRowPresentation
  /// The agent asked for a person while its turn was still its own: the board
  /// keeps it in Working, so the overview marks it itself.
  var handRaised = false

  var id: String { row.id }

  /// The mark and the word the row draws. A hand-raise borrows the Needs you
  /// column's colour and glyph so the section reads as one list.
  var boardState: HubChatBoardState {
    handRaised
      ? HubChatBoardState(column: .needsYou, failed: false, waitingReason: nil)
      : row.boardState
  }

  var stateLabel: String? {
    handRaised ? "Hand-raised" : row.boardState.label
  }
}

private extension HubChatRowPresentation {
  var duoHandRaised: Bool {
    boardState.column != .needsYou && !(chat.attentionRequestedAt ?? "").isEmpty
  }
}

/// Count the loaded rows in one pass. A raised hand also appears in Needs
/// you, but counts only once in All. Only the selected list needs sorting.
func duoAgentCounts(from presentations: [HubProjectPresentation]) -> [HubRosterFilter: Int] {
  var counts: [HubRosterFilter: Int] = [:]
  for presentation in presentations {
    for lane in presentation.lanes {
      counts[.all, default: 0] += lane.rows.count
      for row in lane.rows {
        counts[HubRosterFilter(column: row.boardState.column), default: 0] += 1
        if row.duoHandRaised { counts[.needsYou, default: 0] += 1 }
      }
    }
  }
  return counts
}

/// Every row the board rules already filed under Needs you, plus a chat whose
/// agent raised its hand, newest first with failures ahead of the rest. Pure: it
/// reads the Hub's presentations, so the overview can never claim something the
/// project cards below/left do not show, and it adds no request of its own.
func duoNeedsYouItems(
  from presentations: [HubProjectPresentation],
  liveActivityAtBySessionId: [String: String] = [:]
) -> [DuoNeedsYouItem] {
  var items: [DuoNeedsYouItem] = []
  for presentation in presentations {
    for lane in presentation.lanes {
      for row in lane.rows {
        let handRaised = row.duoHandRaised
        guard row.boardState.column == .needsYou || handRaised else { continue }
        items.append(
          DuoNeedsYouItem(
            project: presentation.project,
            lane: lane.lane,
            row: row,
            handRaised: handRaised
          )
        )
      }
    }
  }
  return items.sorted { lhs, rhs in
    if lhs.row.boardState.failed != rhs.row.boardState.failed {
      return lhs.row.boardState.failed
    }
    if lhs.handRaised != rhs.handRaised {
      return !lhs.handRaised
    }
    let left = liveActivityAtBySessionId[lhs.row.chat.id] ?? lhs.row.chat.lastActivityAt ?? ""
    let right = liveActivityAtBySessionId[rhs.row.chat.id] ?? rhs.row.chat.lastActivityAt ?? ""
    if left != right { return left > right }
    return lhs.row.title.localizedCaseInsensitiveCompare(rhs.row.title) == .orderedAscending
  }
}

/// The chats the Hub's agent list shows for one status, across every
/// project: Needs you is `duoNeedsYouItems` (hand-raises included); every
/// other status is the rows the board files there (All is every row), most
/// recent first. Pure, over the presentations the Hub already built.
func duoAgentItems(
  from presentations: [HubProjectPresentation],
  filter: HubRosterFilter,
  liveActivityAtBySessionId: [String: String] = [:]
) -> [DuoNeedsYouItem] {
  if filter == .needsYou {
    return duoNeedsYouItems(
      from: presentations,
      liveActivityAtBySessionId: liveActivityAtBySessionId
    )
  }
  var items: [DuoNeedsYouItem] = []
  for presentation in presentations {
    for lane in presentation.lanes {
      for row in lane.rows where hubRosterFilterContains(row.boardState.column, filter) {
        items.append(DuoNeedsYouItem(project: presentation.project, lane: lane.lane, row: row))
      }
    }
  }
  return items.sorted { lhs, rhs in
    let left = liveActivityAtBySessionId[lhs.row.chat.id] ?? lhs.row.chat.lastActivityAt ?? ""
    let right = liveActivityAtBySessionId[rhs.row.chat.id] ?? rhs.row.chat.lastActivityAt ?? ""
    if left != right { return left > right }
    return lhs.row.title.localizedCaseInsensitiveCompare(rhs.row.title) == .orderedAscending
  }
}

// MARK: - Machines

/// One machine in the overview: the focused machine the pill names, then every
/// other paired machine the fleet keeps a roster connection to.
struct DuoHomeMachine: Identifiable, Equatable {
  let id: String
  let name: String
  var statusWord: String
  var tone: ADEKitTone
  var isFocused = false
  var projectCount = 0
  var workingCount = 0
  /// Attached right now: the focused machine connected, a fleet machine live.
  /// What the rail's Machines button counts.
  var isLive = false

  /// "Connected · 3 projects · 2 working"
  var summary: String {
    var clauses = [statusWord]
    if projectCount > 0 {
      clauses.append("\(projectCount) project\(projectCount == 1 ? "" : "s")")
    }
    if workingCount > 0 {
      clauses.append("\(workingCount) working")
    }
    return clauses.joined(separator: " · ")
  }
}

/// The machines the connection pill's menu lists, as overview rows. Reads the
/// same two sources the pill does (`SyncService`'s primary connection and the
/// fleet) — no separate machine fetch.
@MainActor
func duoHomeMachines(syncService: SyncService, fleet: MachineFleet) -> [DuoHomeMachine] {
  let health = syncService.connectionHealth
  var rows = [
    DuoHomeMachine(
      id: "duo-primary-machine",
      name: syncService.focusedMachineDisplayName,
      statusWord: duoMachineTransportWord(health.transport),
      tone: duoMachineTransportTone(health),
      isFocused: true,
      projectCount: syncService.projects.count,
      workingCount: syncService.runningChatSessionCount,
      isLive: health.transport == .connected
    )
  ]
  // ADE Cloud is one machine however many lane computers it has: they fold
  // into one row (the focused row when the phone is on one of them), "Live"
  // when any is, else "Asleep" while the account says they all rest.
  let focusedIsCloud = syncService.isCloudFleetKey(syncService.focusedMachineKey)
  var cloud: (projects: Int, working: Int, live: Bool, asleep: Bool, state: MachineFleet.MachineState?) =
    (0, 0, false, true, nil)
  var hasCloud = false
  for machine in fleet.machines {
    let working = machine.projects.reduce(0) { partial, project in
      partial + project.chats.filter(\.countsTowardRunning).count
    }
    let asleep = machine.state != .live
      && syncService.cloudServerInstance(fleetKey: machine.machineKey)?.isResting == true
    if syncService.isCloudFleetKey(machine.machineKey) {
      if focusedIsCloud {
        rows[0].projectCount += machine.projects.count
        rows[0].workingCount += working
        // ADE Cloud is up while any of its computers is, the focused one or not.
        if machine.state == .live, !rows[0].isLive {
          rows[0].statusWord = duoMachineFleetStateWord(machine.state)
          rows[0].tone = duoMachineFleetStateTone(machine.state)
          rows[0].isLive = true
        }
        continue
      }
      hasCloud = true
      cloud.projects += machine.projects.count
      cloud.working += working
      cloud.live = cloud.live || machine.state == .live
      cloud.asleep = cloud.asleep && asleep
      if cloud.state == nil || machine.state == .live { cloud.state = machine.state }
      continue
    }
    rows.append(
      DuoHomeMachine(
        id: machine.machineKey,
        name: machine.name,
        statusWord: duoMachineFleetStateWord(machine.state),
        tone: duoMachineFleetStateTone(machine.state),
        projectCount: machine.projects.count,
        workingCount: working,
        isLive: machine.state == .live
      )
    )
  }
  // Every signed-in account has ADE Cloud, so it lists even before this
  // phone has linked one of its computers. The account's read says how many
  // are awake (nothing is woken to ask).
  let instances = syncService.cloudServerInstances
  let awake = instances.filter { $0.isAwake || $0.isComingUp }.count
  if !focusedIsCloud, hasCloud || AccountService.shared.showsSignedIn {
    let word: String
    let tone: ADEKitTone
    if cloud.live, let state = cloud.state {
      word = duoMachineFleetStateWord(state)
      tone = duoMachineFleetStateTone(state)
    } else if awake > 0 {
      word = "\(awake) awake"
      tone = .ok
    } else if hasCloud, !cloud.asleep, let state = cloud.state {
      word = duoMachineFleetStateWord(state)
      tone = duoMachineFleetStateTone(state)
    } else {
      // An empty list is only believed once the account answered.
      if instances.isEmpty, !hasCloud {
        word = syncService.cloudServerReadFinished ? "No lanes" : "Checking"
      } else {
        word = "Asleep"
      }
      tone = .neutral
    }
    rows.insert(
      DuoHomeMachine(
        id: "duo-ade-cloud",
        name: ADECloudMachine.name,
        statusWord: word,
        tone: tone,
        projectCount: cloud.projects,
        workingCount: cloud.working,
        isLive: cloud.live
      ),
      at: 1
    )
  }
  return rows
}

private func duoMachineTransportWord(_ transport: SyncTransportHealth) -> String {
  switch transport {
  case .connected: return "Connected"
  case .connecting: return "Connecting…"
  case .unreachable: return "Unreachable"
  case .disconnected: return "Offline"
  }
}

private func duoMachineTransportTone(_ health: SyncConnectionHealth) -> ADEKitTone {
  switch health.transport {
  case .connected: return health.load == .strained ? .warn : .ok
  case .connecting: return .warn
  case .unreachable: return .crit
  case .disconnected: return .neutral
  }
}

private func duoMachineFleetStateWord(_ state: MachineFleet.MachineState) -> String {
  switch state {
  case .live: return "Live"
  case .connecting: return "Connecting"
  case .offline: return "Offline"
  case .paused: return "Paused"
  case .needsUpdate: return "Needs update"
  case .needsAttention: return "Needs attention"
  }
}

private func duoMachineFleetStateTone(_ state: MachineFleet.MachineState) -> ADEKitTone {
  switch state {
  case .live: return .ok
  case .connecting, .needsUpdate: return .warn
  case .offline, .needsAttention: return .crit
  case .paused: return .neutral
  }
}

// MARK: - The wide Home

/// The all-projects Hub on the inner display (and an iPad).
///
/// Two pages, each its own navigation stack, whenever the screen is flat or
/// book-folded, held either way: every project on the left, and on the right
/// the agents across all of them — the five status filters (with counts, in
/// each status's colour) over the list of chats in the chosen status, Needs
/// you first, then the composer at the very bottom. The filters choose what
/// the agent list shows; the project list always shows every project.
///
/// The header is the Hub's one header (`HubToolbar`): the ADE mark with the
/// machines top-left, then Activity, Chats, Settings and Add.
/// - Held landscape the right page's toolbar is the edge bar: Activity and
///   Chats head it (they open on that page) and nothing sits at its bottom.
///   The projects page's header keeps the title, Settings and Add. Below the
///   rail's capsule the agent list and the composer run to the screen's edge.
/// - Held upright, or on an iPad, there is no edge bar: the projects page's
///   top bar holds the whole header.
/// - Folded laptop the same two pages are the halves: the projects on the
///   top one, the agents and the composer on the bottom one.
///
/// The Hub is above every project: it never shows the app tabs. Nothing
/// scrolls the right page (or the bottom half) but the agent list itself.
struct DuoHomeWide<Title: View, Projects: View, Composer: View>: View {
  /// The Hub's project presentations, which the agent list files by status.
  let presentations: [HubProjectPresentation]
  /// Agents by status across `presentations` (`duoAgentCounts`).
  let counts: [HubRosterFilter: Int]
  let actions: HubToolbarActions
  /// Whether there is anything to list yet: the machine is attached, or the
  /// Hub still holds its last roster. Otherwise the page says it is
  /// connecting rather than "nothing needs you".
  var showsOverview = true
  /// The Hub looked for agents at least once: only then is an empty list one.
  var isLoaded = true
  /// Activity is open: it takes the right page.
  let activityPresented: Bool
  @Binding var agentFilter: HubRosterFilter
  /// Chats replaces the pages.
  @Binding var chatsPresented: Bool
  /// What is open in Chats, the Hub's in every shape of the display.
  let scoutsPlace: ScoutsPlace
  let onOpenAgent: (DuoNeedsYouItem) -> Void
  var onWarmAgents: ([DuoNeedsYouItem], TaskPriority) -> Void = { _, _ in }

  @ViewBuilder var title: () -> Title
  @ViewBuilder var projects: () -> Projects
  @ViewBuilder var composer: () -> Composer

  @Environment(\.duoLayout) private var duo
  private var syncService: SyncService { SyncMenuSafePublisher.shared.service }
  /// The software keyboard is up. Held like a laptop it covers the whole
  /// lower page, where the agents and the composer sit.
  @State private var keyboardUp = false

  private var isStacked: Bool { duo.fold.isStacked }
  /// Held like a laptop with the keyboard up, only the composer is left above
  /// it. The rest comes back when the keyboard goes down.
  private var composerOnly: Bool { isStacked && keyboardUp }
  /// Flat or like a book, the right page shows Activity itself, so the
  /// app-wide Activity column (or sheet) stays away.
  private var hostsActivity: Bool { !isStacked && !chatsPresented }

  var body: some View {
    Group {
      if chatsPresented {
        // Chats replaces both pages with its own two columns (the list and the
        // chat, like Work); its Home button comes back here.
        ScoutsRoot(onClose: { chatsPresented = false }, place: scoutsPlace)
      } else {
        homePages
      }
    }
    .background(ADEColor.pageBackground.ignoresSafeArea())
    .onChange(of: hostsActivity, initial: true) { _, hosts in DuoShellChrome.shared.setHubHostsActivity(hosts) }
    .onDisappear { DuoShellChrome.shared.setHubHostsActivity(false) }
    .hubReadsSoftwareKeyboard($keyboardUp)
  }

  // MARK: The pages

  /// Held landscape the header lives in the pages' bars (the right page's is
  /// the edge bar). Held upright, folded like a laptop and on an iPad it is the
  /// phone's header row, across the top of both pages, and the pages' own bars
  /// stay hidden. The pages are the same two in every pose, so a fold or a turn
  /// moves them and keeps their scroll and the draft.
  private var homePages: some View {
    VStack(spacing: 0) {
      if !duo.hasEdgeBar {
        headerRow
      }
      DuoTwoPages(
        flatShare: duo.isLandscape ? 0.54 : 0.47, sideBySideWhenUpright: true, collapseTop: composerOnly
      ) {
        projectsPage
      } second: {
        if activityPresented, hostsActivity {
          // Activity takes the right page; the projects page stays as it is.
          // Its own stack, so its close and filter are this page's rail.
          ActivityDrawerSheet(onCloseInspector: { syncService.attentionDrawerPresented = false })
            .environmentObject(syncService.attentionDrawer)
        } else {
          agentsStack
        }
      }
    }
  }

  private var headerRow: some View {
    HubHeaderRow(actions: actions, title: title)
      .padding(.horizontal, 16)
      .padding(.bottom, 10)
      .hubHeaderClearsStatusBar()
      .background(ADEColor.surfaceBackground.ignoresSafeArea(edges: .top))
      .overlay(alignment: .bottom) { Divider() }
  }

  private var projectsPage: some View {
    NavigationStack {
      projects()
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        // The left page ends at the seam; the trailing inset iOS reports
        // here is the edge bar's (and, folded, the hinge's), not this page's.
        .duoLeadingColumnContent()
        .background(ADEColor.pageBackground.ignoresSafeArea())
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
          if duo.hasEdgeBar {
            // The rail's top is the right page's (Activity and Chats); this
            // header keeps the title, Settings and Add.
            ToolbarItem(placement: .topBarLeading) { title() }
            HubToolbar(form: .projectsPage, actions: actions)
          }
        }
        .toolbar(duo.hasEdgeBar ? .automatic : .hidden, for: .navigationBar)
    }
  }

  private var agentsStack: some View {
    NavigationStack {
      agentsPage
        // One of the two lines the composer up with the display's bottom.
        .duoEdgeBarAlignedBottom(contentBottomPadding: HubInlineComposer.bottomPadding)
        .hubComposerAtScreenBottom(isActive: !duo.hasEdgeBar)
        .background(ADEColor.pageBackground.ignoresSafeArea())
        .toolbar {
          if duo.hasEdgeBar {
            HubToolbar(form: .rail, actions: actions)
          }
        }
        .toolbar(duo.hasEdgeBar ? .automatic : .hidden, for: .navigationBar)
    }
  }

  // MARK: Pieces

  /// The filters over the agent list over the composer. The filter row is the
  /// page's first thing, level with the projects page's header row.
  private var agentsPage: some View {
    VStack(spacing: 0) {
      if showsOverview, !composerOnly {
        // Keep the five labels at their normal size. In a narrower window
        // the track scrolls independently of the rows and composer.
        ScrollView(.horizontal, showsIndicators: false) {
          HubRosterFilterBar(
            counts: counts,
            selection: $agentFilter,
            accessibilityTitle: "Agent filters",
            accessibilityHintText: "Shows matching chats from every project in the list below."
          )
          .containerRelativeFrame(.horizontal) { width, _ in max(320, width) }
        }
        .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
        .padding(.top, duo.hasEdgeBar ? 0 : isStacked ? 12 : 10)
        .padding(.horizontal, 16)
      }
      VStack(spacing: 0) {
        if composerOnly || !isLoaded {
          Spacer(minLength: 0)
        } else if showsOverview {
          DuoAgentList(
            filter: agentFilter,
            items: duoAgentItems(
              from: presentations,
              filter: agentFilter,
              liveActivityAtBySessionId: currentLiveActivityAtBySessionId()
            ),
            onOpen: onOpenAgent,
            onWarm: onWarmAgents
          )
          .padding(.horizontal, 16)
          .padding(.top, 12)
          .padding(.bottom, 12)
        } else {
          HubConnectingCard()
            .frame(maxHeight: .infinity)
        }
        composer()
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    // All and Done list finished chats from every project; a paged roster
    // holds only the recent ones, so the rest load when one of them is picked.
    .task(id: agentFilter) {
      guard agentFilter == .all || agentFilter == .done else { return }
      await syncService.loadAllOlderRosterChats()
    }
  }

  private func currentLiveActivityAtBySessionId() -> [String: String] {
    let store = RosterChatLiveMetaStore.shared
    var map: [String: String] = [:]
    for presentation in presentations {
      for lane in presentation.lanes {
        for row in lane.rows {
          if let at = store.meta(for: row.chat.id)?.lastActivityAt {
            map[row.chat.id] = at
          }
        }
      }
    }
    return map
  }
}

// MARK: - Scouts window

private extension FocusedValues {
  @Entry var scoutsListFocused: Bool?
}

/// The Scouts page at any width. A phone has the list, with a scout or chat
/// pushed over it; a wide display has Work's shape: the list on the left, the
/// picked one on the right with its buttons on the rail.
///
/// Both are one container (`ScoutsColumnsLayout`): the list is the same view
/// at every width, so a fold or a turn moves it and keeps its search, filter
/// and scroll, and what is open is one value that the phone pushes and the wide
/// display puts beside the list.
struct ScoutsRoot: View {
  var isActive: Bool = true
  /// Nil in the Scouts tab, which closes to the Hub: a closure from the tab bar
  /// is new on each switch and ran this for nothing.
  var onClose: (() -> Void)?
  /// The Hub hands in its own, which outlives this view on a fold.
  @StateObject var place = ScoutsPlace(.tab)
  #if DEBUG
  var fixtureChats: [AgentChatSessionSummary]? = nil
  var fixtureOwnComputerOff = false
  var fixtureScout: ((String) -> BotScreenFixture?)? = nil
  #endif

  @ObservedObject private var bots = BotsStore.shared
  @Environment(\.duoLayout) private var duo
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @FocusedValue(\.scoutsListFocused) private var listFocused
  @State private var keyboardUp = false
  @State private var listShown = true
  /// `duo.isWide`, taken without animation: nil until the first frame is up.
  @State private var laidOutWide: Bool?
  /// The chat column's tools pane and rail, the same model Work's chat column
  /// owns: handed to the chat, it builds the column's one stack itself, so its
  /// title sits on the top row and Chat Info, Tools and ⋯ go to the rail.
  @StateObject private var pane = DuoWorkPaneModel()

  private var isWide: Bool { laidOutWide ?? duo.isWide }

  private var selection: ScoutsSelection? {
    get { place.selection }
    nonmutating set { place.selection = newValue }
  }

  /// The Hub has its own: this view goes away there on a fold.
  @ViewBuilder
  private var host: some View {
    if place.page == .tab {
      #if DEBUG
      ScoutsPageHost(
        place: place, isInFront: isActive, isWide: isWide,
        isFixture: fixtureChats != nil, fixtureScout: fixtureScout
      )
      #else
      ScoutsPageHost(place: place, isInFront: isActive, isWide: isWide)
      #endif
    }
  }

  var body: some View {
    DuoLocalFoldReader { fold, size, _ in
      pages(fold: fold, size: size)
    }
    // Only the wide display's list makes room for the keyboard.
    .hubReadsSoftwareKeyboard(Binding(get: { keyboardUp }, set: { keyboardUp = isWide && $0 }))
    .onChange(of: duo.isWide, initial: true) { _, wide in
      adeWithoutAnimation { laidOutWide = wide }
    }
    .onChange(of: selection) { _, _ in pane.close() }
    // A link to a scout: its page has no button that brings the list back.
    .onChange(of: bots.pendingScoutId) { _, id in if id != nil { listShown = true } }
    .background { host }
  }

  /// Typing in the list's own search field must keep it on screen; typing in
  /// the chat collapses the list.
  private var shouldCollapseTopPane: Bool {
    isWide && duo.fold.isStacked && keyboardUp && selection != nil && listFocused != true
  }

  private func pages(fold: DuoFold, size: CGSize) -> some View {
    let wide = isWide
    let collapsed = shouldCollapseTopPane
    let listHidden = wide && (!listShown || collapsed)
    // Side by side also held upright, unless the display is bent like a
    // laptop. The keyboard can leave the fold outside this area: collapsed
    // says it is still bent.
    let sideBySide = switch fold {
    case .sideBySide: true
    case .stacked: false
    case .none: !collapsed
    }
    let share: CGFloat = duo.isLandscape ? 0.38 : 0.45
    let listLength = sideBySide
      ? fold.frame.map { max(0, min($0.minX, size.width)) } ?? floor(size.width * share)
      : fold.frame.map { max(0, min($0.minY, size.height)) } ?? floor(size.height * share)
    return ScoutsColumnsLayout(
      isWide: wide, listHidden: listHidden, sideBySide: sideBySide, listLength: listLength
    ) {
      NavigationStack(path: pushed) {
        list(isColumn: wide)
          // A column that ends at a divider: see `duoLeadingColumnContent`.
          .ignoresSafeArea(.container, edges: wide ? .trailing : [])
          .navigationDestination(for: ScoutsStep.self) { step in
            ScoutsStepPage(step: step, place: place, fixture: fixture(for: step))
          }
      }
      .focusedValue(\.scoutsListFocused, true)
      .opacity(listHidden ? 0 : 1)
      .allowsHitTesting(!listHidden)
      .accessibilityHidden(listHidden)
      .layoutValue(key: ScoutsColumnsLayout.Slot.self, value: .list)

      if wide, !listHidden {
        // A divider lies along the stack it is in.
        Group {
          if sideBySide {
            HStack(spacing: 0) { DuoSeam(axis: .vertical, foldRect: fold.frame) }
              .ignoresSafeArea(.container, edges: .vertical)
          } else {
            VStack(spacing: 0) { DuoSeam(axis: .horizontal, foldRect: fold.frame) }
              .ignoresSafeArea(.container, edges: .horizontal)
          }
        }
        .layoutValue(key: ScoutsColumnsLayout.Slot.self, value: .seam)
      }

      if wide {
        detail
          .duoReplacesStack(detailStack)
          .layoutValue(key: ScoutsColumnsLayout.Slot.self, value: .detail)
      }
    }
  }

  /// What is over the list. A path, not an item, so a stack that first
  /// appears with something open shows it.
  private var pushed: Binding<[ScoutsStep]> {
    let wide = isWide
    return Binding(
      get: { place.steps(isWide: wide) },
      set: { place.setSteps($0, isWide: wide) }
    )
  }

  private func fixture(for step: ScoutsStep) -> BotScreenFixture? {
    guard case .open(.scout(let id)) = step else { return nil }
    return scoutFixture(id)
  }

  private func list(isColumn: Bool) -> PersonalChatsScreen {
    // Put away by the sidebar button, it reads nothing until it is back.
    let isRead = isActive && (!isColumn || listShown)
    var screen = PersonalChatsScreen(isActive: isRead, isColumn: isColumn, place: place, onClose: onClose ?? { SyncService.shared?.showProjectHub() })
    #if DEBUG
    screen.fixtureChats = fixtureChats
    screen.fixtureOwnComputerOff = fixtureOwnComputerOff
    #endif
    return screen
  }

  private func scoutFixture(_ id: String) -> BotScreenFixture? {
    #if DEBUG
    return fixtureScout?(id)
    #else
    return nil
    #endif
  }

  /// Which navigation stack `detail` holds.
  private var detailStack: String {
    switch selection {
    case .chat(let entry): return "chat|\(entry.id)"
    case .scout(let id): return "scout|\(id)"
    case nil: return ""
    }
  }

  @ViewBuilder
  private var detail: some View {
    switch selection {
    case .chat(let entry):
      // No stack around it: with `duoPane` the chat is its own stack (two
      // nested stacks would merge bars and lose the rail).
      WorkSessionDestinationView(
        sessionId: entry.summary.sessionId,
        initialOpeningPrompt: nil,
        initialSession: makePersonalChatSessionStub(entry.summary),
        initialChatSummary: entry.summary,
        isLive: entry.summary.archivedAt == nil,
        navigationChrome: .column,
        showsLaneActions: false,
        navigationTitleOverride: entry.summary.title,
        lanes: [],
        personalChat: true,
        personalChatMachineKey: entry.machineKey,
        duoPane: pane,
        duoPaneOpen: pane.isOpen,
        duoShowsSidebar: listShown,
        onDuoToggleSidebar: {
          withAnimation(reduceMotion ? nil : .snappy(duration: 0.25)) { listShown.toggle() }
        },
        onDuoBack: {
          selection = nil
          // Nothing picked and no list would leave no way to pick one.
          listShown = true
        }
      )
      .id(entry.id)
    case .scout(let id):
      NavigationStack {
        BotScreen(
          botId: id, fixture: scoutFixture(id), onCloseColumn: { selection = nil },
          page: place.scoutPage(id, fixture: scoutFixture(id)), showsPanels: false
        )
      }
      .id(id)
    case nil:
      NavigationStack {
        // New is the list's own button (one per screen); this column only
        // says what to do.
        DuoHomeWidgetEmptyState(
          symbol: "bubble.left.and.bubble.right",
          title: "Pick a \(Brand.botNoun) or a chat",
          message: "Open a conversation from the list or start a new one.",
          tint: ADEColor.accent
        )
        .background(ADEColor.pageBackground.ignoresSafeArea())
        .navigationTitle("")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ScoutsRailToolbar() }
      }
    }
  }
}

/// The Scouts page's two areas. A phone is the list alone; a wide display puts
/// what is open beside it (or under it, bent like a laptop). A layout, not two
/// stacks, so neither area is built again when the display changes shape.
private struct ScoutsColumnsLayout: Layout {
  struct Slot: LayoutValueKey {
    enum Value { case list, seam, detail }
    static let defaultValue = Value.list
  }

  let isWide: Bool
  /// Put away: it keeps its size (its rows and scroll with it), off to the side.
  let listHidden: Bool
  let sideBySide: Bool
  /// The list's width beside the detail, or its height above it.
  let listLength: CGFloat

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    proposal.replacingUnspecifiedDimensions()
  }

  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    var used: CGFloat = 0
    func place(_ subview: LayoutSubview, at offset: CGFloat, length: CGFloat?) {
      subview.place(
        at: CGPoint(x: bounds.minX + (sideBySide ? offset : 0), y: bounds.minY + (sideBySide ? 0 : offset)),
        proposal: ProposedViewSize(
          width: sideBySide ? length : bounds.width,
          height: sideBySide ? bounds.height : length
        )
      )
    }
    for subview in subviews {
      guard isWide else {
        subview.place(at: bounds.origin, proposal: ProposedViewSize(bounds.size))
        continue
      }
      switch subview[Slot.self] {
      case .list:
        place(subview, at: listHidden ? -listLength : 0, length: listLength)
        if !listHidden { used = listLength }
      case .seam:
        let size = subview.sizeThatFits(ProposedViewSize(
          width: sideBySide ? nil : bounds.width, height: sideBySide ? bounds.height : nil
        ))
        place(subview, at: used, length: nil)
        used += sideBySide ? size.width : size.height
      case .detail:
        place(subview, at: used, length: max(0, (sideBySide ? bounds.width : bounds.height) - used))
      }
    }
  }
}

/// The app tabs, and on the edge bar the ⋯ with Activity and Settings, which
/// the rail's bottom never carries.
struct ScoutsRailToolbar: ToolbarContent {
  @Environment(\.duoLayout) private var duo

  var body: some ToolbarContent {
    DuoAppTabsToolbar(includesUtilities: !duo.hasEdgeBar)
    if duo.hasEdgeBar {
      ToolbarItem(placement: .topBarTrailing) {
        ADEMenu {
          DuoAppUtilityMenuItems()
        } label: {
          Label("More", systemImage: "ellipsis")
        }
      }
    }
  }
}

#if DEBUG
/// Fixture screens for this area, routed by `DuoPreviewRouter`.
///
///     duo-home        the Hub at real volume (16 projects, 19 need you, 5 machines)
///     duo-home-quiet  the same Hub with nothing needing you
///     duo-home-filtered  the Hub with the Working filter on
///     duo-home-chats  Chats open (the two-column chats window on the inner display)
///     duo-activity    (DuoWindows) the Hub with Activity open in its right page
enum DuoHomePreviews {
  @MainActor
  static func view(_ name: String) -> AnyView? {
    switch name {
    case "duo-home", "duo-home-outer": return AnyView(DuoHomeFixtureScreen())
    case "duo-home-quiet": return AnyView(DuoHomeFixtureScreen(quiet: true))
    case "duo-home-filtered": return AnyView(DuoHomeFixtureScreen(initialFilter: .working))
    case "duo-home-chats": return AnyView(DuoHomeFixtureScreen(opensChats: true))
    case "duo-nomachine": return AnyView(DuoConnectFixtures.noMachine)
    case "duo-signin": return AnyView(DuoConnectFixtures.gate)
    case "duo-signin-sheet": return AnyView(DuoConnectFixtures.gate(sheet: .signIn))
    case "duo-nearby": return AnyView(DuoConnectFixtures.gate(sheet: .nearby))
    case "duo-nearby-empty": return AnyView(DuoConnectFixtures.gate(sheet: .nearbyEmpty))
    case "duo-pin": return AnyView(DuoConnectFixtures.gate(sheet: .pin))
    case "duo-ssh": return AnyView(DuoConnectFixtures.gate(sheet: .ssh))
    case "duo-connect": return AnyView(DuoConnectFixtures.gate(sheet: .connect))
    case "duo-settings-machines": return AnyView(SettingsMachinesPreviewHost())
    default: return nil
    }
  }
}

/// The sign-in and connect screens over in-process data: the access gate,
/// the no-machine Hub, and each sheet the connect flow opens, presented the
/// way the app presents it.
@MainActor
private enum DuoConnectFixtures {
  enum Sheet: String, Identifiable {
    case signIn, nearby, nearbyEmpty, pin, ssh, connect
    var id: String { rawValue }
  }

  static var noMachine: some View {
    NavigationStack {
      ZStack {
        ADEColor.pageBackground.ignoresSafeArea()
        HubNoMachineState()
      }
    }
    .tint(ADEColor.accent)
  }

  static var gate: some View { gate(sheet: nil) }

  static func gate(sheet: Sheet?) -> some View {
    DuoConnectGateFixture(sheet: sheet)
      .tint(ADEColor.accent)
  }

  static let hosts: [DiscoveredSyncHost] = [
    DiscoveredSyncHost(
      id: "fixture-host-studio", serviceName: "studio", hostName: "Arul’s Mac Studio", hostIdentity: "studio",
      port: 8787, addresses: ["192.168.1.20"], tailscaleAddress: nil, runtimeName: "ADE brain 1.2.116",
      lastResolvedAt: "2026-10-22T07:00:00Z"
    ),
    DiscoveredSyncHost(
      id: "fixture-host-mbp", serviceName: "mbp", hostName: "Arul’s MacBook Pro", hostIdentity: "mbp",
      port: 8787, addresses: ["192.168.1.31"], tailscaleAddress: nil, runtimeKind: "desktop", runtimeVersion: "1.2.116",
      lastResolvedAt: "2026-10-22T07:00:00Z"
    ),
    DiscoveredSyncHost(
      id: "fixture-host-win", serviceName: "windows", hostName: "windows", hostIdentity: "windows",
      port: 8787, addresses: ["192.168.1.44"], tailscaleAddress: nil, runtimeKind: "daemon",
      lastResolvedAt: "2026-10-22T07:00:00Z"
    ),
  ]
}

private struct DuoConnectGateFixture: View {
  let sheet: DuoConnectFixtures.Sheet?
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @State private var presented: DuoConnectFixtures.Sheet?

  var body: some View {
    MobileAccessGateView(
      accountConfigured: true,
      accountLoading: false,
      accountSignedIn: false,
      hasPairedHost: true,
      onContinue: {}
    )
    .onAppear { presented = sheet }
    .sheet(item: $presented) { sheet in
      switch sheet {
      case .signIn:
        AccountSignInView()
      case .nearby, .nearbyEmpty:
        DiscoverHostsList(
          savedHosts: sheet == .nearby ? [DuoConnectFixtures.hosts[0]] : [],
          liveHosts: sheet == .nearby ? Array(DuoConnectFixtures.hosts.dropFirst()) : [],
          onReconnect: { _ in },
          onPick: { _ in },
          onCancel: { presented = nil }
        )
      case .pin:
        SettingsPinSheet(preset: .discover(DuoConnectFixtures.hosts[1]), syncService: syncService)
          .presentationDetents([.large])
      case .ssh:
        SSHPairingView(syncService: syncService)
          .presentationDetents([.large])
      case .connect:
        ConnectionSettingsView(syncService: syncService, pairingOnly: true)
      }
    }
  }
}

/// The Hub's real layouts (`DuoHomeWide` on the inner display, `HubPhoneLayout`
/// on the outer display and every other iPhone) over in-process fixture data.
/// No pairing, socket or network is touched.
private struct DuoHomeFixtureScreen: View {
  var quiet = false
  /// The filter a fixture opens on; nil is each layout's default.
  var initialFilter: HubRosterFilter?
  var opensChats = false
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @Environment(\.duoLayout) private var duo
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  @State private var composerExpanded = false
  @State private var rosterFilter: HubRosterFilter = .all
  @State private var agentFilter: HubRosterFilter?
  @State private var chatsPresented = false
  @StateObject private var scoutsPlace = ScoutsPlace(.hub)

  private var presentations: [HubProjectPresentation] {
    quiet ? DuoHomeFixture.quietPresentations : DuoHomeFixture.presentations
  }

  private var filterCounts: [HubRosterFilter: Int] {
    Dictionary(uniqueKeysWithValues: HubRosterFilter.allCases.map { filter in
      (filter, hubRosterFilterCount(presentations, filter: filter))
    })
  }

  private var actions: HubToolbarActions {
    HubToolbarActions(
      chatsAvailable: true,
      chatsAttentionCount: 2,
      onAdd: {},
      onOpenChats: { chatsPresented = true },
      onOpenActivity: { syncService.attentionDrawerPresented = true },
      onOpenSettings: { syncService.settingsPresented = true }
    )
  }

  var body: some View {
    Group {
      if duo.isWide {
        DuoHomeWide(
          presentations: presentations,
          counts: duoAgentCounts(from: presentations),
          actions: actions,
          activityPresented: syncService.attentionDrawerPresented,
          agentFilter: Binding(get: { agentFilter ?? initialFilter ?? .needsYou }, set: { agentFilter = $0 }),
          chatsPresented: $chatsPresented,
          scoutsPlace: scoutsPlace,
          onOpenAgent: { _ in },
          title: { title },
          projects: { roster },
          composer: { HubInlineComposer(expanded: $composerExpanded, onCreated: { _ in }) }
        )
      } else {
        NavigationStack {
          HubPhoneLayout(
            composerExpanded: $composerExpanded,
            actions: actions,
            title: { title },
            filterBar: {
              HubRosterFilterBar(counts: filterCounts, selection: $rosterFilter)
                .padding(.horizontal, 16)
                .padding(.bottom, 8)
            },
            roster: { roster },
            composer: { HubInlineComposer(expanded: $composerExpanded, onCreated: { _ in }) }
          )
          .background(ADEColor.pageBackground.ignoresSafeArea())
        }
        .hubHeaderStaysOnTop()
      }
    }
    .background {
      if chatsPresented { ScoutsPageHost(place: scoutsPlace, isWide: duo.isWide) }
    }
    .onAppear {
      if !duo.isWide { rosterFilter = initialFilter ?? .all }
      if opensChats { chatsPresented = true }
    }
    // The toolbar's Activity item reads the drawer, and every control the
    // app's tint; the app sets both at the root, which the fixture stands in for.
    .environmentObject(syncService.attentionDrawer)
    .tint(ADEColor.accent)
  }

  private var title: some View {
    HubConnectionMenu(
      status: HubConnectionStatus(tone: .ok, label: "2 computers", spokenState: "connected", machineCount: 2),
      machines: DuoHomeFixture.machines,
      onOpenSettings: {}
    )
  }

  private var roster: some View {
    ScrollView {
      // On the inner display the filters choose the agent list, not the
      // projects: the project list always shows every project there.
      LazyVGrid(columns: HubProjectGridMetrics.columns(for: dynamicTypeSize), spacing: HubProjectGridMetrics.spacing) {
        ForEach(presentations.compactMap { hubProjectPresentation($0, matching: duo.isWide ? .all : rosterFilter) }) { presentation in
          HubProjectTile(
            presentation: presentation,
            canChangeIcon: true,
            onOpenProject: {},
            onChangeIcon: { _ in },
            onMoveToTop: {},
            onRemove: {}
          )
          .equatable()
        }
      }
      .frame(maxWidth: .infinity)
      .padding(.horizontal, 16)
      .padding(.top, 8)
      .padding(.bottom, 16)
    }
    .scrollIndicators(.hidden)
  }
}

/// In-process fixture data at the volume a real account has: 16 projects with
/// their lanes and chats (19 of them need the user), five machines.
@MainActor
private enum DuoHomeFixture {
  static let machines: [DuoHomeMachine] = [
    DuoHomeMachine(id: "fixture-machine-studio", name: "Arul’s Mac Studio", statusWord: "Connected", tone: .ok,
                   isFocused: true, projectCount: 11, workingCount: 7, isLive: true),
    DuoHomeMachine(id: "fixture-machine-mbp", name: "Arul’s MacBook Pro", statusWord: "Live", tone: .ok,
                   projectCount: 4, workingCount: 2, isLive: true),
    DuoHomeMachine(id: "fixture-machine-win", name: "windows", statusWord: "Live", tone: .ok,
                   projectCount: 1, workingCount: 0, isLive: true),
    DuoHomeMachine(id: "fixture-machine-mini", name: "Build Mac mini", statusWord: "Paused", tone: .neutral),
    DuoHomeMachine(id: "fixture-machine-linux", name: "linux-gpu-box", statusWord: "Offline", tone: .crit),
  ]

  static func stamp(minutesAgo: Int) -> String {
    ISO8601DateFormatter().string(from: Date().addingTimeInterval(-Double(minutesAgo) * 60))
  }

  private static let projectNames = [
    "ADE", "Website", "Versic Mobile", "Billing Service", "Docs", "Infra", "Design System",
    "Analytics Pipeline", "CLI", "Desktop Shell", "Marketing Site", "iOS Widgets", "Payments SDK",
    "Search Indexer", "Onboarding Flow", "Data Warehouse",
  ]
  private static let laneNames = ["main", "iPhone Duo", "Release", "Sync retry", "Perf pass", "Auth refresh"]
  private static let laneColors = ["#a78bfa", "#60a5fa", "#34d399", "#fbbf24", "#f472b6", "#2dd4bf"]
  private static let titles = [
    "Fix the lanes rebase guard when the worktree has uncommitted changes",
    "Duo shell and wide Home",
    "Pricing page copy for the annual plan",
    "Release notes for 1.2.116",
    "Sync retry backoff after a dropped socket",
    "Two-machine pairing check",
    "Move the Activity drawer into the edge bar",
    "Investigate the brain wedge on large SQLite pages",
    "Stripe webhook signature failures in staging",
    "Translate onboarding to Japanese",
    "Speed up cold launch on older iPhones",
    "Search index rebuild is stuck at 62%",
  ]
  private static let providers = ["claude", "codex", "claude", "claude", "codex", "claude"]

  /// Deterministic project rosters; `needsYouBudget` is how many chats are
  /// filed under Needs you across the whole Hub.
  private static func build(needsYouBudget: Int) -> [HubProjectPresentation] {
    var remaining = needsYouBudget
    var minutes = 2
    return projectNames.enumerated().map { index, name in
      let project = MobileProjectSummary(
        id: "fixture-project-\(index)",
        displayName: name,
        rootPath: "/Users/arul/\(name.lowercased().replacingOccurrences(of: " ", with: "-"))",
        repoOwner: "arul",
        repoName: name.lowercased(),
        laneCount: 1 + index % 4,
        isAvailable: true,
        isCached: true,
        isOpen: index == 0
      )
      let lanes = (0..<(1 + index % 4)).map { laneIndex in
        RemoteRosterLane(
          id: "fixture-lane-\(index)-\(laneIndex)",
          name: laneNames[laneIndex % laneNames.count],
          color: laneColors[(index + laneIndex) % laneColors.count],
          icon: nil,
          laneType: laneIndex == 0 ? "primary" : "worktree",
          branchRef: laneIndex == 0 ? "main" : "ade/\(laneNames[laneIndex].lowercased().replacingOccurrences(of: " ", with: "-"))"
        )
      }
      let chatCount = index < 6 ? 5 - index % 3 : 1 + index % 3
      let chats = (0..<chatCount).map { chatIndex -> RemoteRosterChat in
        minutes += 3 + (index * 7 + chatIndex * 5) % 17
        var status: RemoteRosterChatStatus = chatIndex % 3 == 2 ? .idle : .running
        var awaiting = false
        var handRaised = false
        if remaining > 0, (index + chatIndex) % 2 == 0 {
          remaining -= 1
          switch remaining % 5 {
          case 0: status = .failed
          case 1: handRaised = true
          default:
            status = .awaiting
            awaiting = true
          }
        }
        return RemoteRosterChat(
          id: "fixture-chat-\(index)-\(chatIndex)",
          laneId: lanes[chatIndex % lanes.count].id,
          chatSessionId: nil,
          title: titles[(index * 3 + chatIndex) % titles.count],
          provider: providers[(index + chatIndex) % providers.count],
          model: "claude-sonnet-5",
          toolType: "claude-chat",
          status: status,
          awaitingInput: awaiting,
          pinned: false,
          archived: false,
          lastActivityAt: stamp(minutesAgo: minutes),
          preview: "Reading the code before the change.",
          attentionRequestedAt: handRaised ? stamp(minutesAgo: minutes) : nil
        )
      }
      let roster = RemoteRosterProject(
        projectId: project.id,
        rootPath: project.rootPath,
        displayName: project.displayName,
        iconDataUrl: nil,
        lastOpenedAt: project.lastOpenedAt,
        booted: true,
        runningCount: chats.filter(\.countsTowardRunning).count,
        attentionCount: chats.filter(\.needsAttention).count,
        lanes: lanes,
        chats: chats
      )
      return buildHubProjectPresentation(project: project, roster: roster, isActive: index == 0, isSwitching: false)
    }
  }

  static let presentations = build(needsYouBudget: 19)
  static let quietPresentations = build(needsYouBudget: 0)
}
#endif
