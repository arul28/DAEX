import Foundation
import OSLog

// Lanes of the open repository on the other paired machines, the way the
// desktop shows every machine in every tab (`laneMachineRouting.ts`).
//
// A lane owns its machine. On the phone a lane of another machine keeps a
// namespaced id (`workRemoteLaneId`: `fleet|<machineKey>|<laneId>`) in every
// screen, and every command that names it goes to that machine:
// `routeOrStripFleetTarget` takes the tag off the args, sends the command to
// the lane's machine in the checkout that holds the lane
// (`remoteLaneRepo(laneId:)`), and tags the lane ids of the reply again
// (`syncTagRemoteLaneIds`). A command for such a lane is never queued and never
// falls through to the open project: the same lane id can name a different
// lane there.
//
// A machine can have several checkouts of the repository. On the workspace
// machine the open project is one of them; the lanes of the others are tagged
// too, with the workspace owner's own key.
//
// Two of those checkouts can hold a lane with the same id: a folder copied with
// its `.ade`. Only then does a list add the checkout's project to the lane id,
// after a U+0001 character: `fleet|<machineKey>|<laneId>\u{1}<projectId>`
// (`SyncCopyLaneIds`). A command goes to the checkout its lane id names, and to
// no other one when that copy is gone. An id without it that two checkouts list
// throws. So one lane's id gains or loses that part when a copy appears or
// goes: match a kept id by its machine, plain id and checkout
// (`workParseRemoteLaneId`), never by the text alone.
//
// A detail survives navigation and restart under the owner and checkout.
// Only the display id changes when opening another copy.

/// Keyed by the owner even when the routing layer uses a plain lane id.
struct LaneDetailAddress: Equatable, Sendable {
  let machine: String
  let project: String
  let id: String
  let routed: Bool

  var plainId: String { workParseRemoteLaneId(id)?.laneId ?? id }
  var key: String {
    [machine, project, plainId].map { "\($0.utf8.count):\($0)" }.joined()
  }
  var displayId: String { routed ? id : plainId }

  // This slow path runs only when reading a saved answer across a routing
  // change. Keep all nested lane references consistent with the new display id.
  func rebase(_ json: String) -> String? {
    guard let root = try? JSONSerialization.jsonObject(with: Data(json.utf8)) else { return nil }
    let checkout = workParseRemoteLaneId(id)?.checkoutProjectId
    let mapped = syncMapLaneIds(root) { value in
      guard !value.isEmpty else { return value }
      let lane = workParseRemoteLaneId(value)?.laneId ?? value
      return routed ? workRemoteLaneId(machineKey: machine, laneId: lane, checkoutProjectId: checkout) : lane
    }
    guard let data = try? JSONSerialization.data(withJSONObject: mapped) else { return nil }
    return String(data: data, encoding: .utf8)
  }
}

/// A command whose args name lanes of one other machine.
struct SyncRemoteLaneTarget {
  let machineKey: String
  /// The args with the machine tag taken off every lane id.
  let args: [String: Any]
  /// The lanes the args name, which name the checkout.
  let lanes: [WorkRemoteLaneRef]

  /// Their plain ids.
  var laneIds: [String] { lanes.map(\.laneId) }
  /// The checkout the lane ids themselves name, when one does.
  var checkoutProjectId: String? { lanes.lazy.compactMap(\.checkoutProjectId).first }
}

/// Keys whose values are lane ids, in command args and in host replies.
private let syncLaneIdKeys: Set<String> = [
  "laneId", "baseLaneId", "sourceLaneId", "targetLaneId",
]
private let syncLaneIdListKeys: Set<String> = ["laneIds"]
/// The reads whose rows a list of every copy shows. Their lane ids come back
/// with no checkout, and the list adds it (`SyncService.copyLaneIds(of:read:)`).
let syncListReadActions: Set<String> = ["lanes.refreshSnapshots", "prs.list"]

/// The machine a command's lane ids name, with the tags taken off. Nil when no
/// arg is a namespaced lane id. Throws when the args name lanes of two
/// machines, or of two checkouts: no host can serve that.
func syncRemoteLaneTarget(args: [String: Any]) throws -> SyncRemoteLaneTarget? {
  var machineKey: String?
  var checkoutProjectId: String?
  var lanes: [WorkRemoteLaneRef] = []
  var replacements: [String: Any] = [:]
  func take(_ value: String) throws -> String {
    guard let parsed = workParseRemoteLaneId(value) else { return value }
    if let machineKey, machineKey != parsed.machineKey {
      throw NSError(domain: "ADE", code: 26, userInfo: [NSLocalizedDescriptionKey: "These lanes are on different machines."])
    }
    machineKey = parsed.machineKey
    if let named = parsed.checkoutProjectId {
      if let checkoutProjectId, checkoutProjectId != named { throw syncLanesInTwoCheckouts }
      checkoutProjectId = named
    }
    lanes.append(parsed)
    return parsed.laneId
  }
  // Looks up the few lane-id keys, never walks the args: every command passes
  // through here on the main thread, and a command can carry a whole file or
  // a long list. Walking and copying those held the main thread for seconds
  // (ADE-IOS-2C). The args are copied only when a lane id loses its tag.
  for key in syncLaneIdKeys {
    if let text = args[key] as? String {
      let plain = try take(text)
      if plain != text { replacements[key] = plain }
    }
  }
  for key in syncLaneIdListKeys {
    if let list = args[key] as? [String] {
      let plain = try list.map(take)
      if plain != list { replacements[key] = plain }
    }
  }
  guard let machineKey else { return nil }
  var stripped = args
  for (key, value) in replacements { stripped[key] = value }
  return SyncRemoteLaneTarget(machineKey: machineKey, args: stripped, lanes: lanes)
}

/// A host reply with every lane id of `machineKey` namespaced: the lane-id
/// keys everywhere, and the `id` of every lane object (one that has both
/// `laneType` and `worktreePath`). Already namespaced ids stay as they are.
/// `projectId` is the checkout that answered: it is noted for each lane, so the
/// next command on one the roster does not name (archived, or just made) goes
/// back to that checkout. `namedLaneIds` are the plain ids the command asked for
/// by an id that names the checkout: the reply names them the same way.
func syncTagRemoteLaneIds(
  in value: Any,
  machineKey: String,
  projectId: String? = nil,
  namedLaneIds: Set<String> = []
) -> Any {
  func tag(_ id: String) -> String {
    guard !id.isEmpty, workParseRemoteLaneId(id) == nil else { return id }
    let tagged = workRemoteLaneId(machineKey: machineKey, laneId: id)
    guard let projectId else { return tagged }
    SyncLaneCheckouts.shared.note(laneId: tagged, projectId: projectId)
    return namedLaneIds.contains(id)
      ? workRemoteLaneId(machineKey: machineKey, laneId: id, checkoutProjectId: projectId)
      : tagged
  }
  return syncMapLaneIds(value, tag)
}

/// Walk only fields the lane protocol identifies. Names, paths and other ids
/// can have the same spelling as a lane.
private func syncMapLaneIds(_ value: Any, _ tag: (String) -> String) -> Any {
  if let list = value as? [Any] { return list.map { syncMapLaneIds($0, tag) } }
  guard var object = value as? [String: Any] else { return value }
  let isLane = object["laneType"] != nil && object["worktreePath"] != nil
  for (key, child) in object {
    if syncLaneIdKeys.contains(key), let text = child as? String {
      object[key] = tag(text)
    } else if syncLaneIdListKeys.contains(key), let list = child as? [String] {
      object[key] = list.map(tag)
    } else if isLane, key == "id", let text = child as? String {
      object[key] = tag(text)
    } else if child is [Any] || child is [String: Any] {
      object[key] = syncMapLaneIds(child, tag)
    }
  }
  return object
}

/// The checkouts that answered about a lane, by its namespaced id with no
/// checkout in it. It knows the lanes no roster row names, such as an archived one.
final class SyncLaneCheckouts: @unchecked Sendable {
  static let shared = SyncLaneCheckouts()

  private let lock = NSLock()
  private var projectIds: [String: Set<String>] = [:]
  /// The same notes by checkout, as plain lane ids.
  private var laneIds: [Checkout: Set<String>] = [:]

  private struct Checkout: Hashable {
    let machineKey: String
    let projectId: String
  }

  func note(laneId: String, projectId: String) {
    guard let remote = workParseRemoteLaneId(laneId) else { return }
    lock.lock()
    defer { lock.unlock() }
    guard projectIds[laneId, default: []].insert(projectId).inserted else { return }
    laneIds[Checkout(machineKey: remote.machineKey, projectId: projectId), default: []].insert(remote.laneId)
  }

  /// `projectId` deleted the lane: another copy's lane with this id is the only one.
  func forget(laneId: String, projectId: String) {
    guard let remote = workParseRemoteLaneId(laneId) else { return }
    let key = workRemoteLaneId(machineKey: remote.machineKey, laneId: remote.laneId)
    lock.lock()
    defer { lock.unlock() }
    projectIds[key]?.remove(projectId)
    laneIds[Checkout(machineKey: remote.machineKey, projectId: projectId)]?.remove(remote.laneId)
  }

  /// Each checkout that answered about the lane.
  func allProjectIds(laneId: String) -> Set<String> {
    lock.lock()
    defer { lock.unlock() }
    return projectIds[laneId] ?? []
  }

  /// The plain ids of the lanes a checkout answered about.
  func laneIds(machineKey: String, projectId: String) -> Set<String> {
    lock.lock()
    defer { lock.unlock() }
    return laneIds[Checkout(machineKey: machineKey, projectId: projectId)] ?? []
  }

  /// An account left: its lanes and projects are not the next one's.
  func clear() {
    lock.lock()
    defer { lock.unlock() }
    projectIds.removeAll()
    laneIds.removeAll()
  }
}

/// Which lane ids more than one copy of the project on a machine has, so a list
/// can name the copy in just those (`SyncService.copyLaneIds(of:read:)`).
struct SyncCopyLaneIds {
  /// By machine: the plain ids more than one of its copies has.
  let shared: [String: Set<String>]

  /// `laneId`, a namespaced lane of `repo`, as an id that leads back to `repo`:
  /// with the checkout in it when another copy there has a lane with this id.
  func laneId(_ laneId: String, in repo: WorkRemoteMachineRepo) -> String {
    guard let shared = shared[repo.machineKey], !shared.isEmpty,
          let remote = workParseRemoteLaneId(laneId), shared.contains(remote.laneId) else { return laneId }
    return workRemoteLaneId(machineKey: remote.machineKey, laneId: remote.laneId, checkoutProjectId: repo.projectId)
  }
}

extension SyncCopyLaneIds {
  /// From the plain lane ids each copy has, by machine.
  init(ofCopies copies: [String: [Set<String>]]) {
    shared = copies.mapValues { copies in
      var seen = Set<String>()
      var shared = Set<String>()
      for laneIds in copies {
        shared.formUnion(seen.intersection(laneIds))
        seen.formUnion(laneIds)
      }
      return shared
    }
  }
}

/// The checkout of `target.machineKey` a command for its lanes goes to.
///
/// The one a lane id itself names wins, and no other one stands in when it is
/// gone. Then the one the caller named (`namedProjectId`), also when only
/// another one is known to hold the lane: this phone may not have read that
/// lane yet (archived, or just restored). Then the one checkout that holds a
/// lane (`workKnownLaneIds`), then the first, which is the machine's main one.
/// Two lanes of two checkouts throw: no one project can serve them. So does a
/// lane whose id two checkouts have (a folder copied with its `.ade`) when
/// nothing names either: the id cannot say which, and a guess could change the
/// wrong copy.
/// `answeredBy` gives the projects that answered about a lane (`SyncLaneCheckouts`).
/// `openProject` is for the workspace owner, whose open project is not in
/// `checkouts`: a lane of it answers nil, and there is no fallback, because an
/// unknown lane there is the open project's.
func syncLaneCheckout(
  for target: SyncRemoteLaneTarget,
  in checkouts: [WorkRemoteMachineRepo],
  namedProjectId: String?,
  answeredBy: (String) -> Set<String>,
  openProject: (ids: Set<String>, holds: (String) -> Bool)? = nil
) throws -> WorkRemoteMachineRepo? {
  func holders(of laneId: String) -> [WorkRemoteMachineRepo] {
    let answered = answeredBy(workRemoteLaneId(machineKey: target.machineKey, laneId: laneId))
    return checkouts.filter { checkout in
      answered.contains(checkout.projectId)
        || checkout.lanes.contains { $0.id == laneId }
        || checkout.chats.contains { $0.laneId == laneId }
    }
  }
  if let projectId = target.checkoutProjectId {
    let copy = checkouts.first { $0.projectId == projectId }
    guard copy != nil || openProject?.ids.contains(projectId) == true else { throw syncLaneMachineListsNoCheckout }
    // A lane id that names no copy is of this one, unless only another has it.
    for lane in target.lanes where lane.checkoutProjectId == nil {
      let found = holders(of: lane.laneId)
      let isInOpenProject = openProject?.holds(lane.laneId) == true
      let isInCopy = copy.map { copy in found.contains { $0.projectId == copy.projectId } } ?? isInOpenProject
      if !isInCopy, isInOpenProject || !found.isEmpty { throw syncLanesInTwoCheckouts }
    }
    return copy
  }
  if let namedProjectId {
    if let named = checkouts.first(where: { $0.projectId == namedProjectId }) { return named }
    // The caller's project stays: the open one, or one of another repository.
    if openProject != nil { return nil }
    if checkouts.count > 1 { throw syncLaneMachineListsNoCheckout }
  }
  var holder: WorkRemoteMachineRepo?
  var namesOpenProject = false
  for laneId in target.laneIds {
    let found = holders(of: laneId)
    let isInOpenProject = openProject?.holds(laneId) == true
    if found.count + (isInOpenProject ? 1 : 0) > 1 { throw syncLaneInTwoCheckouts }
    if isInOpenProject { namesOpenProject = true }
    guard let checkout = found.first else { continue }
    if let holder, holder.projectId != checkout.projectId { throw syncLanesInTwoCheckouts }
    holder = checkout
  }
  if holder != nil, namesOpenProject { throw syncLanesInTwoCheckouts }
  if namesOpenProject { return nil }
  return holder ?? (openProject == nil ? checkouts.first : nil)
}

/// Code 51, not 26: a retired connection is 26, whose outcome is unknown. These
/// commands were never sent.
private let syncLaneInTwoCheckouts = NSError(
  domain: "ADE",
  code: 51,
  userInfo: [NSLocalizedDescriptionKey: "Two copies of this project have this lane. Open the copy you want, then try again."]
)

private let syncLanesInTwoCheckouts = NSError(
  domain: "ADE",
  code: 51,
  userInfo: [NSLocalizedDescriptionKey: "These lanes are in different copies of this project."]
)

/// A lane row built from roster data only (a machine that is not live, or a
/// reply with no snapshots): no sessions are known.
let syncRemoteLaneEmptyRuntime = LaneRuntimeSummary(
  bucket: "none", runningCount: 0, awaitingInputCount: 0, endedCount: 0, sessionCount: 0
)

/// Account computers the open project already tried to pair this app run.
@MainActor private var syncAutoPairedAccountMachines = Set<String>()
/// A computer whose pairing failed: the heartbeat (epoch ms) the account
/// showed then, and how many times in a row it failed. It is tried again
/// only once the account shows a heartbeat at least 1, 2, 4… (at most 15)
/// minutes newer: a computer that came back is paired at its next
/// heartbeat, and one that is up but unreachable costs a dial less and less
/// often, never one per update.
@MainActor private var syncAutoPairFailedHeartbeat: [String: (seen: Double, failures: Int)] = [:]

func syncAutoPairRetryDue(lastSeenAt: Double?, failedAt: (seen: Double, failures: Int)?) -> Bool {
  guard let failedAt else { return true }
  let waitMs = min(15, Double(1 << min(max(failedAt.failures - 1, 0), 4))) * 60_000
  return (lastSeenAt ?? 0) >= failedAt.seen + waitMs
}

/// Account machine keys of awake (or coming-up) DAEX Cloud computers whose
/// lane belongs to the active repository. Keeps order and deduplicates.
func syncActiveProjectAwakeCloudMachineKeys(
  instances: [CloudServerInstance],
  identity: String?,
  accountHost: String? = nil
) -> [String] {
  guard let identity = nonEmptyTrimmed(identity)?.lowercased() else { return [] }
  let normalizedHost = nonEmptyTrimmed(accountHost)?.lowercased()
  var seen = Set<String>()
  var keys: [String] = []
  for box in instances {
    guard !box.isResting, !box.isGone,
          let machineKey = box.machineKey,
          let origin = box.projectOrigin,
          workRepoIdentity(originUrl: origin) == identity
    else { continue }
    if let normalizedHost, let originHost = workRepoHost(originUrl: origin), originHost != normalizedHost {
      continue
    }
    if seen.insert(machineKey.lowercased()).inserted {
      keys.append(machineKey)
    }
  }
  return keys
}

/// Whether a paired machine of the active project should occupy one of the
/// fleet's live connection slots (`projectMachineKeys` / `projectMachineRoom`).
/// Sleeping or deleted DAEX Cloud computers stay listed from their saved copies
/// and must not starve live machines of the 7-slot limit.
func syncCloudMachineConsumesProjectLiveSlot(
  isCloud: Bool,
  instance: CloudServerInstance?,
  isWaking: Bool
) -> Bool {
  guard isCloud else { return true }
  if isWaking { return true }
  if let instance, instance.isResting || instance.isGone { return false }
  return true
}

/// The host whose repository the open project is: the account project's host
/// when the account lists it, else the host of the open checkout's own origin
/// (a repository not yet added to the account project list still has one).
/// `owner/name` alone matches the same names on every Git host, so a nil host
/// must not reach the cloud-lane match.
func syncActiveProjectRepoHost(accountHost: String?, rosterOriginUrl: String?) -> String? {
  nonEmptyTrimmed(accountHost)?.lowercased() ?? workRepoHost(originUrl: rosterOriginUrl)
}
@MainActor private var syncAutoPairRunning = false
private let syncLaneMachineListsNoCheckout = NSError(
  domain: "ADE",
  code: 14,
  userInfo: [NSLocalizedDescriptionKey: "This lane's machine no longer lists this project."]
)
private let syncFleetAutoPairLog = Logger(subsystem: "com.ade.ios", category: "fleet")

// MARK: - Lanes of other machines (see SyncService+RemoteLanes.swift)

extension SyncService {
  /// Every other paired machine's checkouts of the open repository, as the
  /// fleet's rosters report them, each machine's main one first
  /// (`workRemoteMachineRepos`). It also picks the machines the open project
  /// keeps live, so it covers machines that are offline now. The workspace
  /// machine's own other checkouts are not in it (`workspaceMachineOtherCheckouts`).
  func remoteReposForActiveProject() -> [WorkRemoteMachineRepo] {
    remoteReposForActiveProject(machines: machineFleet?.machines ?? [])
  }

  /// The checkouts whose lanes and chats the lists show: only machines whose
  /// work lists (`fleetMachineListsWork`). An offline, parked or disconnected
  /// computer's lanes are not listed.
  func listedRemoteReposForActiveProject() -> [WorkRemoteMachineRepo] {
    remoteReposForActiveProject(machines: machineFleet?.listedMachines ?? [])
  }

  /// The same for Work and Lanes, which also keep, dimmed, a computer that
  /// dropped and is still dialed (`MachineRowState`), and which list the
  /// workspace owner's other checkouts first, for as long as its own rows show.
  func shownRemoteReposForActiveProject() -> [WorkRemoteMachineRepo] {
    (workspaceRowState == .off ? [] : workspaceMachineOtherCheckouts())
      + remoteReposForActiveProject(machines: machineFleet?.shownMachines ?? [])
  }

  /// The other folders of the open repository on the workspace owner: a
  /// second clone's lanes and chats. The Hub draws them on the open project's
  /// card, so they show with it. Each is read and commanded in its own project
  /// over the project link, which takes a computer that can do that
  /// (`supportsCrossProjectChat`).
  func workspaceMachineOtherCheckouts() -> [WorkRemoteMachineRepo] {
    // Read on every publish, and most computers list one project or none.
    guard rosterProjects.count > 1, supportsCrossProjectChat, !isAccountProjectScope,
          let machineKey = workspaceMachineKey, let activeProject
    else { return [] }
    let match = activeProjectMatch(activeProject)
    return workspaceMachineCheckouts(
      machineKey: machineKey,
      machineName: workspaceMachineDisplayName,
      identity: match.identity,
      account: match.account
    )
  }

  /// Whether `projectId` or `rootPath` is one of `machineKey`'s checkouts of
  /// the open repository, and not another project there. On the workspace
  /// computer that is a checkout other than the open one.
  func isCheckoutOfActiveProject(machineKey: String, projectId: String, rootPath: String?) -> Bool {
    let root = nonEmptyTrimmed(rootPath)
    let repos = machineKey == workspaceMachineKey ? workspaceMachineOtherCheckouts() : remoteReposForActiveProject()
    return repos.contains { repo in
      repo.machineKey == machineKey
        && (repo.projectId == projectId || (root != nil && root == repo.rootPath))
    }
  }

  /// A chat another connected computer's roster lists in the tabs' project,
  /// with the checkout that lists it: what the Work list would show, read
  /// from the rosters rather than from the list.
  func listedRemoteChat(sessionId: String) -> (repo: WorkRemoteMachineRepo, chat: RemoteRosterChat)? {
    for repo in listedRemoteReposForActiveProject() {
      if let chat = repo.chats.first(where: { $0.id == sessionId }) { return (repo, chat) }
    }
    return nil
  }

  /// The checkouts of the open repository on `machines`.
  func remoteReposForActiveProject(machines: [MachineFleet.Machine]) -> [WorkRemoteMachineRepo] {
    guard !machines.isEmpty, let activeProject else { return [] }
    let match = activeProjectMatch(activeProject)
    return workRemoteMachineRepos(
      machines: machines,
      identity: match.identity,
      folderKey: hubProjectFolderKey(activeProject.rootPath, displayName: activeProject.displayName),
      account: match.account
    )
  }

  /// What makes another folder a checkout of the open project's repository.
  private func activeProjectMatch(_ activeProject: MobileProjectSummary) -> (identity: String?, account: WorkAccountCopies?) {
    let rosterOrigin = rosterProject(for: activeProject)?.repoOriginUrl ?? activeRestingCloudProjectOrigin
    let identity = workRepoIdentity(owner: activeProject.repoOwner, name: activeProject.repoName)
      ?? workRepoIdentity(originUrl: rosterOrigin)
    // A repository the account does not list yet still has a host: the open
    // checkout's own origin. Without it `owner/name` would match the same
    // names on another Git host.
    let account = accountCopiesOfActiveProject()
      ?? syncActiveProjectRepoHost(accountHost: nil, rosterOriginUrl: rosterOrigin).map { host in
        WorkAccountCopies(host: host) { _ in (ids: [], main: nil) }
      }
    return (identity, account)
  }

  /// The open project's account project, for `workRemoteMachineRepos`: its
  /// copies match after a GitHub rename, the main copy wins, and an address
  /// on another host does not match. Every caller passes it, so the Work
  /// list, lane links and new lanes use the same folder. Nil for a folder
  /// that is not on the account.
  func accountCopiesOfActiveProject() -> WorkAccountCopies? {
    guard let project = accountProjectForActiveProject() else { return nil }
    let copies = project.copies
    let account = AccountService.shared
    return WorkAccountCopies(project: project) { fleetKey in
      guard let accountKey = account.machine(forFleetKey: fleetKey)?.machineKey else { return (ids: [], main: nil) }
      let onMachine = copies.filter { $0.machineKey == accountKey }
      return (ids: Set(onMachine.map(\.checkoutId)), main: onMachine.first(where: \.isMain)?.checkoutId)
    }
  }

  /// Stands in for the name of a workspace owner that the phone knows no name for.
  static let unnamedComputer = "This computer"

  /// the workspace owner (workspace) machine's name for machine lists and chips: the
  /// account's name for it ("windows") when it has one, as Settings shows it,
  /// else the computer's own host name.
  var workspaceMachineDisplayName: String {
    isCloudFleetKey(workspaceMachineKey) ? ADECloudMachine.name : workspaceMachineAccountName ?? Self.unnamedComputer
  }

  /// `workspaceMachineDisplayName` without the placeholder: nil when the phone
  /// knows no name for the workspace owner.
  var workspaceMachineAccountName: String? {
    accountMachinePresentationName(
      hostIdentity: activeHostProfile?.machineIdentity,
      fallback: nonEmptyTrimmed(hostName) ?? activeHostProfile?.hostName,
      machines: AccountService.shared.machines
    )
  }

  /// The computer a lane lives on, by the name every list shows: whose screen,
  /// simulator or app a live view is.
  func laneMachineName(laneId: String) -> String {
    if let remote = workParseRemoteLaneId(laneId), remote.machineKey != workspaceMachineKey {
      return machineFleet?.machine(for: remote.machineKey)?.name ?? "that computer"
    }
    return isCloudFleetKey(workspaceMachineKey) ? ADECloudMachine.name : workspaceMachineAccountName ?? "your computer"
  }

  /// Whether the lane lives on a DAEX Cloud computer.
  func isCloudLane(_ laneId: String) -> Bool {
    isCloudFleetKey(workParseRemoteLaneId(laneId)?.machineKey ?? workspaceMachineKey)
  }

  /// A person watches one of the lane's live screens on this phone. Only a DAEX
  /// Cloud computer counts it, to stay awake; it never wakes one. A lost one is
  /// followed by the next, a minute later.
  func noteLaneWatching(laneId: String, tool: String) async {
    guard isCloudLane(laneId),
      laneCommandDescriptor("workTools.noteWatching", laneId: laneId)?.policy.allowsPhone == true
    else { return }
    _ = try? await sendCommand(
      action: "workTools.noteWatching",
      args: ["laneId": laneId, "tool": tool],
      disconnectOnTimeout: false,
      timeoutNanoseconds: Self.workToolsRequestTimeoutNanoseconds
    )
  }

  private func activeProjectRepoIdentity(_ accountProject: AccountProject?) -> String? {
    guard let activeProject else { return nil }
    return workRepoIdentity(owner: activeProject.repoOwner, name: activeProject.repoName)
      ?? workRepoIdentity(originUrl: rosterProject(for: activeProject)?.repoOriginUrl)
      // A project DAEX hosts has no owner and name, and none of its computers
      // may be listed.
      ?? workRepoIdentity(originUrl: accountProject?.canonicalCloudOrigin)
  }

  /// Account machine keys that belong to the open project: its account copies
  /// (main copy first) plus any awake/starting DAEX Cloud lane computers for
  /// this repository (which may not be in `project.copies` yet, or may belong
  /// to a newly created repository not yet added to the account project list).
  private func activeProjectCandidateAccountMachineKeys() -> [String] {
    guard activeProject != nil else { return [] }
    let accountProject = accountProjectForActiveProject()
    var keys: [String] = []
    var seen = Set<String>()
    if let project = accountProject {
      let copies = project.copies.filter(\.isMain) + project.copies.filter { !$0.isMain }
      for copy in copies where seen.insert(copy.machineKey.lowercased()).inserted {
        keys.append(copy.machineKey)
      }
    }
    let cloudKeys = syncActiveProjectAwakeCloudMachineKeys(
      instances: cloudServerInstances,
      identity: activeProjectRepoIdentity(accountProject),
      accountHost: syncActiveProjectRepoHost(
        accountHost: workRepoHost(originUrl: accountProject?.canonicalCloudOrigin) ?? accountProject?.host,
        rosterOriginUrl: activeProject.flatMap { rosterProject(for: $0)?.repoOriginUrl }
      )
    )
    for key in cloudKeys where seen.insert(key.lowercased()).inserted {
      keys.append(key)
    }
    return keys
  }

  /// The paired machines (fleet keys) with a copy of the open project: the
  /// account's copies first (the main copy first), awake DAEX Cloud lane
  /// computers for this repository, then every machine whose roster lists the
  /// repository. The workspace owner and sleeping/deleted cloud computers are
  /// left out so resting cloud lanes never starve live machines of fleet slots.
  func activeProjectCopyMachineKeys() -> [String] {
    // An account project open with no computer's copy counts too: its
    // online copies on other computers still serve its lanes.
    guard activeProject != nil, machineFleet != nil else { return [] }
    let projectLink = workspaceMachineKey
    let machines = AccountService.shared.machines
    let waking = wakingCloudMachineKeys
    var keys: [String] = []
    for machineKey in activeProjectCandidateAccountMachineKeys() {
      guard let machine = machines.first(where: { $0.machineKey.lowercased() == machineKey.lowercased() }),
            let key = startOnPhoneKey(for: machine), key != projectLink else { continue }
      keys.append(key)
    }
    keys += remoteReposForActiveProject().map(\.machineKey).filter { $0 != projectLink }
    var seen = Set<String>()
    return keys.filter { key in
      guard seen.insert(key).inserted else { return false }
      return syncCloudMachineConsumesProjectLiveSlot(
        isCloud: isCloudFleetKey(key),
        instance: cloudServerInstance(fleetKey: key),
        isWaking: waking.contains(key)
      )
    }
  }

  /// Pairs, next to the workspace owner, each online account computer that holds a
  /// copy of the open project (or an awake DAEX Cloud lane for it) and that
  /// this phone never paired: the same silent account pairing Start on uses.
  /// Once per computer per app run, one at a time, and only while the live
  /// limit has room. The fleet then keeps it live with the other copies while
  /// the project is open; it does not join the user's connected set. A failure
  /// stays quiet: the computer is listed in Settings with its state.
  /// The open project has a copy on an account computer this phone has no
  /// pairing for yet: the account list tells when it can be paired.
  var activeProjectHasUnpairedCopies: Bool {
    let candidateKeys = activeProjectCandidateAccountMachineKeys()
    guard !candidateKeys.isEmpty else { return false }
    let machines = AccountService.shared.machines
    return candidateKeys.contains { machineKey in
      guard let machine = machines.first(where: { $0.machineKey.lowercased() == machineKey.lowercased() }),
            let deviceId = syncNonEmpty(machine.deviceId),
            !HiddenMachineStore.shared.isHidden(identity: deviceId.lowercased()) else { return false }
      return startOnPhoneKey(for: machine) == nil
    }
  }

  /// Forgets which account computers this app run tried to pair. Call it
  /// when an account leaves: its pairings are deleted, so the computers must
  /// be paired again when that account (or another) signs in.
  func forgetAccountAutoPairAttempts() {
    syncAutoPairedAccountMachines.removeAll()
    syncAutoPairFailedHeartbeat.removeAll()
    SyncLaneCheckouts.shared.clear()
  }

  func connectActiveProjectAccountCopies() {
    guard !syncAutoPairRunning,
          activeProject != nil,
          let fleet = machineFleet,
          let authorization = AccountService.shared.currentPairingAuthorization
    else { return }
    let candidateKeys = activeProjectCandidateAccountMachineKeys()
    guard !candidateKeys.isEmpty else { return }
    let machines = AccountService.shared.machines
    var seen = Set<String>()
    let candidates = candidateKeys.compactMap { machineKey -> AccountMachine? in
      guard let machine = machines.first(where: { $0.machineKey.lowercased() == machineKey.lowercased() }),
            machine.online,
            let deviceId = syncNonEmpty(machine.deviceId),
            !HiddenMachineStore.shared.isHidden(identity: deviceId.lowercased()),
            !fleet.isDisconnectedByUser(HiddenMachineStore.fleetKey(deviceId: deviceId)),
            startOnPhoneKey(for: machine) == nil,
            !syncAutoPairedAccountMachines.contains(machine.machineKey),
            syncAutoPairRetryDue(lastSeenAt: machine.lastSeenAt, failedAt: syncAutoPairFailedHeartbeat[machine.machineKey]),
            seen.insert(machine.machineKey).inserted
      else { return nil }
      return machine
    }
    guard !candidates.isEmpty else { return }
    // Counted down here: a pairing joins the project's machines only at the
    // fleet's next update, so re-reading the room would pair past the limit.
    let initialRoom = fleet.projectMachineRoom
    guard initialRoom > 0 else { return }
    syncAutoPairRunning = true
    Task { @MainActor in
      defer { syncAutoPairRunning = false }
      var room = initialRoom
      for machine in candidates {
        guard room > 0 else { break }
        syncAutoPairedAccountMachines.insert(machine.machineKey)
        switch await pairAccountMachineAlongside(machine, authorization: authorization, keepConnected: false) {
        case .success:
          syncAutoPairFailedHeartbeat[machine.machineKey] = nil
          // Only a pairing that worked takes a slot; a failed one leaves it.
          room -= 1
          // The new pairing is a copy's machine now: the project keeps it live.
          fleet.scheduleProjectMachinesUpdate()
        case .failure(let failure):
          syncFleetAutoPairLog.notice("auto pair of a project copy's computer failed: \(failure.message, privacy: .public)")
          syncAutoPairedAccountMachines.remove(machine.machineKey)
          syncAutoPairFailedHeartbeat[machine.machineKey] = (
            seen: machine.lastSeenAt ?? 0,
            failures: (syncAutoPairFailedHeartbeat[machine.machineKey]?.failures ?? 0) + 1
          )
        }
      }
      // A project change during this batch found it running and did nothing.
      // This update runs after the flag clears and pairs that project's
      // copies; each computer above is already marked as tried.
      fleet.scheduleProjectMachinesUpdate()
    }
  }

  /// `machineKey`'s main checkout of the open repository, if it has one:
  /// where new lanes and chats go. A lane that exists is asked for by its id
  /// (`remoteLaneRepo(laneId:)`), because it can be in another checkout there.
  func remoteLaneRepo(machineKey: String) -> WorkRemoteMachineRepo? {
    remoteReposForActiveProject().first { $0.machineKey == machineKey }
  }

  /// The checkout a namespaced lane lives in: one of its machine's checkouts,
  /// or one of the workspace owner's other checkouts. Nil for a lane of the
  /// open project, when its machine no longer lists the repository, and when two
  /// checkouts list the lane. A lane no checkout is known to hold answers with
  /// the machine's main one. To send something where nil means the open project,
  /// use `laneRepo(laneId:)`: it throws instead of hiding which nil this is.
  func remoteLaneRepo(laneId: String) -> WorkRemoteMachineRepo? {
    try? laneRepo(laneId: laneId)
  }

  /// `remoteLaneRepo(laneId:)`, where nil is only ever a lane of the open
  /// project. `namedProjectId` is the project the caller names, marked or not.
  func laneRepo(laneId: String, namedProjectId: String? = nil) throws -> WorkRemoteMachineRepo? {
    guard let target = try syncRemoteLaneTarget(args: ["laneId": laneId]) else { return nil }
    let named = namedProjectId.map { syncFleetParseMarkedProjectId($0)?.projectId ?? $0 }
    return try laneCheckout(for: target, namedProjectId: named)
  }

  /// A checkout's project as its own computer's roster tells it, to open it
  /// there (`openProjectAndWait`).
  func checkoutProject(machineKey: String, projectId: String) -> MobileProjectSummary? {
    let projects = machineKey == workspaceMachineKey ? rosterProjects : machineFleet?.machine(for: machineKey)?.projects
    return projects?.first { $0.projectId == projectId }?.asRemoteMachineProjectSummary
  }

  /// The listed checkout a machine-marked project id names, to read its lanes.
  func requireCheckout(markedProjectId: String?) throws -> WorkRemoteMachineRepo {
    guard let repo = (workspaceMachineOtherCheckouts() + remoteReposForActiveProject())
      .first(where: { $0.markedProjectId == markedProjectId }) else { throw syncLaneMachineListsNoCheckout }
    return repo
  }

  /// Whether `repo` still has older chats to page in, on the link that reads it:
  /// the workspace owner for a checkout there, else that computer's own.
  func hasMoreOlderChats(in repo: WorkRemoteMachineRepo) -> Bool {
    repo.machineKey == workspaceMachineKey
      ? hasMoreOlderRosterChats(projectId: repo.projectId)
      : machineFleet?.connection(for: repo.machineKey)?.hasMoreOlderRosterChats(projectId: repo.projectId) == true
  }

  func isLoadingOlderChats(in repo: WorkRemoteMachineRepo) -> Bool {
    repo.machineKey == workspaceMachineKey
      ? rosterOlderChats[repo.projectId]?.loading == true
      : machineFleet?.connection(for: repo.machineKey)?.isLoadingOlderRosterChats(projectId: repo.projectId) == true
  }

  func hasLoadedOlderChats(in repo: WorkRemoteMachineRepo) -> Bool {
    repo.machineKey == workspaceMachineKey
      ? rosterOlderChats[repo.projectId] != nil
      : machineFleet?.connection(for: repo.machineKey)?.hasLoadedOlderRosterChats(projectId: repo.projectId) == true
  }

  /// The next page of `repo`'s older chats.
  func loadOlderChats(in repo: WorkRemoteMachineRepo) async {
    if repo.machineKey == workspaceMachineKey {
      await loadOlderRosterChats(projectId: repo.projectId)
    } else {
      await machineFleet?.connection(for: repo.machineKey)?.loadOlderRosterChats(projectId: repo.projectId, all: false)
    }
  }

  /// The lane ids two copies of the project on one machine share, for a list
  /// that shows the lanes of every copy in `repos`. `read` gives more plain ids
  /// of a checkout: a read lists the archived lanes, which no roster has. Made
  /// once for a list, never for each lane.
  func copyLaneIds(
    of repos: [WorkRemoteMachineRepo],
    read: (WorkRemoteMachineRepo) -> [String] = { _ in [] }
  ) -> SyncCopyLaneIds {
    SyncCopyLaneIds(ofCopies: Dictionary(grouping: repos, by: \.machineKey).mapValues { copies in
      copies.map { workKnownLaneIds($0).union(read($0)) }
        // The open project is a copy too, and no list of checkouts has it.
        + (copies[0].machineKey == workspaceMachineKey ? [openProjectLaneIds()] : [])
    })
  }

  /// Every lane the open project is known to have, archived ones too.
  func openProjectLaneIds() -> Set<String> {
    let open = activeProject.flatMap { rosterProject(for: $0) }
    let listed = Set(open?.lanes.map(\.id) ?? []).union(open?.chats.map(\.laneId) ?? [])
    // The account's list of a repository opens no copy of it.
    return isAccountProjectScope ? listed : listed.union(localLaneIds())
  }

  /// The plain ids of the lanes a copy other than `projectId` has on the same
  /// machine: a reply about one of them has to name its copy. None when
  /// `projectId` is no copy of the open project.
  func laneIdsOfOtherCopies(machineKey: String, projectId: String) -> Set<String> {
    let copies = checkoutsOfActiveProject(on: machineKey)
    let others = copies.filter { $0.projectId != projectId }
    guard others.count < copies.count else { return [] }
    let known = others.reduce(into: Set<String>()) { $0.formUnion(workKnownLaneIds($1)) }
    return machineKey == workspaceMachineKey ? known.union(openProjectLaneIds()) : known
  }

  /// A machine's checkouts of the open repository; on the workspace owner, all but
  /// the open project.
  func checkoutsOfActiveProject(on machineKey: String) -> [WorkRemoteMachineRepo] {
    (machineKey == workspaceMachineKey ? workspaceMachineOtherCheckouts() : remoteReposForActiveProject())
      .filter { $0.machineKey == machineKey }
  }

  /// The workspace owner has told which folders of the repository it has: its
  /// roster came on this connection, or it is one that lists no other project.
  var workspaceCheckoutsAreKnown: Bool {
    rosterLiveOnConnection || (connectionState == .connected && !supportsCrossProjectChat)
  }

  /// The open project (`screenScope`), once `workspaceCheckoutsAreKnown`: from then
  /// on an id saved with this computer's name says whose lane it is.
  var knownCheckoutsScope: String? { workspaceCheckoutsAreKnown ? screenScope : nil }

  /// The open project's own id of a lane id that names the workspace owner.
  /// Nil for another copy's lane, and while the computer has not told which
  /// copies it has: the id could be any copy's then.
  func ownLaneId(_ laneId: String) -> String? {
    guard activeProjectId != nil, workspaceCheckoutsAreKnown,
          let remote = workParseRemoteLaneId(laneId), remote.machineKey == workspaceMachineKey,
          !isLaneOfOtherCheckout(laneId) else { return nil }
    return remote.laneId
  }

  /// The lane of `sessionId`'s chat, as an id that leads to the chat's own copy
  /// of the project when another copy there has a lane with this id.
  func laneId(_ laneId: String, ofChat sessionId: String) -> String {
    guard let remote = workParseRemoteLaneId(laneId), remote.checkoutProjectId == nil,
          let projectId = chatCommandScope(for: sessionId).projectId else { return laneId }
    let plainProjectId = syncFleetParseMarkedProjectId(projectId)?.projectId ?? projectId
    guard let copy = checkoutsOfActiveProject(on: remote.machineKey).first(where: { $0.projectId == plainProjectId })
    else { return laneId }
    return self.laneId(laneId, inCheckout: copy)
  }

  /// One lane of `repo`, as an id that leads to `repo`. A list makes its
  /// `copyLaneIds` once instead.
  func laneId(_ laneId: String, inCheckout repo: WorkRemoteMachineRepo) -> String {
    copyLaneIds(of: checkoutsOfActiveProject(on: repo.machineKey)).laneId(laneId, in: repo)
  }

  /// The open lanes among `lanes`, read from `repo`, for a picker: each id leads
  /// back to `repo`.
  func pickerLanes(_ lanes: [LaneSummary], in repo: WorkRemoteMachineRepo) -> [LaneSummary] {
    let ids = copyLaneIds(of: checkoutsOfActiveProject(on: repo.machineKey)) { copy in
      copy.id == repo.id ? lanes.compactMap { workParseRemoteLaneId($0.id)?.laneId } : []
    }
    return lanes.filter { $0.archivedAt == nil }.map { lane in
      var lane = lane
      lane.id = ids.laneId(lane.id, in: repo)
      return lane
    }
  }

  /// `syncLaneCheckout` over the checkouts this phone knows. Throws when
  /// another machine no longer lists the repository.
  func laneCheckout(for target: SyncRemoteLaneTarget, namedProjectId: String?) throws -> WorkRemoteMachineRepo? {
    let answeredBy = { SyncLaneCheckouts.shared.allProjectIds(laneId: $0) }
    if target.machineKey == workspaceMachineKey {
      let others = workspaceMachineOtherCheckouts()
      guard !others.isEmpty || target.checkoutProjectId != nil else { return nil }
      let open = activeProject.flatMap { rosterProject(for: $0) }
      lazy var openLaneIds = openProjectLaneIds()
      return try syncLaneCheckout(
        for: target,
        in: others,
        namedProjectId: namedProjectId,
        answeredBy: answeredBy,
        openProject: (
          ids: Set([activeProject?.id, open?.projectId, isAccountProjectScope ? nil : activeProjectId].compactMap { $0 }),
          holds: { openLaneIds.contains($0) }
        )
      )
    }
    guard let checkout = try syncLaneCheckout(
      for: target,
      in: remoteReposForActiveProject().filter { $0.machineKey == target.machineKey },
      namedProjectId: namedProjectId,
      answeredBy: answeredBy
    ) else { throw syncLaneMachineListsNoCheckout }
    return checkout
  }

  /// A namespaced lane of a checkout that is not the open project: another
  /// machine's, or another folder's on the workspace owner. Its rows and its detail
  /// are not in `ade.db`. A lane two folders list is not taken for the open
  /// project's either.
  func isLaneOfOtherCheckout(_ laneId: String) -> Bool {
    guard let remote = workParseRemoteLaneId(laneId) else { return false }
    if remote.machineKey != workspaceMachineKey { return true }
    do { return try laneRepo(laneId: laneId) != nil } catch { return true }
  }

  /// Resolve before any suspension. Ambiguous copies never share a disk entry.
  func laneDetailAddress(_ id: String) throws -> LaneDetailAddress {
    if let target = try syncRemoteLaneTarget(args: ["laneId": id]) {
      if let copy = SyncRemoteWorkCopyProjects.shared.project(laneId: id) {
        return LaneDetailAddress(machine: target.machineKey, project: copy.projectId, id: id, routed: true)
      }
      if let repo = try laneCheckout(for: target, namedProjectId: target.checkoutProjectId) {
        return LaneDetailAddress(machine: repo.machineKey, project: repo.projectId, id: id, routed: true)
      }
      // `laneCheckout` returns nil only when a namespaced lane belongs to the
      // workspace owner's open project; never assume the open project for another machine.
      guard let workspaceMachineKey, target.machineKey == workspaceMachineKey else {
        throw syncLaneMachineListsNoCheckout
      }
    }
    guard let project = openProjectPlace.projectId ?? activeProjectId, !isAccountProjectScope else {
      throw syncLaneMachineListsNoCheckout
    }
    return LaneDetailAddress(machine: workspaceMachineKey ?? "", project: project, id: id, routed: false)
  }

  /// `remoteLaneRepo`, or the error every lane route of another machine
  /// fails closed with.
  func requireRemoteLaneRepo(machineKey: String) throws -> WorkRemoteMachineRepo {
    guard let repo = remoteLaneRepo(machineKey: machineKey) else { throw syncLaneMachineListsNoCheckout }
    return repo
  }

  /// `remoteLaneRepo(laneId:)`, or why there is none.
  func requireRemoteLaneRepo(laneId: String) throws -> WorkRemoteMachineRepo {
    guard let repo = try laneRepo(laneId: laneId) else { throw syncLaneMachineListsNoCheckout }
    return repo
  }

  /// The lane snapshots of one other machine's checkout, with namespaced
  /// ids. Throws when that machine is not live.
  func fetchRemoteLaneSnapshots(repo: WorkRemoteMachineRepo, timeoutNanoseconds: UInt64) async throws -> [LaneListSnapshot] {
    let args: [String: Any] = [
      "includeArchived": true,
      "includeStatus": true,
      "includeConflictStatus": true,
    ]
    let raw = try await sendCommand(
      action: "lanes.refreshSnapshots",
      args: args,
      timeoutNanoseconds: timeoutNanoseconds,
      targetProjectId: repo.markedProjectId,
      targetProjectRootPath: repo.rootPath,
      fallbackToActiveProjectScope: false
    )
    // The router tagged the reply's lane ids (a `lanes.*` reply from another
    // machine).
    let payload = try await decodeHydrationPayloadOffMain(raw, as: LaneRefreshPayload.self, domainLabel: "lane")
    if let snapshots = payload.snapshots { return snapshots }
    return payload.lanes.map { LaneListSnapshot(lane: $0, runtime: syncRemoteLaneEmptyRuntime) }
  }
}

// MARK: - A chat's work copies on other machines

/// The project each work copy lane the phone has named lives in on its
/// machine, keyed by the namespaced lane id (`registerRemoteWorkCopyLane`).
///
/// A work copy (`remote-work-…`) is not a lane of the open repository's
/// checkout there: it belongs to the project the chat's brain resolved for the
/// call (`AgentChatRemoteWorkUse.projectId`). `routeOrStripFleetTarget` reads
/// this so the copy's `apple.*`, `android.*` and `workTools.*` calls reach that
/// project, never a checkout `laneCheckout` would pick.
final class SyncRemoteWorkCopyProjects: @unchecked Sendable {
  static let shared = SyncRemoteWorkCopyProjects()

  struct Project: Equatable {
    let projectId: String
    let rootPath: String?
  }

  private let lock = NSLock()
  private var projects: [String: Project] = [:]

  func note(laneId: String, project: Project) {
    lock.lock()
    defer { lock.unlock() }
    projects[laneId] = project
  }

  func project(laneId: String) -> Project? {
    lock.lock()
    defer { lock.unlock() }
    return projects[laneId.trimmingCharacters(in: .whitespacesAndNewlines)]
  }

  /// An account left: its work copies are not the next one's.
  func clear() {
    lock.lock()
    defer { lock.unlock() }
    projects.removeAll()
  }
}

extension SyncService {
  /// The lane id this phone uses for a chat's work copy on another machine:
  /// the copy's lane namespaced to that machine's fleet key, so every
  /// lane-routed call (`apple.*`, `android.*`, `workTools.*`, `macDesktop.*`)
  /// goes to that machine and its live sockets dial it. Also namespaced when
  /// that machine is the workspace owner; the router strips it there.
  ///
  /// Nil when the phone cannot reach the machine: the account does not list it
  /// (its `machineKey` is the account directory's), or it is not paired with
  /// this phone. Nothing is sent then; the call never falls back to the
  /// workspace owner, where the same lane id means nothing.
  func registerRemoteWorkCopyLane(_ device: WorkRemoteWorkDevice) -> String? {
    guard let deviceId = AccountService.shared.machines
      .first(where: { $0.machineKey == device.machineKey })?.deviceId
      .flatMap(nonEmptyTrimmed)
    else { return nil }
    let fleetKey = HiddenMachineStore.fleetKey(deviceId: deviceId)
    guard fleetKey == workspaceMachineKey || machineFleet?.connection(for: fleetKey) != nil else { return nil }
    let laneId = workRemoteLaneId(machineKey: fleetKey, laneId: device.workCopyLaneId)
    SyncRemoteWorkCopyProjects.shared.note(
      laneId: laneId,
      project: .init(projectId: device.projectId, rootPath: device.projectRootPath)
    )
    return laneId
  }
}

// MARK: - PRs of other machines (see Views/PRs/PrRemoteMachines.swift)

extension SyncService {
  /// One other machine's PR rows for its checkout of the open repository,
  /// with namespaced lane ids. Throws when that machine is not live.
  func fetchRemotePullRequestRows(repo: WorkRemoteMachineRepo, timeoutNanoseconds: UInt64) async throws -> [PrRemoteSummaryRow] {
    let raw = try await sendCommand(
      action: "prs.list",
      args: [:],
      timeoutNanoseconds: timeoutNanoseconds,
      targetProjectId: repo.markedProjectId,
      targetProjectRootPath: repo.rootPath,
      fallbackToActiveProjectScope: false
    )
    // The router tagged the reply's lane ids (a `prs.*` reply from another
    // machine).
    return try await decodeHydrationPayloadOffMain(raw, as: [PrRemoteSummaryRow].self, domainLabel: "pull request")
  }

  /// `preflightCreateLaneFromPrBranch` on the machine the lane would be made on.
  func preflightCreateLaneFromPrBranch(
    repoOwner: String,
    repoName: String,
    githubPrNumber: Int,
    on machine: PrLaneMachine
  ) async throws -> PrAutoMapPreflightResult {
    guard let target = machine.target else {
      return try await preflightCreateLaneFromPrBranch(repoOwner: repoOwner, repoName: repoName, githubPrNumber: githubPrNumber)
    }
    return try await sendDecodableCommand(
      action: "prs.preflightCreateLaneFromPrBranch",
      args: ["repoOwner": repoOwner, "repoName": repoName, "githubPrNumber": githubPrNumber],
      targetProjectId: target.projectId,
      targetProjectRootPath: target.rootPath,
      fallbackToActiveProjectScope: false,
      as: PrAutoMapPreflightResult.self
    )
  }

  /// `createLaneFromPrBranch` on the chosen machine. The new lane and the PR
  /// row live there; the reply's lane ids come back namespaced.
  @discardableResult
  func createLaneFromPrBranch(
    repoOwner: String,
    repoName: String,
    githubPrNumber: Int,
    on machine: PrLaneMachine
  ) async throws -> PrAutoMapCreateResult {
    guard let target = machine.target else {
      return try await createLaneFromPrBranch(repoOwner: repoOwner, repoName: repoName, githubPrNumber: githubPrNumber)
    }
    return try await sendDecodableCommand(
      action: "prs.createLaneFromPrBranch",
      args: ["repoOwner": repoOwner, "repoName": repoName, "githubPrNumber": githubPrNumber],
      targetProjectId: target.projectId,
      targetProjectRootPath: target.rootPath,
      fallbackToActiveProjectScope: false,
      as: PrAutoMapCreateResult.self
    )
  }
}

extension SyncService {
  /// Deletes a lane only when no session (a chat, a CLI, a shell, an
  /// archived one too) ever ran in it. The machine checks and deletes in one
  /// step, now or never: this is never queued, and an older machine refuses
  /// the action and keeps the lane. True when the lane went.
  func deleteLaneIfUnused(laneId: String, targetProjectId: String?, targetProjectRootPath: String?) async throws -> Bool {
    let raw = try await sendCommand(
      action: "lanes.deleteIfUnused",
      args: ["laneId": laneId],
      targetProjectId: targetProjectId,
      targetProjectRootPath: targetProjectRootPath,
      fallbackToActiveProjectScope: false,
      queueWhenOffline: false
    )
    return (raw as? [String: Any])?["deleted"] as? Bool == true
  }
}
