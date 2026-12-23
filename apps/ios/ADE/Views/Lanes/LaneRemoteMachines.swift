import Foundation

/// The Lanes tab's rows from the other paired machines: the focused
/// repository's lanes on every machine that has a checkout of it, the way the
/// desktop's Lanes tab lists every machine (`crossMachineLanes.ts`).
///
/// Every machine's lanes are listed at once, from its last answer or, before
/// one, from its roster (`showKnown`). A live machine then answers
/// `lanes.refreshSnapshots` over its roster link (the same rows the focused
/// machine's list shows, with namespaced lane ids), and its rows take that in
/// place, without waiting for the other machines. A machine with no live link
/// (reconnecting, or an ADE Cloud computer that is asleep) has no actions.
/// Reads run only while the tab is visible, at most one per machine at a time,
/// each bounded, and never hold up the focused list.
@MainActor
final class LaneRemoteMachinesModel: ObservableObject {
  struct MachineLanes: Equatable, Identifiable {
    let machineKey: String
    let name: String
    /// The project id and root of the repository's checkout on that machine.
    let projectId: String
    let rootPath: String?
    let isLive: Bool
    let snapshots: [LaneListSnapshot]
    /// Why the last read failed, when the rows are older than the last attempt.
    let error: String?
    var id: String { machineKey }
    /// The project id a command for this checkout carries.
    var markedProjectId: String { syncFleetMarkedProjectId(machineKey: machineKey, projectId: projectId) }
  }

  /// Same cadence and bound as the desktop union (`crossMachineLanes.ts`).
  static let refreshIntervalNanoseconds: UInt64 = 30_000_000_000
  static let readTimeoutNanoseconds: UInt64 = 8_000_000_000

  @Published private(set) var machines: [MachineLanes] = []
  /// Whether every machine has been asked since the last reset: an empty
  /// `machines` before it means "not read yet", not "no lanes".
  @Published private(set) var hasRead = false
  /// `machines` without the changes in `LaneEdits`.
  private var readMachines: [MachineLanes] = []
  /// The last answer of each machine: shown while a read runs, after it fails,
  /// and while the machine's link is down.
  /// Keyed by `laneRemoteReadKey`: a read belongs to one machine's checkout.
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
    let repos = sync.listedRemoteReposForActiveProject()
    var failures: [String: String] = [:]
    await withTaskGroup(of: (String, Result<[LaneListSnapshot], Error>).self) { group in
      for repo in repos where fleet.isLive(repo.machineKey) {
        group.addTask { @MainActor in
          do {
            let snapshots = try await sync.fetchRemoteLaneSnapshots(
              repo: repo,
              timeoutNanoseconds: Self.readTimeoutNanoseconds
            )
            return (laneRemoteReadKey(repo), .success(snapshots))
          } catch {
            return (laneRemoteReadKey(repo), .failure(error))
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
      }
    }
    guard runGeneration == generation else { return }
    show(sync: sync, fleet: fleet, failures: failures)
    if !hasRead { hasRead = true }
  }

  /// The lane's machine has sent this project's lanes, and neither they nor its
  /// roster name this one: it is gone. A machine that is away can be out of the
  /// list with a last answer that has the lane.
  func hasAnswered(without laneId: String, sync: SyncService) -> Bool {
    guard let machineKey = workParseRemoteLaneId(laneId)?.machineKey else { return false }
    let answers = lastRead.filter { $0.key.hasPrefix("\(machineKey)|") }.values
    guard !answers.isEmpty else { return false }
    let named = answers.flatMap { $0 } + (sync.remoteLaneRepo(machineKey: machineKey).map(laneRemoteRosterSnapshots) ?? [])
    return !laneSnapshotsWithoutCloudMainCheckout(named, machineKey: machineKey, sync: sync).contains { $0.lane.id == laneId }
  }

  /// What this phone already knows about every listed machine, with no request.
  func showKnown(sync: SyncService, fleet: MachineFleet) {
    let failures = Dictionary(
      readMachines.compactMap { machine in machine.error.map { ("\(machine.machineKey)|\(machine.projectId)", $0) } },
      uniquingKeysWith: { first, _ in first }
    )
    show(sync: sync, fleet: fleet, failures: failures)
  }

  /// Built from the machines as they are now: the project or the fleet may
  /// have changed while the reads ran, and a read of another checkout matches
  /// no listed one.
  private func show(sync: SyncService, fleet: MachineFleet, failures: [String: String]) {
    var next: [MachineLanes] = []
    for repo in sync.listedRemoteReposForActiveProject() {
      let key = laneRemoteReadKey(repo)
      let isLive = fleet.isLive(repo.machineKey)
      let read = laneRemoteKnownSnapshots(repo, lastRead: lastRead[key], isLive: isLive)
      // Badge counts by the Hub's rule, from that machine's roster. An ADE
      // Cloud lane computer's main checkout is only its lane's clone: left out,
      // as on desktop (`crossMachineLanes.ts`).
      let snapshots = laneSnapshotsWithoutCloudMainCheckout(read, machineKey: repo.machineKey, sync: sync).map { snapshot -> LaneListSnapshot in
        guard let rosterLaneId = workParseRemoteLaneId(snapshot.lane.id)?.laneId else { return snapshot }
        var next = snapshot
        next.runtime = laneRuntimeByHubRule(snapshot.runtime, rosterLaneId: rosterLaneId, chats: repo.chats)
        return next
      }
      LaneEdits.shared.settle(with: snapshots)
      next.append(MachineLanes(
        machineKey: repo.machineKey,
        name: repo.machineName,
        projectId: repo.projectId,
        rootPath: repo.rootPath,
        isLive: isLive,
        snapshots: snapshots,
        error: failures[key]
      ))
    }
    // Opening the project on one of these computers makes it the main one, and
    // its own lanes show only after the dial: its rows stay until then.
    if sync.activeProjectId == nil, sync.focusedMachineListsWork, let computer = sync.focusedMachineKey,
       !next.contains(where: { $0.machineKey == computer }),
       let index = readMachines.firstIndex(where: { $0.machineKey == computer }) {
      next.insert(readMachines[index], at: min(index, next.count))
    }
    readMachines = next
    drawEdits()
  }

  func drawEdits() {
    let shown = readMachines.map { machine in
      MachineLanes(
        machineKey: machine.machineKey,
        name: machine.name,
        projectId: machine.projectId,
        rootPath: machine.rootPath,
        isLive: machine.isLive,
        snapshots: LaneEdits.shared.applied(to: machine.snapshots),
        error: machine.error
      )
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
    if !machines.isEmpty { machines = [] }
    if hasRead { hasRead = false }
  }
}

/// One machine's checkout of the repository: a read result belongs to it.
func laneRemoteReadKey(_ repo: WorkRemoteMachineRepo) -> String {
  "\(repo.machineKey)|\(repo.projectId)"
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

/// The focused machine's lane rows with badge counts by the Hub's rule, from
/// its live roster of the open project.
func laneSnapshotsByHubRule(_ snapshots: [LaneListSnapshot], roster: RemoteRosterProject?) -> [LaneListSnapshot] {
  guard let roster else { return snapshots }
  return snapshots.map { snapshot in
    var next = snapshot
    next.runtime = laneRuntimeByHubRule(snapshot.runtime, rosterLaneId: snapshot.lane.id, chats: roster.chats)
    return next
  }
}
