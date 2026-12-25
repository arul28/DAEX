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
    func find(on machineKey: String) -> SyncFleetChatLocation? {
      let projects = machineKey == focusedMachineKey
        ? rosterProjectsIncludingOlderChats
        : machineFleet?.machine(for: machineKey)?.projects
      return projects.flatMap { find(in: $0, machineKey: machineKey) }
    }
    if let key = preferredMachineKey {
      if let preferredProjectId {
        let projects = key == focusedMachineKey ? rosterProjectsIncludingOlderChats : machineFleet?.machine(for: key)?.projects
        let named = projects?.filter { $0.projectId == preferredProjectId }
        if let found = find(in: named ?? [], machineKey: key) { return found }
      }
      if let found = find(on: key) { return found }
    }
    if let key = remoteMachineChat(sessionId: trimmed)?.machineKey,
       key != preferredMachineKey, let found = find(on: key) {
      return found
    }
    // Resting (unpaired) DAEX Cloud rosters too: a sleeping computer's chats live there.
    for machine in (machineFleet?.machines ?? []) + (machineFleet?.restingCloudMachines ?? [])
    where machine.machineKey != focusedMachineKey {
      if let found = find(in: machine.projects, machineKey: machine.machineKey) { return found }
    }
    return focusedMachineKey.flatMap(find(on:))
  }

  /// The lane id that opens the chat at `location`: plain for the focused
  /// machine's open project, else namespaced, also for the focused machine's
  /// other checkouts.
  func navigationLaneId(of location: SyncFleetChatLocation) -> String {
    let isPlain = location.machineKey == focusedMachineKey
      && !focusedMachineOtherCheckouts().contains { $0.projectId == location.projectId }
    return isPlain
      ? location.chat.laneId
      : workRemoteLaneId(machineKey: location.machineKey, laneId: location.chat.laneId)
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
