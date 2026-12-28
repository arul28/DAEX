import SwiftUI

extension LanesTabView {
  /// True when at least one paired fleet machine for this project is currently
  /// live in `remoteLanes.machines`. Live fleet lanes remain actionable even
  /// when the workspace owner is offline, so we never show the misleading
  /// "Cached lanes shown" banner over them.
  var hasLiveFleetLaneMachines: Bool {
    remoteLanes.otherMachines.contains(where: \.isLive)
  }

  /// The open computer is off past its window and no other one lists lanes.
  var showsNoComputerOnline: Bool {
    !syncService.workspaceMachineListsWork
      && !syncService.isAccountProjectScope
      && remoteLanes.machines.isEmpty
      && inputs.keptCloudLanes.isEmpty
      && machineFilter == .all
  }

  var noComputerOnlinePresentation: LaneEmptyStatePresentation {
    // A phone with no computer pairs one first.
    if syncService.activeHostProfile == nil, let emptyStatePresentation { return emptyStatePresentation }
    return laneNoComputerOnlineState(projectName: inputs.projectName)
  }

  /// Why the open computer's lanes are gone from a list that shows others.
  var workspaceOfflineLine: String? {
    guard !syncService.workspaceMachineListsWork,
          !syncService.isAccountProjectScope,
          !inputs.workspaceLinkIsCloud,
          syncService.activeHostProfile != nil,
          !showsNoComputerOnline else { return nil }
    if case .machine = machineFilter { return nil }
    return "\(workspaceMachineName) is offline. Its lanes show when it is on."
  }

  var emptyStatePresentation: LaneEmptyStatePresentation? {
    // Connected, or dialing, and the lanes' first read is still to start: that
    // is a wait.
    guard !laneFirstReadIsDue else { return nil }
    return laneRootEmptyState(
      connectionState: syncService.presentedConnectionState,
      laneStatus: laneStatus,
      hasHostProfile: syncService.activeHostProfile != nil,
      hasLiveFleetMachines: hasLiveFleetLaneMachines,
      projectName: inputs.projectName
    )
  }

  private var laneFirstReadIsDue: Bool {
    !syncService.presentedConnectionState.isHostUnreachable && laneStatus.phase == .disconnected
  }

  var liveActionNoticePresentation: LaneEmptyStatePresentation? {
    guard !laneSnapshots.isEmpty else { return nil }
    guard let notice = laneLiveActionNotice(
      connectionState: syncService.presentedConnectionState,
      laneStatus: laneStatus,
      hasHostProfile: syncService.activeHostProfile != nil,
      hasLiveFleetMachines: hasLiveFleetLaneMachines
    ) else { return nil }
    // Every visit re-syncs the lanes for a moment, and the cached list is
    // already on screen: "Waiting for live lane actions" only once the wait
    // has lasted (`laneLiveActionWaitIsLong`), never as a flash that pushes
    // the list down and back. Offline and pairing notices show at once.
    if notice.action == .retry, !laneLiveActionWaitIsLong { return nil }
    return notice
  }

  /// The lanes are cached but live actions are still waiting on the machine
  /// or the lane sync: the state the delayed notice above times.
  var laneLiveActionsWaiting: Bool {
    !laneSnapshots.isEmpty
      && !hasLiveFleetLaneMachines
      && !canRunLiveActions
  }

  var showsLaneLoadingSkeletons: Bool {
    // The account view loads no computer's lanes: its rows are other
    // computers' (ADE Cloud), listed as they arrive.
    !syncService.isAccountProjectScope && laneSnapshots.isEmpty && (
      syncService.presentedConnectionState == .connecting
        || laneFirstReadIsDue
        || laneStatus.phase == .hydrating
        || laneStatus.phase == .syncingInitialData
    )
  }

  @MainActor
  func refreshPrimaryBranches(force: Bool = false) async {
    guard let primaryLane else {
      if !primaryBranches.isEmpty {
        primaryBranches = []
      }
      if primaryBranchLaneId != nil {
        primaryBranchLaneId = nil
      }
      if primaryBranchError != nil {
        primaryBranchError = nil
      }
      return
    }
    if !force, primaryBranchLaneId == primaryLane.id, primaryBranchError == nil {
      return
    }
    guard canRunLiveActions else {
      if !primaryBranches.isEmpty {
        primaryBranches = []
      }
      // Not read yet: the link that comes up asks.
      if primaryBranchLaneId != nil {
        primaryBranchLaneId = nil
      }
      if primaryBranchError != nil {
        primaryBranchError = nil
      }
      return
    }
    do {
      let branches = try await syncService.listBranches(laneId: primaryLane.id)
      if primaryBranches != branches {
        primaryBranches = branches
      }
      if primaryBranchLaneId != primaryLane.id {
        primaryBranchLaneId = primaryLane.id
      }
      if primaryBranchError != nil {
        primaryBranchError = nil
      }
    } catch {
      guard !Task.isCancelled else { return }
      if !primaryBranches.isEmpty {
        primaryBranches = []
      }
      if primaryBranchLaneId != primaryLane.id {
        primaryBranchLaneId = primaryLane.id
      }
      if force { ADEHaptics.error() }
      let message = error.localizedDescription
      if primaryBranchError != message {
        primaryBranchError = message
      }
    }
  }

  @ViewBuilder
  func emptyStateCard(_ presentation: LaneEmptyStatePresentation) -> some View {
    ADEEmptyStateView(
      symbol: presentation.symbol,
      title: presentation.title,
      message: presentation.message,
      tint: ADEColor.warning,
      centered: true
    ) {
      // With no computer on, a new lane comes first and dialing it again second.
      let offersNewLane = presentation.action == .reconnect
      HStack(spacing: 10) {
        if offersNewLane {
          Button("New lane") { addLaneSheetPresented = true }
            .buttonStyle(ADEKitButtonStyle(prominent: true))
        }
        if let actionTitle = presentation.actionTitle, let action = presentation.action {
          Button(actionTitle) {
            handleNoticeAction(action)
          }
          .buttonStyle(ADEKitButtonStyle(prominent: !offersNewLane))
          .tint(ADEColor.accent)
        }
      }
    }
  }

  func handleNoticeAction(_ action: LaneConnectionNoticeAction) {
    switch action {
    case .openSettings:
      syncService.settingsPresented = true
    case .reconnect:
      Task {
        await syncService.reconnectIfPossible(userInitiated: true)
        await reload(refreshRemote: true)
      }
    case .retry:
      Task { await reload(refreshRemote: true) }
    }
  }

  func handleBlockedLiveAction() {
    ADEHaptics.warning()
    if let action = liveActionNoticePresentation?.action {
      handleNoticeAction(action)
    }
  }
}
