import Observation
import SwiftUI
import UIKit

/// Where the project list was left. A reference: a scroll never redraws the Hub.
@MainActor
final class HubScrollPlace {
  /// From the list's top, under any bar over it, at the end of the last scroll.
  private(set) var y: CGFloat = 0
  /// The list's width and length then.
  private(set) var width: CGFloat = 0
  private(set) var length: CGFloat = 0

  func note(y: CGFloat, width: CGFloat, length: CGFloat) {
    self.y = max(0, y)
    self.width = width
    self.length = length
  }

  /// The place in a list `width` wide and `length` long. Another width has
  /// other columns, so the same cards are at the same share of the list.
  func y(width: CGFloat, length: CGFloat) -> CGFloat {
    guard self.length > 0, abs(self.width - width) > 0.5 else { return y }
    return y / self.length * length
  }

  fileprivate func reset() {
    note(y: 0, width: 0, length: 0)
  }
}

/// The Hub's cards, and how the person left the Hub: one model for the life of
/// the app.
///
/// The Hub view goes away with every opened project and is built again by a
/// fold; its first frame draws what is here. At a launch that is the copy the
/// last run saved (`HubSavedCards`). `HubRootView` asks for a rebuild when what
/// the cards are made of changed, and only while the Hub is in front.
@MainActor
@Observable
final class HubCardsModel: PublishesOnlyChanges {
  static let shared = HubCardsModel()

  // MARK: What the Hub draws

  private(set) var presentations: [HubProjectPresentation] = []
  /// Second folders of a project another card shows. Not listed; their agents
  /// still show on the agent page.
  private(set) var duplicates: [HubProjectPresentation] = []
  private(set) var join = HubAccountJoin()
  /// Account projects no reachable machine shows, by card id (the project id).
  private(set) var accountOnly: [String: AccountProject] = [:]
  /// The live account projects by id, for each card's name and actions.
  private(set) var accountProjectById: [String: AccountProject] = [:]
  /// Card id -> its GitHub `owner/name`.
  private(set) var identities: [String: String] = [:]
  /// Card id -> "Local folder" or "Only on <computer>", for a project that
  /// lives in a folder only.
  private(set) var placeLines: [String: String] = [:]
  /// Card id -> the computer its folder needs. Not kept on disk: at a launch
  /// nothing is known to be off yet.
  private(set) var folderWaits: [String: HubFolderWait] = [:]
  /// What this phone hides that the Hub would otherwise show, by name, for
  /// the header's "N hidden" menu.
  private(set) var hiddenEntries: [HubHiddenEntry] = []
  /// Who else has each card, chat and lane, without the rosters.
  private(set) var merge = HubFleetMerge()
  private(set) var filterCounts: [HubRosterFilter: Int] = [:]
  private(set) var agentCounts: [HubRosterFilter: Int] = [:]
  /// The person's manual order (drag to reorder), the same on every form of
  /// the Hub. This phone's alone: it never touches the desktop's.
  private(set) var order: [String] = []
  /// A build finished for this owner, or its saved cards opened: only then may
  /// a Hub with no cards say so.
  private(set) var isLoaded = false
  /// Moves when `purge` emptied the model under a Hub that is on screen.
  private(set) var purgeCount = 0

  // MARK: How the person left it

  var rosterFilter: HubRosterFilter = .all
  /// The inner display's agent list. Nil until the person picks one.
  var agentFilter: HubRosterFilter?
  var search = ""
  let scroll = HubScrollPlace()
  /// What a launch reopens over the Hub: a chat, or the Scouts page. The Hub
  /// takes it when it appears (`takeReopening`).
  @ObservationIgnored private(set) var chatToReopen: HubChatTarget?
  @ObservationIgnored private(set) var reopensScouts = false
  /// The chat open over the Hub now, for the next launch.
  @ObservationIgnored private var openChat: HubChatTarget?

  // MARK: Building

  @ObservationIgnored private weak var sync: SyncService?
  @ObservationIgnored private weak var fleet: MachineFleet?
  /// Whose Hub this is: `account|<id>`, or `machine|<key>` signed out.
  @ObservationIgnored private var scope: String?
  @ObservationIgnored private var hasOpened = false
  /// The hidden list that opened with the scope.
  @ObservationIgnored private var openedHiddenKeys: Set<String>?
  /// The scope the cards were built for. A sign-in keeps the computer's cards
  /// up until the account's are built; they are not saved as the account's.
  @ObservationIgnored private var cardsScope: String?
  @ObservationIgnored private var layoutKey: String?
  /// The saved order came from the per-machine layout and still names that
  /// machine's ids; the next build maps them to account project ids.
  @ObservationIgnored private var legacyOrderPending = false
  /// The active project's chats from the phone's own database: they show
  /// before, and next to, what the computer's roster says.
  @ObservationIgnored private var activeRoster: RemoteRosterProject?
  /// The project `activeRoster` was read for: a build right after a project
  /// switch must not put it on another card.
  @ObservationIgnored private var activeRosterProjectId: String?
  /// `activeRoster` is from before the project (or a chat) was last opened: a
  /// chat deleted there would come back on its card until the next read.
  @ObservationIgnored private var activeRosterIsOld = false
  @ObservationIgnored private let throttle = HubRosterRebuildThrottle()
  @ObservationIgnored private var rebuildPending = false
  @ObservationIgnored private var isInFront = false
  @ObservationIgnored private var isMounted = false
  @ObservationIgnored private var generation = 0
  @ObservationIgnored private var build: Task<HubCardResult?, Never>?
  @ObservationIgnored private var settle = HubResumeSettle()
  /// The computers are waited for after a launch, where "not connected" can
  /// also mean "not dialed yet".
  @ObservationIgnored private var settlesLaunch = false
  @ObservationIgnored private var settleLimit: Task<Void, Never>?

  private init() {
    let center = NotificationCenter.default
    center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
      MainActor.assumeIsolated { self?.appLeftTheScreen() }
    }
    center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
      MainActor.assumeIsolated { self?.limitSettle() }
    }
  }

  func use(sync: SyncService, fleet: MachineFleet) {
    if self.sync !== sync { self.sync = sync }
    if self.fleet !== fleet { self.fleet = fleet }
  }

  // MARK: - Owner

  static let accountScopePrefix = "account|"

  /// Whose cards and hidden list show: the account, else the machine. The
  /// account list can show before Clerk restores the session, so its owner
  /// comes first.
  static func currentScope(sync: SyncService) -> String? {
    if let userId = AccountProjectStore.shared.activeUserId ?? AccountService.shared.identity?.userId {
      return accountScopePrefix + userId
    }
    return sync.workspaceMachineKey.map { "machine|\($0)" }
  }

  /// Called as the Hub view is made, so its first frame has the cards. Not
  /// again while it is on screen: a view may not change what it draws while it
  /// is being updated.
  func openBeforeFirstFrame(sync: SyncService) {
    guard !isMounted else { return }
    open(scope: Self.currentScope(sync: sync), sync: sync)
  }

  /// The Hub view came up, or went away with an opened project.
  func setMounted(_ mounted: Bool) {
    isMounted = mounted
    if !mounted { setInFront(false) }
  }

  /// Opens `next`'s Hub: at a launch with the cards its last run saved.
  /// Another account's cards never stay up.
  func open(scope next: String?, sync: SyncService) {
    guard !hasOpened || next != scope else { return }
    let isFirst = !hasOpened
    let leavesAccount = scope?.hasPrefix(Self.accountScopePrefix) == true
    hasOpened = true
    cancelBuild()
    if leavesAccount { clear() }
    scope = next
    HubPhoneHiddenList.shared.use(scope: next)
    openedHiddenKeys = HubPhoneHiddenList.shared.keys
    if let next, next.hasPrefix(Self.accountScopePrefix) {
      // Only an order that exists: a first one starts from the machine's
      // (`useLayout`), which is not known yet.
      let key = HubLayoutStore.accountKey(userId: String(next.dropFirst(Self.accountScopePrefix.count)))
      let saved = HubLayoutStore.load(key).order
      if !saved.isEmpty {
        layoutKey = key
        order = saved
      }
    }
    guard let next, !Self.isFixture else { return }
    // A tap from outside the app names what to open instead.
    let route = isFirst && sync.requestedWorkSessionNavigation == nil
      ? AppRestorationStore.shared.route(.hub, scope: next, as: Route.self)
      : nil
    if presentations.isEmpty, let saved = HubSavedCardsStore.read(scope: next) {
      show(saved, scope: next, sync: sync, reopening: route)
    }
    if route == .scouts { reopensScouts = true }
  }

  /// Sign-out, or another account: nothing of the last one stays, in memory or
  /// on disk.
  static func purge() {
    shared.cancelBuild()
    shared.clear()
    shared.scope = nil
    shared.hasOpened = false
    shared.purgeCount += 1
    HubSavedCardsStore.removeAll()
    hubResetFleetMergeCaches()
    hubResetPresentationMemoCache()
  }

  private func clear() {
    presentations = []
    duplicates = []
    join = HubAccountJoin()
    accountOnly = [:]
    accountProjectById = [:]
    identities = [:]
    placeLines = [:]
    folderWaits = [:]
    hiddenEntries = []
    merge = HubFleetMerge()
    filterCounts = [:]
    agentCounts = [:]
    order = []
    layoutKey = nil
    legacyOrderPending = false
    isLoaded = false
    cardsScope = nil
    rosterFilter = .all
    agentFilter = nil
    search = ""
    scroll.reset()
    chatToReopen = nil
    reopensScouts = false
    activeRoster = nil
    activeRosterProjectId = nil
    activeRosterIsOld = false
    endSettle()
  }

  /// An in-process screen fixture shows made-up projects: nothing of it is
  /// kept, and it never opens on a real owner's cards.
  nonisolated static var isFixture: Bool {
    #if DEBUG
    return ADEPreviewScreen.requested != nil
    #else
    return false
    #endif
  }

  // MARK: - Rebuilds

  /// A rebuild that a change of the data asked for: a roster delta from any
  /// computer, the fleet republishing its machines, a new row in the open
  /// project. The first runs at once; the rest within
  /// `HubRosterRebuildThrottle.interval` fold into one trailing rebuild.
  func requestRebuild() {
    // A long merge must still make progress under continuous roster traffic.
    guard build == nil else {
      rebuildPending = true
      return
    }
    throttle.request { [weak self] in self?.rebuild() }
  }

  /// A rebuild the person caused (a reorder, hiding a project, opening one, a
  /// launch they started): it shows at once and waits for no computer.
  func rebuildNow(animation: Animation? = nil) {
    endSettle()
    activeRosterIsOld = false
    rebuild(animation: animation)
  }

  /// The chat over the Hub closed. The person may have answered it, so a card
  /// of a computer that is up must not go on saying it needs them. While that
  /// computer is not back, nothing can have changed there.
  func chatClosed() {
    guard settle.isHolding, let key = openChat?.machineKey ?? sync?.workspaceMachineKey, hasAnswered(key) else { return }
    endSettle()
  }

  /// The person hid a project here or showed one again. The list a Hub opens
  /// with changes too, and that is no act of theirs.
  func hiddenListChanged() {
    if HubPhoneHiddenList.shared.keys == openedHiddenKeys { rebuild() } else { rebuildNow() }
    openedHiddenKeys = nil
  }

  /// The Hub came in front, or a project, a chat over it, or another screen
  /// did. What a build in progress was for is asked again on the way back.
  func setInFront(_ inFront: Bool) {
    isInFront = inFront
    guard !inFront else { return }
    activeRosterIsOld = activeRoster != nil
    throttle.cancel()
    cancelBuild()
  }

  private func cancelBuild() {
    rebuildPending = false
    generation += 1
    build?.cancel()
    build = nil
  }

  /// Reads the active project's rows again, off the main actor: a full
  /// sessions and lanes read on every change.
  func readActiveProject() async {
    guard let sync else { return }
    let projectId = sync.activeProjectId
    let roster = await sync.buildActiveProjectLocalRosterOffMain()
    // A read that a newer one replaced is still newer than an old one.
    guard !Task.isCancelled || (activeRosterIsOld && isInFront), sync.activeProjectId == projectId else { return }
    activeRoster = roster
    activeRosterProjectId = projectId
    activeRosterIsOld = false
    requestRebuild()
  }

  func rebuild(animation: Animation? = nil) {
    guard let sync, let fleet else { return }
    // The read of its rows is under way and builds the cards when it lands.
    if activeRosterIsOld, activeRosterProjectId == sync.activeProjectId { return }
    rebuildPending = false
    // Any rebuild covers what a pending trailing one would have done.
    throttle.didRebuild()
    let account = AccountService.shared
    let accountProjects = AccountProjectStore.shared
    // A machine whose rows do not show (off, parked, disconnected) keeps its
    // project cards but adds no chats or lanes: the counts follow what the
    // lists show.
    let workspaceListed = sync.workspaceRowState != .off
    let workspaceRosters = orderedProjects(sync.projects).map { project in
      let roster = rosterEntry(for: project, sync: sync)
      guard !workspaceListed else { return (project: project, roster: roster) }
      // No roster: the card falls back to the project's saved lane count,
      // which must not show while its work is not listed.
      var unlisted = project
      unlisted.laneCount = 0
      return (project: unlisted, roster: roster.map(hubRosterWithoutWork))
    }
    // The connected set, the open project's machines, and every DAEX Cloud
    // computer.
    let machines = fleet.machines.filter { $0.isWanted || $0.isCloud } + fleet.restingCloudMachines
    let workspaceLinkKey = sync.workspaceMachineKey
    let directory = account.machines
    let input = HubCardBuild(
      workspaceRosters: workspaceRosters,
      states: workspaceRosters.map { (sync.isActiveProject($0.project), sync.isSwitchingProject($0.project)) },
      machines: machines, workspaceLinkKey: workspaceLinkKey,
      computers: computerIndex(
        keys: Set(machines.map(\.machineKey) + [workspaceLinkKey].compactMap { $0 }),
        directory: directory, sync: sync, fleet: fleet
      ),
      governsHub: accountProjects.governsHub, live: accountProjects.liveProjects,
      removed: accountProjects.removedProjects, merged: accountProjects.mergedTargets,
      display: accountProjects.display, directory: directory, hidden: HubPhoneHiddenList.shared.keys,
      hasOwnComputer: sync.accountHasOwnComputer(directory)
    )
    generation += 1
    let started = generation
    let userId = account.identity?.userId
    let revision = accountProjects.revision
    build?.cancel()
    let worker = Task.detached(priority: .userInitiated) { input.build() }
    build = worker
    Task { @MainActor in
      guard let result = await worker.value, started == generation else { return }
      build = nil
      guard userId == account.identity?.userId, revision == accountProjects.revision,
            workspaceLinkKey == sync.workspaceMachineKey, input.hidden == HubPhoneHiddenList.shared.keys else {
        rebuild(animation: animation)
        return
      }
      if let animation {
        withAnimation(animation) { apply(result, input: input) }
      } else {
        apply(result, input: input)
      }
      if rebuildPending { requestRebuild() }
    }
  }

  private func apply(_ result: HubCardResult, input: HubCardBuild) {
    let accountProjects = AccountProjectStore.shared
    let nextJoin = result.pass?.join ?? HubAccountJoin()
    if let pass = result.pass {
      if !pass.icons.isEmpty { accountProjects.recordDisplay(pass.icons) }
      accountProjects.noteUnknownRepositories(nextJoin.unknownIdentities)
    }
    updateOrder(join: nextJoin, mergedTargets: accountProjects.mergedTargets)
    let nextDuplicates = result.pass?.duplicatePresentations ?? []
    let nextCards = keepingIcons(
      hubOrderedPresentations(result.presentations, order: order) { nextJoin.accountIdByCardId[$0] ?? $0 },
      merge: result.merge
    )
    let counted = nextCards + Self.shownDuplicates(nextDuplicates, cards: nextCards, join: nextJoin)

    // Everything waits as one value while computers come back: the cards, and
    // what taps and selection resolve them through.
    settle.settle(where: hasAnswered)
    if !settle.isHolding { endSettle() }
    guard !settle.holds(shown: presentations + duplicates, next: nextCards + nextDuplicates) else {
      // Activity has nothing from before a launch.
      if settlesLaunch { publishActivityHidden(shown: counted, result: result, input: input) }
      return
    }

    let byId = accountProjects.governsHub
      ? Dictionary(accountProjects.liveProjects.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
      : [:]
    var owners = result.merge
    owners.mergedRosters = [:]
    owners.extraProjects = []
    publishIfChanged(\.merge, owners)
    publishIfChanged(\.join, nextJoin)
    publishIfChanged(\.accountOnly, result.pass?.accountOnly ?? [:])
    publishIfChanged(\.accountProjectById, byId)
    publishIfChanged(\.identities, result.identities)
    publishIfChanged(\.placeLines, result.placeLines)
    publishIfChanged(\.folderWaits, result.folderWaits)
    publishIfChanged(\.hiddenEntries, result.hidden)
    publishIfChanged(\.duplicates, nextDuplicates)
    publishIfChanged(\.presentations, nextCards)
    publishIfChanged(\.filterCounts, Self.filterCounts(counted))
    publishIfChanged(\.agentCounts, duoAgentCounts(from: counted))
    publishIfChanged(\.isLoaded, true)
    cardsScope = scope
    placeNewProjects()
    publishActivityHidden(shown: counted, result: result, input: input)
  }

  /// The database has no icons. Until a computer has sent its projects, its
  /// cards keep the icon they had, never a letter in between.
  private func keepingIcons(_ cards: [HubProjectPresentation], merge: HubFleetMerge) -> [HubProjectPresentation] {
    let shown = Dictionary(
      presentations.compactMap { card in card.project.iconDataUrl.map { (card.project.id, $0) } },
      uniquingKeysWith: { first, _ in first }
    )
    guard !shown.isEmpty, let sync, let fleet else { return cards }
    return cards.map { card in
      guard card.project.iconDataUrl == nil, let icon = shown[card.project.id] else { return card }
      if let owner = merge.projectOwners[card.project.id] {
        guard fleet.machine(for: owner.machineKey)?.rosterAnswered != true else { return card }
      } else if sync.hasProjectCatalog {
        return card
      }
      return card.showing(name: card.project.displayName, iconDataUrl: icon)
    }
  }

  private static func filterCounts(_ presentations: [HubProjectPresentation]) -> [HubRosterFilter: Int] {
    var needsYou = 0
    var working = 0
    var waiting = 0
    var done = 0
    for presentation in presentations {
      // A project's second folders are folded into its tile; their chats count.
      done += presentation.olderChatCount
      for lane in presentation.lanes {
        for row in lane.rows {
          switch row.boardState.column {
          case .needsYou: needsYou += 1
          case .working: working += 1
          case .waiting: waiting += 1
          case .done: done += 1
          }
        }
      }
    }
    return [
      .all: needsYou + working + waiting + done,
      .needsYou: needsYou,
      .working: working,
      .waiting: waiting,
      .done: done,
    ]
  }

  /// The second folders whose project has a tile on the list; a hidden
  /// project's folders count nowhere.
  private static func shownDuplicates(
    _ duplicates: [HubProjectPresentation], cards: [HubProjectPresentation], join: HubAccountJoin
  ) -> [HubProjectPresentation] {
    guard !duplicates.isEmpty else { return [] }
    let shown = Set(cards.compactMap { join.accountIdByCardId[$0.project.id] })
    return duplicates.filter { join.duplicateCardIds[$0.project.id].map(shown.contains) ?? false }
  }

  /// The agent page's cards: the projects and the second folders of a
  /// project, so every working chat shows there.
  var overviewPresentations: [HubProjectPresentation] {
    presentations + Self.shownDuplicates(duplicates, cards: presentations, join: join)
  }

  // MARK: What a build reads

  /// Prefer the machine-wide roster for shape (all lanes/chats). For the active
  /// project, merge in the phone's local cache as a live overlay instead of
  /// replacing the roster; otherwise opening Versic collapses it to whichever
  /// small subset has hydrated locally and makes ADE's rows appear to vanish.
  private func rosterEntry(for project: MobileProjectSummary, sync: SyncService) -> RemoteRosterProject? {
    let remote = sync.rosterProject(for: project)
    var entry = remote
    if sync.isActiveProject(project), activeRosterProjectId == project.id, let activeRoster {
      entry = remote.map {
        hubMergedRoster(
          remote: $0,
          local: activeRoster,
          preserveRemoteTurnLiveness: sync.preservesRemoteTurnLiveness(forProjectId: project.id)
        )
      } ?? activeRoster
    }
    // Chats still being launched into a new lane show under that lane before
    // the roster (or the lane) knows about them.
    return hubRosterOverlayingChatLaunches(entry, project: project, launches: sync.chatLaunches(for: project))
  }

  /// The person's order first, then by name, so viewing a project never
  /// reorders the Hub.
  private func orderedProjects(_ projects: [MobileProjectSummary]) -> [MobileProjectSummary] {
    let rankById = Dictionary(order.enumerated().map { ($1, $0) }, uniquingKeysWith: { first, _ in first })
    return projects.sorted { lhs, rhs in
      switch (rankById[orderKey(lhs.id)], rankById[orderKey(rhs.id)]) {
      case let (l?, r?): return l < r
      case (.some, .none): return true
      case (.none, .some): return false
      case (.none, .none):
        return lhs.displayName.localizedCaseInsensitiveCompare(rhs.displayName) == .orderedAscending
      }
    }
  }

  /// Match the first directory row for a device, as machine(forFleetKey:)
  /// does. Address, site and name fallbacks have no account identity.
  private func computerIndex(
    keys: Set<String>, directory: [AccountMachine], sync: SyncService, fleet: MachineFleet
  ) -> [String: HubBuildComputer] {
    var byDevice: [String: AccountMachine] = [:]
    for machine in directory {
      guard let id = machine.deviceId?.folding(options: .caseInsensitive, locale: nil),
            byDevice[id] == nil else { continue }
      byDevice[id] = machine
    }
    var index: [String: HubBuildComputer] = [:]
    for key in keys {
      let machine = HiddenMachineStore.identity(fromFleetKey: key).flatMap {
        byDevice[$0.folding(options: .caseInsensitive, locale: nil)]
      }
      let usesProjectLink = key == sync.workspaceMachineKey
      let name = machine?.displayName
        ?? (usesProjectLink ? sync.workspaceMachineDisplayName : fleet.machine(for: key)?.name)
        ?? "Another computer"
      index[key] = HubBuildComputer(
        accountKey: machine?.machineKey,
        name: name,
        // Drawn (a folder's line and dim), so as the screens present it.
        reachable: usesProjectLink ? sync.presentedLink.showsLive : fleet.machine(for: key)?.state == .live,
        online: machine?.online == true,
        isCloud: sync.isCloudFleetKey(key),
        isListed: usesProjectLink || (fleet.machine(for: key)?.rowState ?? .off) != .off
      )
    }
    return index
  }

  // MARK: - Waiting for the computers

  /// Whether a computer this Hub waits for has answered or failed.
  private func hasAnswered(_ key: String) -> Bool {
    guard let sync, let fleet else { return true }
    if key == sync.workspaceMachineKey {
      switch sync.presentedLink {
      case .live:
        // A host from before the roster never answers with one.
        return sync.rosterLiveOnConnection || !(sync.rosterSupported || sync.supportsRosterFocus)
      case .resuming:
        return false
      case .offline:
        // At a launch the first dial reads the same until it ended.
        return !settlesLaunch || !sync.workspaceMachineListsWork || !sync.canReconnectToSavedHost
          || sync.workspaceDisconnectedByUser || sync.connectionState == .error || sync.lastError != nil
      }
    }
    guard let machine = fleet.machine(for: key) else {
      return !settlesLaunch || fleet.hasReadPairings
    }
    guard machine.listsWork, !machine.isParked, !machine.gaveUp else { return true }
    switch machine.state {
    case .live: return machine.rosterAnswered
    case .connecting: return false
    case .offline, .paused, .needsUpdate, .needsAttention: return true
    }
  }

  private var liveComputers: Set<String> {
    guard let sync, let fleet else { return [] }
    var keys = Set(fleet.machines.filter { $0.listsWork && $0.state == .live }.map(\.machineKey))
    if sync.presentedLink.showsLive, let key = sync.workspaceMachineKey { keys.insert(key) }
    return keys
  }

  /// Every computer that was live dials again on the way back.
  private func appLeftTheScreen() {
    if !settle.isHolding { settlesLaunch = false }
    settle.begin(waitingFor: liveComputers.union(settle.waitingFor))
    settleLimit?.cancel()
    settleLimit = nil
    save()
  }

  /// A computer that neither answers nor fails must not keep the Hub on old
  /// cards: the wait ends with the time the lists keep its rows.
  private func limitSettle() {
    settleLimit?.cancel()
    settleLimit = nil
    guard settle.isHolding, let sync else { return }
    let limit = sync.effectiveWorkListReconnectWindow
    settleLimit = Task { @MainActor [weak self] in
      try? await Task.sleep(for: .seconds(limit))
      guard !Task.isCancelled, let self, self.settle.isHolding else { return }
      self.endSettle()
      if self.isInFront { self.rebuild() }
    }
  }

  private func endSettle() {
    settle.end()
    settlesLaunch = false
    settleLimit?.cancel()
    settleLimit = nil
  }

  // MARK: - Order

  /// The key the saved order uses: the account project id when the card shows
  /// one (the same on every machine), else the card's own id.
  func orderKey(_ cardId: String) -> String {
    join.accountIdByCardId[cardId] ?? cardId
  }

  /// The order a move starts from: the saved one, else the cards as shown.
  private var currentOrder: [String] {
    order.isEmpty ? presentations.map { orderKey($0.project.id) } : order
  }

  func moveToTop(_ id: String) {
    applyOrder(hubOrderMovingToTop(currentOrder, id: id))
  }

  /// Drag-reorder: drop `draggedId` onto `targetId`, moving it into that slot.
  func move(_ draggedId: String, onto targetId: String) {
    guard let next = hubOrderMoving(currentOrder, draggedId, onto: targetId) else { return }
    applyOrder(next)
  }

  private func applyOrder(_ next: [String]) {
    withAnimation(.easeInOut(duration: 0.22)) {
      order = next
      reorder()
    }
    persistOrder()
    rebuildNow()
  }

  /// Puts the cards that are up in `order`.
  private func reorder() {
    let next = hubOrderedPresentations(presentations, order: order, orderKey: orderKey)
    if next.map(\.id) != presentations.map(\.id) { presentations = next }
  }

  /// `key`: the account when the account list decides the projects (one order
  /// for every machine), else the machine. `machineKey`: the machine's own,
  /// which the first account-wide order starts from.
  func useLayout(_ key: String?, machineKey: String?) {
    guard let key else {
      layoutKey = nil
      return
    }
    guard layoutKey != key else { return }
    layoutKey = key
    // Restore the last-known order, then place any project we've never seen.
    order = HubLayoutStore.load(key).order
    legacyOrderPending = false
    if order.isEmpty, HubLayoutStore.isAccountKey(key), let machineKey {
      order = HubLayoutStore.load(machineKey).order
      legacyOrderPending = !order.isEmpty
    }
    reorder()
    placeNewProjects()
  }

  private func updateOrder(join: HubAccountJoin, mergedTargets: [String: String]) {
    // A project merged into another on the account keeps its place as the
    // project it became.
    if let redirected = hubRedirectedOrder(order, through: mergedTargets) {
      order = redirected
      persistOrder()
    }
    if legacyOrderPending, !join.accountIdByCardId.isEmpty {
      // The order saved per machine names that machine's ids: move it to the
      // account project ids once, keeping every other id where it was.
      legacyOrderPending = false
      order = hubRedirectedOrder(order, through: join.accountIdByCardId) ?? order
      persistOrder()
    }
  }

  private func placeNewProjects() {
    guard layoutKey != nil else { return }
    // Append newly seen projects (`hubNewOrderIds`). While the order still
    // names one machine's ids, wait for the mapping.
    guard !legacyOrderPending else { return }
    let newIds = hubNewOrderIds(order: order, cards: presentations.map { orderKey($0.project.id) })
    guard !newIds.isEmpty else { return }
    order.append(contentsOf: newIds)
    persistOrder()
  }

  private func persistOrder() {
    guard let layoutKey else { return }
    HubLayoutStore.save(HubLayoutState(order: order), for: layoutKey)
  }

  // MARK: - Activity

  /// Activity counts what the Hub counts: a chat in a roster that no shown card
  /// lists (its project is hidden on this phone or removed from the account)
  /// leaves Activity, the widgets and the Live Activity too.
  /// A card none of whose chats is listed, or with no chats and not shown, is
  /// hidden: its projects on every computer go too
  /// (`SyncService.activityProjectKey`), so a chat that starts there while the
  /// Hub is not on screen stays out of Activity.
  private func publishActivityHidden(shown: [HubProjectPresentation], result: HubCardResult, input: HubCardBuild) {
    guard let sync else { return }
    var listed = Set<String>()
    func collect(_ rows: [HubChatRowPresentation]) {
      for row in rows {
        listed.insert(row.chat.id)
        collect(row.childRows)
      }
    }
    for presentation in shown {
      for lane in presentation.lanes { collect(lane.rows) }
    }
    let shownIds = Set(shown.map(\.project.id))
    var hiddenChats = Set<String>()
    var hiddenProjects = Set<String>()
    func visit(_ id: String, roster: RemoteRosterProject?, usesProjectLink: Bool) {
      let chats = roster?.chats ?? []
      for chat in chats where !listed.contains(chat.id) { hiddenChats.insert(chat.id) }
      // A shown card is never hidden, also when each of its chats is
      // archived: a new chat in it belongs in Activity.
      guard !shownIds.contains(id), !chats.contains(where: { listed.contains($0.id) }) else { return }
      if usesProjectLink {
        hiddenProjects.insert(SyncService.activityProjectKey(machineKey: input.workspaceLinkKey, projectId: id))
      }
      for location in result.merge.projectLocations[id] ?? [] {
        hiddenProjects.insert(SyncService.activityProjectKey(machineKey: location.machineKey, projectId: location.project.id))
      }
    }
    for entry in input.workspaceRosters {
      visit(entry.project.id, roster: result.merge.mergedRosters[entry.project.id] ?? entry.roster, usesProjectLink: true)
    }
    // A folder of a computer that is off is back in Activity with that computer,
    // also while the Hub is not on screen to say so.
    for extra in result.merge.extraProjects where !result.awayCardIds.contains(extra.summary.id) {
      visit(extra.summary.id, roster: extra.roster, usesProjectLink: false)
    }
    sync.setActivityHidden(chatIds: hiddenChats, projectKeys: hiddenProjects)
  }

  // MARK: - What is open over the Hub

  /// Ids only; the rest of a chat comes from the saved cards.
  private enum Route: Codable, Equatable {
    case chat(id: String, machineKey: String?)
    case scouts
  }

  func noteOpen(chat: HubChatTarget?, scouts: Bool) {
    openChat = chat
    guard !Self.isFixture else { return }
    let route: Route? = chat.map { .chat(id: $0.chat.id, machineKey: $0.machineKey) } ?? (scouts ? .scouts : nil)
    AppRestorationStore.shared.setRoute(route, for: .hub, scope: scope)
  }

  /// Hands over the chat to reopen, once.
  func takeReopening() -> HubChatTarget? {
    defer {
      chatToReopen = nil
      reopensScouts = false
    }
    return chatToReopen
  }

  // MARK: - The copy on disk

  private func save() {
    guard let scope, cardsScope == scope, isLoaded, !Self.isFixture else { return }
    let chats = HubSavedCards.chatsToKeep(in: presentations + duplicates)
    func trimmed(_ owners: [String: HubRemoteOwner]) -> [String: HubRemoteOwner] {
      owners.mapValues(HubSavedCards.trimmed)
    }
    func raw(_ counts: [HubRosterFilter: Int]) -> [String: Int] {
      Dictionary(uniqueKeysWithValues: counts.map { ($0.key.rawValue, $0.value) })
    }
    let saved = HubSavedCards(
      savedAt: Date(),
      cards: presentations.map { HubSavedCards.Card($0, keeping: chats) },
      duplicates: duplicates.map { HubSavedCards.Card($0, keeping: chats) },
      accountIds: join.accountIdByCardId,
      duplicateOf: join.duplicateCardIds,
      accountOnlyIds: Array(accountOnly.keys),
      identities: identities,
      placeLines: placeLines,
      projectOwners: trimmed(merge.projectOwners),
      projectLocations: merge.projectLocations.mapValues { $0.map(HubSavedCards.trimmed) },
      chatOwners: trimmed(merge.chatOwners.filter { chats.contains($0.key) }),
      hidden: hiddenEntries,
      filterCounts: raw(filterCounts),
      agentCounts: raw(agentCounts),
      layoutKey: layoutKey,
      workspaceLinkKey: sync?.workspaceMachineKey,
      computers: settle.waitingFor.sorted(),
      place: HubSavedCards.Place(
        rosterFilter: rosterFilter.rawValue,
        agentFilter: agentFilter?.rawValue,
        search: search,
        y: scroll.y,
        width: scroll.width,
        length: scroll.length,
        openChat: openChat.map {
          HubSavedCards.OpenChat(
            project: HubSavedCards.trimmed($0.project, keepsIcon: true),
            lane: $0.lane,
            chat: HubSavedCards.trimmed($0.chat),
            machineKey: $0.machineKey
          )
        }
      )
    )
    HubSavedCardsStore.writeBeforeSuspension(saved, scope: scope)
  }

  private func show(_ saved: HubSavedCards, scope: String, sync: SyncService, reopening route: Route?) {
    let accountProjects = AccountProjectStore.shared
    let live = accountProjects.governsHub
      ? Dictionary(accountProjects.liveProjects.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
      : [:]
    let onlyOnAccount = Set(saved.accountOnlyIds)
    let workspaceIcons = Dictionary(
      sync.projects.compactMap { project in project.iconDataUrl.map { (project.id, $0) } },
      uniquingKeysWith: { first, _ in first }
    )
    func drawn(_ card: HubSavedCards.Card) -> HubProjectPresentation? {
      let id = card.project.id
      let accountId = saved.accountIds[id] ?? (onlyOnAccount.contains(id) ? id : nil)
      let icon = card.project.iconDataUrl ?? workspaceIcons[id]
      guard let accountId else { return card.presentation(name: nil, icon: icon) }
      // The account list on disk can be newer: a removed project is gone.
      guard let project = live[accountId] else {
        return accountProjects.hasList ? nil : card.presentation(name: nil, icon: icon)
      }
      return card.presentation(
        name: project.shownName,
        icon: project.shownIcon(icon ?? accountProjects.display[accountId]?.iconDataUrl)
      )
    }
    func counts(_ raw: [String: Int]) -> [HubRosterFilter: Int] {
      Dictionary(uniqueKeysWithValues: raw.compactMap { entry in HubRosterFilter(rawValue: entry.key).map { ($0, entry.value) } })
    }
    presentations = saved.cards.compactMap(drawn)
    duplicates = saved.duplicates.compactMap(drawn)
    join.accountIdByCardId = saved.accountIds
    join.duplicateCardIds = saved.duplicateOf
    accountOnly = live.filter { onlyOnAccount.contains($0.key) }
    accountProjectById = live
    identities = saved.identities
    placeLines = saved.placeLines
    hiddenEntries = saved.hidden
    merge.projectOwners = saved.projectOwners
    merge.projectLocations = saved.projectLocations
    merge.chatOwners = saved.chatOwners
    filterCounts = counts(saved.filterCounts)
    agentCounts = counts(saved.agentCounts)
    if layoutKey == nil, let key = saved.layoutKey {
      layoutKey = key
      order = HubLayoutStore.load(key).order
    }
    isLoaded = true
    cardsScope = scope
    settlesLaunch = true
    settle.begin(waitingFor: Set(saved.computers))
    if self.sync == nil { self.sync = sync }
    limitSettle()

    let place = saved.place
    guard Date().timeIntervalSince(saved.savedAt) <= AppRestorationStore.window else { return }
    rosterFilter = HubRosterFilter(rawValue: place.rosterFilter) ?? .all
    agentFilter = place.agentFilter.flatMap(HubRosterFilter.init(rawValue:))
    search = place.search
    scroll.note(y: place.y, width: place.width, length: place.length)
    // A chat of the workspace owner is only that computer's.
    guard let chat = place.openChat, route == .chat(id: chat.chat.id, machineKey: chat.machineKey),
          chat.machineKey != nil || saved.workspaceLinkKey == sync.workspaceMachineKey
    else { return }
    chatToReopen = HubChatTarget(
      project: chat.project, lane: chat.lane, chat: chat.chat, machineKey: chat.machineKey, isRestored: true
    )
  }
}
