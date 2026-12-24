import SwiftUI

enum LaneConnectionNoticeAction: Equatable {
  case openSettings
  case reconnect
  case retry
}

struct LaneEmptyStatePresentation: Equatable {
  let symbol: String
  let title: String
  let message: String
  let actionTitle: String?
  let action: LaneConnectionNoticeAction?
}

/// Whether the computer a lane is on can be asked something.
enum LaneComputerLink: Equatable {
  case up
  /// Being dialed, so an answer is expected soon.
  case coming
  case down
}

extension SyncService {
  /// `laneId` may name another machine's lane (`fleet|machine|lane`); anything
  /// else is on the focused computer.
  func laneComputerLink(_ laneId: String?) -> LaneComputerLink {
    if let laneId, let remote = workParseRemoteLaneId(laneId), remote.machineKey != focusedMachineKey {
      guard let machine = machineFleet?.machine(for: remote.machineKey) else {
        // The machines load just after the first frame.
        return (machineFleet?.pairedMachineCount ?? 0) == 0 ? .coming : .down
      }
      if machine.hasLink { return .up }
      switch machine.state {
      case .live, .connecting: return .coming
      default: return .down
      }
    }
    // Connected, its project services can still be starting.
    if canSendLiveRequests() { return projectHostIsLive ? .up : .coming }
    return presentedConnectionState.isHostUnreachable ? .down : .coming
  }
}

func laneAllowsLiveActions(connectionState: RemoteConnectionState, laneStatus: SyncDomainStatus) -> Bool {
  connectionState == .connected && laneStatus.phase == .ready
}

/// Fleet-aware live-action check for a specific lane id. A remote lane on a
/// live fleet machine stays actionable even while the focused machine is offline.
func laneAllowsLiveActions(
  laneId: String,
  focusedConnectionState: RemoteConnectionState,
  focusedLaneStatus: SyncDomainStatus,
  focusedMachineKey: String?,
  isFleetMachineLive: (String) -> Bool
) -> Bool {
  if let remote = workParseRemoteLaneId(laneId), remote.machineKey != focusedMachineKey {
    return isFleetMachineLive(remote.machineKey)
  }
  return laneAllowsLiveActions(connectionState: focusedConnectionState, laneStatus: focusedLaneStatus)
}

func laneAllowsDiffInspection(
  connectionState: RemoteConnectionState,
  laneStatus: SyncDomainStatus,
  hasCachedTargets: Bool
) -> Bool {
  hasCachedTargets || laneAllowsLiveActions(connectionState: connectionState, laneStatus: laneStatus)
}

/// No computer that has the project is on, in the desktop's words.
func laneNoComputerOnlineState(projectName: String?) -> LaneEmptyStatePresentation {
  LaneEmptyStatePresentation(
    symbol: "wifi.slash",
    title: "No computer is online for \(projectName ?? "this project")",
    message: "Start a lane on \(Brand.cloudName), or open \(Brand.name) on a computer that has it.",
    actionTitle: "Reconnect",
    action: .reconnect
  )
}

func laneRootEmptyState(
  connectionState: RemoteConnectionState,
  laneStatus: SyncDomainStatus,
  hasHostProfile: Bool,
  hasLiveFleetMachines: Bool = false,
  projectName: String? = nil
) -> LaneEmptyStatePresentation? {
  if hasLiveFleetMachines {
    return nil
  }

  if laneStatus.phase == .failed {
    return LaneEmptyStatePresentation(
      symbol: "exclamationmark.triangle.fill",
      title: "Couldn't load your lanes",
      message: laneStatus.lastError ?? "Retry lane sync or reconnect the machine.",
      actionTitle: "Retry",
      action: .retry
    )
  }

  if connectionState == .disconnected || connectionState == .error || laneStatus.phase == .disconnected {
    guard !hasHostProfile else { return laneNoComputerOnlineState(projectName: projectName) }
    let offlineAction = laneOfflineAction(hasHostProfile: false)
    return LaneEmptyStatePresentation(
      symbol: "square.stack.3d.up",
      title: "Pair to load lanes",
      message: "Pair with a machine from Settings to load the current lane graph.",
      actionTitle: offlineAction?.title,
      action: offlineAction?.action
    )
  }

  return nil
}

func laneDetailEmptyState(
  connectionState: RemoteConnectionState,
  laneStatus: SyncDomainStatus,
  hasHostProfile: Bool,
  hasLiveFleetMachine: Bool = false
) -> LaneEmptyStatePresentation? {
  if hasLiveFleetMachine {
    return nil
  }

  if laneStatus.phase == .failed {
    return LaneEmptyStatePresentation(
      symbol: "exclamationmark.triangle.fill",
      title: "Lane detail unavailable",
      message: laneStatus.lastError ?? "Retry loading the lane detail.",
      actionTitle: "Retry",
      action: .retry
    )
  }

  if connectionState == .disconnected || connectionState == .error || laneStatus.phase == .disconnected {
    let offlineAction = laneOfflineAction(hasHostProfile: hasHostProfile)
    return LaneEmptyStatePresentation(
      symbol: "square.stack.3d.up",
      title: hasHostProfile ? "Reconnect for live lane detail" : "Pair to load lane detail",
      message: hasHostProfile
        ? "No cached lane detail is available yet. Reconnect to load git status, conflicts, and stack context."
        : "Pair with a machine from Settings to load lane detail on this device.",
      actionTitle: offlineAction?.title,
      action: offlineAction?.action
    )
  }

  return nil
}

func laneLiveActionNotice(
  connectionState: RemoteConnectionState,
  laneStatus: SyncDomainStatus,
  hasHostProfile: Bool,
  hasLiveFleetMachines: Bool = false
) -> LaneEmptyStatePresentation? {
  if hasLiveFleetMachines {
    return nil
  }

  if laneStatus.phase == .failed {
    return nil
  }

  if laneAllowsLiveActions(connectionState: connectionState, laneStatus: laneStatus) {
    return nil
  }

  if connectionState == .connecting {
    return LaneEmptyStatePresentation(
      symbol: "arrow.triangle.2.circlepath",
      title: "Waiting for live lane actions",
      message: "Cached lanes are visible now. Lane actions unlock after machine connection and lane sync are ready.",
      actionTitle: "Retry",
      action: .retry
    )
  }

  if connectionState == .disconnected || connectionState == .error || laneStatus.phase == .disconnected {
    let offlineAction = laneOfflineAction(hasHostProfile: hasHostProfile)
    return LaneEmptyStatePresentation(
      symbol: hasHostProfile ? "wifi.slash" : "link.badge.plus",
      title: hasHostProfile ? "Cached lanes shown" : "Pair to run lane actions",
      message: hasHostProfile
        ? "Reconnect to machine before creating, editing, rebasing, pushing, or archiving lanes from iPhone."
        : "Pair with a machine before creating, editing, rebasing, pushing, or archiving lanes from iPhone.",
      actionTitle: offlineAction?.title,
      action: offlineAction?.action
    )
  }

  if laneStatus.phase != .ready {
    return LaneEmptyStatePresentation(
      symbol: "arrow.triangle.2.circlepath",
      title: "Waiting for live lane actions",
      message: "Cached lanes are visible now. Lane actions unlock after machine connection and lane sync are ready.",
      actionTitle: "Retry",
      action: .retry
    )
  }

  return nil
}

private func laneOfflineAction(
  hasHostProfile: Bool
) -> (title: String, action: LaneConnectionNoticeAction)? {
  if hasHostProfile {
    return ("Reconnect", .reconnect)
  }
  return ("Pair with machine", .openSettings)
}
