#if DEBUG
import SwiftUI

/// Fixtures for a DAEX Cloud Mac a chat borrowed: the delete questions that
/// name it. `duo-cloud-borrowed-lane` and `duo-cloud-borrowed-lanes` open the
/// Lanes tab's delete sheets; every other delete question shows it with the
/// launch argument below over that screen's own fixture.
enum CloudBorrowedPreviews {
  @MainActor
  static func view(_ name: String) -> AnyView? {
    let lanes = DuoSplitFixtureData.lanes
    switch name {
    case "duo-cloud-borrowed-lane":
      return screen(lane: lanes[1]) {
        LaneManageSheet(snapshot: lanes[1], allLaneSnapshots: lanes, onComplete: {})
      }
    case "duo-cloud-borrowed-lanes":
      return screen(lane: lanes[1]) {
        LaneBatchManageSheet(snapshots: [lanes[1], lanes[2]], onComplete: {})
      }
    case "duo-delete-ux-single-lane":
      let target = lanes[1]
      let risk = LaneDeleteRisk(
        branchRef: "refs/heads/\(target.lane.branchRef)",
        dirty: true,
        changedFileCount: 2,
        changedFiles: ["apps/ios/ADE/Services/SyncService.swift", "apps/ios/ADE/Views/Lanes/LaneManageSheet.swift"],
        unpushedCommitCount: 2,
        remoteBranchExists: true,
        activeChatCount: 1,
        relatedBranches: [
          LaneDeleteBranchInfo(
            name: target.lane.branchRef,
            isLaneBranch: true,
            isCheckedOut: true,
            existsLocal: true,
            existsRemote: true,
            otherLaneNames: [],
            githubUrl: "https://github.com/acme/daex/tree/\(target.lane.branchRef)"
          ),
        ],
        repoGithubUrl: "https://github.com/acme/daex",
        remoteHostKind: .github
      )
      let previewChats = [
        previewChat(id: "dux-chat-1", lane: target.lane, title: "Fix sync retry loop", toolType: "codex-chat", running: true),
        previewChat(id: "dux-chat-2", lane: target.lane, title: "Review reconnect backoff", toolType: "claude-chat", running: false),
      ]
      return AnyView(
        ADEColor.pageBackground.ignoresSafeArea()
          .sheet(isPresented: .constant(true)) {
            LaneManageSheet(
              previewSnapshot: target,
              allLaneSnapshots: lanes,
              previewRisk: risk,
              previewChats: previewChats,
              previewComputerName: "MacBook Pro"
            )
          }
      )
    case "duo-delete-ux-batch-lanes":
      let syncLane = lanes[1]
      let otherLane = lanes[2]
      let syncRisk = LaneDeleteRisk(
        branchRef: "refs/heads/\(syncLane.lane.branchRef)",
        dirty: true,
        changedFileCount: 2,
        changedFiles: ["apps/ios/ADE/Services/SyncService.swift", "apps/ios/ADE/Views/Lanes/LaneBatchManageSheet.swift"],
        checkedOutBranchRef: "feat/hotfix-sync",
        branchMismatch: true,
        unpushedCommitCount: 1,
        remoteBranchExists: true,
        relatedBranches: [
          LaneDeleteBranchInfo(
            name: "feat/hotfix-sync",
            isLaneBranch: false,
            isCheckedOut: true,
            existsLocal: true,
            existsRemote: true,
            otherLaneNames: [],
            githubUrl: "https://github.com/acme/daex/tree/feat/hotfix-sync"
          ),
          LaneDeleteBranchInfo(
            name: syncLane.lane.branchRef,
            isLaneBranch: true,
            isCheckedOut: false,
            existsLocal: true,
            existsRemote: true,
            otherLaneNames: [],
            githubUrl: "https://github.com/acme/daex/tree/\(syncLane.lane.branchRef)"
          ),
          LaneDeleteBranchInfo(
            name: "feat/shared-sync",
            isLaneBranch: false,
            isCheckedOut: false,
            existsLocal: true,
            existsRemote: true,
            otherLaneNames: ["iphone-leads"],
            githubUrl: "https://github.com/acme/daex/tree/feat/shared-sync"
          ),
        ],
        repoGithubUrl: "https://github.com/acme/daex",
        remoteHostKind: .github
      )
      let cleanRisk = LaneDeleteRisk(
        branchRef: "refs/heads/\(otherLane.lane.branchRef)",
        dirty: false,
        unpushedCommitCount: 0,
        remoteBranchExists: true,
        relatedBranches: [
          LaneDeleteBranchInfo(
            name: otherLane.lane.branchRef,
            isLaneBranch: true,
            isCheckedOut: true,
            existsLocal: true,
            existsRemote: true,
            otherLaneNames: [],
            githubUrl: "https://github.com/acme/daex/tree/\(otherLane.lane.branchRef)"
          ),
        ],
        repoGithubUrl: "https://github.com/acme/daex",
        remoteHostKind: .github
      )
      return AnyView(
        ADEColor.pageBackground.ignoresSafeArea()
          .sheet(isPresented: .constant(true)) {
            LaneBatchManageSheet(
              previewSnapshots: [syncLane, otherLane],
              previewRisksByLaneId: [syncLane.lane.id: syncRisk, otherLane.lane.id: cleanRisk],
              previewExpandedIds: [syncLane.lane.id]
            )
          }
      )
    case "duo-delete-ux-cloud-asleep":
      let cloudSnap = previewCloudLaneSnapshot(id: "cloud-lane-asleep", name: "cloud-billing-fix", branch: "daex/cloud-billing-fix")
      let opened = CloudLaneDeleteOpenedRead(unpushed: true, restedAt: 1_767_000_000_000, asleep: true, keepsCopy: true)
      let previewChats = [
        previewChat(id: "cloud-chat-1", lane: cloudSnap.lane, title: "Fix invoice retry loop", toolType: "codex-chat", running: false),
        previewChat(id: "cloud-chat-2", lane: cloudSnap.lane, title: "Verify webhook idempotency", toolType: "claude-chat", running: false),
      ]
      return AnyView(
        ADEColor.pageBackground.ignoresSafeArea()
          .sheet(isPresented: .constant(true)) {
            LaneManageSheet(
              previewCloudSnapshot: cloudSnap,
              previewCloudOpened: opened,
              previewCloudComputerId: "cloud-inst-asleep",
              previewChats: previewChats,
              previewTab: .delete
            )
          }
      )
    case "duo-delete-ux-cloud-awake":
      let cloudSnap = previewCloudLaneSnapshot(id: "cloud-lane-awake", name: "cloud-auth-refresh", branch: "daex/cloud-auth-refresh")
      let opened = CloudLaneDeleteOpenedRead(unpushed: false, restedAt: nil, asleep: false, keepsCopy: true)
      let previewChats = [
        previewChat(id: "cloud-chat-3", lane: cloudSnap.lane, title: "Rotate token signing key", toolType: "claude-chat", running: true),
      ]
      return AnyView(
        ADEColor.pageBackground.ignoresSafeArea()
          .sheet(isPresented: .constant(true)) {
            LaneManageSheet(
              previewCloudSnapshot: cloudSnap,
              previewCloudOpened: opened,
              previewCloudComputerId: "cloud-inst-awake",
              previewChats: previewChats,
              previewTab: .delete
            )
          }
      )
    default:
      return nil
    }
  }

  private static func previewCloudLaneSnapshot(id: String, name: String, branch: String) -> LaneListSnapshot {
    let lane = LaneSummary(
      id: id,
      name: name,
      description: nil,
      laneType: "worktree",
      baseRef: "main",
      branchRef: branch,
      worktreePath: "/workspace/\(name)",
      attachedRootPath: nil,
      isEditProtected: false,
      status: LaneStatus(dirty: false, ahead: 0, behind: 0, remoteBehind: 0, rebaseInProgress: false),
      color: "#5b8def",
      icon: nil,
      tags: [],
      folder: nil,
      createdAt: DuoSplitFixtureData.iso(3600),
      archivedAt: nil,
      devicesOpen: nil,
      createdBy: nil
    )
    return LaneListSnapshot(
      lane: lane,
      runtime: LaneRuntimeSummary(
        bucket: "none",
        runningCount: 0,
        awaitingInputCount: 0,
        endedCount: 2,
        sessionCount: 2
      )
    )
  }

  private static func previewChat(
    id: String,
    lane: LaneSummary,
    title: String,
    toolType: String,
    running: Bool
  ) -> TerminalSessionSummary {
    TerminalSessionSummary(
      id: id,
      laneId: lane.id,
      laneName: lane.name,
      ptyId: nil,
      tracked: false,
      pinned: false,
      manuallyNamed: false,
      goal: nil,
      toolType: toolType,
      title: title,
      status: running ? "running" : "idle",
      startedAt: DuoSplitFixtureData.iso(1800),
      endedAt: nil,
      lastActivityAt: DuoSplitFixtureData.iso(running ? 15 : 600),
      archivedAt: nil,
      settledAt: nil,
      exitCode: nil,
      transcriptPath: "",
      headShaStart: nil,
      headShaEnd: nil,
      lastOutputPreview: nil,
      summary: nil,
      runtimeState: running ? "running" : "idle",
      resumeCommand: nil,
      resumeMetadata: nil,
      chatIdleSinceAt: nil,
      chatSessionId: nil,
      pendingInputItemId: nil,
      orchestrationParentSessionId: nil,
      spawnKind: nil,
      lead: nil
    )
  }

  @MainActor
  private static func screen<Sheet: View>(lane: LaneListSnapshot, @ViewBuilder sheet: @escaping () -> Sheet) -> AnyView {
    AnyView(
      ADEColor.pageBackground.ignoresSafeArea()
        .sheet(isPresented: .constant(true), content: sheet)
        .onAppear { seed(chatId: "preview-borrowing-chat", laneId: lane.lane.id) }
    )
  }

  /// A Mac that is on, borrowed by `chatId`, whose saved copy says it is in `laneId`, on the cloud computer `computerId`.
  @MainActor
  static func seed(chatId: String, laneId: String?, computerId: String = "preview-lane-computer", instanceId: String = "mac0borrowed") {
    let sync = SyncMenuSafePublisher.shared.service
    let now = Date().timeIntervalSince1970 * 1000
    let mac = #"{"id":"\#(instanceId)","name":"DAEX Cloud Mac","status":"running","pastDue":false,"type":"mac","os":"mac","mac":{"state":"running","since":\#(now - 600_000),"drive":{"sizeGb":20,"usedGb":7.5}},"resources":{"cpu":6,"memory":8,"disk":20},"metadata":{},"runnerChatId":"\#(chatId)","runnerProjectOrigin":"github.com/octocat/hello-world","runnerChatInstanceIds":\#(laneId == nil ? "[]" : #"["\#(computerId)"]"#)}"#
    if let decoded = try? JSONDecoder().decode(CloudServerInstance.self, from: Data(mac.utf8)) {
      sync.cloudServerInstances = sync.cloudServerInstances.filter { $0.id != decoded.id } + [decoded]
    }
    guard let laneId else { return }
    let row = #"{"machineKey":"mk-borrowed-preview","chatId":"\#(chatId)","title":"Photo roulette","laneId":"\#(laneId)","status":"idle","provider":"claude","projectKey":"github.com/octocat/hello-world","lastSeq":1,"updatedAt":\#(now)}"#
    if let decoded = try? JSONDecoder().decode(CloudSavedChatRow.self, from: Data(row.utf8)) {
      sync.cloudSavedChats.append(decoded)
    }
  }
}

/// `-adePreviewBorrowed <chat id>[:<lane id>[:<computer id>]]`: this fixture chat (in this
/// lane, on this cloud computer) borrowed a Mac. `-adePreviewActions <a,b>`: the actions the fixture's
/// computer supports. Both after the fixture seeded itself.
struct CloudBorrowedPreviewSeed: ViewModifier {
  func body(content: Content) -> some View {
    content.task {
      let defaults = UserDefaults.standard
      let borrowed = defaults.string(forKey: "adePreviewBorrowed")?.split(separator: ":").map(String.init) ?? []
      let actions = defaults.string(forKey: "adePreviewActions")?.split(separator: ",").map(String.init) ?? []
      guard !borrowed.isEmpty || !actions.isEmpty else { return }
      try? await Task.sleep(for: .seconds(1))
      if let chatId = borrowed.first {
        CloudBorrowedPreviews.seed(chatId: chatId, laneId: borrowed.dropFirst().first, computerId: borrowed.count > 2 ? borrowed[2] : "preview-lane-computer")
      }
      if !actions.isEmpty {
        SyncMenuSafePublisher.shared.service.seedRemoteCommandActionsForPreview(actions)
      }
    }
  }
}
#endif
