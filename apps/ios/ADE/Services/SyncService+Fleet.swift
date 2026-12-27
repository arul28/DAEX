import Foundation

// Value types of the machine fleet: dial results, routes to chats on other
// machines, and the hello terms both connection kinds share.

struct SyncFleetDialResult {
  let task: URLSessionWebSocketTask
  let helloPayload: [String: Any]
  let address: String
}

/// The defaults key of one machine's offline roster.
func syncRosterCacheKey(host: String) -> String {
  "ade.roster.cache.v2.\(Data(host.utf8).base64EncodedString())"
}

/// One saved, credentialed machine the fleet may keep live.
struct SyncFleetMachineProfile: Equatable {
  let machineKey: String
  let profile: HostConnectionProfile
}

/// A chat on another paired machine, and the project it belongs to there.
struct SyncRemoteMachineChat: Hashable {
  let machineKey: String
  let projectId: String
  let rootPath: String
}

/// Where a chat lives in `machineFleet` (live or resting cloud computer roster),
/// including chats in other projects not listed in `workListRemoteChats`.
struct SyncFleetChatLocation: Equatable {
  let machineKey: String
  let projectId: String
  let rootPath: String?
  let chat: RemoteRosterChat
}

extension SyncService {
  /// Finds `sessionId` across every machine this phone reads (including
  /// resting DAEX Cloud computers' synthetic rosters). Checks `preferredMachineKey`
  /// and `remoteMachineChat(sessionId:)` first, then other non-focused machines,
  /// then the focused machine. The focused machine's chats are in the phone's
  /// own roster, not in `machineFleet`.
  ///
  /// `preferredMachineKey` with `preferredProjectId` name one copy: the chat is
  /// there or nowhere, because another copy can have a chat with the same id.
  func fleetChatLocation(
    sessionId: String,
    preferredMachineKey: String? = nil,
    preferredProjectId: String? = nil
  ) -> SyncFleetChatLocation? {
    let trimmed = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    func find(in projects: [RemoteRosterProject], machineKey: String) -> SyncFleetChatLocation? {
      for project in projects {
        if let chat = project.chats.first(where: { $0.id == trimmed }) {
          return SyncFleetChatLocation(
            machineKey: machineKey,
            projectId: project.projectId,
            rootPath: project.rootPath,
            chat: chat
          )
        }
      }
      return nil
    }
    func find(on machineKey: String, projectId: String? = nil) -> SyncFleetChatLocation? {
      let projects = (machineKey == focusedMachineKey
        ? rosterProjectsIncludingOlderChats
        : machineFleet?.machine(for: machineKey)?.projects) ?? []
      return find(
        in: projectId.map { id in projects.filter { $0.projectId == id } } ?? projects,
        machineKey: machineKey
      )
    }
    let route = remoteMachineChat(sessionId: trimmed)
    // The chat's own copy first: a copied folder has chats with the same ids.
    let routed = route.flatMap { find(on: $0.machineKey, projectId: $0.projectId) }
    if let key = preferredMachineKey {
      if let preferredProjectId { return find(on: key, projectId: preferredProjectId) }
      if let routed, routed.machineKey == key { return routed }
      if let found = find(on: key) { return found }
    }
    if let routed { return routed }
    if let key = route?.machineKey, key != preferredMachineKey, let found = find(on: key) { return found }
    // Resting (unpaired) DAEX Cloud rosters too: a sleeping computer's chats live there.
    for machine in (machineFleet?.machines ?? []) + (machineFleet?.restingCloudMachines ?? [])
    where machine.machineKey != focusedMachineKey {
      if let found = find(in: machine.projects, machineKey: machine.machineKey) { return found }
    }
    return focusedMachineKey.flatMap { find(on: $0) }
  }

  /// Where a chat that `sessionId`'s chat names (its parent or a child) lives:
  /// in that chat's own copy of the project, else wherever it is listed.
  func relatedChatLocation(_ relatedId: String, of sessionId: String) -> SyncFleetChatLocation? {
    let own = leadOwner(of: sessionId)
    return own.machineKey.flatMap {
      fleetChatLocation(sessionId: relatedId, preferredMachineKey: $0, preferredProjectId: own.projectId)
    } ?? fleetChatLocation(sessionId: relatedId, preferredMachineKey: own.machineKey)
  }

  /// The lane id that opens the chat at `location`: plain for the focused
  /// machine's open project, else namespaced, also for the focused machine's
  /// other checkouts. It names its checkout when another copy there has the lane.
  func navigationLaneId(of location: SyncFleetChatLocation) -> String {
    let checkout = checkoutsOfActiveProject(on: location.machineKey).first { $0.projectId == location.projectId }
    if checkout == nil, location.machineKey == focusedMachineKey { return location.chat.laneId }
    let laneId = workRemoteLaneId(machineKey: location.machineKey, laneId: location.chat.laneId)
    return checkout.map { self.laneId(laneId, inCheckout: $0) } ?? laneId
  }
}

/// Routes the work of one async task to a chat's machine. The chat screen of a
/// chat on another machine runs its artifact reads inside
/// `SyncFleetTaskRoute.$chat.withValue(...)`, so calls that carry no session id
/// (file reads by artifact id) still reach the right machine.
enum SyncFleetTaskRoute {
  @TaskLocal static var chat: SyncRemoteMachineChat?
  /// The project of a chat on the focused machine that is not its active
  /// project, so its artifact reads name that project.
  @TaskLocal static var project: String?
  /// The scout's chat whose proof is read: its files come from the scout's home.
  @TaskLocal static var botChat: String?
}

struct SyncFleetCommandRoute {
  let connection: MachineConnection
  let projectId: String?
  let rootPath: String?
}

private let syncFleetMarkerSeparator: Character = "\u{1}"

/// A project id that also names its machine. Only `chatCommandScope(for:)`
/// makes one, and only `syncFleetRoute` reads it: the command goes to that
/// machine with the plain project id, so the marker never reaches a host.
func syncFleetMarkedProjectId(machineKey: String, projectId: String) -> String {
  "fleet\(syncFleetMarkerSeparator)\(machineKey)\(syncFleetMarkerSeparator)\(projectId)"
}

func syncFleetParseMarkedProjectId(_ value: String?) -> (machineKey: String, projectId: String)? {
  guard let value, value.hasPrefix("fleet\(syncFleetMarkerSeparator)") else { return nil }
  let parts = value.split(separator: syncFleetMarkerSeparator, maxSplits: 2, omittingEmptySubsequences: false)
  guard parts.count == 3, !parts[1].isEmpty else { return nil }
  return (String(parts[1]), String(parts[2]))
}

/// Returns the non-focused fleet machine key targeted by `(targetProjectId, laneId)`,
/// matching `routeOrStripFleetTarget` precedence (`laneId` remote namespace first,
/// then fleet-marked `targetProjectId`), or nil when the command targets the focused machine.
func syncFleetTargetMachineKey(
  targetProjectId: String?,
  laneId: String?,
  focusedMachineKey: String?
) -> String? {
  if let laneId,
     let remote = workParseRemoteLaneId(laneId),
     remote.machineKey != focusedMachineKey {
    return remote.machineKey
  }
  if let marked = syncFleetParseMarkedProjectId(targetProjectId),
     marked.machineKey != focusedMachineKey {
    return marked.machineKey
  }
  return nil
}

/// Pure, zero-allocation check for whether a command targeting `(targetProjectId, laneId)`
/// can be sent live. Targets pointing at a non-focused fleet machine check that machine's
/// live state instead of gating on the focused socket.
func syncCanSendLiveCommand(
  targetProjectId: String?,
  laneId: String?,
  focusedMachineKey: String?,
  focusedCanSendLive: Bool,
  isFleetMachineLive: (String) -> Bool
) -> Bool {
  if let targetMachineKey = syncFleetTargetMachineKey(
    targetProjectId: targetProjectId,
    laneId: laneId,
    focusedMachineKey: focusedMachineKey
  ) {
    return isFleetMachineLive(targetMachineKey)
  }
  return focusedCanSendLive
}

/// Target chosen by automatic offline failover when the focused machine drops
/// offline past its reconnect window (or is disconnected by the user) while
/// inside an active project.
struct SyncOfflineFailoverTarget: Equatable {
  let machineKey: String
  let projectId: String
  let rootPath: String?
  let displayName: String
}

/// Pure policy for automatic offline failover while inside an active project,
/// matching web's `useWebTabsFollowComputers`. Zero timers/polling: called
/// strictly on `focusedMachineListsWork` transitions. Prefers a non-cloud live
/// fleet machine holding the same repository/project, never wakes a sleeping
/// cloud computer, and enforces a cooldown to prevent failover thrashing.
func syncOfflineFailoverTarget(
  inActiveProject: Bool,
  isAccountProjectScope: Bool,
  isProjectSwitching: Bool,
  focusedMachineListsWork: Bool,
  focusedMachineKey: String?,
  candidateRepos: [WorkRemoteMachineRepo],
  isLive: (String) -> Bool,
  isCloud: (String) -> Bool,
  displayName: (WorkRemoteMachineRepo) -> String,
  lastFailoverAt: Date?,
  now: Date,
  cooldown: TimeInterval = 15
) -> SyncOfflineFailoverTarget? {
  guard inActiveProject,
        !isAccountProjectScope,
        !isProjectSwitching,
        !focusedMachineListsWork
  else { return nil }
  if let lastFailoverAt, now.timeIntervalSince(lastFailoverAt) < cooldown {
    return nil
  }
  var fallbackCloud: WorkRemoteMachineRepo?
  for repo in candidateRepos {
    guard repo.machineKey != focusedMachineKey, isLive(repo.machineKey) else { continue }
    if !isCloud(repo.machineKey) {
      return SyncOfflineFailoverTarget(
        machineKey: repo.machineKey,
        projectId: repo.projectId,
        rootPath: repo.rootPath,
        displayName: displayName(repo)
      )
    }
    if fallbackCloud == nil { fallbackCloud = repo }
  }
  guard let cloud = fallbackCloud else { return nil }
  return SyncOfflineFailoverTarget(
    machineKey: cloud.machineKey,
    projectId: cloud.projectId,
    rootPath: cloud.rootPath,
    displayName: displayName(cloud)
  )
}

enum SyncFleetTargetResolution {
  case routed(Any)
  /// For the focused machine: the plain project id and its root, and the args
  /// with any machine tag taken off their lane ids.
  case focused(projectId: String?, rootPath: String?, args: [String: Any])
}

/// The transport terms a host's `hello_ok` sets. The focused connection and
/// the roster connections read them the same way.
struct SyncHelloNegotiation {
  let features: [String: Any]?
  /// The frame size for chunked envelopes, or nil when the host does not chunk.
  let chunkedMaxFrameBytes: Int?
  /// The deflate threshold, or nil when the host does not compress.
  let deflateThresholdBytes: Int?

  init(helloPayload payload: [String: Any]) {
    let features = payload["features"] as? [String: Any]
    self.features = features
    if let chunking = features?["chunkedEnvelopes"] as? [String: Any],
       chunking["enabled"] as? Bool == true,
       let frameBytes = (chunking["maxFrameBytes"] as? NSNumber)?.intValue,
       frameBytes > 1_024 {
      chunkedMaxFrameBytes = min(syncDefaultMaxFrameBytes, frameBytes)
    } else {
      chunkedMaxFrameBytes = nil
    }
    if let compression = payload["compression"] as? [String: Any],
       compression["codec"] as? String == SyncWireCompressionCodec.deflate.rawValue,
       let threshold = (compression["thresholdBytes"] as? NSNumber)?.intValue,
       threshold > 0 {
      deflateThresholdBytes = threshold
    } else {
      deflateThresholdBytes = nil
    }
  }

  /// A feature is on when its first known spelling says so: either
  /// `{ "enabled": true }` or a plain `true`.
  func featureEnabled(_ keys: String...) -> Bool {
    featureEnabled(keys)
  }

  func featureEnabled(_ keys: [String]) -> Bool {
    for key in keys {
      if let feature = features?[key] as? [String: Any],
         let enabled = feature["enabled"] as? Bool {
        return enabled
      }
      if let value = features?[key] as? Bool {
        return value
      }
    }
    return false
  }
}

// MARK: - The place of a delete, an archive or a Lead change

/// The computer and the project a delete or an archive is about. A menu or a
/// question takes it when it opens, and every send compares it with where the
/// command would go then: two copies of a project have chats and lanes with the
/// same ids, and the list can go over to the other copy meanwhile.
struct SyncPlace: Equatable {
  /// Nil while no computer is focused.
  let machineKey: String?
  /// Nil for a DAEX Cloud computer, which has one copy, and outside a project.
  let projectId: String?
  let rootPath: String?

  /// One folder on one computer. The phone and the computer can know an open
  /// project by two ids, so the folder says it too.
  func isSame(as other: SyncPlace) -> Bool {
    guard machineKey == other.machineKey else { return false }
    return projectId == other.projectId || (rootPath != nil && rootPath == other.rootPath)
  }
}

/// Code 51: the command was never sent.
let syncPlaceChangedError = NSError(domain: "ADE", code: 51, userInfo: [
  NSLocalizedDescriptionKey: "This moved to another computer or copy, so nothing changed.",
])

extension SyncService {
  private func place(machineKey: String?, projectId: String?, rootPath: String?) -> SyncPlace {
    if isCloudFleetKey(machineKey) { return SyncPlace(machineKey: machineKey, projectId: nil, rootPath: nil) }
    return SyncPlace(
      machineKey: machineKey,
      projectId: nonEmptyTrimmed(projectId),
      rootPath: rootPath.flatMap { syncNormalizedProjectRootScope($0) }
    )
  }

  /// The project that is open on the focused computer.
  var openProjectPlace: SyncPlace {
    place(
      machineKey: focusedMachineKey,
      projectId: activeProject.flatMap { rosterProject(for: $0) }?.projectId ?? activeProjectId,
      rootPath: activeProjectRootPath
    )
  }

  /// The copy that one computer's part of an "every computer" list is about.
  func place(of copy: ProjectCopyMachine) -> SyncPlace {
    guard !copy.isFocused else { return openProjectPlace }
    let projectId = syncFleetParseMarkedProjectId(copy.projectId)?.projectId ?? copy.projectId
    return place(machineKey: copy.machineKey, projectId: projectId, rootPath: copy.rootPath)
  }

  /// The computer of a place, by the name every list shows.
  func machineName(of place: SyncPlace) -> String {
    if let machineKey = place.machineKey, machineKey != focusedMachineKey {
      return machineFleet?.machine(for: machineKey)?.name ?? "that computer"
    }
    return isCloudFleetKey(focusedMachineKey) ? ADECloudMachine.name : focusedMachineAccountName ?? "this computer"
  }

  /// Where a command about this chat goes now.
  func place(ofSession sessionId: String) -> SyncPlace {
    // A row of one saved copy names its computer itself.
    if let saved = cloudSessionCopyRef(rowId: sessionId) {
      return SyncPlace(machineKey: saved.machineKey, projectId: nil, rootPath: nil)
    }
    let remote = remoteMachineChat(sessionId: sessionId)
    if isPersonalChatScope(sessionId: sessionId) || botChatId(for: sessionId) != nil || remote?.projectId.isEmpty == true {
      return SyncPlace(machineKey: remote?.machineKey ?? focusedMachineKey, projectId: nil, rootPath: nil)
    }
    let owner = leadOwner(of: sessionId)
    guard !owner.keepsPhoneRow else { return openProjectPlace }
    return place(machineKey: owner.machineKey, projectId: owner.projectId, rootPath: chatCommandScope(for: sessionId).rootPath)
  }

  /// Where a listed row says its chat is.
  func place(ofRow row: TerminalSessionSummary) -> SyncPlace {
    guard cloudSessionCopyRef(rowId: row.id) == nil else { return place(ofSession: row.id) }
    guard let lane = workParseRemoteLaneId(row.laneId) else { return openProjectPlace }
    let route = remoteMachineChat(sessionId: row.id).flatMap { $0.machineKey == lane.machineKey ? $0 : nil }
    let projectId = lane.checkoutProjectId ?? row.checkoutProjectId ?? route?.projectId
    return place(machineKey: lane.machineKey, projectId: projectId, rootPath: nil)
  }

  /// Where a command about this lane goes now. Throws where its id can mean two copies.
  func place(ofLane laneId: String) throws -> SyncPlace {
    guard let lane = workParseRemoteLaneId(laneId) else { return openProjectPlace }
    if let workCopy = SyncRemoteWorkCopyProjects.shared.project(laneId: laneId) {
      return place(machineKey: lane.machineKey, projectId: workCopy.projectId, rootPath: workCopy.rootPath)
    }
    guard let repo = try laneRepo(laneId: laneId) else { return openProjectPlace }
    return place(machineKey: repo.machineKey, projectId: repo.projectId, rootPath: repo.rootPath)
  }

  /// The target of a command about a chat that must still be at `place`, or an
  /// error when it is not. The target names its computer, so nothing that
  /// happens before the send can take the command to another one.
  func commandTarget(ofSession sessionId: String, at place: SyncPlace) throws -> (projectId: String?, rootPath: String?) {
    guard self.place(ofSession: sessionId).isSame(as: place) else { throw syncPlaceChangedError }
    let scope = chatCommandScope(for: sessionId)
    guard !isPersonalChatScope(sessionId: sessionId), botChatId(for: sessionId) == nil,
          cloudSessionCopyRef(rowId: sessionId) == nil,
          syncFleetParseMarkedProjectId(scope.projectId) == nil else { return scope }
    let owner = leadOwner(of: sessionId)
    guard !owner.keepsPhoneRow else { return openProjectCommandTarget }
    guard let machineKey = owner.machineKey, let projectId = nonEmptyTrimmed(owner.projectId) else { return scope }
    return (syncFleetMarkedProjectId(machineKey: machineKey, projectId: projectId), scope.rootPath)
  }

  /// The same for a lane. A namespaced id names its computer and finds its copy.
  func commandTarget(ofLane laneId: String, at place: SyncPlace) throws -> (projectId: String?, rootPath: String?) {
    guard try self.place(ofLane: laneId).isSame(as: place) else { throw syncPlaceChangedError }
    return isWorkRemoteLaneId(laneId) ? (nil, nil) : openProjectCommandTarget
  }

  private var openProjectCommandTarget: (projectId: String?, rootPath: String?) {
    guard let machineKey = focusedMachineKey, let activeProjectId else { return (nil, nil) }
    return (syncFleetMarkedProjectId(machineKey: machineKey, projectId: activeProjectId), activeProjectRootPath)
  }
}
