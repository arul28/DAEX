import Foundation

/// The Lanes tab's rows from the other paired machines: the open
/// repository's lanes on every machine that has a checkout of it, the way the
/// desktop's Lanes tab lists every machine (`crossMachineLanes.ts`).
///
/// Every machine's lanes are listed at once, from its last answer or, before
/// one, from its roster (`showKnown`). A machine with several checkouts of the
/// repository is one entry with the lanes of all of them; the workspace owner is
/// one too when it has other checkouts than the open project. A live machine then answers
/// `lanes.refreshSnapshots` over its roster link (the same rows the open
/// machine's list shows, with namespaced lane ids), and its rows take that in
/// place, without waiting for the other machines. A machine with no live link
/// (reconnecting, or an ADE Cloud computer that is asleep) has no actions; one
/// that dropped keeps its rows, dimmed, while it is dialed (`MachineRowState`).
/// Reads run only while the tab is visible, at most one per machine at a time,
/// each bounded, and never hold up the workspace list.
@MainActor
final class LaneRemoteMachinesModel: ObservableObject {
  struct MachineLanes: Equatable, Identifiable {
    let machineKey: String
    let name: String
    /// The project id and root of the repository's main checkout on that
    /// machine, where a new lane goes. A listed lane can be in another one:
    /// `LaneListSnapshot.checkoutProjectId` says which.
    let projectId: String
    let rootPath: String?
    let isLive: Bool
    /// The open computer: its entry holds the lanes of its other checkouts, and
    /// the open project's own rows are not here.
    let usesProjectLink: Bool
    let isCloud: Bool
    /// A DAEX Cloud computer that is not up: its lanes come last in the list.
    let isAtRest: Bool
    /// How its rows are drawn.
    let rowState: MachineRowState
    /// When it last sent something. Nil while its rows are plain, so that a
    /// computer that answers does not change the list with every frame.
    let lastUpdateAt: Date?
    var snapshots: [LaneListSnapshot]
    /// Why the last read failed, when the rows are older than the last attempt.
    var error: String?
    var id: String { machineKey }
    /// Live, or dropped a moment ago.
    var countsOnline: Bool { isLive || rowState == .holding }
    /// The project id a command for this checkout carries.
    var markedProjectId: String { syncFleetMarkedProjectId(machineKey: machineKey, projectId: projectId) }
  }

  /// Same cadence and bound as the desktop union (`crossMachineLanes.ts`).
  static let refreshIntervalNanoseconds: UInt64 = 30_000_000_000
  static let readTimeoutNanoseconds: UInt64 = 8_000_000_000

  @Published private(set) var machines: [MachineLanes] = []
  /// `machines` without the open computer, which every list of computers names
  /// already.
  var otherMachines: [MachineLanes] { machines.filter { !$0.usesProjectLink } }
  /// Whether every machine has been asked since the last reset: an empty
  /// `machines` before it means "not read yet", not "no lanes".
  @Published private(set) var hasRead = false
  /// `machines` without the changes in `LaneEdits`.
  private var readMachines: [MachineLanes] = []
  /// A computer that left the list, as it was last listed: its lane page that
  /// is open stays as it is.
  private var leftMachines: [String: MachineLanes] = [:]
  /// By a listed lane id that names no checkout: the one it was in. Another
  /// copy with the same lane can come later, and then no row has that id.
  private var listedCheckouts: [String: String] = [:]
  /// The last answer of each machine: shown while a read runs, after it fails,
  /// and while the machine's link is down.
  /// Keyed by the checkout's `id`: a read belongs to one machine's checkout.
  private var lastRead: [String: [LaneListSnapshot]] = [:]
  private var scope = ""
  private static let memoryKey = "lanes-remote"
  /// Bumped by `reset()`: a refresh from before it publishes nothing, and a
  /// new one does not wait for it.
  private var generation = 0
  private var inFlight: (generation: Int, task: Task<Void, Never>)?

  /// Asks every live machine. `asksAgain` when a read that is already running
  /// is too old for the caller: it was sent before the change it wants to see.
  func refresh(sync: SyncService, fleet: MachineFleet, asksAgain: Bool = false) async {
    let runGeneration = generation
    if asksAgain, let inFlight, inFlight.generation == runGeneration {
      await inFlight.task.value
      guard runGeneration == generation else { return }
    }
    if let inFlight, inFlight.generation == runGeneration {
      await inFlight.task.value
      return
    }
    let task = Task { @MainActor in
      await self.performRefresh(sync: sync, fleet: fleet, runGeneration: runGeneration)
      // Over before anyone waiting for it goes on: a caller that asks again
      // must not find this read here still.
      if self.inFlight?.generation == runGeneration { self.inFlight = nil }
    }
    inFlight = (runGeneration, task)
    await task.value
  }

  private func performRefresh(sync: SyncService, fleet: MachineFleet, runGeneration: Int) async {
    let repos = shownRepos(sync: sync, fleet: fleet)
    var failures: [String: String] = [:]
    var hasShown = false
    await withTaskGroup(of: (String, Result<[LaneListSnapshot], Error>).self) { group in
      for repo in repos where Self.isLive(repo.machineKey, sync: sync, fleet: fleet) {
        group.addTask { @MainActor in
          do {
            let snapshots = try await sync.fetchRemoteLaneSnapshots(
              repo: repo,
              timeoutNanoseconds: Self.readTimeoutNanoseconds
            )
            return (repo.id, .success(snapshots))
          } catch {
            return (repo.id, .failure(error))
          }
        }
      }
      for await (key, result) in group {
        guard runGeneration == generation else { continue }
        switch result {
        case .success(let snapshots):
          lastRead[key] = snapshots
          ScreenMemory.shared.store(lastRead, Self.memoryKey, scope: scope)
        case .failure(let failure):
          failures[key] = SyncUserFacingError.message(for: failure)
        }
        show(sync: sync, fleet: fleet, failures: failures)
        hasShown = true
      }
    }
    guard runGeneration == generation else { return }
    // The last answer drew every computer already.
    if !hasShown { show(sync: sync, fleet: fleet, failures: failures) }
    if !hasRead { hasRead = true }
  }

  /// The lane's machine has sent this project's lanes, and neither they nor its
  /// roster name this one: it is gone. A machine that is away can be out of the
  /// list with a last answer that has the lane.
  func hasAnswered(without laneId: String, sync: SyncService) -> Bool {
    guard let remote = workParseRemoteLaneId(laneId) else { return false }
    let machineKey = remote.machineKey
    let answers = lastRead.filter { $0.key.hasPrefix("\(machineKey)|") }
    guard !answers.isEmpty else { return false }
    // The lane can be in any of its checkouts, so each of them has to answer.
    // One the id names is the only one that has to; a copy that is gone has none.
    let named = remote.checkoutProjectId
    let checkouts = (sync.workspaceMachineOtherCheckouts() + sync.remoteReposForActiveProject())
      .filter { $0.machineKey == machineKey && (named == nil || $0.projectId == named) }
    guard checkouts.allSatisfy({ answers[$0.id] != nil }) else { return false }
    let known = checkouts.flatMap { (answers[$0.id] ?? []) + laneRemoteRosterSnapshots($0) }
    return !laneSnapshotsWithoutCloudMainCheckout(known, machineKey: machineKey, sync: sync)
      .contains { workParseRemoteLaneId($0.lane.id)?.laneId == remote.laneId }
  }

  /// What this phone already knows about every listed machine, with no request.
  func showKnown(sync: SyncService, fleet: MachineFleet) {
    let failures = Dictionary(
      readMachines.compactMap { machine in machine.error.map { ("\(machine.machineKey)|\(machine.projectId)", $0) } },
      uniquingKeysWith: { first, _ in first }
    )
    show(sync: sync, fleet: fleet, failures: failures)
  }

  /// The computers whose lanes show. Lanes never says that one is updating, so
  /// that one goes when a computer that is only dialed again would.
  private func shownRepos(sync: SyncService, fleet: MachineFleet) -> [WorkRemoteMachineRepo] {
    let now = Date()
    return sync.shownRemoteReposForActiveProject().filter { repo in
      guard repo.machineKey != sync.workspaceMachineKey, let machine = fleet.machine(for: repo.machineKey), machine.rowState == .updating, !machine.isCloud,
            let lastUpdateAt = machine.lastUpdateAt else { return true }
      return now.timeIntervalSince(lastUpdateAt) < MachineRowState.redialingWindow
    }
  }

  private static func isLive(_ machineKey: String, sync: SyncService, fleet: MachineFleet) -> Bool {
    machineKey == sync.workspaceMachineKey ? sync.isWorkspaceOwnerLive(machineKey) : fleet.isLive(machineKey)
  }

  /// A lane's row and its computer: also of a computer that left the list.
  func lane(_ laneId: String) -> (machine: MachineLanes, snapshot: LaneListSnapshot)? {
    for machine in machines + Array(leftMachines.values) {
      if let snapshot = row(laneId, in: machine) { return (machine, snapshot) }
    }
    return nil
  }

  /// The row of a lane in its computer's list. A lane's id names its checkout
  /// only while another copy there has a lane with that id, so an id kept from
  /// before one came or went finds the same copy's row, never the other one's.
  private func row(_ laneId: String, in machine: MachineLanes) -> LaneListSnapshot? {
    guard let remote = workParseRemoteLaneId(laneId), remote.machineKey == machine.machineKey else { return nil }
    if let exact = machine.snapshots.first(where: { $0.lane.id == laneId }) { return exact }
    let sameLane = machine.snapshots.filter { workParseRemoteLaneId($0.lane.id)?.laneId == remote.laneId }
    guard let checkout = remote.checkoutProjectId ?? listedCheckouts[laneId] else {
      return sameLane.count == 1 ? sameLane[0] : nil
    }
    return sameLane.first { $0.checkoutProjectId == checkout }
  }

  /// The id a listed computer's list has now for a lane that was listed before:
  /// one still open, or whose id names its copy.
  func listedId(_ laneId: String) -> String? {
    guard let machineKey = workParseRemoteLaneId(laneId)?.machineKey,
          let machine = machines.first(where: { $0.machineKey == machineKey }) else { return nil }
    return row(laneId, in: machine)?.lane.id
  }

  /// The rows a lane id that names no copy can mean, on the computer it names,
  /// else on the first one that lists the lane. Two are two copies there.
  func rows(ofLane laneId: String) -> [LaneListSnapshot] {
    let named = workParseRemoteLaneId(laneId)
    guard named?.checkoutProjectId == nil else { return [] }
    let plainId = named?.laneId ?? laneId
    return machines.lazy
      .filter { named == nil || $0.machineKey == named?.machineKey }
      .map { machine in machine.snapshots.filter { workParseRemoteLaneId($0.lane.id)?.laneId == plainId } }
      .first { !$0.isEmpty } ?? []
  }

  /// Built from the machines as they are now: the project or the fleet may
  /// have changed while the reads ran, and a read of another checkout matches
  /// no listed one.
  private func show(sync: SyncService, fleet: MachineFleet, failures: [String: String]) {
    var next: [MachineLanes] = []
    let repos = shownRepos(sync: sync, fleet: fleet)
    let ids = sync.copyLaneIds(of: repos) { [lastRead] repo in
      (lastRead[repo.id] ?? []).compactMap { workParseRemoteLaneId($0.lane.id)?.laneId }
    }
    let folders = ProjectCopyMachine.secondCopyFolders(of: repos, workspaceMachineKey: sync.workspaceMachineKey)
    for repo in repos {
      let usesProjectLink = repo.machineKey == sync.workspaceMachineKey
      let machine = usesProjectLink ? nil : fleet.machine(for: repo.machineKey)
      let isLive = usesProjectLink ? sync.isWorkspaceOwnerLive(repo.machineKey) : machine?.state == .live
      let rowState = usesProjectLink ? sync.workspaceRowState : machine?.rowState ?? .connected
      let isCloud = sync.isCloudFleetKey(repo.machineKey)
      let chats = Dictionary(grouping: repo.chats, by: \.laneId)
      let read = laneRemoteKnownSnapshots(repo, lastRead: lastRead[repo.id], isLive: isLive)
      // Badge counts by the Hub's rule, from that machine's roster. An ADE
      // Cloud lane computer's main checkout is only its lane's clone: left out,
      // as on desktop (`crossMachineLanes.ts`).
      let snapshots = laneSnapshotsWithoutCloudMainCheckout(read, machineKey: repo.machineKey, sync: sync).map { snapshot -> LaneListSnapshot in
        guard let rosterLaneId = workParseRemoteLaneId(snapshot.lane.id)?.laneId else { return snapshot }
        var next = snapshot
        next.runtime = laneRuntimeByHubRule(snapshot.runtime, rosterLaneId: rosterLaneId, chats: chats[rosterLaneId] ?? [])
        next.checkoutProjectId = repo.projectId
        next.copyFolder = folders[repo.id]
        next.lane.id = ids.laneId(snapshot.lane.id, in: repo)
        if next.lane.id == snapshot.lane.id { listedCheckouts[next.lane.id] = repo.projectId }
        return next
      }
      LaneEdits.shared.settle(with: snapshots)
      // Another checkout of a listed machine: its lanes join that entry. A lane
      // id both have names its checkout in each row (`SyncCopyLaneIds`).
      if let index = next.firstIndex(where: { $0.machineKey == repo.machineKey }) {
        next[index].snapshots += snapshots
        if next[index].error == nil { next[index].error = failures[repo.id] }
        continue
      }
      next.append(MachineLanes(
        machineKey: repo.machineKey,
        name: repo.machineName,
        projectId: repo.projectId,
        rootPath: repo.rootPath,
        isLive: isLive,
        usesProjectLink: usesProjectLink,
        isCloud: isCloud,
        isAtRest: isCloud && !isLive && sync.cloudServerInstance(fleetKey: repo.machineKey)?.isAwake != true,
        rowState: rowState,
        lastUpdateAt: rowState == .connected ? nil : machine?.lastUpdateAt,
        snapshots: snapshots,
        error: failures[repo.id]
      ))
      leftMachines[repo.machineKey] = nil
    }
    // Opening the project on one of these computers makes it the main one, and
    // its own lanes show only after the dial: its rows stay until then.
    if sync.activeProjectId == nil, sync.workspaceMachineListsWork, let computer = sync.workspaceMachineKey,
       !next.contains(where: { $0.machineKey == computer }),
       let index = readMachines.firstIndex(where: { $0.machineKey == computer }) {
      next.insert(readMachines[index], at: min(index, next.count))
    }
    // A deleted DAEX Cloud computer's lane has a page of its own.
    for machine in readMachines where !machine.isCloud && !next.contains(where: { $0.machineKey == machine.machineKey }) {
      leftMachines[machine.machineKey] = machine
    }
    readMachines = next
    drawEdits()
  }

  func drawEdits() {
    let shown = readMachines.map { machine in
      var next = machine
      next.snapshots = LaneEdits.shared.applied(to: machine.snapshots)
      return next
    }
    if shown != machines { machines = shown }
  }

  /// Another project: its machines' last answers, or none yet.
  func reset(scope: String) {
    generation &+= 1
    inFlight?.task.cancel()
    inFlight = nil
    self.scope = scope
    lastRead = ScreenMemory.shared.value(Self.memoryKey, scope: scope) ?? [:]
    readMachines = []
    leftMachines = [:]
    listedCheckouts = [:]
    if !machines.isEmpty { machines = [] }
    if hasRead { hasRead = false }
  }
}

/// Lane rows from a machine's roster alone: name, branch, color and type.
func laneRemoteRosterSnapshots(_ repo: WorkRemoteMachineRepo) -> [LaneListSnapshot] {
  repo.lanes.map { rosterLane in
    var lane = rosterLane.asLaneSummary()
    lane.id = workRemoteLaneId(machineKey: repo.machineKey, laneId: rosterLane.id)
    return LaneListSnapshot(lane: lane, runtime: syncRemoteLaneEmptyRuntime)
  }
}

/// A machine's lanes as this phone knows them. The roster is pushed and names
/// every active lane; an answer has more about each (changes, commits, dates)
/// and the archived ones, so it is kept while the link is down: rows built
/// from the roster alone would lose their state and their place on every
/// return to the app.
func laneRemoteKnownSnapshots(
  _ repo: WorkRemoteMachineRepo,
  lastRead: [LaneListSnapshot]?,
  isLive: Bool
) -> [LaneListSnapshot] {
  let roster = laneRemoteRosterSnapshots(repo)
  guard let lastRead else { return roster }
  if isLive { return lastRead }
  let known = Dictionary(lastRead.map { ($0.lane.id, $0) }, uniquingKeysWith: { first, _ in first })
  let named = Set(roster.map(\.lane.id))
  return roster.map { row in
    guard var snapshot = known[row.lane.id] else { return row }
    snapshot.lane.name = row.lane.name
    snapshot.lane.color = row.lane.color
    snapshot.lane.icon = row.lane.icon
    snapshot.lane.emoji = row.lane.emoji
    // The roster names only active lanes: one restored since the answer is active.
    snapshot.lane.archivedAt = nil
    return snapshot
  } + lastRead.filter { $0.lane.archivedAt != nil && !named.contains($0.lane.id) }
}

/// A lane's badge counts by the Hub's rule (`hubChatBoardState`): a session
/// counts as running only while it works now, and as waiting only while it
/// asks for the user. The brain's lane summary counts every live session as
/// running, so a quiet shell or a chat between turns lit the lane's ring.
/// `chats` is the lane's machine roster for that checkout; nil (no roster yet)
/// keeps the brain's counts. `rosterLaneId` is the lane id the roster uses.
func laneRuntimeByHubRule(
  _ runtime: LaneRuntimeSummary,
  rosterLaneId: String,
  chats: [RemoteRosterChat]?
) -> LaneRuntimeSummary {
  guard let chats else { return runtime }
  var running = 0
  var awaiting = 0
  var count = 0
  for chat in chats where chat.laneId == rosterLaneId && chat.archived != true && !chat.isIdentityChat {
    count += 1
    if chat.status == .awaiting || chat.awaitingInput == true {
      awaiting += 1
    } else if hubChatBoardState(chat, lane: nil).column == .working {
      running += 1
    }
  }
  let sessions = max(count, runtime.sessionCount)
  let bucket: String
  if awaiting > 0 {
    bucket = "awaiting-input"
  } else if running > 0 {
    bucket = "running"
  } else {
    bucket = sessions > 0 ? "ended" : "none"
  }
  var next = runtime
  next.bucket = bucket
  next.runningCount = running
  next.awaitingInputCount = awaiting
  next.endedCount = max(0, sessions - running - awaiting)
  next.sessionCount = sessions
  return next
}

/// A machine's lanes minus its main checkout when the machine is an ADE Cloud
/// lane computer: that computer exists for its one lane.
@MainActor
func laneSnapshotsWithoutCloudMainCheckout(_ snapshots: [LaneListSnapshot], machineKey: String?, sync: SyncService) -> [LaneListSnapshot] {
  guard sync.isCloudFleetKey(machineKey) else { return snapshots }
  return snapshots.filter { $0.lane.laneType != "primary" }
}

/// The workspace owner's lane rows with badge counts by the Hub's rule, from
/// its live roster of the open project.
func laneSnapshotsByHubRule(_ snapshots: [LaneListSnapshot], roster: RemoteRosterProject?) -> [LaneListSnapshot] {
  guard let roster else { return snapshots }
  let chats = Dictionary(grouping: roster.chats, by: \.laneId)
  return snapshots.map { snapshot in
    var next = snapshot
    next.runtime = laneRuntimeByHubRule(snapshot.runtime, rosterLaneId: snapshot.lane.id, chats: chats[snapshot.lane.id] ?? [])
    return next
  }
}
