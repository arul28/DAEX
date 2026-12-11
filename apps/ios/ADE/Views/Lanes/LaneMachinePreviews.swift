#if DEBUG
import SwiftUI

/// `-adePreviewScreen lanes-state`: the Lanes tab grouped by State, the
/// desktop sidebar's Needs you / Active / Behind / Done / Stale / Quiet cuts,
/// over fixture lanes with live chats and PRs. The primary lane is pinned on
/// top without a header, as on desktop.
struct LanesStatePreviewHost: View {
  @State private var collapsedMarkers: Set<String> = []

  private static func lane(
    _ id: String,
    _ name: String,
    type: String = "worktree",
    branch: String,
    color: String?,
    status: LaneStatus = LaneStatus(dirty: false, ahead: 0, behind: 0, remoteBehind: 0, rebaseInProgress: false),
    createdAt: String = "2026-10-02T12:00:00Z"
  ) -> LaneSummary {
    LaneSummary(
      id: id,
      name: name,
      description: nil,
      laneType: type,
      baseRef: "main",
      branchRef: branch,
      worktreePath: "/tmp/\(id)",
      attachedRootPath: nil,
      isEditProtected: false,
      status: status,
      color: color,
      icon: nil,
      tags: [],
      folder: nil,
      createdAt: createdAt,
      archivedAt: nil,
      devicesOpen: nil
    )
  }

  private static func snapshot(
    _ lane: LaneSummary,
    running: Int = 0,
    awaiting: Int = 0,
    updatedAt: String? = nil
  ) -> LaneListSnapshot {
    LaneListSnapshot(
      lane: lane,
      runtime: LaneRuntimeSummary(
        bucket: awaiting > 0 ? "awaiting-input" : running > 0 ? "running" : "none",
        runningCount: running,
        awaitingInputCount: awaiting,
        endedCount: 0,
        sessionCount: running + awaiting
      ),
      conflictStatus: nil,
      stateSnapshot: updatedAt.map {
        LaneStateSnapshotSummary(laneId: lane.id, agentSummary: nil, updatedAt: $0)
      }
    )
  }

  private static func pr(
    lane: LaneSummary,
    number: Int,
    state: String,
    checks: String = "passing",
    review: String = "approved",
    conflicts: Bool = false
  ) -> PullRequestListItem {
    PullRequestListItem(
      id: "pr-\(number)",
      laneId: lane.id,
      laneName: lane.name,
      projectId: "preview",
      repoOwner: "daex",
      repoName: "daex",
      githubPrNumber: number,
      githubUrl: "https://github.com/daex/daex/pull/\(number)",
      title: "PR \(number)",
      state: state,
      baseBranch: "main",
      headBranch: lane.branchRef,
      checksStatus: checks,
      reviewStatus: review,
      additions: 120,
      deletions: 30,
      lastSyncedAt: "2026-12-11T20:00:00Z",
      createdAt: "2026-12-10T12:00:00Z",
      updatedAt: "2026-12-11T20:00:00Z",
      adeKind: nil,
      linkedGroupId: nil,
      linkedGroupType: nil,
      linkedGroupName: nil,
      linkedGroupPosition: nil,
      linkedGroupCount: 0,
      workflowDisplayState: nil,
      cleanupState: nil
    )
  }

  private var lanes: [LaneListSnapshot] {
    let now = ISO8601DateFormatter().string(from: Date())
    let threeHoursAgo = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-3 * 60 * 60))
    let primary = Self.lane("primary", "Main checkout", type: "primary", branch: "main", color: "#3B82F6")
    let review = Self.lane("review", "PR review polish", branch: "ade/pr-review-polish", color: "#F59E0B",
                           status: LaneStatus(dirty: true, ahead: 4, behind: 0, remoteBehind: 0, rebaseInProgress: false))
    let sync = Self.lane("sync", "sync engine", branch: "ade/sync-engine", color: "#8B5CF6")
    let docs = Self.lane("docs", "docs refresh", branch: "ade/docs-refresh", color: "#22C55E",
                         status: LaneStatus(dirty: false, ahead: 0, behind: 2, remoteBehind: 0, rebaseInProgress: false))
    let phase4 = Self.lane("phase4", "phase 4 lanes", branch: "ade/mobile-multi-machine-phase-4", color: "#F97316")
    let spike = Self.lane("spike", "old spike", branch: "ade/old-spike", color: "#94A3B8",
                          createdAt: "2026-10-12T12:00:00Z")
    let drain = Self.lane("drain", "windows drain", branch: "ade/windows-drain", color: "#EF4444",
                          createdAt: threeHoursAgo)
    return [
      Self.snapshot(primary, running: 1, updatedAt: now),
      Self.snapshot(review, awaiting: 1, updatedAt: now),
      Self.snapshot(sync, running: 2, updatedAt: now),
      Self.snapshot(docs, updatedAt: threeHoursAgo),
      Self.snapshot(phase4, updatedAt: threeHoursAgo),
      Self.snapshot(spike, updatedAt: "2026-10-12T12:00:00Z"),
      Self.snapshot(drain, updatedAt: threeHoursAgo),
    ]
  }

  private var pullRequests: [PullRequestListItem] {
    let byId = Dictionary(uniqueKeysWithValues: lanes.map { ($0.lane.id, $0.lane) })
    return [
      Self.pr(lane: byId["review"]!, number: 1304, state: "open", checks: "failing", review: "changes_requested"),
      Self.pr(lane: byId["phase4"]!, number: 1298, state: "merged"),
    ]
  }

  private var lanePrTags: [String: LanePrTag] {
    lanePrTagByLaneId(lanes: lanes.map(\.lane), pullRequests: pullRequests)
  }

  private func laneRow(_ snapshot: LaneListSnapshot) -> some View {
    LaneTreeRow(
      snapshot: snapshot,
      pullRequest: lanePrTags[snapshot.lane.id],
      isPinned: false,
      isOpen: false,
      transitionNamespace: nil,
      isSelectedTransitionSource: false,
      onContextMenu: { _ in AnyView(EmptyView()) },
      onSelectLane: { _ in },
      onOpen: {}
    )
    .adeFlatRow(insets: EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16))
  }

  private func groupHeader(_ bucket: LaneStateGroupBucket, collapsed: Bool) -> some View {
    LaneStateGroupSectionHeader(
      bucket: bucket,
      collapsed: collapsed,
      canRunLiveActions: true,
      onToggle: {
        let marker = bucket.id.startsCollapsed
          ? "open:\(bucket.id.rawValue)"
          : "closed:\(bucket.id.rawValue)"
        if collapsedMarkers.contains(marker) {
          collapsedMarkers.remove(marker)
        } else {
          collapsedMarkers.insert(marker)
        }
      },
      onAction: { _ in }
    )
    .textCase(nil)
    .listRowBackground(ADEColor.pageBackground)
    .listRowSeparator(.hidden)
    .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 0, trailing: 16))
  }

  var body: some View {
    let grouping = buildLaneStateGrouping(snapshots: lanes, pullRequests: pullRequests)
    NavigationStack {
      List {
        if !grouping.primary.isEmpty {
          Section {
            ForEach(grouping.primary) { snapshot in
              laneRow(snapshot)
            }
          }
        }
        ForEach(grouping.groups) { bucket in
          let collapsed = bucket.id.startsCollapsed
            ? !collapsedMarkers.contains("open:\(bucket.id.rawValue)")
            : collapsedMarkers.contains("closed:\(bucket.id.rawValue)")
          Section {
            if !collapsed {
              ForEach(bucket.snapshots) { snapshot in
                laneRow(snapshot)
              }
            }
          } header: {
            groupHeader(bucket, collapsed: collapsed)
          }
        }
      }
      .listStyle(.plain)
      .listSectionSpacing(.compact)
      .adeFlatList()
      .adeScreenBackground()
      .navigationTitle("")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar(.hidden, for: .navigationBar)
      .safeAreaInset(edge: .top, spacing: 0) {
        HStack {
          Text("Lanes")
            .font(.system(size: 22, weight: .heavy, design: .rounded))
            .foregroundStyle(ADEColor.textPrimary)
          Spacer()
          HStack(spacing: 6) {
            Image(systemName: "square.stack.3d.up")
              .font(.system(size: 11, weight: .semibold))
            Text("Group by State")
              .font(.caption.weight(.semibold))
          }
          .foregroundStyle(ADEColor.accent)
          .padding(.horizontal, 10)
          .frame(height: 28)
          .background(ADEColor.accent.opacity(0.12), in: Capsule())
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 8)
        .background(ADEColor.pageBackground)
      }
    }
  }
}


/// `-adePreviewScreen lanes-machines`: the Lanes list across two machines
/// (top bar button, machine filter chips, lane rows with chips, a machine
/// that is not live), from fixtures, with no pairing.
struct LanesAcrossMachinesPreviewHost: View {
  @State private var filter: LaneMachineFilter = .all

  private static func lane(
    _ id: String,
    _ name: String,
    type: String = "worktree",
    branch: String,
    color: String?,
    status: LaneStatus = LaneStatus(dirty: false, ahead: 0, behind: 0, remoteBehind: 0, rebaseInProgress: false)
  ) -> LaneSummary {
    LaneSummary(
      id: id,
      name: name,
      description: nil,
      laneType: type,
      baseRef: "main",
      branchRef: branch,
      worktreePath: "/tmp/\(id)",
      attachedRootPath: nil,
      isEditProtected: false,
      status: status,
      color: color,
      icon: nil,
      tags: [],
      folder: nil,
      createdAt: "2026-09-28T12:00:00Z",
      archivedAt: nil,
      devicesOpen: nil
    )
  }

  private static func snapshot(_ lane: LaneSummary, running: Int = 0, awaiting: Int = 0) -> LaneListSnapshot {
    LaneListSnapshot(
      lane: lane,
      runtime: LaneRuntimeSummary(
        bucket: running > 0 ? "running" : "none",
        runningCount: running,
        awaitingInputCount: awaiting,
        endedCount: 0,
        sessionCount: running + awaiting
      )
    )
  }

  private let studio: [LaneListSnapshot] = [
    snapshot(lane("s-main", "Primary", type: "primary", branch: "main", color: "#3B82F6"), running: 1),
    snapshot(lane("s-sync", "fix sync loop", branch: "ade/fix-sync-loop-2f81", color: "#A855F7",
                  status: LaneStatus(dirty: true, ahead: 3, behind: 1, remoteBehind: 0, rebaseInProgress: false)), awaiting: 1),
    snapshot(lane("s-docs", "docs refresh", branch: "ade/docs-refresh-91aa", color: "#22C55E")),
  ]

  private var macbook: [LaneListSnapshot] {
    [
      Self.snapshot(Self.lane(workRemoteLaneId(machineKey: "mbp", laneId: "m-main"), "Primary", type: "primary", branch: "main", color: "#3B82F6")),
      Self.snapshot(Self.lane(workRemoteLaneId(machineKey: "mbp", laneId: "m-p4"), "phase 4 lanes", branch: "ade/mobile-multi-machine-phase-4", color: "#F97316",
                              status: LaneStatus(dirty: false, ahead: 2, behind: 0, remoteBehind: 0, rebaseInProgress: false)), running: 2),
    ]
  }

  private var windows: [LaneListSnapshot] {
    [Self.snapshot(Self.lane(workRemoteLaneId(machineKey: "pc", laneId: "w-drain"), "windows drain", branch: "ade/windows-drain", color: "#EF4444"))]
  }

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(spacing: 14) {
          ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 7) {
              LaneMachineFilterChip(title: "All", symbol: "square.stack.3d.up", liveDot: nil, selected: filter == .all) { filter = .all }
              LaneMachineFilterChip(title: "Arul’s Mac Studio", symbol: "desktopcomputer", liveDot: true, selected: filter == .focused) { filter = .focused }
              LaneMachineFilterChip(title: "MacBook Pro (97)", symbol: "laptopcomputer", liveDot: true, selected: filter == .machine("mbp")) { filter = .machine("mbp") }
              LaneMachineFilterChip(title: "arul", symbol: "desktopcomputer", liveDot: false, selected: filter == .machine("pc")) { filter = .machine("pc") }
            }
            .padding(.horizontal, 2)
          }
          .scrollClipDisabled()
          VStack(spacing: 10) {
            Text("LANES")
              .font(.caption.weight(.semibold))
              .tracking(0.6)
              .foregroundStyle(ADEColor.textMuted)
              .frame(maxWidth: .infinity, alignment: .leading)
            ForEach([studio, macbook, windows], id: \.first?.id) { group in
              VStack(spacing: 0) {
                ForEach(group) { snapshot in
                  if snapshot.id != group.first?.id {
                    Rectangle().fill(ADEKit.rule).frame(height: 0.75).padding(.leading, ADEKit.inset)
                  }
                  LaneTreeRow(
                    snapshot: snapshot,
                    pullRequest: nil,
                    isPinned: false,
                    isOpen: snapshot.lane.id == "s-sync",
                    transitionNamespace: nil,
                    isSelectedTransitionSource: false,
                    onContextMenu: { _ in AnyView(EmptyView()) },
                    onSelectLane: { _ in },
                    onOpen: {}
                  )
                }
              }
              .adeKitCard(padding: nil)
            }
          }
        }
        .padding(EdgeInsets(top: 8, leading: 16, bottom: 8, trailing: 16))
      }
      .adeScreenBackground()
      .toolbar(.hidden, for: .navigationBar)
      .safeAreaInset(edge: .top, spacing: 0) {
        ADERootTopBar(title: "Lanes", showsGlobalControls: false) {
          LaneAddButton(enabled: true) {}
        }
      }
    }
  }
}

/// `-adePreviewScreen lanes-recently-deleted` (and `duo-lanes-deleted`): the
/// kept-work notice after a delete and the Archived filter's Recently deleted
/// rows from two machines, one lane with the chats that went with it, from
/// fixtures, with no pairing.
struct LanesRecentlyDeletedPreviewHost: View {
  @EnvironmentObject private var syncService: SyncService
  @State private var store = DeletedArchivedFixtures.deletedStore()

  private let notice = LaneDeletionKept(
    shownInProjectId: "p", projectId: "p", projectRootPath: nil,
    snapshot: DeletedArchivedFixtures.saved("k1", "Thread Sharing Links", branch: "ade/thread-sharing-links", uncommitted: true, ageHours: 0.02)
  )

  var body: some View {
    NavigationStack {
      List {
        LaneDeletionKeptNotice(kept: notice, canRunLiveActions: true, onRestore: {}, onDismiss: {})
          .adeFlatRow(insets: EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16), separator: .hidden)
        RecentlyDeletedSections(
          store: store,
          syncService: syncService,
          machines: DeletedArchivedFixtures.machines,
          style: .flat
        )
      }
      .recentlyDeletedPresentations(store, syncService: syncService)
      .adeFlatList()
      .listSectionSpacing(.compact)
      .environment(\.defaultMinListRowHeight, 0)
      .adeScreenBackground()
      .toolbar(.hidden, for: .navigationBar)
      .safeAreaInset(edge: .top, spacing: 0) {
        ADERootTopBar(title: "Lanes", showsGlobalControls: false) {
          LaneAddButton(enabled: true) {}
        }
      }
    }
  }
}
#endif
