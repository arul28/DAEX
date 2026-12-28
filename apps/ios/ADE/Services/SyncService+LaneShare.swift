import Foundation
import os
import SwiftUI

private let laneShareLog = Logger(subsystem: "com.ade.ios", category: "laneShare")

// The owner's lane sharing on the phone: the same `laneShare.*` actions the
// desktop's share sheet runs, sent as sync commands to the lane's OWN
// machine. A lane of another machine carries its machine in its id
// (`workRemoteLaneId`); its calls go over that machine's link to the project
// it holds there (`ProjectCopyMachine.projectId` is the machine-marked id),
// and never fall back to the workspace owner, where a grant id means nothing.
// Writes need a controlling device and are never queued (the host's policy).

/// The lane's machine and the lane id that machine knows.
struct LaneShareTarget: Equatable, Identifiable {
  let machine: ProjectCopyMachine
  /// The lane id on its machine (no machine tag).
  let laneId: String
  /// The id the phone's screens use (tagged for another machine's lane).
  let navigationLaneId: String
  let laneName: String
  /// A lane of the workspace owner: that machine and the open project when
  /// the sheet opened (`SyncService.laneShareFocusScope`). A later switch of
  /// either never sends this lane's calls to the new focus.
  var focusScope: String? = nil
  /// True when this target is the repository's primary (main) checkout, so the
  /// Share sheet can show the inline amber Collaborate warning.
  var isPrimary: Bool = false

  var id: String { "\(machine.id)|\(focusScope ?? "")|\(laneId)" }
}

/// A lane share call that failed, in words for the sheet.
struct LaneShareFailure: Error, Equatable {
  let code: String?
  let message: String
  /// Nothing can change from the phone until this is fixed (signed out, an older brain).
  let blocking: Bool
}

/// Normalizes a stored lane name for display: `"Primary"` reads `"Main checkout"`.
func laneShareDisplayLaneName(_ name: String) -> String {
  let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
  return trimmed.lowercased() == "primary" ? "Main checkout" : name
}

/// A chat's lane, for its share controls (`SyncService.laneShareChatLane`).
struct LaneShareChatLane {
  let laneId: String
  let name: String
  let isPrimary: Bool
  let isArchived: Bool
}

/// The live copy of the open project a directory row's lane is in, on the
/// row's computer (`SyncService.laneShareLiveCopy`).
enum LaneShareLiveCopy: Equatable {
  /// No copy there is live now.
  case offline
  case one(ProjectCopyMachine)
  /// Two copies there have the lane, and the row does not say which. The name
  /// is their computer's.
  case ambiguous(machineName: String)
  /// The computer has several copies and none is known to have the lane.
  case unknown(machineName: String)

  /// Where the row's action can run. Nil also when the copy is not known: a
  /// guess would change the access of another copy's lane.
  var machine: ProjectCopyMachine? {
    if case .one(let machine) = self { return machine }
    return nil
  }

  var isAmbiguous: Bool {
    if case .ambiguous = self { return true }
    return false
  }

  var isUnknown: Bool {
    if case .unknown = self { return true }
    return false
  }

  var machineName: String? {
    switch self {
    case .offline: return nil
    case .one(let machine): return machine.name
    case .ambiguous(let name), .unknown(let name): return name
    }
  }
}

extension SyncService {
  // MARK: Machines

  /// The live copy of the open project on the account machine
  /// `accountMachineKey` that has the lane, where a directory row's action (Let
  /// in, the share sheet) can run now. Asked once for a row.
  func laneShareLiveCopy(accountMachineKey: String?, laneId: String?) -> LaneShareLiveCopy {
    guard let key = accountMachineKey?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !key.isEmpty else { return .offline }
    let copies = ProjectCopyMachine.everyLiveCopy(sync: self).filter { machine in
      let fleetKey = machine.machineKey ?? workspaceMachineKey
      return AccountService.shared.accountMachineKey(forFleetKey: fleetKey)?.lowercased() == key
    }
    return laneShareLiveCopy(among: copies, laneId: laneId)
  }

  /// `copies` are one computer's: the only one, else the one that lists the lane.
  func laneShareLiveCopy(among copies: [ProjectCopyMachine], laneId: String?) -> LaneShareLiveCopy {
    guard let first = copies.first else { return .offline }
    guard copies.count > 1 else { return .one(first) }
    guard let laneId = nonEmptyTrimmed(laneId) else { return .unknown(machineName: first.name) }
    let plainLaneId = workParseRemoteLaneId(laneId)?.laneId ?? laneId
    // Every copy known to have it counts: one can list the lane while another
    // has it archived.
    let holding = copies.filter { copyHasLane($0, plainLaneId: plainLaneId) }
    switch holding.count {
    case 0: return .unknown(machineName: first.name)
    case 1: return .one(holding[0])
    default: return .ambiguous(machineName: first.name)
    }
  }

  /// Whether a copy of the open project is known to have the lane, an archived
  /// one or one made a moment ago too.
  private func copyHasLane(_ copy: ProjectCopyMachine, plainLaneId: String) -> Bool {
    if copy.usesProjectLink { return openProjectLaneIds().contains(plainLaneId) }
    return (workspaceMachineOtherCheckouts() + remoteReposForActiveProject())
      .first { $0.id == copy.id }
      .map { workKnownLaneIds($0).contains(plainLaneId) } ?? false
  }

  /// Where the owner of a link goes to open its lane now. A link does not say
  /// its project's folder, so a copy of the open project counts only when it is
  /// known to have the lane, or when the link names this project.
  func laneShareOwnerCopy(_ visit: LaneShareLinkVisit) -> ProjectCopyMachine? {
    guard let laneId = nonEmptyTrimmed(visit.ownerLaneId),
          let copy = laneShareLiveCopy(accountMachineKey: visit.ownerMachineKey, laneId: laneId).machine
    else { return nil }
    if copyHasLane(copy, plainLaneId: workParseRemoteLaneId(laneId)?.laneId ?? laneId) { return copy }
    let linked = nonEmptyTrimmed(visit.projectLabel)
    return linked != nil && linked == nonEmptyTrimmed(activeProject?.displayName) ? copy : nil
  }

  /// The machine a lane lives on, for its share sheet. Nil when the phone
  /// cannot reach it right now (another machine's lane whose machine no
  /// longer lists the project).
  func laneShareTarget(laneId rawLaneId: String, laneName: String, isPrimary: Bool) -> LaneShareTarget? {
    let laneId = rawLaneId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !laneId.isEmpty else { return nil }
    let shownName = isPrimary ? "Main checkout" : laneShareDisplayLaneName(laneName)
    if let remote = workParseRemoteLaneId(laneId), isLaneOfOtherCheckout(laneId) {
      guard let repo = remoteLaneRepo(laneId: laneId) else { return nil }
      return LaneShareTarget(
        machine: ProjectCopyMachine(repo: repo),
        laneId: remote.laneId,
        navigationLaneId: laneId,
        laneName: shownName,
        isPrimary: isPrimary
      )
    }
    let plain = workParseRemoteLaneId(laneId)?.laneId ?? laneId
    let machine = ProjectCopyMachine(id: "", name: workspaceMachineDisplayName, projectId: nil, rootPath: nil)
    return laneShareTarget(
      machine: machine,
      laneId: plain,
      navigationLaneId: laneId,
      laneName: shownName,
      isPrimary: isPrimary
    )
  }

  /// Whether a lane is the main checkout, also before the open project's lane
  /// list has loaded (a chat opened from a push or the Hub): the loaded lane,
  /// else the Hub roster's lane, else the name the host gives the main
  /// checkout. A missed answer here would hide the main-checkout warning.
  func laneShareLaneIsPrimary(laneId: String, laneName: String?, loaded: LaneSummary?) -> Bool {
    if let loaded { return loaded.laneType == "primary" }
    if let remote = workParseRemoteLaneId(laneId), isLaneOfOtherCheckout(laneId) {
      // Its own checkout says. When two list the lane and its id names neither,
      // either one counts.
      let types = (workspaceMachineOtherCheckouts() + remoteReposForActiveProject())
        .filter { repo in
          repo.machineKey == remote.machineKey
            && (remote.checkoutProjectId.map { $0 == repo.projectId } ?? true)
        }
        .compactMap { repo in repo.lanes.first { $0.id == remote.laneId }?.laneType }
      if !types.isEmpty { return types.contains("primary") }
    } else {
      // The open project's own lane first; another project's when a push or the
      // Hub opened its chat.
      let plain = workParseRemoteLaneId(laneId)?.laneId ?? laneId
      let open = activeProject.flatMap { rosterProject(for: $0) }
      for project in [open].compactMap({ $0 }) + rosterProjects {
        if let lane = project.lanes.first(where: { $0.id == plain }), let type = lane.laneType {
          return type == "primary"
        }
      }
    }
    let name = (laneName ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return name == "primary" || name == "main checkout"
  }

  /// The same for a directory row, whose plain lane id is of the copy `on`. With
  /// no one copy known, any that lists the lane as its main checkout counts.
  func laneShareLaneIsPrimary(laneId: String, laneName: String?, on copy: LaneShareLiveCopy) -> Bool {
    if let machine = copy.machine {
      return laneShareLaneIsPrimary(laneId: machine.navigationLaneId(laneId), laneName: laneName, loaded: nil)
    }
    let plain = workParseRemoteLaneId(laneId)?.laneId ?? laneId
    return laneShareLaneIsPrimary(laneId: plain, laneName: laneName, loaded: nil)
      || (workspaceMachineOtherCheckouts() + remoteReposForActiveProject()).contains { repo in
        repo.lanes.contains { $0.id == plain && $0.laneType == "primary" }
      }
  }

  /// `laneId`'s row in `lanes`. The open project's row with the same plain id
  /// answers only for a lane of the open project, never for another checkout's.
  func laneShareLoadedLane(_ laneId: String, in lanes: [LaneSummary]) -> LaneSummary? {
    if let exact = lanes.first(where: { $0.id == laneId }) { return exact }
    guard let remote = workParseRemoteLaneId(laneId), !isLaneOfOtherCheckout(laneId) else { return nil }
    return lanes.first { $0.id == remote.laneId }
  }

  /// A chat's lane as its share controls name it: its row in `lanes` when that
  /// has loaded, else the lane name the chat carries.
  func laneShareChatLane(laneId: String, laneName: String, in lanes: [LaneSummary]) -> LaneShareChatLane {
    let lane = laneShareLoadedLane(laneId, in: lanes)
    let isPrimary = laneShareLaneIsPrimary(laneId: laneId, laneName: laneName, loaded: lane)
    return LaneShareChatLane(
      laneId: laneId,
      name: isPrimary ? "Main checkout" : (lane?.displayName ?? laneShareDisplayLaneName(laneName)),
      isPrimary: isPrimary,
      isArchived: lane?.archivedAt != nil
    )
  }

  /// Convenience target builder from a `LaneSummary`, carrying `isPrimary`.
  func laneShareTarget(for lane: LaneSummary) -> LaneShareTarget? {
    laneShareTarget(laneId: lane.id, laneName: lane.displayName, isPrimary: lane.laneType == "primary")
  }

  /// A share target on `machine`, holding the focus it was made under when
  /// that machine is the workspace owner.
  func laneShareTarget(
    machine: ProjectCopyMachine,
    laneId: String,
    navigationLaneId: String,
    laneName: String,
    isPrimary: Bool
  ) -> LaneShareTarget {
    let shownName = isPrimary ? "Main checkout" : laneShareDisplayLaneName(laneName)
    return LaneShareTarget(
      machine: machine,
      laneId: laneId,
      navigationLaneId: navigationLaneId,
      laneName: shownName,
      focusScope: machine.usesProjectLink ? laneShareFocusScope : nil,
      isPrimary: isPrimary
    )
  }

  /// The workspace owner and the open project, as one key.
  var laneShareFocusScope: String { "\(workspaceMachineKey ?? "")|\(activeProjectId ?? "")" }

  /// False once the workspace owner or the open project changed since the
  /// target was made: its calls would reach another machine or project.
  func laneShareTargetIsCurrent(_ target: LaneShareTarget) -> Bool {
    target.focusScope.map { $0 == laneShareFocusScope } ?? true
  }

  /// The lane's own machine answers now: the project link for its lanes
  /// (`workspaceLinkLive`, the screen's own live check), that machine's link for another's.
  func laneShareMachineIsLive(_ machine: ProjectCopyMachine, workspaceLinkLive: Bool) -> Bool {
    machine.machineKey.map { $0 == workspaceMachineKey ? isWorkspaceOwnerLive($0) : machineFleet?.isLive($0) == true } ?? workspaceLinkLive
  }

  /// What the machine of a copy says about `action`: the workspace owner for
  /// each of its own checkouts.
  func commandDescriptor(for action: String, on machine: ProjectCopyMachine) -> SyncRemoteCommandDescriptor? {
    guard let key = machine.machineKey, key != workspaceMachineKey else { return commandDescriptor(for: action) }
    return machineFleet?.connection(for: key)?.commandDescriptor(for: action)
  }

  /// Whether the machine can list its shares for this phone. A cloud
  /// computer's lanes can be shared too (guests get in while it is awake).
  func supportsLaneShareList(on machine: ProjectCopyMachine) -> Bool {
    commandDescriptor(for: "laneShare.list", on: machine)?.policy.allowsPhone == true
  }

  /// Whether the machine has share links and requests (a newer host).
  func supportsLaneShareLinks(on machine: ProjectCopyMachine) -> Bool {
    commandDescriptor(for: "laneShare.links", on: machine)?.policy.allowsPhone == true
  }

  /// Whether this phone may share lanes of the machine: it answers the
  /// list and lets this phone (a controlling device) make a share.
  func supportsLaneSharing(on machine: ProjectCopyMachine) -> Bool {
    return supportsLaneShareList(on: machine)
      && commandDescriptor(for: "laneShare.create", on: machine)?.policy.allowsPhone == true
  }

  /// Whether the lane can be shared from the phone: not archived, on a live
  /// machine that takes shares from the phone (primary checkouts are shareable
  /// too). `workspaceLinkLive` gates only the workspace owner's lanes; another
  /// machine's lane needs its own link, whatever the workspace owner does.
  func canShareLane(_ lane: LaneSummary, workspaceLinkLive: Bool) -> Bool {
    guard lane.archivedAt == nil,
          let target = laneShareTarget(for: lane),
          laneShareMachineIsLive(target.machine, workspaceLinkLive: workspaceLinkLive) else { return false }
    return supportsLaneSharing(on: target.machine)
  }

  // MARK: Commands

  private func sendLaneShareCommand<T: Decodable>(
    _ action: String,
    args: [String: Any],
    on machine: ProjectCopyMachine,
    as type: T.Type
  ) async throws -> T {
    guard commandDescriptor(for: action, on: machine) != nil else {
      throw LaneShareFailure(
        code: "old_host",
        message: "\(machine.name) runs an older \(Brand.name). Update it to share lanes from this phone.",
        blocking: true
      )
    }
    do {
      return try await sendDecodableCommand(
        action: action,
        args: args,
        disconnectOnTimeout: false,
        // The host asks the account directory, so a list can take a moment.
        timeoutNanoseconds: 20_000_000_000,
        targetProjectId: machine.projectId,
        targetProjectRootPath: machine.rootPath,
        // Another machine's call goes only to that machine's project.
        fallbackToActiveProjectScope: machine.usesProjectLink,
        as: type
      )
    } catch let error as QueuedRemoteCommandError {
      _ = error
      throw LaneShareFailure(code: "offline", message: "\(machine.name) is offline. Try again when it is back.", blocking: true)
    } catch {
      throw laneShareFailure(error, machine: machine)
    }
  }

  private func laneShareFailure(_ error: Error, machine: ProjectCopyMachine) -> LaneShareFailure {
    if let failure = error as? LaneShareFailure { return failure }
    let nsError = error as NSError
    let code = nsError.userInfo["ADEErrorCode"] as? String
    if syncChatLaunchErrorIsUnsupportedCommand(error) {
      return LaneShareFailure(code: "old_host", message: "\(machine.name) runs an older \(Brand.name). Update it to share lanes from this phone.", blocking: true)
    }
    if code == "forbidden_command" {
      return LaneShareFailure(code: code, message: "This phone can only view \(machine.name). Pair it to share lanes from here.", blocking: true)
    }
    let blocking = ["signed_out", "unauthorized", "no_directory", "lane_sharing_unavailable"].contains(code ?? "")
    let message = laneShareErrorText(code: code) ?? SyncUserFacingError.message(for: error)
    return LaneShareFailure(code: code, message: message, blocking: blocking)
  }

  /// The machine's shares of the open project, with rights, usage and who is here now.
  func listLaneShares(on machine: ProjectCopyMachine) async throws -> LaneShareListResult {
    try await sendLaneShareCommand("laneShare.list", args: [:], on: machine, as: LaneShareListResult.self)
  }

  /// Invites a person to a lane by email. Kept for source compatibility with existing sheets.
  func createLaneShare(
    _ target: LaneShareTarget,
    receiverEmail: String,
    rights: LaneShareRights,
    confirmHighRisk: Bool
  ) async throws -> LaneShareCreateResult {
    try await createLaneShare(
      target,
      receiverEmail: receiverEmail,
      receiverGithub: nil,
      rights: rights,
      confirmHighRisk: confirmHighRisk
    )
  }

  /// Invites a person to a lane by email or by GitHub collaborator (`receiverGithub`).
  /// The directory emails or binds the invite; the rights stay on the lane's machine.
  func createLaneShare(
    _ target: LaneShareTarget,
    receiverEmail: String? = nil,
    receiverGithub: LaneShareGithubReceiver? = nil,
    rights: LaneShareRights,
    confirmHighRisk: Bool
  ) async throws -> LaneShareCreateResult {
    var args: [String: Any] = [
      "laneId": target.laneId,
      "rights": rights.commandArgs,
      "endsAt": rights.limits.endsAt.map { NSNumber(value: Int64($0.rounded())) as Any } ?? NSNull(),
    ]
    if let receiverGithub {
      args["receiverGithub"] = receiverGithub.commandArgs
    } else if let receiverEmail = receiverEmail?.trimmingCharacters(in: .whitespacesAndNewlines), !receiverEmail.isEmpty {
      args["receiverEmail"] = receiverEmail
    }
    if confirmHighRisk { args["confirmHighRisk"] = true }
    let result = try await sendLaneShareCommand("laneShare.create", args: args, on: target.machine, as: LaneShareCreateResult.self)
    ProductAnalytics.shared.captureFeature(.laneShare, outcome: .completed)
    return result
  }

  /// Lists repository collaborators for `@github` invite suggestions on `machine`.
  /// Gracefully returns `[]` on older hosts, non-GitHub repos, or when GitHub isn't connected.
  func listLaneShareCollaborators(on machine: ProjectCopyMachine) async -> [LaneShareCollaborator] {
    await listLaneShareCollaboratorsOrNil(on: machine) ?? []
  }

  /// Returns `nil` on a transient transport/command failure so callers can retry later,
  /// or `[]` when the host doesn't support collaborator listing or isn't a GitHub repo.
  func listLaneShareCollaboratorsOrNil(on machine: ProjectCopyMachine) async -> [LaneShareCollaborator]? {
    if commandDescriptor(for: "laneShare.collaborators", on: machine) != nil {
      do {
        let result = try await sendLaneShareCommand(
          "laneShare.collaborators",
          args: [:],
          on: machine,
          as: LaneShareCollaboratorsEnvelope.self
        )
        return result.collaborators
      } catch {
        do {
          let list = try await sendLaneShareCommand(
            "laneShare.collaborators",
            args: [:],
            on: machine,
            as: [LaneShareLossyCollaborator].self
          )
          return list.compactMap(\.value)
        } catch let listError {
          laneShareLog.warning("laneShare.collaborators failed on \(machine.name, privacy: .public): \(listError.localizedDescription, privacy: .public)")
          return nil
        }
      }
    }
    guard commandDescriptor(for: "github.detectRepo", on: machine) != nil,
          commandDescriptor(for: "github.listRepoCollaborators", on: machine) != nil else {
      return []
    }
    let repo: LaneShareDetectedGitHubRepo
    do {
      repo = try await sendLaneShareCommand(
        "github.detectRepo",
        args: [:],
        on: machine,
        as: LaneShareDetectedGitHubRepo.self
      )
    } catch {
      laneShareLog.warning("github.detectRepo for lane share collaborators failed: \(error.localizedDescription, privacy: .public)")
      return nil
    }
    guard !repo.owner.isEmpty, !repo.name.isEmpty else { return [] }
    do {
      let rows = try await sendLaneShareCommand(
        "github.listRepoCollaborators",
        args: ["owner": repo.owner, "name": repo.name],
        on: machine,
        as: [LaneShareLossyCollaborator].self
      )
      return rows.compactMap(\.value)
    } catch {
      laneShareLog.warning("github.listRepoCollaborators for lane share failed: \(error.localizedDescription, privacy: .public)")
      return nil
    }
  }

  /// Changes a person's rights; `endsAt` goes only when it changed.
  func updateLaneShareRights(
    grantId: String,
    rights: LaneShareRights,
    endsAtChanged: Bool,
    confirmHighRisk: Bool,
    endsWhenPrMerges: Bool? = nil,
    on machine: ProjectCopyMachine
  ) async throws -> LaneShareUpdateRightsResult {
    var args: [String: Any] = ["grantId": grantId, "rights": rights.commandArgs]
    if endsAtChanged { args["endsAt"] = rights.limits.endsAt.map { NSNumber(value: Int64($0.rounded())) as Any } ?? NSNull() }
    if let endsWhenPrMerges { args["endsWhenPrMerges"] = endsWhenPrMerges }
    if confirmHighRisk { args["confirmHighRisk"] = true }
    let result = try await sendLaneShareCommand("laneShare.updateRights", args: args, on: machine, as: LaneShareUpdateRightsResult.self)
    ProductAnalytics.shared.captureFeature(.laneShare, outcome: .completed)
    return result
  }

  /// Stops a share: the guest's connections close on the lane's machine first.
  func revokeLaneShare(grantId: String, on machine: ProjectCopyMachine) async throws -> LaneShareRevokeResult {
    let result = try await sendLaneShareCommand("laneShare.revoke", args: ["grantId": grantId], on: machine, as: LaneShareRevokeResult.self)
    ProductAnalytics.shared.captureFeature(.laneShare, outcome: .completed)
    return result
  }

  /// The lane's knock link and its open one-time links.
  func laneShareLinks(laneId: String, on machine: ProjectCopyMachine) async throws -> LaneShareLinks {
    try await sendLaneShareCommand("laneShare.links", args: ["laneId": laneId], on: machine, as: LaneShareLinks.self)
  }

  /// Makes (or resets) the knock link, or makes a one-time link whose address is shown only now.
  func createLaneShareLink(laneId: String, kind: String, role: LaneShareRole, reset: Bool = false, on machine: ProjectCopyMachine) async throws -> LaneShareCreateLinkResult {
    var args: [String: Any] = ["laneId": laneId, "kind": kind, "preset": role.preset.rawValue]
    if reset { args["reset"] = true }
    return try await sendLaneShareCommand("laneShare.createLink", args: args, on: machine, as: LaneShareCreateLinkResult.self)
  }

  /// Updates an existing knock link's starting role in place without resetting its address,
  /// matching Desktop `LaneSharePanel.tsx`.
  @discardableResult
  func updateLaneShareKnockLinkRole(laneId: String, role: LaneShareRole, on machine: ProjectCopyMachine) async throws -> LaneShareCreateLinkResult {
    try await createLaneShareLink(laneId: laneId, kind: "knock", role: role, reset: false, on: machine)
  }

  /// Reads a cloud lane's guest-wake allowance (`laneShare.laneSettings`).
  func laneShareSettings(laneId: String, on machine: ProjectCopyMachine) async throws -> LaneShareLaneSettings {
    try await sendLaneShareCommand("laneShare.laneSettings", args: ["laneId": laneId], on: machine, as: LaneShareLaneSettings.self)
  }

  /// Updates a cloud lane's guest-wake allowance (`laneShare.setLaneSettings`).
  func setLaneShareSettings(
    laneId: String,
    guestWake: Bool,
    guestWakeMinutes: Int? = nil,
    on machine: ProjectCopyMachine
  ) async throws -> LaneShareLaneSettings {
    var args: [String: Any] = ["laneId": laneId, "guestWake": guestWake]
    if let guestWakeMinutes { args["guestWakeMinutes"] = guestWakeMinutes }
    return try await sendLaneShareCommand("laneShare.setLaneSettings", args: args, on: machine, as: LaneShareLaneSettings.self)
  }

  /// Turns a link off: whoever has it can no longer use it.
  func revokeLaneShareLink(linkId: String, on machine: ProjectCopyMachine) async throws {
    _ = try await sendLaneShareCommand("laneShare.revokeLink", args: ["linkId": linkId], on: machine, as: LaneShareIgnored.self)
  }

  /// The machine's open requests (every lane of the project).
  func laneShareRequests(on machine: ProjectCopyMachine) async throws -> [LaneShareRequest] {
    try await sendLaneShareCommand("laneShare.listRequests", args: [:], on: machine, as: LaneShareRequestsResult.self).requests
  }

  /// Lets the person in (a join with the role picked here), gives the upgrade, or wakes the computer.
  /// Returns a wake's outcome (`woken`, `awake`, `refused`, `not_cloud`), nil for a join or an upgrade.
  @discardableResult
  func approveLaneShareRequest(_ requestId: String, role: LaneShareRole?, on machine: ProjectCopyMachine) async throws -> String? {
    var args: [String: Any] = ["requestId": requestId]
    if let role { args["preset"] = role.preset.rawValue }
    let result = try await sendLaneShareCommand("laneShare.approveRequest", args: args, on: machine, as: LaneShareApproveOutcome.self)
    ProductAnalytics.shared.captureFeature(.laneShare, outcome: .completed)
    return result.wake
  }

  /// Says no. They can ask again the next day.
  func denyLaneShareRequest(_ requestId: String, on machine: ProjectCopyMachine) async throws {
    _ = try await sendLaneShareCommand("laneShare.denyRequest", args: ["requestId": requestId], on: machine, as: LaneShareIgnored.self)
  }

  /// Sends a pending invite again (a new 24 h window, the same rights).
  func resendLaneShareInvite(grantId: String, on machine: ProjectCopyMachine) async throws -> LaneShareResendResult {
    let result = try await sendLaneShareCommand("laneShare.resendInvite", args: ["grantId": grantId], on: machine, as: LaneShareResendResult.self)
    ProductAnalytics.shared.captureFeature(.laneShare, outcome: .completed)
    return result
  }
}

// MARK: - What the phone knows about each machine's shares

/// The last list each machine answered, for the marks (the chat header's
/// share icon) and the sheet's first frame. Nothing polls: a list is read
/// when a sheet or Settings › Sharing opens, after each change, and when a
/// chat of a lane opens if the machine's list is older than `staleAfter`.
@Observable
@MainActor
final class LaneShareStatusStore {
  static let shared = LaneShareStatusStore()

  struct Entry: Equatable {
    var result: LaneShareListResult
    var readAt: Date
  }

  /// A chat opening reads its machine's list again only after this long.
  static let staleAfter: TimeInterval = 60

  private(set) var byMachine: [String: Entry] = [:]
  /// Grants stopped on their machine whose revoke the account directory has
  /// not recorded yet: shown as "Removed here", with a retry, never as editable.
  private(set) var revokePending: Set<String> = []
  @ObservationIgnored private var reading: Set<String> = []
  @ObservationIgnored private var failedAt: [String: Date] = [:]
  /// Counts the lists stored per key: a background read drops its answer
  /// when a newer list (the sheet's, Settings') was stored while it waited.
  @ObservationIgnored private var storeCount: [String: Int] = [:]

  /// An account left: its shares are not the next one's, also in a read that
  /// is still running.
  func clear() {
    byMachine = [:]
    revokePending = []
    failedAt = [:]
    for key in reading { storeCount[key, default: 0] += 1 }
  }

  /// One key per machine and project: a project switch never shows another project's shares.
  static func key(_ machine: ProjectCopyMachine, sync: SyncService) -> String {
    machine.usesProjectLink
      ? "focused|\(sync.workspaceMachineKey ?? "")|\(sync.activeProjectId ?? "")"
      : "\(machine.id)|\(machine.projectId ?? "")"
  }

  func list(for machine: ProjectCopyMachine, sync: SyncService) -> LaneShareListResult? {
    byMachine[Self.key(machine, sync: sync)]?.result
  }

  /// Records a revoke's directory answer for the grant.
  func markRevokePending(_ grantId: String, _ pending: Bool) {
    if pending { revokePending.insert(grantId) } else { revokePending.remove(grantId) }
  }

  func isRevokePending(_ grantId: String) -> Bool { revokePending.contains(grantId) }

  func store(_ result: LaneShareListResult, forKey key: String) {
    failedAt[key] = nil
    storeCount[key, default: 0] += 1
    // A grant the directory lists as over (revoked, ended) has finished its revoke.
    for entry in result.shares where !entry.isLive && revokePending.contains(entry.grantId) {
      revokePending.remove(entry.grantId)
    }
    if byMachine[key]?.result != result || byMachine[key] == nil {
      byMachine[key] = Entry(result: result, readAt: Date())
    } else {
      byMachine[key]?.readAt = Date()
    }
  }

  func store(_ result: LaneShareListResult, for machine: ProjectCopyMachine, sync: SyncService) {
    store(result, forKey: Self.key(machine, sync: sync))
  }

  /// The live shares of one lane, plus its expired invites (they can be sent again).
  func shares(laneId: String, on machine: ProjectCopyMachine, sync: SyncService) -> [LaneShareGivenEntry] {
    laneShareRows(list(for: machine, sync: sync)?.shares ?? [], laneId: laneId)
  }

  /// Reads a machine's list when the phone has none or an old one. Quiet: a
  /// failure leaves what the phone had and backs off for `staleAfter`.
  func refreshIfStale(_ machine: ProjectCopyMachine, sync: SyncService) {
    let key = Self.key(machine, sync: sync)
    let now = Date()
    if let entry = byMachine[key], now.timeIntervalSince(entry.readAt) < Self.staleAfter { return }
    if let lastFailure = failedAt[key], now.timeIntervalSince(lastFailure) < Self.staleAfter { return }
    guard !reading.contains(key), sync.supportsLaneShareList(on: machine) else { return }
    reading.insert(key)
    let countAtStart = storeCount[key, default: 0]
    Task { @MainActor in
      defer { reading.remove(key) }
      do {
        let result = try await sync.listLaneShares(on: machine)
        // Drop the answer if the workspace owner or active project switched while waiting.
        guard Self.key(machine, sync: sync) == key else { return }
        // A newer list was stored while this read waited: keep that one.
        guard storeCount[key, default: 0] == countAtStart else { return }
        store(result, forKey: key)
      } catch {
        // Not an answer: the next connect asks again.
        if sync.canSendLiveRequests() { failedAt[key] = Date() }
        laneShareLog.warning("laneShare.statusRefresh failed: \(error.localizedDescription, privacy: .public)")
      }
    }
  }
}

/// `laneSharesForLane`: the live shares of one lane, plus its expired invites.
func laneShareRows(_ shares: [LaneShareGivenEntry], laneId: String) -> [LaneShareGivenEntry] {
  shares.filter { $0.laneId == laneId && ($0.isLive || $0.state == "expired") }
}

// MARK: - Presenting the share sheet

/// Opens a lane's share sheet from anywhere (a lane menu, the lane page, a
/// chat's header). The frontmost host presents it: the app's root, or a
/// sheet that hosts with `laneShareSheetHost()`.
@MainActor
final class LaneSharePresenter: ObservableObject {
  static let shared = LaneSharePresenter()

  @Published private(set) var target: LaneShareTarget?
  @Published private(set) var hosts: [UUID] = []
  /// One model per open target so form edits survive rotation / Duo fold
  /// switches between trailing column and sheet presentation.
  private(set) var model: LaneShareSheetModel?
  private var presenter: UUID?
  /// The newest request; a menu request still waiting yields to a newer one.
  private var request = UUID()

  /// `fromMenu`: a context menu is still closing, and a sheet presented into that is dropped.
  func present(_ target: LaneShareTarget, fromMenu: Bool = false) {
    let id = UUID()
    request = id
    let show = { [self] in
      presenter = hosts.last
      if self.target?.id != target.id || self.model == nil {
        self.model = LaneShareSheetModel(target: target, sync: SyncMenuSafePublisher.shared.service)
      }
      self.target = target
    }
    guard fromMenu else { return show() }
    Task { @MainActor in
      try? await Task.sleep(for: .milliseconds(450))
      guard request == id else { return }
      show()
    }
  }

  func target(for host: UUID) -> LaneShareTarget? { presenter == host ? target : nil }

  func close() {
    request = UUID()
    target = nil
    model = nil
    presenter = nil
  }

  func attach(_ host: UUID) {
    hosts.removeAll { $0 == host }
    hosts.append(host)
  }

  func detach(_ host: UUID) {
    hosts.removeAll { $0 == host }
    if presenter == host { close() }
  }
}

private struct LaneShareSheetHost: ViewModifier {
  private static let sheetName = "lane-share"
  var allowsColumn = true
  @ObservedObject private var presenter = LaneSharePresenter.shared
  @Environment(\.duoLayout) private var duo
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var id = UUID()

  private var motion: Animation? {
    reduceMotion ? nil : .spring(response: 0.35, dampingFraction: 0.86)
  }

  func body(content: Content) -> some View {
    let target = presenter.target(for: id)
    // On wide landscape displays (iPad landscape, Duo open/book) at the root
    // host (when no sibling column already yielded the edge bar), present as a
    // trailing column; inside inset sheets or compact/portrait layouts, use a
    // sheet. Avoids SwiftUI `.inspector(isPresented:)` which reserves an empty
    // 360pt/half-screen column on iOS 27.2 iPhone Duo even when dismissed.
    let asColumn = allowsColumn && duo.isWide && duo.isLandscape && !duo.edgeBarYielded
    let showsColumn = asColumn && target != nil
    let book: CGRect? = {
      if showsColumn, case .sideBySide(let rect) = duo.fold { return rect }
      return nil
    }()

    HStack(spacing: 0) {
      content
        .transformEnvironment(\.duoLayout) { layout in
          if showsColumn { layout.edgeBarYielded = true }
        }
        .frame(width: book?.minX)
      if showsColumn, let target {
        DuoSeam(axis: .vertical, foldRect: book)
          .ignoresSafeArea(.container, edges: .vertical)
        LaneShareSheet(target: target, model: presenter.model, onClose: { presenter.close() })
          .id(target.id)
          .frame(minWidth: 0, maxWidth: .infinity)
          .frame(width: book == nil ? 390 : nil)
          .transition(.move(edge: .trailing))
      }
    }
    .animation(asColumn && duo.fold == .none ? motion : nil, value: target?.id)
    .sheet(item: Binding(
      get: { asColumn ? nil : presenter.target(for: id) },
      set: { next in
        // Only treat a `nil` write as a user dismiss when we are actually in
        // sheet mode; flipping `asColumn` to true during rotation/Duo fold
        // dismisses the sheet to promote it to the trailing column.
        if next == nil, !asColumn { presenter.close() }
      }
    ), onDismiss: { LaneShareGuestPresenter.shared.rootSheetDismissed(Self.sheetName) }) { sheetTarget in
      LaneShareSheet(target: sheetTarget, model: presenter.model, onClose: { presenter.close() })
        .id(sheetTarget.id)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .laneShareRootSheet(Self.sheetName)
    }
    .onAppear { presenter.attach(id) }
    .onDisappear { presenter.detach(id) }
  }
}

extension View {
  /// Presents a lane's share sheet when this is the frontmost host.
  func laneShareSheetHost(allowsColumn: Bool = true) -> some View {
    modifier(LaneShareSheetHost(allowsColumn: allowsColumn))
  }
}

/// A command answer whose body the phone does not read.
/// `laneShare.approveRequest`'s answer, as far as the phone reads it.
struct LaneShareApproveOutcome: Decodable {
  let wake: String?
}

struct LaneShareIgnored: Decodable {
  init(from decoder: Decoder) throws {}
}

private struct LaneShareDetectedGitHubRepo: Decodable {
  let owner: String
  let name: String
}

private struct LaneShareLossyCollaborator: Decodable {
  let value: LaneShareCollaborator?
  init(from decoder: Decoder) throws {
    value = try? LaneShareCollaborator(from: decoder)
  }
}

private struct LaneShareCollaboratorsEnvelope: Decodable {
  let collaborators: [LaneShareCollaborator]
  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: LaneShareKey.self)
    let raw = (try? c.decodeIfPresent([LaneShareLossyCollaborator].self, forKey: LaneShareKey("collaborators"))).flatMap { $0 } ?? []
    collaborators = raw.compactMap(\.value)
  }
}

// MARK: - Presenting guest lane-sharing surfaces

/// Coordinates native presentation of guest lane-sharing flows across the app:
/// - `pendingLinkToken`: opens `LaneShareLinkSheet` for a knock or one-time link.
/// - `pendingInviteGrantId`: opens the invite accept sheet for a pending grant.
/// - `activeGuestGrantId`: opens `LaneShareGuestScreen` for an active shared lane.
@Observable
@MainActor
final class LaneShareGuestPresenter {
  static let shared = LaneShareGuestPresenter()

  /// Token (`lk_...` or `lo_...`) waiting to present `LaneShareLinkSheet`.
  var pendingLinkToken: String?
  /// Grant id (`ls_...`) currently open in `LaneShareGuestScreen`.
  var activeGuestGrantId: String?
  /// Grant id (`ls_...`) waiting in an invite accept sheet before entering the lane.
  var pendingInviteGrantId: String?

  /// Root sheets and covers on screen now, by name (`markRootSheet`). SwiftUI
  /// drops a sheet or cover presented while another of the root's shows, or
  /// while one is still closing, so guest surfaces wait for the last one's
  /// `onDismiss` instead of guessing with a sleep.
  @ObservationIgnored private var rootSheetsOnScreen: Set<String> = []
  /// Root sheets whose content disappeared (`.onDisappear`) but whose dismissal
  /// animation / `onDismiss` callback has not completed yet. Kept blocking until
  /// `rootSheetDismissed(_:)` fires (or a 1.2s safety fallback elapses).
  @ObservationIgnored private var dismissingRootSheets: Set<String> = []
  @ObservationIgnored private var dismissFallbackTasks: [String: Task<Void, Never>] = [:]
  /// What runs once no root sheet it waits on is on screen (`afterClosingRootSheets`).
  @ObservationIgnored private var afterRootSheets: (waitsOnGuestLane: Bool, action: @MainActor () -> Void)?

  /// True while the app root's `.laneShareGuestHost()` modifier is mounted.
  @ObservationIgnored private(set) var isHostMounted = false

  private static let dismissFallbackDelay = Duration.milliseconds(1_200)

  private init() {}

  /// Marks the root guest host as mounted and drains any cold-launch share link/grant
  /// held by `DeepLinkRouter` before the root view attached.
  func attachHost(sync: SyncService?) {
    isHostMounted = true
    guard let pending = DeepLinkRouter.shared.consumePendingGuestLaneRoute() else { return }
    switch pending {
    case .link(let token):
      openLinkClosingRootSheets(token: token, sync: sync)
    case .grant(let grantId):
      openGrantClosingRootSheets(grantId: grantId, sync: sync)
    }
  }

  func detachHost() {
    isHostMounted = false
  }

  /// A root sheet's content appeared.
  func rootSheetAppeared(_ name: String) {
    dismissFallbackTasks.removeValue(forKey: name)?.cancel()
    dismissingRootSheets.remove(name)
    rootSheetsOnScreen.insert(name)
  }

  /// A root sheet's content left the screen. Moves it into `dismissingRootSheets`
  /// so readiness stays blocked until `rootSheetDismissed(_:)` fires, with a
  /// short safety timer in case UIKit drops `onDismiss`.
  func rootSheetDisappeared(_ name: String) {
    guard rootSheetsOnScreen.remove(name) != nil else { return }
    dismissingRootSheets.insert(name)
    dismissFallbackTasks.removeValue(forKey: name)?.cancel()
    dismissFallbackTasks[name] = Task { @MainActor [weak self] in
      try? await Task.sleep(for: Self.dismissFallbackDelay)
      guard let self, !Task.isCancelled else { return }
      self.rootSheetDismissed(name)
    }
  }

  /// A root sheet's `onDismiss`: it has fully gone. The queued step runs once none is left.
  func rootSheetDismissed(_ name: String) {
    dismissFallbackTasks.removeValue(forKey: name)?.cancel()
    rootSheetsOnScreen.remove(name)
    dismissingRootSheets.remove(name)
    guard let next = afterRootSheets, sheetsBlocking(waitsOnGuestLane: next.waitsOnGuestLane).isEmpty else { return }
    afterRootSheets = nil
    next.action()
  }

  /// The open shared lane is a cover too; a step that keeps it open does not wait on it.
  private func sheetsBlocking(waitsOnGuestLane: Bool) -> Set<String> {
    let active = rootSheetsOnScreen.union(dismissingRootSheets)
    return waitsOnGuestLane ? active : active.subtracting([Self.guestLaneSheet])
  }

  static let guestLaneSheet = "guest-lane"

  /// Closes the root's sheets (Settings, Activity, Linear, the cloud panes,
  /// GitHub issues, a lane's share sheet, the guest link sheet, and the open
  /// shared lane when `closingGuestLane`), then runs `action` from the last
  /// one's `onDismiss`, or now when none is on screen. A machine-wake card is
  /// a question waiting on an answer: it stays, and `action` waits for it.
  func afterClosingRootSheets(
    sync: SyncService?,
    closingGuestLane: Bool = false,
    _ action: @escaping @MainActor () -> Void
  ) {
    pendingLinkToken = nil
    pendingInviteGrantId = nil
    if closingGuestLane {
      activeGuestGrantId = nil
      LaneShareGuestStore.shared.closeGuestLane()
    }
    if let sync {
      sync.dismissSheetsCompetingWithMachineWake()
      sync.githubIssuesPanePresented = false
    }
    LaneSharePresenter.shared.close()
    guard !sheetsBlocking(waitsOnGuestLane: closingGuestLane).isEmpty else {
      afterRootSheets = nil
      action()
      return
    }
    afterRootSheets = (closingGuestLane, action)
  }

  /// Opens a share link (`daex://lane-share-link/<token>` or universal link).
  func openLink(token rawToken: String) {
    let token = rawToken.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !token.isEmpty else { return }
    pendingInviteGrantId = nil
    pendingLinkToken = token
  }

  /// A link arriving from outside (a tap, a push): whatever covers the root
  /// closes first, then the link sheet presents from its `onDismiss`.
  func openLinkClosingRootSheets(token: String, sync: SyncService?) {
    afterClosingRootSheets(sync: sync, closingGuestLane: true) { [weak self] in
      self?.openLink(token: token)
    }
  }

  /// A grant arriving from outside: the same, for the invite sheet or the lane.
  func openGrantClosingRootSheets(grantId: String, sync: SyncService?) {
    afterClosingRootSheets(sync: sync, closingGuestLane: activeGuestGrantId != nil && activeGuestGrantId != grantId) { [weak self] in
      self?.openGrant(grantId: grantId)
    }
  }

  /// Opens a shared lane grant (`daex://lane-share/<grantId>` or Hub row).
  /// If the grant is already known to be a pending invite, opens the invite
  /// accept sheet; otherwise opens the guest lane screen directly (which also
  /// handles checking/accepting if needed).
  func openGrant(grantId rawGrantId: String) {
    let grantId = rawGrantId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !grantId.isEmpty else { return }
    pendingLinkToken = nil
    if let known = LaneShareGuestStore.shared.received.first(where: { $0.grantId == grantId }),
       known.state == "pending" {
      pendingInviteGrantId = grantId
      return
    }
    pendingInviteGrantId = nil
    activeGuestGrantId = grantId
  }

  /// Explicitly presents the invite accept sheet for a pending grant.
  func openInvite(grantId rawGrantId: String) {
    let grantId = rawGrantId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !grantId.isEmpty else { return }
    pendingLinkToken = nil
    pendingInviteGrantId = grantId
  }

  /// Transitions cleanly from an accepted invite (or joined link) straight into the live guest screen.
  func enterGuestLane(grantId rawGrantId: String) {
    let grantId = rawGrantId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !grantId.isEmpty else { return }
    pendingLinkToken = nil
    pendingInviteGrantId = nil
    activeGuestGrantId = grantId
  }

  func dismissLink() {
    pendingLinkToken = nil
  }

  func dismissInvite() {
    pendingInviteGrantId = nil
  }

  func dismissGuest() {
    activeGuestGrantId = nil
  }

  func dismissAll() {
    afterRootSheets = nil
    for (_, task) in dismissFallbackTasks { task.cancel() }
    dismissFallbackTasks.removeAll()
    pendingLinkToken = nil
    pendingInviteGrantId = nil
    activeGuestGrantId = nil
  }

  /// Cancels any queued or presented guest surfaces when signing out or switching accounts.
  func cancelForAccountChange() {
    dismissAll()
    DeepLinkRouter.shared.clearPendingGuestLaneRoute()
    LaneShareGuestStore.shared.closeGuestLane()
  }
}
