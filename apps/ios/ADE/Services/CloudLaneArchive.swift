import Foundation

// An archived cloud lane. A lane whose computer is up is archived there, as on
// any computer. One that nothing runs for now (asleep, or with no computer) is
// archived on the account, with no wake: the server saves its work and frees
// its computer by itself. The desktop does the same (`archiveLane.ts`).

/// A change this phone made on the account that no read has confirmed yet.
struct CloudLaneArchiveEdit: Equatable {
  /// When it was archived (ms); nil for a restore.
  let archivedAt: Double?
  /// The project whose overview names the lane.
  let origin: String?
  let tick: UInt64
}

/// A cloud lane the account lists as archived.
struct ArchivedCloudLane: Equatable, Identifiable {
  let laneId: String
  let name: String
  let branch: String?
  let color: String?
  let archivedAt: Double
  /// The computer that still holds it, asleep; nil once it is gone.
  let fleetKey: String?

  var id: String { laneId }
  /// The id its row and its pages use: the one of its computer, while that exists.
  var rowId: String { fleetKey.map { workRemoteLaneId(machineKey: $0, laneId: laneId) } ?? laneId }
}

extension SyncService {
  // MARK: What the account says

  /// The archived cloud lanes, each with its time (ms). A lane whose computer
  /// is up is not in it: that computer's own answer says.
  var accountArchivedLanes: [String: Double] {
    var times: [String: Double] = [:]
    for overview in CloudAtRestStore.shared.overviews.values {
      for lane in overview.lanes { times[lane.laneId] = lane.archivedAt }
    }
    // Read with every account read, the overview at most every 15 s: this list decides.
    for lane in AccountCloudStore.shared.lanesWithoutComputer { times[lane.laneId] = lane.archivedAt }
    for (laneId, edit) in cloudLaneArchiveEdits { times[laneId] = edit.archivedAt }
    guard !times.isEmpty else { return times }
    for instance in cloudCurrentRunnerInstances(cloudServerInstances) where !instance.isGone && !instance.isResting {
      if let laneId = instance.laneId { times[laneId] = nil }
    }
    return times
  }

  func isArchivedOnAccount(_ laneId: String) -> Bool {
    accountArchivedLanes[workParseRemoteLaneId(laneId)?.laneId ?? laneId] != nil
  }

  /// A project's archived cloud lanes, newest first.
  func archivedCloudLanes(origin: String) -> [ArchivedCloudLane] {
    let times = accountArchivedLanes
    guard !times.isEmpty else { return [] }
    var lanes: [String: ArchivedCloudLane] = [:]
    func add(_ laneId: String, name: String?, branch: String?, color: String?, fleetKey: String?) {
      guard let at = times[laneId], lanes[laneId] == nil else { return }
      lanes[laneId] = ArchivedCloudLane(
        laneId: laneId, name: name.flatMap { nonEmptyTrimmed($0) } ?? "Cloud lane",
        branch: branch.flatMap { nonEmptyTrimmed($0) }, color: color, archivedAt: at, fleetKey: fleetKey
      )
    }
    let overview = CloudAtRestStore.shared.overviews[origin.lowercased()]
    let colors = Dictionary((overview?.lanes ?? []).map { ($0.laneId, $0.laneColor) }, uniquingKeysWith: { first, _ in first })
    for instance in cloudServerInstances where !instance.isGone && instance.projectOrigin == origin {
      guard let laneId = instance.laneId, let machineKey = instance.machineKey else { continue }
      add(laneId, name: instance.laneName, branch: instance.laneBranch, color: colors[laneId] ?? nil, fleetKey: cloudFleetKey(accountMachineKey: machineKey))
    }
    for lane in AccountCloudStore.shared.lanesWithoutComputer where lane.projectOrigin == origin {
      add(lane.laneId, name: lane.laneName, branch: lane.branchName, color: colors[lane.laneId] ?? nil, fleetKey: nil)
    }
    for lane in overview?.lanes ?? [] {
      add(lane.laneId, name: lane.laneName, branch: lane.branch, color: lane.laneColor, fleetKey: nil)
    }
    return lanes.values.sorted { ($0.archivedAt, $0.laneId) > ($1.archivedAt, $1.laneId) }
  }

  // MARK: The open computer's own rows

  /// The open computer is a cloud computer at rest: its saved rows can't know
  /// what the account archived since.
  var accountDecidesWorkspaceArchive: Bool {
    guard let workspaceMachineKey, isCloudFleetKey(workspaceMachineKey) else { return false }
    return isCloudFleetMachineResting(workspaceMachineKey)
  }

  /// The row with the account's answer; as it was when the account names no such lane.
  func withAccountArchive(_ lane: LaneSummary) -> LaneSummary {
    var next = lane
    let laneId = workParseRemoteLaneId(lane.id)?.laneId ?? lane.id
    if let at = accountArchivedLanes[laneId] {
      if next.archivedAt == nil { next.archivedAt = laneArchiveStamp(at) }
    } else if next.archivedAt != nil,
              cloudLaneArchiveEdits[laneId] != nil || CloudAtRestStore.shared.lane(machineKey: nil, laneId: laneId) != nil {
      next.archivedAt = nil
    }
    return next
  }

  // MARK: The change

  /// Whether the account archives this lane, and not its computer: a cloud
  /// lane that nothing runs for now.
  func accountArchives(_ laneId: String) -> Bool {
    laneRestsOnCloud(laneId, sync: self) || keptCloudLane(laneId) != nil
  }

  /// The lane the account keeps with no computer, for the id its row uses.
  /// Nil for a lane a computer holds.
  func keptCloudLane(_ rowId: String) -> CloudLaneWithoutComputer? {
    let remote = workParseRemoteLaneId(rowId)
    let laneId = remote?.laneId ?? rowId
    guard remote == nil ? !hasLocalLane(id: laneId) : cloudLaneComputerDeleted(laneId: rowId, instances: cloudServerInstances) else { return nil }
    return AccountCloudStore.shared.lanesWithoutComputer.first { $0.laneId == laneId }
  }

  /// Archives or restores a lane where that is kept: the account for a cloud
  /// lane that nothing runs for now, else (also one that came up since) its
  /// own computer. `place` is where the lane was as the person saw the action.
  func setLaneArchived(_ laneId: String, archived: Bool, at place: Result<SyncPlace, Error>) async throws {
    if accountArchives(laneId), try await setCloudLaneArchived(laneId, archived: archived) { return }
    if archived {
      try await archiveLane(laneId, at: place.get())
    } else {
      try await unarchiveLane(laneId, at: place.get())
    }
  }

  /// Archives or restores the lane on the account. False: its computer came up
  /// since, and the change belongs there.
  func setCloudLaneArchived(_ rowId: String, archived: Bool) async throws -> Bool {
    let laneId = workParseRemoteLaneId(rowId)?.laneId ?? rowId
    let owner = AccountService.shared.currentPairingAuthorization
    guard let client = await cloudServerClient() else {
      throw cloudLaneArchiveError(cloudSignInProblem(archived ? "archive this lane" : "restore this lane"))
    }
    let answer: CloudLaneArchiveAnswer
    do {
      answer = try await client.setLaneArchived(laneId: laneId, archived: archived)
    } catch {
      throw cloudLaneArchiveError(cloudServerFailureMessage(error))
    }
    try requireStillSignedIn(as: owner)
    switch answer {
    case .awake:
      return false
    case .unsupported:
      throw cloudLaneArchiveError("\(Brand.cloudName) can't \(archived ? "archive" : "restore") this lane yet. Try again after its next update.")
    case .done:
      let kept = AccountCloudStore.shared.lanesWithoutComputer.first { $0.laneId == laneId }
      let origin = cloudServerInstances.first { $0.laneId == laneId }?.projectOrigin ?? kept?.projectOrigin ?? cloudProjectOrigin
      cloudLaneDeleteTick &+= 1
      cloudLaneArchiveEdits[laneId] = CloudLaneArchiveEdit(
        archivedAt: archived ? Date().timeIntervalSince1970 * 1000 : nil,
        origin: origin?.lowercased(),
        tick: cloudLaneDeleteTick
      )
      showCloudLaneArchives()
      // Its computer may be gone now, and its saved chats list again or not.
      Task { await refreshCloudServerInstances() }
      return true
    }
  }

  /// A read of the account that started after these changes is the answer now.
  func dropCloudLaneArchiveEdits(readIn origins: Set<String>, startedAt tick: UInt64) {
    let left = cloudLaneArchiveEdits.filter { _, edit in
      edit.tick > tick || edit.origin.map { !origins.contains($0) } == true
    }
    guard left != cloudLaneArchiveEdits else { return }
    cloudLaneArchiveEdits = left
    objectWillChange.send()
  }

  private func showCloudLaneArchives() {
    objectWillChange.send()
    resolveCloudMachineKeys()
    machineFleet?.cloudServerChanged()
  }
}

private func cloudLaneArchiveError(_ message: String) -> NSError {
  NSError(domain: "ADE", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
}
