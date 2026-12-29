import Foundation

// The Work tab's cross-machine rows: the
// open project plus the SAME repository's chats in every other checkout, on
// this and every other paired machine, the way the desktop Work board unions machines
// (`crossMachineLanes.ts`). Checkouts match by `fleetProjectsMatch`, the
// same rule as the Hub.

/// One other checkout of the open repository, as its machine's roster
/// reports it. Another folder on the workspace owner is one too, under that
/// machine's own key (`SyncService.workspaceMachineOtherCheckouts`).
struct WorkRemoteMachineRepo: Equatable, Identifiable {
  let machineKey: String
  let machineName: String
  let projectId: String
  let rootPath: String?
  let lanes: [RemoteRosterLane]
  let chats: [RemoteRosterChat]

  /// One checkout: a machine can hold several of the repository.
  var id: String { "\(machineKey)|\(projectId)" }

  /// The project id a command for this checkout carries: routed to its machine.
  var markedProjectId: String {
    syncFleetMarkedProjectId(machineKey: machineKey, projectId: projectId)
  }
}

/// `owner/name`, lowercased, from a git origin URL in any common form:
/// `https://github.com/Owner/Repo.git`, `git@github.com:Owner/Repo.git`,
/// `ssh://git@host/owner/repo`. Nil when the URL has no owner and name.
func workRepoIdentity(originUrl: String?) -> String? {
  guard let raw = originUrl, !raw.isEmpty else { return nil }
  var value: Substring = (raw.first?.isWhitespace == true || raw.last?.isWhitespace == true)
    ? Substring(raw.trimmingCharacters(in: .whitespacesAndNewlines))
    : raw[...]
  guard !value.isEmpty else { return nil }
  if value.last == "/" { value = value.dropLast() }
  if value.count >= 4 {
    let suffixStart = value.index(value.endIndex, offsetBy: -4)
    if value[suffixStart...].caseInsensitiveCompare(".git") == .orderedSame {
      value = value[..<suffixStart]
    }
  }
  if let schemeEnd = value.range(of: "://") {
    let rest = value[schemeEnd.upperBound...]
    guard let slash = rest.firstIndex(of: "/") else { return nil }
    value = rest[rest.index(after: slash)...]
  } else if let colon = value.firstIndex(of: ":") {
    // scp-like `user@host:owner/repo`
    value = value[value.index(after: colon)...]
  }
  var end = value.endIndex
  var second: Substring?
  var first: Substring?
  while end > value.startIndex {
    while end > value.startIndex && value[value.index(before: end)] == "/" {
      end = value.index(before: end)
    }
    guard end > value.startIndex else { break }
    var start = end
    while start > value.startIndex && value[value.index(before: start)] != "/" {
      start = value.index(before: start)
    }
    if second == nil {
      second = value[start..<end]
    } else {
      first = value[start..<end]
      break
    }
    end = start
  }
  guard let owner = first, let repo = second else { return nil }
  return "\(owner)/\(repo)".lowercased()
}

func workRepoIdentity(owner: String?, name: String?) -> String? {
  guard let owner = owner?.trimmingCharacters(in: .whitespacesAndNewlines), !owner.isEmpty,
        let name = name?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty
  else { return nil }
  return "\(owner)/\(name)".lowercased()
}

/// Whether two checkouts on different machines are the same project. Known
/// origins decide. The folder name decides only when one side has no origin
/// (hosts before the fleet release send none), so two different repositories
/// that share a folder name never merge.
func fleetProjectsMatch(
  identity lhsIdentity: String?,
  folder lhsFolder: String?,
  otherIdentity rhsIdentity: String?,
  otherFolder rhsFolder: String?
) -> Bool {
  if let lhsIdentity, let rhsIdentity { return lhsIdentity == rhsIdentity }
  guard let lhsFolder, let rhsFolder else { return false }
  return lhsFolder == rhsFolder
}

/// Lane ids of another machine live in the list under a namespaced id, so a
/// lane never merges with an open-checkout lane (or another machine's).
/// `checkoutProjectId` names the lane's checkout too, for a lane id that two
/// copies of the project on that machine have (`SyncCopyLaneIds`).
func workRemoteLaneId(machineKey: String, laneId: String, checkoutProjectId: String? = nil) -> String {
  let tagged = "\(workRemoteLaneIdPrefix)\(machineKey)|\(laneId)"
  return checkoutProjectId.map { "\(tagged)\(workRemoteLaneCheckoutSeparator)\($0)" } ?? tagged
}

private let workRemoteLaneIdPrefix = "fleet|"
private let workRemoteLaneCheckoutSeparator: Character = "\u{1}"

/// Whether a lane id is another machine's namespaced lane id.
func isWorkRemoteLaneId(_ laneId: String) -> Bool {
  laneId.hasPrefix(workRemoteLaneIdPrefix)
}

/// What a namespaced lane id says.
struct WorkRemoteLaneRef: Equatable {
  let machineKey: String
  /// The lane's id on its machine.
  let laneId: String
  /// The project of the checkout the id names, when it names one.
  var checkoutProjectId: String?
}

/// The parts of a namespaced lane id, or nil for an open-checkout lane id.
func workParseRemoteLaneId(_ laneId: String) -> WorkRemoteLaneRef? {
  guard laneId.hasPrefix(workRemoteLaneIdPrefix) else { return nil }
  let rest = laneId.dropFirst(workRemoteLaneIdPrefix.count)
  guard let bar = rest.firstIndex(of: "|") else { return nil }
  let machineKey = String(rest[..<bar])
  let lane = rest[rest.index(after: bar)...]
  let separator = lane.firstIndex(of: workRemoteLaneCheckoutSeparator)
  let plain = String(lane[..<(separator ?? lane.endIndex)])
  guard !machineKey.isEmpty, !plain.isEmpty else { return nil }
  let projectId = separator.map { String(lane[lane.index(after: $0)...]) }
  return WorkRemoteLaneRef(machineKey: machineKey, laneId: plain, checkoutProjectId: projectId.flatMap(nonEmptyTrimmed))
}

/// The machine name of another machine's namespaced lane id, for a picker
/// entry ("main — Studio"). Nil for an open-checkout lane or an unknown
/// machine.
func workRemoteLaneMachineName(_ laneId: String, options: [WorkMachineFilterOption]) -> String? {
  guard let machineKey = workParseRemoteLaneId(laneId)?.machineKey else { return nil }
  return options.first { $0.id == machineKey || $0.machineKeys.contains(machineKey) }?.name
}

/// The computer a Work row's session runs on, for the row's long-press menu.
/// Rows never name it; the menu, the chat header and the prompt box do.
func workSessionMachineName(laneId: String, options: [WorkMachineFilterOption]) -> String? {
  if let remote = workRemoteLaneMachineName(laneId, options: options) { return remote }
  guard workParseRemoteLaneId(laneId) == nil else { return nil }
  return options.first { $0.id == workOpenCheckoutFilterId || $0.machineKeys.contains(workOpenCheckoutFilterId) }?.name
}

/// The Work row of a chat on another machine: its lane's own name, as desktop
/// shows it (a machine name is not part of a title; the chat header and the
/// Machine filter say where it is), under that machine's lane id, so opening
/// it routes to that machine.
func workRemoteChatRow(
  _ chat: RemoteRosterChat,
  in repo: WorkRemoteMachineRepo,
  laneById: [String: RemoteRosterLane]? = nil,
  copyLaneIds: SyncCopyLaneIds? = nil
) -> TerminalSessionSummary {
  let laneName = (laneById?[chat.laneId] ?? repo.lanes.first { $0.id == chat.laneId })?.name ?? "Lane"
  var session = chat.asTerminalSessionSummary(laneName: laneName)
  let tagged = workRemoteLaneId(machineKey: repo.machineKey, laneId: chat.laneId)
  session.laneId = copyLaneIds?.laneId(tagged, in: repo) ?? tagged
  session.checkoutProjectId = repo.projectId
  return session
}

/// The copy of a project a Work row is in. A chat id says it alone only while
/// no folder was copied with its `.ade`.
struct WorkSessionCopy: Equatable {
  /// Nil while no computer is workspace.
  var machineKey: String?
  /// The open project, whose rows have plain lane ids.
  var isOpenProject: Bool
  /// Another copy's project; nil when the row does not say which.
  var projectId: String?

  /// Whether rows of the two can be in one list of a chat's subagents: a copy
  /// that is not known counts as the same one.
  func mayBe(_ other: WorkSessionCopy) -> Bool {
    machineKey == other.machineKey && isOpenProject == other.isOpenProject
      && (projectId == nil || other.projectId == nil || projectId == other.projectId)
  }
}

func workSessionCopy(_ session: TerminalSessionSummary, workspaceMachineKey: String?) -> WorkSessionCopy {
  guard let lane = workParseRemoteLaneId(session.laneId) else {
    return WorkSessionCopy(machineKey: workspaceMachineKey, isOpenProject: true)
  }
  return WorkSessionCopy(
    machineKey: lane.machineKey,
    isOpenProject: false,
    projectId: lane.checkoutProjectId ?? session.checkoutProjectId
  )
}

/// The other machines' checkouts of the repository `identity`: every one of
/// them, each machine's main one first.
///
/// A machine can register the same repository more than once (a second clone,
/// a sandbox copy). The Hub draws all of them as one card, so a chat of a clone
/// that is left out here is on no screen. Each checkout is its own entry with
/// its own project id and folder, and a row's commands go to the entry it came
/// from (`SyncRemoteMachineChat`, `SyncService.remoteLaneRepo(laneId:)`).
///
/// The first entry of a machine is where new work goes
/// (`SyncService.remoteLaneRepo(machineKey:)`): the account's main copy
/// (Location shows it as "Used for new lanes"), else the one desktop routes to
/// (`pickLiveCheckout` in `apps/desktop/src/shared/crossMachineHandoff.ts`):
/// the most recently opened, roster order on a tie, an account copy before a
/// folder that matches only by address. The others follow in roster order. The
/// roster already leaves out projects DAEX registered on its own
/// (`catalogVisibility == "system"`).
///
/// `account` names the folders the account knows as copies of the project:
/// they match even when the computer still names the repository by an old
/// GitHub address. An address match on another GitHub host does not count for
/// an account project. A folder that matches by its name alone is never a
/// second checkout: two unrelated folders can share a name.
func workRemoteMachineRepos(
  machines: [MachineFleet.Machine],
  identity: String?,
  folderKey: String? = nil,
  account: WorkAccountCopies? = nil
) -> [WorkRemoteMachineRepo] {
  guard identity != nil || folderKey != nil || account != nil else { return [] }
  var repos: [WorkRemoteMachineRepo] = []
  repos.reserveCapacity(machines.count)
  for machine in machines {
    let copies = account?.onMachine(machine.machineKey) ?? (ids: [], main: nil)
    let needsSavedProjectsCompare = machine.usesSavedProjects || machine.rosterRevision == 0
    let memoKey = WorkRemoteRepoMemoKey(
      machineKey: machine.machineKey,
      machineName: machine.name,
      connectionIncarnation: machine.connectionIncarnation,
      rosterRevision: machine.rosterRevision,
      projectCount: machine.projects.count,
      savedProjects: needsSavedProjectsCompare ? machine.projects : nil,
      identity: identity,
      folderKey: folderKey,
      accountHost: account?.host,
      accountIdentities: account?.identities,
      copyIds: copies.ids,
      mainCopy: copies.main
    )
    let entry = workRemoteRepoMemo.value(
      id: machine.machineKey,
      key: memoKey,
      isFresh: { $0.liveMetaRevision == machine.liveMetaRevision }
    ) {
      // Keep checkout selection memoized on the structural key so a
      // `liveMetaRevision` advance only refreshes the matched projects' chats
      // without matching every project on the machine again.
      let matchedRefs = workRemoteCheckoutMemo.value(id: machine.machineKey, key: memoKey) {
        let matched = workMatchedCheckouts(
          machine.projects,
          identity: identity,
          folderKey: folderKey,
          account: account,
          copies: copies
        )
        return matched.map { project in
          let idx = machine.projects.firstIndex { $0.projectId == project.projectId } ?? 0
          return WorkRemoteCheckoutRef(projectId: project.projectId, indexHint: idx)
        }
      }
      var built: [WorkRemoteMachineRepo] = []
      built.reserveCapacity(matchedRefs.count)
      for ref in matchedRefs {
        let project: RemoteRosterProject?
        if ref.indexHint < machine.projects.count, machine.projects[ref.indexHint].projectId == ref.projectId {
          project = machine.projects[ref.indexHint]
        } else {
          project = machine.projects.first { $0.projectId == ref.projectId }
        }
        if let project {
          built.append(workRemoteMachineRepo(project, machineKey: machine.machineKey, machineName: machine.name))
        }
      }
      return WorkRemoteRepoMemoEntry(
        liveMetaRevision: machine.liveMetaRevision,
        repos: built
      )
    }
    repos.append(contentsOf: entry.repos)
  }
  return repos
}

/// One project of a machine's roster as a checkout of the open repository.
func workRemoteMachineRepo(
  _ project: RemoteRosterProject,
  machineKey: String,
  machineName: String
) -> WorkRemoteMachineRepo {
  var needsFilter = false
  for index in project.chats.indices {
    if project.chats[index].archived == true || project.chats[index].isIdentityChat {
      needsFilter = true
      break
    }
  }
  let chats: [RemoteRosterChat]
  if needsFilter {
    var filtered: [RemoteRosterChat] = []
    filtered.reserveCapacity(project.chats.count)
    for index in project.chats.indices {
      if project.chats[index].archived != true && !project.chats[index].isIdentityChat {
        filtered.append(project.chats[index])
      }
    }
    chats = filtered
  } else {
    chats = project.chats
  }
  return WorkRemoteMachineRepo(
    machineKey: machineKey,
    machineName: machineName,
    projectId: project.projectId,
    rootPath: project.rootPath,
    lanes: project.lanes,
    chats: chats
  )
}

/// One machine's checkouts of the repository, the one new work goes to first
/// (see `workRemoteMachineRepos`).
func workMatchedCheckouts(
  _ projects: [RemoteRosterProject],
  identity: String?,
  folderKey: String?,
  account: WorkAccountCopies?,
  copies: (ids: Set<String>, main: String?)
) -> [RemoteRosterProject] {
  /// The account or the origin says it is this repository, and not only the
  /// folder's name.
  var known: Set<String> = []
  let matches = projects.filter { project in
    if copies.ids.contains(project.projectId) {
      known.insert(project.projectId)
      return true
    }
    let otherIdentity = workRepoIdentity(originUrl: project.repoOriginUrl)
    if let account, let otherIdentity {
      // A project DAEX hosts, or hosted before it went to GitHub: its address
      // names that one project on any host.
      if let hosted = hostedRepoIdentity(originUrl: project.repoOriginUrl), !account.identities.isEmpty {
        guard account.identities.contains(hosted) else { return false }
        known.insert(project.projectId)
        return true
      }
      if workRepoHost(originUrl: project.repoOriginUrl) != account.host { return false }
      if account.identities.contains(otherIdentity) {
        known.insert(project.projectId)
        return true
      }
    }
    if let identity, otherIdentity == identity { known.insert(project.projectId) }
    return fleetProjectsMatch(
      identity: identity,
      folder: folderKey,
      otherIdentity: otherIdentity,
      otherFolder: hubProjectFolderKey(project.rootPath, displayName: project.displayName)
    )
  }
  let accountMatches = matches.filter { copies.ids.contains($0.projectId) }
  let mainCopy = copies.main.flatMap { main in accountMatches.first { $0.projectId == main } }
  guard let first = mainCopy ?? workPickLiveCheckout(accountMatches.isEmpty ? matches : accountMatches) else {
    return []
  }
  return [first] + matches.filter { $0.projectId != first.projectId && known.contains($0.projectId) }
}

/// The plain ids of every lane a checkout is known to have: its roster names
/// the lane or a chat in it, or a reply about the lane came from it
/// (`SyncLaneCheckouts`: an archived lane, or one made a moment ago).
func workKnownLaneIds(_ repo: WorkRemoteMachineRepo) -> Set<String> {
  Set(repo.lanes.map(\.id))
    .union(repo.chats.map(\.laneId))
    .union(SyncLaneCheckouts.shared.laneIds(machineKey: repo.machineKey, projectId: repo.projectId))
}

/// Everything one machine's `workRemoteMachineRepos` read uses. Keyed on the
/// monotonic `rosterRevision` instead of `[RemoteRosterProject]` so unchanged
/// live machines compare in O(1) on every `WorkRootSyncInputs.init` instead of
/// deep-comparing thousands of `RemoteRosterChat` structs. Resting/saved cloud
/// machines keep `savedProjects` because their saved snapshots hold
/// `rosterRevision == 0`.
private struct WorkRemoteRepoMemoKey: Equatable {
  let machineKey: String
  let machineName: String
  let connectionIncarnation: UInt64
  let rosterRevision: Int
  let projectCount: Int
  let savedProjects: [RemoteRosterProject]?
  let identity: String?
  let folderKey: String?
  let accountHost: String?
  let accountIdentities: Set<String>?
  let copyIds: Set<String>
  let mainCopy: String?
}

private struct WorkRemoteCheckoutRef {
  let projectId: String
  let indexHint: Int
}

private struct WorkRemoteRepoMemoEntry {
  let liveMetaRevision: Int
  let repos: [WorkRemoteMachineRepo]
}

/// Structural checkout-selection memo per machine (survives `liveMetaRevision`
/// updates so only the matched projects' chats refresh on live metadata changes).
private let workRemoteCheckoutMemo = WorkKeyedLastValueMemo<WorkRemoteRepoMemoKey, [WorkRemoteCheckoutRef]>(capacity: 16)

/// The last built repos per machine: `WorkRootSyncInputs` asks on every
/// SyncService publish.
private let workRemoteRepoMemo = WorkKeyedLastValueMemo<WorkRemoteRepoMemoKey, WorkRemoteRepoMemoEntry>(capacity: 16)

/// Drops cached per-machine remote checkout and repo memos on sign-out or memory warning.
func clearWorkRemoteRepoMemos() {
  workRemoteCheckoutMemo.removeAll()
  workRemoteRepoMemo.removeAll()
}

func resetWorkRemoteRepoMemoForTesting() {
  clearWorkRemoteRepoMemos()
}

/// The account project of the open folder, for `workRemoteMachineRepos`.
struct WorkAccountCopies {
  /// The host of the project's Git address (`github.com`, a GitHub Enterprise
  /// host, or `git.ade-app.dev` for a project DAEX hosts).
  let host: String
  /// Every address this repository answers to across renames
  /// (`accountProjectIdentities`).
  let identities: Set<String>
  /// Fleet key -> the registry ids of the account's copies on that computer,
  /// and the main one.
  let onMachine: (String) -> (ids: Set<String>, main: String?)

  init(
    host: String,
    identities: Set<String> = [],
    onMachine: @escaping (String) -> (ids: Set<String>, main: String?)
  ) {
    self.host = host
    self.identities = identities
    self.onMachine = onMachine
  }

  init(project: AccountProject, onMachine: @escaping (String) -> (ids: Set<String>, main: String?)) {
    self.init(
      host: workRepoHost(originUrl: project.canonicalCloudOrigin) ?? project.host,
      identities: Set(accountProjectIdentities(project)),
      onMachine: onMachine
    )
  }
}

/// Desktop `pickLiveCheckout` over what the roster carries: the most recently
/// opened checkout wins; on a tie the earlier roster entry stays.
/// Desktop's first rule (a checkout present on disk beats a missing one) is not
/// applied: the roster carries no `exists` field.
private func workPickLiveCheckout(_ projects: [RemoteRosterProject]) -> RemoteRosterProject? {
  var best: RemoteRosterProject?
  var bestOpened = Date.distantPast
  for project in projects {
    let opened = workParsedDate(project.lastOpenedAt) ?? .distantPast
    if best == nil || opened > bestOpened {
      best = project
      bestOpened = opened
    }
  }
  return best
}

struct WorkRemoteMachineMerge {
  var sessions: [TerminalSessionSummary]
  var lanes: [LaneSummary]
  /// Session id -> where the session lives, for routing and navigation.
  var remoteChats: [String: SyncRemoteMachineChat]
  /// Listed chats whose id a second project or computer has too: a parent id
  /// that names the computer cannot say which of them it means.
  var sharedChatIds: Set<String> = []
}

/// Qualifies remote `fetchRemoteLaneSnapshots` rows with their checkout id (so
/// `LaneManageSheet` actions route back to the exact checkout on shared lanes)
/// and locates the snapshot matching `targetLaneId`.
func workResolveManageLaneSnapshots(
  _ raw: [LaneListSnapshot],
  targetLaneId: String,
  repo: WorkRemoteMachineRepo?,
  copyIds: SyncCopyLaneIds?
) -> (snapshots: [LaneListSnapshot], target: LaneListSnapshot)? {
  guard let repo else {
    guard let target = raw.first(where: { $0.lane.id == targetLaneId }) else { return nil }
    return (raw, target)
  }
  let targetRef = workParseRemoteLaneId(targetLaneId)
  let snapshots = raw.map { snapshot -> LaneListSnapshot in
    var next = snapshot
    next.checkoutProjectId = repo.projectId
    if let targetRef,
       targetRef.checkoutProjectId == repo.projectId,
       let snapRef = workParseRemoteLaneId(snapshot.lane.id),
       snapRef.machineKey == targetRef.machineKey,
       snapRef.laneId == targetRef.laneId {
      next.lane.id = targetLaneId
    } else if let copyIds {
      next.lane.id = copyIds.laneId(snapshot.lane.id, in: repo)
    }
    return next
  }
  let target = snapshots.first(where: { $0.lane.id == targetLaneId })
    ?? targetRef.flatMap { ref in
      snapshots.first { snapshot in
        guard let snapRef = workParseRemoteLaneId(snapshot.lane.id) else { return false }
        return snapRef.machineKey == ref.machineKey && snapRef.laneId == ref.laneId
      }
    }
  guard let target else { return nil }
  return (snapshots, target)
}

/// Add the other machines' sessions and lanes to the open project's rows:
/// chats, CLI sessions and shells. The Work filters then decide which rows
/// show, by the same rules as open-checkout rows.
///
/// Who owns a session decides which row shows. A session the workspace
/// machine's live roster lists (by id, or by one of its lanes) is the workspace
/// machine's: its row wins, as in the desktop union. Any other row in
/// `sessions` is a copy the phone keeps from another computer, for example
/// from a previously open checkout. While that computer is live, its own roster row
/// replaces the copy, and a copy its roster no longer lists is dropped. While
/// it is not live (its reconnect window), the copy stays as the fallback.
/// `workspace` is nil while the workspace roster has not loaded: then no copy is
/// dropped, and only an id that a live remote roster lists is replaced.
/// `archivedLanes` are the open project's, which its roster does not list: a
/// lane of another checkout with one of those ids has to name its checkout.
func workMergeRemoteMachineRows(
  sessions: [TerminalSessionSummary],
  lanes: [LaneSummary],
  archivedLanes: [LaneSummary] = [],
  remote: [WorkRemoteMachineRepo],
  projectLink: RemoteRosterProject? = nil,
  workspaceMachineKey: String? = nil
) -> WorkRemoteMachineMerge {
  guard !remote.isEmpty else {
    return WorkRemoteMachineMerge(sessions: sessions, lanes: lanes, remoteChats: [:])
  }
  var workspaceSessionIds = Set<String>()
  if let workspaceChats = projectLink?.chats {
    workspaceSessionIds.reserveCapacity(workspaceChats.count)
    for index in workspaceChats.indices { workspaceSessionIds.insert(workspaceChats[index].id) }
  }
  var workspaceLaneIds = Set<String>()
  if let workspaceLanes = projectLink?.lanes {
    workspaceLaneIds.reserveCapacity(workspaceLanes.count)
    for index in workspaceLanes.indices { workspaceLaneIds.insert(workspaceLanes[index].id) }
  }
  func ownedByFocused(_ session: TerminalSessionSummary) -> Bool {
    workspaceSessionIds.contains(session.id) || workspaceLaneIds.contains(session.laneId)
  }
  // Raw lane id -> the live computer whose roster lists that lane.
  var remoteLaneOwner: [String: Int] = [:]
  var totalRemoteChats = 0
  for (index, repo) in remote.enumerated() {
    totalRemoteChats += repo.chats.count
    for lane in repo.lanes where remoteLaneOwner[lane.id] == nil { remoteLaneOwner[lane.id] = index }
  }
  var remoteSessionIds = Set<String>()
  remoteSessionIds.reserveCapacity(totalRemoteChats)
  for repo in remote {
    for index in repo.chats.indices { remoteSessionIds.insert(repo.chats[index].id) }
  }
  var mergedSessions = sessions.filter { session in
    if ownedByFocused(session) { return true }
    // Replaced below by its owner's live roster row.
    if remoteSessionIds.contains(session.id) { return false }
    // A copy from a live computer whose roster no longer lists it.
    if projectLink != nil, remoteLaneOwner[session.laneId] != nil { return false }
    return true
  }
  mergedSessions.reserveCapacity(mergedSessions.count + totalRemoteChats)
  var seenSessionIds = Set<String>()
  seenSessionIds.reserveCapacity(mergedSessions.count + totalRemoteChats)
  for index in mergedSessions.indices { seenSessionIds.insert(mergedSessions[index].id) }
  // A lane copy of a live computer: that computer's roster lanes list it
  // (namespaced below) when one of its rows uses it.
  var mergedLanes = projectLink == nil ? lanes : lanes.filter { lane in
    workspaceLaneIds.contains(lane.id) || remoteLaneOwner[lane.id] == nil
  }
  var openLaneIds = workspaceLaneIds
  if let workspaceChats = projectLink?.chats {
    for index in workspaceChats.indices { openLaneIds.insert(workspaceChats[index].laneId) }
  }
  for index in lanes.indices { openLaneIds.insert(lanes[index].id) }
  for index in archivedLanes.indices { openLaneIds.insert(archivedLanes[index].id) }
  for index in mergedSessions.indices { openLaneIds.insert(mergedSessions[index].laneId) }
  let copyLaneIds = SyncCopyLaneIds(ofCopies: Dictionary(grouping: remote, by: \.machineKey).mapValues { copies in
    copies.map(workKnownLaneIds) + (copies[0].machineKey == workspaceMachineKey ? [openLaneIds] : [])
  })
  var seenLaneIds = Set<String>()
  seenLaneIds.reserveCapacity(lanes.count + remoteLaneOwner.count)
  for index in lanes.indices { seenLaneIds.insert(lanes[index].id) }
  var remoteChats: [String: SyncRemoteMachineChat] = [:]
  remoteChats.reserveCapacity(totalRemoteChats)
  var sharedChatIds = Set<String>()
  for repo in remote {
    var laneById: [String: RemoteRosterLane] = [:]
    laneById.reserveCapacity(repo.lanes.count)
    for lane in repo.lanes where laneById[lane.id] == nil { laneById[lane.id] = lane }
    var usedLaneIds: [String] = []
    var usedLaneIdSet = Set<String>()
    for index in repo.chats.indices {
      let chatId = repo.chats[index].id
      guard seenSessionIds.insert(chatId).inserted else {
        // The same chat id on this computer or another one is ambiguous for a
        // parent reference such as `remote:<device>:<chat>`. Never let a foreign
        // fallback match the surviving row to a different computer's Lead.
        sharedChatIds.insert(chatId)
        continue
      }
      let chat = repo.chats[index]
      mergedSessions.append(workRemoteChatRow(chat, in: repo, laneById: laneById, copyLaneIds: copyLaneIds))
      if usedLaneIdSet.insert(chat.laneId).inserted { usedLaneIds.append(chat.laneId) }
      remoteChats[chatId] = SyncRemoteMachineChat(
        machineKey: repo.machineKey,
        projectId: repo.projectId,
        rootPath: repo.rootPath ?? ""
      )
    }
    for laneId in usedLaneIds {
      let tagged = workRemoteLaneId(machineKey: repo.machineKey, laneId: laneId)
      let namespaced = copyLaneIds.laneId(tagged, in: repo)
      guard seenLaneIds.insert(namespaced).inserted else { continue }
      var summary = (laneById[laneId] ?? RemoteRosterLane(id: laneId, name: "Lane", color: nil, icon: nil, laneType: nil, branchRef: nil)).asLaneSummary()
      summary.id = namespaced
      // Never the open project's primary lane.
      if summary.laneType == "primary" { summary.laneType = "worktree" }
      mergedLanes.append(summary)
    }
  }
  return WorkRemoteMachineMerge(
    sessions: mergedSessions, lanes: mergedLanes, remoteChats: remoteChats, sharedChatIds: sharedChatIds
  )
}

// MARK: - Computers that are away

/// How the rows of another computer are drawn while it does not simply answer.
/// When is `MachineFleet.Machine.rowState`'s to say; this is what it looks like,
/// in the desktop's words.
struct WorkAwayMachine: Equatable {
  let state: MachineRowState
  let name: String
  let updatingLine: String?
  let isCloud: Bool
  let lastUpdateAt: Date?

  /// Nil for a computer whose rows are plain, and for one that is only not
  /// dialed now (parked past the live limit).
  init?(_ machine: MachineFleet.Machine) {
    guard machine.rowState != .connected else { return nil }
    if machine.rowState == .off, machine.isParked || !machine.isWanted { return nil }
    state = machine.rowState
    name = machine.isCloud ? ADECloudMachine.name : machine.name
    // The line names the computer, which for DAEX Cloud is no name of the person's.
    updatingLine = machine.isCloud ? nil : machine.updatingLine
    isCloud = machine.isCloud
    lastUpdateAt = machine.lastUpdateAt
  }

  /// Why its rows do not open or run; nil while they do. A DAEX Cloud
  /// computer's always do: a tap or a message reaches it through the account.
  var blockedLine: String? {
    guard !isCloud else { return nil }
    switch state {
    case .connected, .holding: return nil
    case .redialing: return "Reconnecting to \(name)…"
    case .updating: return updatingLine ?? "Updating \(name)…"
    case .cached, .off: return "\(name) is offline"
    }
  }

  var note: WorkComputerNote {
    if state == .cached { return .offline }
    return state == .updating ? .updating : .reconnecting(updatedAt: lastUpdateAt)
  }

  /// The desktop's hover text.
  var hint: String {
    if state == .cached { return "\(name) is offline. Showing saved chats." }
    guard state == .updating else {
      return "Reconnecting to \(name). These are the chats it last sent. Actions work again when it is back."
    }
    return "\(updatingLine ?? "Updating \(name)…") Actions work again when the update finishes."
  }
}

/// The quiet words about a lane's computer: on the lane's header, or on a card
/// that names its lane.
enum WorkComputerNote: Equatable {
  /// Once per computer, on the first place that shows it.
  case reconnecting(updatedAt: Date?)
  case offline
  case updating
  /// The server's reason and time (ms), when it knows them.
  case computerDeleted(reason: String?, at: Double?)
  /// When the account deletes it (ms).
  case deletingSoon(at: Double)

  func text(now: Date) -> String {
    switch self {
    case .reconnecting(let updatedAt):
      guard let updatedAt else { return "Reconnecting… · not updated yet" }
      return "Reconnecting… · updated \(cloudAgo(updatedAt.timeIntervalSince1970 * 1000, now: now))"
    case .offline: return "Offline"
    case .updating: return "Updating"
    case .computerDeleted: return "Computer deleted"
    case .deletingSoon: return "Deleting soon"
    }
  }

  /// About the link, and not about the lane's computer itself.
  var isAboutLink: Bool {
    switch self {
    case .offline, .reconnecting, .updating: return true
    case .computerDeleted, .deletingSoon: return false
    }
  }

  /// With the reason, which the desktop shows on hover.
  func spoken(now: Date) -> String {
    switch self {
    case .offline, .reconnecting, .updating:
      return text(now: now)
    case .computerDeleted(let reason, let at):
      let why = cloudComputerFateSentence(cloudComputerFate(serverReason: reason), deletedAt: at)
      return "\(text(now: now)). \(why)"
    case .deletingSoon(let at):
      return "\(text(now: now)). \(Brand.cloudName) deletes this lane's computer on \(cloudDate(at)) because it is unused."
    }
  }
}

/// What a row, or its lane's header, shows and allows because of its computer.
struct WorkRowComputer: Equatable {
  /// The rows are the last ones it sent.
  var isAway = false
  /// Set while nothing opens or runs there.
  var blockedLine: String?
  var note: WorkComputerNote?
  /// "Waking": in place of the row's own status.
  var statusWord: String?
  var hint: String?

  /// The desktop's two dims: one on the whole group, one more on a blocked card.
  var headerOpacity: Double { isAway ? 0.55 : 1 }
  var rowOpacity: Double { headerOpacity * (blockedLine == nil ? 1 : 0.6) }
}

/// Where each away computer's one note stands.
struct WorkComputerNotePlaces: Equatable {
  /// `WorkSessionGroup.listId`s.
  var headers: Set<String> = []
  /// Session ids.
  var rows: Set<String> = []
}

/// What the account says about the DAEX Cloud computers behind the listed
/// lanes. A saved lane of a deleted computer is under its lane id, any other
/// under its computer's `workMachineFilterId`.
struct WorkCloudRowFacts: Equatable {
  var notes: [String: WorkComputerNote] = [:]
  /// "Waking", "Starting", "Connecting" or "Updating".
  var words: [String: String] = [:]
}

@MainActor
func workCloudRowFacts(repos: [WorkRemoteMachineRepo], sync: SyncService, fleet: MachineFleet?) -> WorkCloudRowFacts {
  var facts = WorkCloudRowFacts()
  let store = AccountCloudStore.shared

  func word(_ instance: CloudServerInstance?) -> String {
    let computer = CloudLaneComputerWords(instance)
    if !computer.updating, instance?.isAwake == true { return "Connecting" }
    // A row says "Starting" for a queued Mac too, as the desktop's does.
    let macPhase = computer.macPhase.map { _ in CloudMacPhase.starting }
    return CloudLanePower.waking.text(macPhase: macPhase, updating: computer.updating)
  }
  func read(_ fleetKey: String, isLive: Bool, as id: String) {
    let instance = sync.cloudServerInstance(fleetKey: fleetKey)
    if !isLive, sync.wakingCloudMachineKeys.contains(fleetKey) || instance?.isComingUp == true {
      facts.words[id] = word(instance)
    }
    // A held one was not deleted, because its work could not be saved.
    if let due = store.deletingSoon(instanceId: instance?.id), due.held == nil {
      facts.notes[id] = .deletingSoon(at: due.deletesAt)
    }
  }

  if let projectLink = sync.workspaceMachineKey, sync.isCloudFleetKey(projectLink) {
    read(projectLink, isLive: sync.presentedLink.showsLive, as: workOpenCheckoutFilterId)
  }
  var savedRepos: [WorkRemoteMachineRepo] = []
  for repo in repos where sync.isCloudFleetKey(repo.machineKey) {
    if repo.machineKey.hasPrefix(ADECloudMachine.savedFleetKeyPrefix) {
      savedRepos.append(repo)
    } else {
      read(repo.machineKey, isLive: fleet?.isLive(repo.machineKey) == true, as: repo.machineKey)
    }
  }
  guard !savedRepos.isEmpty else { return facts }

  var replacements: [String: CloudServerInstance] = [:]
  for instance in sync.cloudServerInstances {
    if let laneId = instance.laneId { replacements[laneId] = instance }
  }
  var fates: [String: (reason: String?, at: Double?)] = [:]
  for chat in sync.cloudSavedChats {
    guard let laneId = chat.laneId, let computer = chat.computer, computer.isDeleted else { continue }
    fates[laneId] = (computer.reason, computer.deletedAt)
  }
  for lane in store.lanesWithoutComputer {
    fates[lane.laneId] = (lane.reason ?? fates[lane.laneId]?.reason, lane.since ?? fates[lane.laneId]?.at)
  }
  for repo in savedRepos {
    for lane in repo.lanes {
      let laneId = workRemoteLaneId(machineKey: repo.machineKey, laneId: lane.id)
      if let replacement = replacements[lane.id] {
        // A message already made the lane a new computer: it is on its way.
        facts.words[laneId] = word(replacement)
      } else {
        facts.notes[laneId] = .computerDeleted(reason: fates[lane.id]?.reason, at: fates[lane.id]?.at)
      }
    }
  }
  return facts
}

// MARK: - Machine filter

/// The Machine filter's id for the workspace owner. Other machines use their
/// fleet `machineKey`.
let workOpenCheckoutFilterId = "open-checkout"

/// One choice in the Work filter panel's Machine row.
struct WorkMachineFilterOption: Identifiable, Equatable {
  let id: String
  let name: String
  let isLive: Bool
  /// The machines the choice stands for, beyond `id`: the one "ADE Cloud"
  /// choice (`ADECloudMachine.id`) stands for every ADE Cloud computer.
  var machineKeys: Set<String> = []
}

/// One choice per owner, stable as the person moves between checkouts.
func workMachineFilterOptions(
  workspaceOwnerName: String,
  workspaceIsLive: Bool,
  remote: [WorkRemoteMachineRepo],
  isLive: (String) -> Bool,
  /// Whether a machine is an ADE Cloud computer (`SyncService.isCloudFleetKey`).
  isCloud: (String) -> Bool = { _ in false },
  /// True when the workspace owner itself is a DAEX Cloud computer: fold it
  /// into the single "DAEX Cloud" choice so DAEX Cloud never shows twice.
  workspaceIsCloud: Bool = false,
  workspaceMachineKey: String? = nil,
  /// False in account-only project scope (no own computer's copy).
  includeWorkspaceOwner: Bool = true
) -> [WorkMachineFilterOption] {
  var seen: Set<String> = [workOpenCheckoutFilterId]
  var others: [WorkMachineFilterOption] = []
  // ADE Cloud is one machine to the person: every cloud lane's computer is the
  // one "ADE Cloud" choice (the Lane filter tells its lanes apart). It is never
  // listed as offline: a sleeping computer wakes on a send.
  var cloudKeys: Set<String> = []
  if includeWorkspaceOwner && workspaceIsCloud {
    cloudKeys.insert(workOpenCheckoutFilterId)
  }
  let workspaceRowKeys: Set<String> = [workOpenCheckoutFilterId]
  for repo in remote where seen.insert(repo.machineKey).inserted {
    if includeWorkspaceOwner, !workspaceIsCloud, repo.machineKey == workspaceMachineKey {
      continue
    }
    if isCloud(repo.machineKey) {
      cloudKeys.insert(repo.machineKey)
      continue
    }
    others.append(WorkMachineFilterOption(id: repo.machineKey, name: repo.machineName, isLive: isLive(repo.machineKey)))
  }
  if !cloudKeys.isEmpty {
    others.append(WorkMachineFilterOption(id: ADECloudMachine.id, name: ADECloudMachine.name, isLive: true, machineKeys: cloudKeys))
  }
  if includeWorkspaceOwner && !workspaceIsCloud {
    others.append(WorkMachineFilterOption(
      id: workspaceMachineKey ?? workOpenCheckoutFilterId,
      name: workspaceOwnerName,
      isLive: workspaceIsLive,
      machineKeys: workspaceRowKeys
    ))
  }
  others.sort { lhs, rhs in
    if lhs.isLive != rhs.isLive { return lhs.isLive }
    let order = lhs.name.localizedCaseInsensitiveCompare(rhs.name)
    return order == .orderedSame ? lhs.id < rhs.id : order == .orderedAscending
  }
  return others
}

/// The Machine filter id of the machine that owns a row in the merged list.
/// Another machine's rows carry a namespaced lane id; every other row is the
/// workspace owner's.
func workMachineFilterId(laneId: String) -> String {
  workParseRemoteLaneId(laneId)?.machineKey ?? workOpenCheckoutFilterId
}

/// Maps saved individual DAEX Cloud computer keys (from before cloud computers
/// folded into one choice) to their folded option id (`ADECloudMachine.id`) so
/// saved filters never show a cloud computer as "Unavailable machine" or miss
/// sibling cloud lanes. Unknown non-cloud keys stay unchanged.
func workNormalizeMachineFilter(_ ids: Set<String>, options: [WorkMachineFilterOption]) -> Set<String> {
  var normalized: Set<String> = []
  for id in ids {
    if let owner = options.first(where: { $0.machineKeys.contains(id) }) {
      normalized.insert(owner.id)
    } else {
      normalized.insert(id)
    }
  }
  return normalized
}

/// The machine ids a Machine filter selection matches: a choice that stands
/// for several machines (the one "ADE Cloud") matches each of them.
func workExpandMachineFilter(_ ids: Set<String>, options: [WorkMachineFilterOption]) -> Set<String> {
  let normalized = workNormalizeMachineFilter(ids, options: options)
  var expanded = normalized
  for option in options where normalized.contains(option.id) {
    expanded.formUnion(option.machineKeys)
  }
  return expanded
}

/// Newline-separated, because a fleet machine key is not guaranteed free of
/// commas.
func workParseMachineFilter(_ raw: String) -> Set<String> {
  Set(raw.split(separator: "\n").compactMap {
    let key = String($0).trimmingCharacters(in: .whitespacesAndNewlines)
    // Migrate filters saved by versions that stored a relative machine id.
    return key.isEmpty ? nil : (key == "primary" ? workOpenCheckoutFilterId : key)
  })
}

func workSerializeMachineFilter(_ ids: Set<String>) -> String {
  ids.sorted().joined(separator: "\n")
}

/// Whether a merged row is another machine's CLI or shell session. Its
/// terminal streams over that machine's light link when the link can stream
/// terminals. Otherwise the row opens after its machine becomes the workspace owner.
func workIsRemoteMachineTerminalRow(_ session: TerminalSessionSummary) -> Bool {
  isWorkRemoteLaneId(session.laneId) && !isChatSession(session)
}

/// A CLI or shell session of another machine that streams over that machine's
/// light link. The phone's workspace owner and project stay as they are.
struct WorkRemoteTerminalContext: Hashable {
  let machineKey: String
  /// The session's project, as that machine names it.
  let projectId: String
  let rootPath: String
  let session: TerminalSessionSummary

  var commandContext: WorkChatCrossProjectContext {
    WorkChatCrossProjectContext(
      projectId: projectId, projectRootPath: rootPath, displayName: "", machineKey: machineKey
    )
  }

  func hash(into hasher: inout Hasher) {
    hasher.combine(machineKey)
    hasher.combine(projectId)
    hasher.combine(session.id)
  }
}

/// The light-link context of another machine's CLI or shell session. Nil when
/// the terminal needs that machine workspace: its link is down, its ADE is
/// older, or its roster does not list the session in an open project.
@MainActor
func workRemoteTerminalContext(
  session: TerminalSessionSummary,
  machineKey: String,
  fleet: MachineFleet?
) -> WorkRemoteTerminalContext? {
  guard let fleet,
        let connection = fleet.connection(for: machineKey),
        connection.canStreamTerminals,
        let machine = fleet.machine(for: machineKey)
  else { return nil }
  // The roster row names the project. Never guess another project.
  guard let project = machine.projects.first(where: { project in
    project.chats.contains { $0.id == session.id }
  }), project.booted else { return nil }
  return WorkRemoteTerminalContext(
    machineKey: machineKey,
    projectId: project.projectId,
    rootPath: project.rootPath ?? "",
    session: session
  )
}

/// The roster row of a chat that lives on another machine's checkout.
func workRemoteMachineRosterChat(sessionId: String, in repos: [WorkRemoteMachineRepo]) -> RemoteRosterChat? {
  for repo in repos {
    if let chat = repo.chats.first(where: { $0.id == sessionId }) { return chat }
  }
  return nil
}

extension SyncService {
  /// The lane as Manage lane needs it, from its own computer. Nil: the lane is gone.
  func manageLaneSnapshots(of laneId: String) async throws -> (snapshots: [LaneListSnapshot], target: LaneListSnapshot)? {
    if let repo = try laneRepo(laneId: laneId) {
      let raw = try await fetchRemoteLaneSnapshots(repo: repo, timeoutNanoseconds: 8_000_000_000)
      let copyIds = copyLaneIds(of: checkoutsOfActiveProject(on: repo.machineKey)) { copy in
        copy.id == repo.id ? raw.compactMap { workParseRemoteLaneId($0.lane.id)?.laneId } : []
      }
      return workResolveManageLaneSnapshots(raw, targetLaneId: laneId, repo: repo, copyIds: copyIds)
    } else {
      let snapshots = try await fetchLaneListSnapshots(includeArchived: true)
      return workResolveManageLaneSnapshots(snapshots, targetLaneId: laneId, repo: nil, copyIds: nil)
    }
  }
}
