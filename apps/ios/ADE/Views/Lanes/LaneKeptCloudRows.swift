import SwiftUI

// The rows of a project's ADE Cloud lanes whose computer was deleted, in the
// Lanes list: a deleted computer's lane (listed from its saved chats) and a
// lane ADE kept with no saved chat yet. Each is a normal lane row with a quiet
// "Computer deleted"; a tap opens its newest saved chat, else its lane page.

/// Whether a lane row's ADE Cloud computer was deleted: the account lists it
/// from its saved chats under the old computer's key, and no computer holds
/// the lane now. A new computer that took the lane keeps the old key on the
/// saved chats until it joins the account, and the row must not say
/// "Computer deleted" (or offer a second new computer) meanwhile.
func cloudLaneComputerDeleted(laneId: String, instances: [CloudServerInstance]) -> Bool {
  guard let remote = workParseRemoteLaneId(laneId),
        remote.machineKey.hasPrefix(ADECloudMachine.savedFleetKeyPrefix)
  else { return false }
  return !instances.contains { $0.laneId == remote.laneId }
}

extension LanesTabView {
  /// Whether a row is a lane whose ADE Cloud computer was deleted.
  func laneComputerDeleted(_ laneId: String) -> Bool {
    cloudLaneComputerDeleted(laneId: laneId, instances: syncService.cloudServerInstances)
  }

  /// A tap on a lane whose ADE Cloud computer was deleted opens its newest
  /// saved chat, where the next message makes the new computer; with none,
  /// the lane page. Its long-press menu always has Open lane.
  func openDeletedComputerLane(_ laneId: String) {
    if let remote = workParseRemoteLaneId(laneId),
       let chat = KeptCloudLane.newestChat(
         laneId: remote.laneId,
         accountMachineKey: syncService.cloudAccountMachineKey(fleetKey: remote.machineKey),
         sync: syncService
       ) {
      ADEHaptics.light()
      KeptCloudLane.openChat(chat, laneId: remote.laneId, sync: syncService)
      return
    }
    openLane(laneId)
  }

  /// A lane ADE Cloud kept without a computer that no listed machine shows:
  /// its newest saved chat, else its kept-lane page (New computer, Delete).
  func openKeptCloudLane(_ lane: CloudLaneWithoutComputer) {
    if let chat = KeptCloudLane.newestChat(laneId: lane.laneId, sync: syncService) {
      ADEHaptics.light()
      KeptCloudLane.openChat(chat, laneId: lane.laneId, sync: syncService)
      return
    }
    openLane(lane.laneId)
  }

  /// This project's kept lanes that no machine's row already lists (a
  /// deleted computer's saved chats list most), under All or ADE Cloud.
  /// Before the quick filter and the search.
  var keptCloudLanesUnlisted: [CloudLaneWithoutComputer] {
    guard !inputs.keptCloudLanes.isEmpty else { return [] }
    switch machineFilter {
    case .all: break
    case .projectLink: return []
    case .machine(let key): if key != ADECloudMachine.id { return [] }
    }
    var listed = Set<String>()
    // Only a machine the filter shows hides a kept lane.
    for machine in remoteLanes.machines where machineFilterKeeps(machine.machineKey) {
      for snapshot in machine.snapshots {
        listed.insert(workParseRemoteLaneId(snapshot.lane.id)?.laneId ?? snapshot.lane.id)
      }
    }
    return inputs.keptCloudLanes.filter { !listed.contains($0.laneId) }
  }

  /// The kept lanes as rows: only under Active, and searched like the rest.
  var keptCloudLaneRows: [CloudLaneWithoutComputer] {
    guard quickFilter == .active else { return [] }
    let unlisted = keptCloudLanesUnlisted
    let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !query.isEmpty else { return unlisted }
    return unlisted.filter { lane in
      lane.laneName.lowercased().contains(query) || lane.branchName?.lowercased().contains(query) == true
    }
  }

  /// This project's archived cloud lanes that no row lists already. Not one
  /// that is being restored now.
  var archivedCloudLanesUnlisted: [ArchivedCloudLane] {
    guard !inputs.archivedCloudLanes.isEmpty else { return [] }
    switch machineFilter {
    case .all: break
    case .projectLink: return []
    case .machine(let key): if key != ADECloudMachine.id { return [] }
    }
    var listed = showsWorkspaceMachineLanes ? Set(laneSnapshots.filter { $0.lane.archivedAt != nil }.map(\.lane.id)) : []
    for machine in remoteLanes.machines where machineFilterKeeps(machine.machineKey) {
      for snapshot in machine.snapshots where snapshot.lane.archivedAt != nil {
        listed.insert(workParseRemoteLaneId(snapshot.lane.id)?.laneId ?? snapshot.lane.id)
      }
    }
    return inputs.archivedCloudLanes.filter { lane in
      !listed.contains(lane.laneId) && LaneEdits.shared.applied(to: archivedCloudSummary(lane)).archivedAt != nil
    }
  }

  var archivedCloudLaneRows: [ArchivedCloudLane] {
    guard quickFilter == .archived else { return [] }
    let unlisted = archivedCloudLanesUnlisted
    let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !query.isEmpty else { return unlisted }
    return unlisted.filter { $0.name.lowercased().contains(query) || $0.branch?.lowercased().contains(query) == true }
  }

  private func archivedCloudSummary(_ lane: ArchivedCloudLane) -> LaneSummary {
    var summary = RemoteRosterLane(
      id: lane.rowId,
      name: lane.name,
      color: lane.color,
      icon: nil,
      laneType: "worktree",
      branchRef: lane.branch
    ).asLaneSummary()
    summary.archivedAt = laneArchiveStamp(lane.archivedAt)
    return summary
  }

  /// A quick filter's count, with the cloud lanes that only the account lists.
  func laneQuickFilterCount(_ filter: LaneQuickFilter) -> Int {
    let counted = laneListPresentation.quickFilterCounts[filter] ?? 0
    switch filter {
    case .active: return counted + keptCloudLanesUnlisted.count
    case .archived: return counted + archivedCloudLanesUnlisted.count
    default: return counted
    }
  }

  /// An archived cloud lane, from the account. A tap opens Manage lane, where
  /// it is restored or deleted, with no wake.
  func archivedCloudLaneRow(_ lane: ArchivedCloudLane) -> some View {
    let snapshot = LaneListSnapshot(lane: archivedCloudSummary(lane), runtime: syncRemoteLaneEmptyRuntime)
    return LaneTreeRow(
      snapshot: snapshot,
      pullRequest: nil,
      isPinned: false,
      isOpen: false,
      transitionNamespace: nil,
      onContextMenu: { snapshot in
        AnyView(Group {
          archiveOrRestoreButton(snapshot)
          Button {
            manageLane(snapshot)
          } label: {
            Label("Manage lane", systemImage: "slider.horizontal.3")
          }
        })
      },
      onOpen: { manageLane(snapshot, tab: .archive, fromMenu: false) }
    )
    .adeFlatRow(insets: laneRowInsets)
    .swipeActions(edge: .trailing, allowsFullSwipe: false) {
      archiveOrRestoreButton(snapshot).tint(ADEColor.success)
    }
    .adeInspectable("Lanes.ArchivedCloudLaneRow")
  }

  /// A kept lane as a normal lane row with a quiet "Computer deleted".
  func keptCloudLaneRow(_ lane: CloudLaneWithoutComputer) -> some View {
    let summary = RemoteRosterLane(
      id: lane.laneId,
      name: lane.laneName,
      color: nil,
      icon: nil,
      laneType: "worktree",
      branchRef: lane.branchName
    ).asLaneSummary()
    let isDuoSelected = duoLayout.isWide && openLaneId == lane.laneId
    let snapshot = LaneListSnapshot(lane: summary, runtime: syncRemoteLaneEmptyRuntime)
    return LaneTreeRow(
      snapshot: snapshot,
      pullRequest: nil,
      isPinned: false,
      isOpen: false,
      transitionNamespace: nil,
      computerDeleted: true,
      onContextMenu: { _ in
        AnyView(Group {
          Button {
            openLane(lane.laneId)
          } label: {
            Label("Open lane", systemImage: "square.stack.3d.up")
          }
          Button {
            manageLane(snapshot)
          } label: {
            Label("Manage lane", systemImage: "slider.horizontal.3")
          }
          archiveOrRestoreButton(snapshot, archiveRole: .destructive)
        })
      },
      onOpen: { openKeptCloudLane(lane) }
    )
    .background {
      if isDuoSelected {
        RoundedRectangle(cornerRadius: 12, style: .continuous)
          .fill(ADEColor.accent.opacity(0.12))
          .padding(.horizontal, 6)
      }
    }
    .adeFlatRow(insets: laneRowInsets)
    .adeInspectable("Lanes.KeptLaneRow")
  }
}
