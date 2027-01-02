import SwiftUI

// The account's projects as Hub cards: which machine card shows which account
// project, the cards of projects no machine shows, where a local folder is,
// and the saved order (account project ids, the same on every machine).
// Pure; `HubScreen` feeds them its state on each rebuild.

/// The account project whose Location page is open over the Hub.
struct HubAccountHomeTarget: Identifiable, Equatable {
  let id: String
}

// MARK: - Pages over the Hub

extension View {
  /// The account project pages the Hub opens over itself: a project's
  /// Location page, and "Publish to GitHub". An account-only card opens the
  /// project's tabs instead (`SyncService.openAccountProjectScope`).
  func hubAccountProjectSheets(
    location: Binding<HubAccountHomeTarget?>,
    publish: Binding<AccountProject?>
  ) -> some View {
    sheet(item: location) { target in
      ProjectLocationScreen(projectId: target.id)
    }
    .sheet(item: publish) { ProjectPublishSheet(project: $0) }
  }

  /// Half height first, then full. The Duo's inner display held landscape is
  /// too short for a half sheet: it hid the page's last actions (Pull
  /// requests, Remove from ADE), so there the page opens full.
  func hubAccountPageDetents() -> some View {
    modifier(HubAccountPageDetents())
  }
}

private struct HubAccountPageDetents: ViewModifier {
  @Environment(\.duoLayout) private var duo

  func body(content: Content) -> some View {
    content.presentationDetents(duo.isWide && duo.isLandscape ? [.large] : [.medium, .large])
  }
}

// MARK: - Status line

/// What the status line and the empty grid are decided from, read from the
/// phone's state now.
@MainActor
func hubAccountStatusInputs(
  sync: SyncService,
  account: AccountService,
  list: AccountProjectStore,
  fleetMachines: [MachineFleet.Machine],
  hasCards: Bool = false,
  canAddProject: Bool
) -> HubAccountStatusInputs {
  HubAccountStatusInputs(
    governedByAccount: list.governsHub,
    listPhase: list.phase,
    listHasSavedCopy: list.hasList,
    // A project switch can re-dial, and so does a return to the app; neither
    // is a lost computer.
    workspaceLinkState: sync.isProjectSwitching ? .connected : sync.presentedConnectionState,
    workspaceOwnerDisconnected: sync.workspaceDisconnectedByUser,
    workspaceUpdatingLine: sync.workspaceUpdatingLine,
    // The machine attached, or the one a connect in flight or just failed
    // targeted (the header pill names the same one).
    workspaceMachineName: sync.workspaceMachineAccountName
      ?? sync.connectAttemptTarget.flatMap {
        accountMachinePresentationName(hostIdentity: $0.machineIdentity, fallback: $0.machineName, machines: account.machines)
      },
    workspaceLastSeen: hubAccountRelativeTime(epochMs: account.machine(forFleetKey: sync.workspaceMachineKey)?.lastSeenAt),
    // A fleet key (`machine:<id>`), so the fleet-key check, not the account-key one.
    workspaceLinkIsCloud: sync.isCloudFleetKey(sync.workspaceMachineKey),
    anyFleetMachineLive: fleetMachines.contains { $0.state == .live },
    anyFleetMachineConnecting: fleetMachines.contains { $0.isWanted && $0.state == .connecting },
    hasPairedComputer: sync.canReconnectToSavedHost || !fleetMachines.isEmpty,
    // The person's own computers: ADE Cloud computers do not count.
    accountHasComputers: sync.accountHasOwnComputer(account.machines),
    hasCards: hasCards,
    canAddProject: canAddProject
  )
}

// MARK: - Join input

/// The cards as the account join sees them: each card's GitHub address and
/// every machine folder behind it, by account machine key and registry id.
/// `accountMachineKey` maps a phone (fleet) key to its account machine key.
func hubAccountJoinCards(
  projectLink: [(project: MobileProjectSummary, roster: RemoteRosterProject?)],
  merge: HubFleetMerge,
  workspaceAccountKey: String?,
  accountMachineKey: (String) -> String?
) -> [HubAccountJoinCard] {
  func locationRefs(_ cardId: String) -> [HubAccountCopyRef] {
    (merge.projectLocations[cardId] ?? []).compactMap { location in
      accountMachineKey(location.machineKey).map { HubAccountCopyRef(accountMachineKey: $0, checkoutId: location.project.id) }
    }
  }
  var cards = projectLink.map { entry in
    HubAccountJoinCard(
      cardId: entry.project.id,
      repoIdentity: workRepoIdentity(owner: entry.project.repoOwner, name: entry.project.repoName)
        ?? hubRepoIdentity(originUrl: entry.roster?.repoOriginUrl),
      copies: (workspaceAccountKey.map { [HubAccountCopyRef(accountMachineKey: $0, checkoutId: entry.project.id)] } ?? [])
        + locationRefs(entry.project.id),
      accountProjectId: merge.accountIdByCardId[entry.project.id]
    )
  }
  cards += merge.extraProjects.map { extra in
    HubAccountJoinCard(
      cardId: extra.summary.id,
      repoIdentity: hubRepoIdentity(originUrl: extra.roster.repoOriginUrl),
      copies: locationRefs(extra.summary.id),
      accountProjectId: merge.accountIdByCardId[extra.summary.id]
    )
  }
  return cards
}

// MARK: - The card pass

/// The machine cards after the account list had its say.
struct HubAccountCardPass {
  /// One card per live account project, in no set order: a machine's card
  /// when a reachable machine shows the project, else an account-only card.
  /// Projects hidden on this phone are left out.
  var presentations: [HubProjectPresentation]
  /// Machine cards that show no account project (a folder with no GitHub
  /// repository, or one the account does not list). They join the same list.
  var localPresentations: [HubProjectPresentation]
  /// Cards of a project another card already shows. Not listed; their agents
  /// still count on the agent page.
  var duplicatePresentations: [HubProjectPresentation]
  var join: HubAccountJoin
  /// Account projects no reachable machine shows, by card id (the project id).
  var accountOnly: [String: AccountProject]
  /// The icon each joined card shows now, kept for when no machine is
  /// reachable (`AccountProjectStore.recordDisplay`).
  var icons: [String: AccountProjectDisplay]
}

/// Pure: match each card to its account project, hide cards of removed
/// projects, add a card for every project no machine shows, and name each
/// joined card by the account. Only an unset icon falls back to a machine.
/// The account list is the one source of the main list. A
/// project hidden on this phone (`hiddenOnPhone`) gets no card.
func hubAccountCardPass(
  presentations: [HubProjectPresentation],
  cards: [HubAccountJoinCard],
  live: [AccountProject],
  removed: [AccountProject],
  merged: [String: String],
  display: [String: AccountProjectDisplay],
  hiddenOnPhone: Set<String> = [],
  /// The account has a computer of the person's own (not ADE Cloud).
  hasOwnComputer: Bool = true
) -> HubAccountCardPass {
  let join = hubJoinAccountProjects(cards: cards, live: live, removed: removed, merged: merged)
  let shown = presentations.filter { !join.hiddenCardIds.contains($0.project.id) }
  var icons: [String: AccountProjectDisplay] = [:]
  for presentation in shown {
    guard let accountId = join.accountIdByCardId[presentation.project.id] else { continue }
    // A machine that sends no icon (an older brain that cannot make one) must
    // not erase the icon another machine showed: the cache is what the card
    // falls back to below, and what an offline project shows.
    // Two cards of one project: a later one with no icon keeps this pass's.
    icons[accountId] = AccountProjectDisplay(
      iconDataUrl: presentation.project.iconDataUrl
        ?? icons[accountId]?.iconDataUrl
        ?? display[accountId]?.iconDataUrl
    )
  }
  let projectsById = Dictionary(live.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
  var main: [HubProjectPresentation] = []
  var local: [HubProjectPresentation] = []
  var duplicates: [HubProjectPresentation] = []
  for presentation in shown {
    let cardId = presentation.project.id
    if let accountId = join.accountIdByCardId[cardId], let accountProject = projectsById[accountId] {
      guard !hiddenOnPhone.contains(hubHiddenAccountKey(accountId)) else { continue }
      main.append(presentation.showing(
        name: accountProject.shownName,
        iconDataUrl: accountProject.shownIcon(presentation.project.iconDataUrl ?? display[accountId]?.iconDataUrl)
      ))
    } else if join.duplicateCardIds[cardId] != nil {
      duplicates.append(presentation)
    } else {
      local.append(presentation)
    }
  }
  var accountOnly: [String: AccountProject] = [:]
  for project in join.unmatchedProjects where !hiddenOnPhone.contains(hubHiddenAccountKey(project.id)) {
    accountOnly[project.id] = project
    var summary = hubAccountProjectSummary(project, display: display[project.id])
    summary.displayName = project.shownName
    summary.iconDataUrl = project.shownIcon(summary.iconDataUrl)
    main.append(HubProjectPresentation(
      project: summary,
      isActive: false,
      isSwitching: false,
      isLoading: false,
      laneCount: 0,
      chatCount: 0,
      lanes: [],
      note: hubAccountProjectNote(hasOwnComputer: hasOwnComputer)
    ))
  }
  return HubAccountCardPass(
    presentations: main,
    localPresentations: local,
    duplicatePresentations: duplicates,
    join: join,
    accountOnly: accountOnly,
    icons: icons
  )
}

// MARK: - Where a local folder is

/// A computer that holds a card's folder.
struct HubFolderHolder: Equatable {
  /// The account machine key when the account knows the computer, else the
  /// phone's key for it.
  let key: String
  let name: String
  /// The computer the phone is on.
  let usesProjectLink: Bool
  /// The phone has a live link to it now.
  let reachable: Bool
  /// Reachable, or online on the account.
  let online: Bool
  /// It can come back: one of the person's own computers on the account.
  /// A computer that left the account, or a sleeping DAEX Cloud one, cannot
  /// show its loose folders again from here.
  let canReturn: Bool
  /// Its rows show in Work and Lanes (`MachineRowState`).
  let isListed: Bool
  let isCloud: Bool

  /// Use the same visibility policy for each owner.
  var keepsCard: Bool { reachable || isListed }
}

/// The computer the folder of a card needs, when no other computer that
/// answers has it.
enum HubFolderWait: Equatable {
  /// The computer the phone is on.
  case projectLink
  /// Another one, which is being dialed.
  case other
}

/// Pure: the quiet line under a project that lives in a folder only, with no
/// repository on the account: "Local folder" on the computer the phone is on,
/// "Only on Studio Mac" on another one, or when it does not answer.
func hubLocalPlaceLine(_ holders: [HubFolderHolder]) -> String {
  if holders.isEmpty || holders.contains(where: { $0.usesProjectLink && $0.reachable }) { return "Local folder" }
  let online = holders.filter(\.online)
  var seen = Set<String>()
  let names = (online.isEmpty ? holders : online).map(\.name).filter { seen.insert($0).inserted }
  return "Only on \(hubRemovalNames(names))"
}

/// Pure: what the card of a folder waits for (`HubFolderWait`). A copy on
/// DAEX Cloud always opens, asleep too.
func hubFolderWait(_ holders: [HubFolderHolder]) -> HubFolderWait? {
  guard !holders.isEmpty,
        !holders.contains(where: { $0.isCloud || ($0.reachable && !$0.usesProjectLink) }) else { return nil }
  return holders.contains(where: \.usesProjectLink) ? .projectLink : .other
}

/// Pure: the same line for a local project of the account that no computer
/// shows the phone now.
func hubLocalPlaceLine(_ project: AccountProject, machines: [AccountMachine]) -> String {
  guard let owner = machines.first(where: { $0.machineKey == project.localMachineKey }) else { return "Only on the original computer" }
  return "Only on \(owner.presentedName)"
}

// MARK: - Saved order

/// Pure: the saved order with each id that `map` names replaced (a merged
/// project by the one it became, a machine's folder id by its account
/// project), keeping the first place of each id. Nil when no id changes.
func hubRedirectedOrder(_ order: [String], through map: [String: String]) -> [String]? {
  guard order.contains(where: { map[$0] != nil }) else { return nil }
  var seen = Set<String>()
  return order.map { map[$0] ?? $0 }.filter { seen.insert($0).inserted }
}

/// Pure: every card in one list, the most recently used first, then by name.
/// The saved order goes over this (`hubOrderedPresentations`).
func hubRecentFirst(_ presentations: [HubProjectPresentation], addedAt: [String: Double]) -> [HubProjectPresentation] {
  guard presentations.count > 1 else { return presentations }
  var keys: [(index: Int, used: String)] = []
  keys.reserveCapacity(presentations.count)
  for index in presentations.indices {
    let presentation = presentations[index]
    // ISO times sort as text; parsing every chat's would cost far more.
    var used = presentation.project.lastOpenedAt ?? ""
    for lane in presentation.lanes {
      for row in lane.rows {
        if let at = row.chat.lastActivityAt, at > used { used = at }
      }
    }
    if used.isEmpty, let added = addedAt[presentation.project.id] {
      used = Date(timeIntervalSince1970: added / 1000).formatted(.iso8601)
    }
    keys.append((index: index, used: used))
  }
  keys.sort { lhs, rhs in
    if lhs.used != rhs.used { return lhs.used > rhs.used }
    return presentations[lhs.index].project.displayName.localizedCaseInsensitiveCompare(
      presentations[rhs.index].project.displayName
    ) == .orderedAscending
  }
  var ordered: [HubProjectPresentation] = []
  ordered.reserveCapacity(presentations.count)
  for key in keys { ordered.append(presentations[key.index]) }
  return ordered
}

/// Pure: one order for every card. The saved order comes first; the rest
/// keep the order they came in (`hubRecentFirst`).
func hubOrderedPresentations(
  _ presentations: [HubProjectPresentation],
  order: [String],
  orderKey: (String) -> String
) -> [HubProjectPresentation] {
  let rankById = Dictionary(order.enumerated().map { ($1, $0) }, uniquingKeysWith: { first, _ in first })
  return presentations.enumerated().sorted { lhs, rhs in
    switch (rankById[orderKey(lhs.element.project.id)], rankById[orderKey(rhs.element.project.id)]) {
    case let (l?, r?): return l < r
    case (.some, .none): return true
    case (.none, .some): return false
    case (.none, .none): return lhs.offset < rhs.offset
    }
  }.map(\.element)
}

/// Pure: the order with `id` first.
func hubOrderMovingToTop(_ order: [String], id: String) -> [String] {
  [id] + order.filter { $0 != id }
}

/// Pure: the order with `draggedId` moved into `targetId`'s slot (the end
/// when the order does not name the target). Nil when nothing moves.
func hubOrderMoving(_ order: [String], _ draggedId: String, onto targetId: String) -> [String]? {
  guard draggedId != targetId, let from = order.firstIndex(of: draggedId) else { return nil }
  var next = order
  next.remove(at: from)
  next.insert(draggedId, at: next.firstIndex(of: targetId) ?? next.count)
  return next
}

/// Pure: the cards the order does not name yet, in the order they show. Ids
/// are never dropped: a short disconnect can empty the roster for a moment.
func hubNewOrderIds(order: [String], cards: [String]) -> [String] {
  var seen = Set(order)
  return cards.filter { seen.insert($0).inserted }
}

/// The hub's saved layout: the user's manual project order. Persisted to the
/// App Group so opening a project and returning restores the hub exactly.
/// (Older saves also carry collapse keys from the list layout; decoding
/// ignores them.)
struct HubLayoutState: Codable, Equatable {
  var order: [String] = []
}

enum HubLayoutStore {
  private static let accountPrefix = "account|"

  /// The account-wide order (v2): account project ids, the same on every
  /// machine. The per-machine orders (v1) stay as they were.
  static func accountKey(userId: String) -> String { accountPrefix + userId }

  static func isAccountKey(_ key: String) -> Bool { key.hasPrefix(accountPrefix) }

  private static let accountDefaultsKeyPrefix = "ade.hub.layout.v2|"

  /// The account-wide orders (account project ids) of every account but
  /// `keepingUserId`; nil removes all of them.
  static func removeAccountLayouts(keepingUserId: String?) {
    let kept = keepingUserId.map { accountDefaultsKeyPrefix + $0 }
    for key in ADESharedContainer.defaults.dictionaryRepresentation().keys
      where key.hasPrefix(accountDefaultsKeyPrefix) && key != kept
    {
      ADESharedContainer.defaults.removeObject(forKey: key)
    }
  }

  static func removeAccountLayout(userId: String) {
    ADESharedContainer.defaults.removeObject(forKey: accountDefaultsKeyPrefix + userId)
  }

  private static func defaultsKey(_ connectionKey: String) -> String {
    if isAccountKey(connectionKey) {
      return "ade.hub.layout.v2|\(connectionKey.dropFirst(accountPrefix.count))"
    }
    return "ade.hub.layout.v1|\(connectionKey)"
  }

  static func load(_ connectionKey: String) -> HubLayoutState {
    guard let data = ADESharedContainer.defaults.data(forKey: defaultsKey(connectionKey)),
          let state = try? JSONDecoder().decode(HubLayoutState.self, from: data)
    else { return HubLayoutState() }
    return state
  }

  static func save(_ state: HubLayoutState, for connectionKey: String) {
    guard let data = try? JSONEncoder().encode(state) else { return }
    ADESharedContainer.defaults.set(data, forKey: defaultsKey(connectionKey))
  }
}

// MARK: - Background card rebuild

struct HubBuildComputer {
  let accountKey: String?
  let name: String
  let reachable: Bool
  /// Online on the account, also when the phone has no link to it.
  var online = false
  var isCloud = false
  /// Its rows show in Work and Lanes (`MachineRowState`).
  var isListed = true
}

struct HubCardResult {
  let merge: HubFleetMerge
  let presentations: [HubProjectPresentation]
  let pass: HubAccountCardPass?
  let identities: [String: String]
  /// Card id -> "Local folder" or "Only on <computer>", for a project that
  /// lives in a folder only.
  let placeLines: [String: String]
  /// Card id -> the computer its folder needs. None for an account project.
  let folderWaits: [String: HubFolderWait]
  /// Folders left out because their computer is off, not because the person
  /// hid or removed them.
  let awayCardIds: Set<String>
  let hidden: [HubHiddenEntry]
}

struct HubCardBuild {
  let workspaceRosters: [(project: MobileProjectSummary, roster: RemoteRosterProject?)]
  let states: [(active: Bool, switching: Bool)]
  let machines: [MachineFleet.Machine]
  let workspaceLinkKey: String?
  let computers: [String: HubBuildComputer]
  let governsHub: Bool
  let live: [AccountProject]
  let removed: [AccountProject]
  let merged: [String: String]
  let display: [String: AccountProjectDisplay]
  let directory: [AccountMachine]
  let hidden: Set<String>
  let hasOwnComputer: Bool

  func build() -> HubCardResult? {
    guard !Task.isCancelled else { return nil }
    // Only machines that are connected (the user's set or the open project's):
    // a disconnected machine's last roster would keep its projects on the hub
    // (and hide the no-machine state).
    // Signed in, the account decides which folders are one project.
    let resolver: HubAccountResolver? = governsHub
      ? hubAccountResolver(
          live: live,
          removed: removed,
          merged: merged,
          accountMachineKey: { computers[$0]?.accountKey }
        )
      : nil
    let merge = hubMergeFleetRosters(
      projectLink: workspaceRosters,
      // An asleep ADE Cloud computer lists its saved work too, also when this
      // phone never connected to it, when no other computer is connected, and
      // when it was paired for a project that is no longer open.
      machines: machines.map(hubMachineWithListedWork),
      resolver: resolver,
      workspaceMachineKey: workspaceLinkKey
    )
    guard !Task.isCancelled else { return nil }
    var nextPresentations = zip(workspaceRosters, states).map { entry, state in
      buildHubProjectPresentation(
        project: entry.project,
        roster: merge.mergedRosters[entry.project.id] ?? entry.roster,
        isActive: state.active,
        isSwitching: state.switching
      )
    }
    nextPresentations += merge.extraProjects.map { extra in
      buildHubProjectPresentation(
        project: extra.summary,
        roster: extra.roster,
        isActive: false,
        isSwitching: false
      )
    }

    // The account list: match each card to its account project, hide cards of
    // removed projects, and add a card for every project no machine shows.
    var accountPass: HubAccountCardPass?
    var hiddenMatched: [HubHiddenEntry] = []
    var placeLines: [String: String] = [:]
    var folderWaits: [String: HubFolderWait] = [:]
    var awayCardIds = Set<String>()
    /// The computers that hold a card's folder: its owner first, then the
    /// folded copies.
    func holders(_ cardId: String) -> [HubFolderHolder] {
      var found: [HubFolderHolder] = []
      merge.visitFolders(cardId, workspaceLinkKey: workspaceLinkKey) { phone, _ in
        guard let phone, let computer = computers[phone] else { return }
        let key = computer.accountKey ?? phone
        guard !found.contains(where: { $0.key == key }) else { return }
        found.append(HubFolderHolder(
          key: key,
          name: computer.name,
          usesProjectLink: phone == workspaceLinkKey,
          reachable: computer.reachable,
          online: computer.reachable || computer.online,
          // The computer list did not load yet: keep what the phone shows.
          canReturn: !computer.isCloud && (computer.accountKey != nil || directory.isEmpty),
          isListed: computer.isListed,
          isCloud: computer.isCloud
        ))
      }
      return found
    }
    // Owner first, then folded copies. Extra cards have synthetic ids, so
    // use the owner's checkout id for both legacy and stable hide keys.
    func folderHiddenKeys(_ cardId: String) -> Set<String> {
      guard !hidden.isEmpty else { return [] }
      var matches = Set<String>()
      merge.visitFolders(cardId, workspaceLinkKey: workspaceLinkKey) { phone, checkout in
        let key = phone.flatMap { computers[$0]?.accountKey } ?? phone ?? "focused"
        let stable = hubHiddenFolderKey(computerKey: phone ?? key, projectId: checkout)
        if hidden.contains(stable) { matches.insert(stable) }
        if key != phone {
          let legacy = hubHiddenFolderKey(computerKey: key, projectId: checkout)
          if hidden.contains(legacy) { matches.insert(legacy) }
        }
      }
      return matches
    }
    let cards = hubAccountJoinCards(
      projectLink: workspaceRosters,
      merge: merge,
      workspaceAccountKey: workspaceLinkKey.flatMap { computers[$0]?.accountKey },
      accountMachineKey: { computers[$0]?.accountKey }
    )
    // Each card's GitHub `owner/name`: the folder's own, else its roster's
    // origin (a card from another computer's roster has only that). The page
    // shows it, so never the address of a project we host.
    var identities: [String: String] = [:]
    for card in cards {
      if let identity = card.repoIdentity, hostedRepoIdentity(originUrl: identity) == nil { identities[card.cardId] = identity }
    }
    for presentation in nextPresentations {
      if let slug = presentation.project.hubRepositorySlug { identities[presentation.project.id] = slug }
    }
    guard !Task.isCancelled else { return nil }
    if governsHub {
      // One card per account project, whatever the machines show, and one per
      // folder that is no account project, all in the same list.
      let pass = hubAccountCardPass(
        presentations: nextPresentations,
        cards: cards,
        live: live,
        removed: removed,
        merged: merged,
        display: display,
        hiddenOnPhone: hidden,
        hasOwnComputer: hasOwnComputer
      )
      nextPresentations = pass.presentations
      accountPass = pass
      for project in live where project.storageKind == "local" {
        placeLines[project.id] = hubLocalPlaceLine(project, machines: directory)
      }
      for (cardId, accountId) in pass.join.accountIdByCardId where placeLines[accountId] != nil {
        let holding = holders(cardId)
        if !holding.isEmpty { placeLines[cardId] = hubLocalPlaceLine(holding) }
      }
      for project in live where hidden.contains(hubHiddenAccountKey(project.id)) {
        hiddenMatched.append(HubHiddenEntry(key: hubHiddenAccountKey(project.id), name: project.shownName, computerKey: nil))
      }
      for presentation in pass.localPresentations {
        // A throwaway folder in a temp location is no project anyone returns to.
        if hubIsSystemTempPath(presentation.project.rootPath) { continue }
        // A computer that left the account, or a sleeping cloud one, does not
        // keep its folders in the list.
        let cardId = presentation.project.id
        let all = holders(cardId)
        let holding = all.filter { $0.reachable || $0.canReturn }
        guard let first = holding.first(where: \.reachable) ?? holding.first else { continue }
        let keys = folderHiddenKeys(cardId)
        if let key = keys.sorted().first {
          hiddenMatched.append(HubHiddenEntry(key: key, name: presentation.project.displayName, computerKey: first.key, keys: keys))
        } else if holding.contains(where: \.keepsCard) {
          placeLines[cardId] = hubLocalPlaceLine(holding)
          folderWaits[cardId] = hubFolderWait(all)
          nextPresentations.append(presentation)
        } else {
          awayCardIds.insert(cardId)
        }
      }
    } else {
      // The machine-only Hub (signed out, or an older server): every folder
      // is a card, less the ones removed from this list.
      nextPresentations = nextPresentations.filter { presentation in
        let cardId = presentation.project.id
        let keys = folderHiddenKeys(cardId)
        if let key = keys.sorted().first {
          hiddenMatched.append(HubHiddenEntry(key: key, name: presentation.project.displayName, computerKey: nil, keys: keys))
          return false
        }
        guard identities[cardId] == nil else { return true }
        let holding = holders(cardId)
        guard holding.isEmpty || holding.contains(where: \.keepsCard) else {
          awayCardIds.insert(cardId)
          return false
        }
        placeLines[cardId] = hubLocalPlaceLine(holding)
        folderWaits[cardId] = hubFolderWait(holding)
        return true
      }
    }
    nextPresentations = hubRecentFirst(
      nextPresentations,
      addedAt: Dictionary(live.map { ($0.id, $0.addedAt) }, uniquingKeysWith: { first, _ in first })
    )

    hiddenMatched.sort { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
    return HubCardResult(
      merge: merge, presentations: nextPresentations, pass: accountPass,
      identities: identities, placeLines: placeLines, folderWaits: folderWaits,
      awayCardIds: awayCardIds, hidden: hiddenMatched
    )
  }
}
