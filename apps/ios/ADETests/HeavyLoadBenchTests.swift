import XCTest
@testable import ADE

/// Heavy-load timings for the main-actor paths a power user hits (several
/// machines, 50 projects, thousands of chats). Opt-in because timings are
/// noisy on shared machines: `TEST_RUNNER_ADE_PERF_BENCH=1 xcodebuild
/// test-without-building -only-testing:ADETests/HeavyLoadBenchTests`.
/// Each case prints `BENCH <name> <ms per op>`.
final class HeavyLoadBenchTests: XCTestCase {
  override func setUpWithError() throws {
    try XCTSkipUnless(
      ProcessInfo.processInfo.environment["ADE_PERF_BENCH"] == "1",
      "set ADE_PERF_BENCH=1 to run the heavy-load timings"
    )
  }

  // MARK: - Roster

  /// One `roster_delta` that patches one chat's preview (what a streaming
  /// agent sends every 250 ms) against a 50-project, 100-chat-each roster.
  func testRosterDeltaApplyOnFiftyProjects() {
    let current = rosterHubOrdered(benchRoster(projects: 50, chatsPerProject: 100))
    var seq = 10
    let ms = benchMs(iterations: 200) {
      seq += 1
      let delta = benchPreviewPatch(seq: seq, projectId: "project-7", chatId: "project-7-chat-3", tick: seq)
      guard case let .applied(projects, _) = rosterHubApplyDelta(current: current, currentSeq: seq - 1, delta: delta) else {
        return XCTFail("expected applied")
      }
      XCTAssertEqual(projects.count, 50)
    }
    print("BENCH rosterHubApplyDelta.50x100 \(ms)")
  }

  func testRosterHubOrderOnFiftyProjects() {
    let projects = benchRoster(projects: 50, chatsPerProject: 100).shuffled()
    let ms = benchMs(iterations: 200) {
      XCTAssertEqual(rosterHubOrdered(projects).count, 50)
    }
    print("BENCH rosterHubOrdered.50x100 \(ms)")
  }

  // MARK: - Work list

  /// The Work list's other-machine rows, as `WorkRootSyncInputs` derives them
  /// on every SyncService publish: three machines with 50 projects each.
  func testWorkRemoteMachineReposOnThreeMachines() {
    let machines = benchMachines()
    let ms = benchMs(iterations: 300) {
      let repos = workRemoteMachineRepos(machines: machines, identity: "acme/repo-7", folderKey: "project-7")
      XCTAssertEqual(repos.count, 3)
    }
    print("BENCH workRemoteMachineRepos.3x50x100 \(ms)")
  }

  // MARK: - Hub

  /// The fleet merge and card build that one Hub rebuild runs on the main
  /// actor: 50 focused projects and three other machines with copies.
  func testHubRebuildCoreOnThreeMachines() {
    let focusedRoster = benchRoster(projects: 50, chatsPerProject: 100)
    let focused = focusedRoster.map { roster in
      (
        project: MobileProjectSummary(id: roster.projectId, displayName: roster.displayName, rootPath: roster.rootPath, laneCount: 10, isAvailable: true, isCached: false),
        roster: Optional(roster)
      )
    }
    var machines = benchMachines()
    var tick = 0
    // Each rebuild follows a delta: one machine's copy of one project moved.
    func rebuild() {
      tick += 1
      let machineIndex = tick % machines.count
      machines[machineIndex].projects[7].chats[3].preview = "streamed \(tick)"
      machines[machineIndex].rosterRevision += 1
      let merge = hubMergeFleetRosters(focused: focused, machines: machines.map(hubMachineWithListedWork))
      let cards = focused.map { entry in
        buildHubProjectPresentation(
          project: entry.project,
          roster: merge.mergedRosters[entry.project.id] ?? entry.roster,
          isActive: false,
          isSwitching: false
        )
      }
      XCTAssertEqual(cards.count, 50)
    }
    let ms = benchMs(iterations: 20) { rebuild() }
    print("BENCH hubRebuildCore.50+3x50x100 \(ms)")
    let listed = machines.map(hubMachineWithListedWork)
    let mergeMs = benchMs(iterations: 20) {
      XCTAssertFalse(hubMergeFleetRosters(focused: focused, machines: listed).mergedRosters.isEmpty)
    }
    print("BENCH hubMergeFleetRosters.50+3x50x100 \(mergeMs)")
  }

  /// Hub rebuilds in a 10 s storm: the focused computer and three others
  /// each send a roster delta about every 250 ms. Without the throttle every
  /// delta rebuilds the Hub; with it, at most one per window.
  func testHubRebuildCountUnderFourComputerDeltaStorm() {
    let jitter: [TimeInterval] = [-0.04, 0.013, 0.031, -0.022, 0.004, -0.009, 0.037]
    var triggers: [TimeInterval] = []
    for source in 0..<4 {
      var at = Double(source) * 0.061
      var step = source
      while at < 10 {
        triggers.append(at)
        at += 0.25 + jitter[step % jitter.count]
        step += 1
      }
    }
    triggers.sort()
    var window = HubRebuildWindow(interval: HubRosterRebuildThrottle.interval)
    var rebuilds = 0
    var trailingAt: TimeInterval?
    for at in triggers {
      if let due = trailingAt, due <= at {
        rebuilds += 1
        window.ran(now: due)
        trailingAt = nil
      }
      switch window.request(now: at) {
      case .runNow:
        rebuilds += 1
        window.ran(now: at)
      case .runAfter(let delay):
        trailingAt = at + delay
      case .coalesced:
        break
      }
    }
    if trailingAt != nil { rebuilds += 1 }
    print("BENCH hubRebuilds.10sStorm before=\(triggers.count) after=\(rebuilds)")
  }

  // MARK: - Transcript

  /// Background-command rows labelled (timeline fold + row body).
  func testBackgroundCommandLabels() {
    let commands = (0..<500).map { index in
      "cd \"/Users/dev/code/project-\(index % 50)\" && FOO=1 BAR=\"two words\" nohup npm run dev -- --port \(3_000 + index)"
    }
    // Each pass is new commands (a first fold) ...
    var pass = 0
    let coldMs = benchMs(iterations: 3) {
      pass += 1
      for command in commands {
        XCTAssertFalse(workBackgroundCommandPresentation("\(command) \(pass)").label.isEmpty)
      }
    }
    print("BENCH workBackgroundCommandPresentation.500.cold \(coldMs)")
    // ... and the same commands again (refolds, row bodies).
    let ms = benchMs(iterations: 3) {
      for command in commands {
        XCTAssertFalse(workBackgroundCommandPresentation(command).label.isEmpty)
      }
    }
    print("BENCH workBackgroundCommandPresentation.500.repeat \(ms)")
  }
}

// MARK: - Fixtures

private func benchMachines() -> [MachineFleet.Machine] {
  ["mac-studio", "macbook", "windows"].enumerated().map { index, key in
    MachineFleet.Machine(
      machineKey: key,
      name: key,
      state: .live,
      projects: benchRoster(projects: 50, chatsPerProject: 100, machine: "\(key)-"),
      rosterRevision: index,
      lastUpdateAt: nil,
      isPinned: false,
      listsWork: true
    )
  }
}

private func benchMs(iterations: Int, _ body: () -> Void) -> String {
  body() // warm caches and lazy statics
  let clock = ContinuousClock()
  let elapsed = clock.measure {
    for _ in 0..<iterations { body() }
  }
  let perOp = Double(elapsed.components.seconds) * 1_000
    + Double(elapsed.components.attoseconds) / 1e15
  return String(format: "%.3fms", perOp / Double(iterations))
}

private let benchIsoFormatter = ISO8601DateFormatter()

private func benchIso(minutesAgo: Int) -> String {
  benchIsoFormatter.string(from: Date(timeIntervalSince1970: 1_765_000_000 - Double(minutesAgo * 60)))
}

private func benchChat(projectId: String, index: Int, tick: Int = 0, machine: String = "") -> RemoteRosterChat {
  RemoteRosterChat(
    id: "\(machine)\(projectId)-chat-\(index)",
    laneId: "\(projectId)-lane-\(index % 10)",
    chatSessionId: index % 7 == 0 ? "\(projectId)-chat-\(index - 1)" : nil,
    title: "Refactor the sync pipeline part \(index)",
    provider: index % 2 == 0 ? "claude" : "codex",
    model: index % 2 == 0 ? "claude-opus" : "gpt-5",
    toolType: index % 5 == 0 ? "claude" : "claude-chat",
    status: index % 9 == 0 ? .running : .idle,
    awaitingInput: index % 13 == 0,
    pinned: nil,
    archived: nil,
    lastActivityAt: benchIso(minutesAgo: (index * 37 + projectId.count * 11) % 10_000 - tick),
    preview: String(repeating: "Updated the reconcile path and reran the tests. ", count: 4) + "\(tick)"
  )
}

/// `machine` prefixes chat ids: each computer has chats of its own.
private func benchRoster(projects: Int, chatsPerProject: Int, machine: String = "") -> [RemoteRosterProject] {
  (0..<projects).map { p in
    let projectId = "project-\(p)"
    return RemoteRosterProject(
      projectId: projectId,
      rootPath: "/Users/dev/code/\(projectId)",
      displayName: "Project \(p)",
      iconDataUrl: nil,
      lastOpenedAt: benchIso(minutesAgo: p * 90),
      booted: p % 3 == 0,
      runningCount: 1,
      attentionCount: p % 11 == 0 ? 1 : 0,
      lanes: (0..<10).map { RemoteRosterLane(id: "\(projectId)-lane-\($0)", name: "lane \($0)", color: nil, icon: nil, laneType: "worktree", branchRef: "feature/\($0)") },
      chats: (0..<chatsPerProject).map { benchChat(projectId: projectId, index: $0, machine: machine) },
      repoOriginUrl: "git@github.com:acme/repo-\(p).git"
    )
  }
}

private func benchPreviewPatch(seq: Int, projectId: String, chatId: String, tick: Int) -> RemoteRosterDeltaPayload {
  var chat = benchChat(projectId: projectId, index: 3, tick: tick)
  chat.id = chatId
  return RemoteRosterDeltaPayload(
    seq: seq,
    changed: nil,
    removed: nil,
    patched: [RemoteRosterProjectPatch(projectId: projectId, head: nil, chats: [chat], removedChatIds: nil, order: nil)]
  )
}
