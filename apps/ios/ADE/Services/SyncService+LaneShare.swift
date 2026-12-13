import Foundation
import os
import SwiftUI

private let laneShareLog = Logger(subsystem: "com.ade.ios", category: "laneShare")

// The owner's lane sharing on the phone: the same `laneShare.*` actions the
// desktop's share sheet runs, sent as sync commands to the lane's OWN
// machine. A lane of another machine carries its machine in its id
// (`workRemoteLaneId`); its calls go over that machine's link to the project
// it holds there (`ProjectCopyMachine.projectId` is the machine-marked id),
// and never fall back to the focused machine, where a grant id means nothing.
// Writes need a controlling device and are never queued (the host's policy).

/// The lane's machine and the lane id that machine knows.
struct LaneShareTarget: Equatable, Identifiable {
  let machine: ProjectCopyMachine
  /// The lane id on its machine (no machine tag).
  let laneId: String
  /// The id the phone's screens use (tagged for another machine's lane).
  let navigationLaneId: String
  let laneName: String
  /// A lane of the focused machine: that machine and the open project when
  /// the sheet opened (`SyncService.laneShareFocusScope`). A later switch of
  /// either never sends this lane's calls to the new focus.
  var focusScope: String? = nil

  var id: String { "\(machine.id)|\(focusScope ?? "")|\(laneId)" }
}

/// A lane share call that failed, in words for the sheet.
struct LaneShareFailure: Error, Equatable {
  let code: String?
  let message: String
  /// Nothing can change from the phone until this is fixed (signed out, an older brain).
  let blocking: Bool
}

extension SyncService {
  // MARK: Machines

  /// The machine a lane lives on, for its share sheet. Nil when the phone
  /// cannot reach it right now (another machine's lane whose machine no
  /// longer lists the project).
  func laneShareTarget(laneId rawLaneId: String, laneName: String) -> LaneShareTarget? {
    let laneId = rawLaneId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !laneId.isEmpty else { return nil }
    if let remote = workParseRemoteLaneId(laneId), remote.machineKey != focusedMachineKey {
      guard let repo = remoteLaneRepo(machineKey: remote.machineKey) else { return nil }
      let machine = ProjectCopyMachine(
        id: repo.machineKey,
        name: repo.machineName,
        projectId: repo.markedProjectId,
        rootPath: repo.rootPath
      )
      return LaneShareTarget(machine: machine, laneId: remote.laneId, navigationLaneId: laneId, laneName: laneName)
    }
    let plain = workParseRemoteLaneId(laneId)?.laneId ?? laneId
    let machine = ProjectCopyMachine(id: "", name: focusedMachineDisplayName, projectId: nil, rootPath: nil)
    return laneShareTarget(machine: machine, laneId: plain, navigationLaneId: laneId, laneName: laneName)
  }

  /// A share target on `machine`, holding the focus it was made under when
  /// that machine is the focused one.
  func laneShareTarget(machine: ProjectCopyMachine, laneId: String, navigationLaneId: String, laneName: String) -> LaneShareTarget {
    LaneShareTarget(
      machine: machine,
      laneId: laneId,
      navigationLaneId: navigationLaneId,
      laneName: laneName,
      focusScope: machine.isFocused ? laneShareFocusScope : nil
    )
  }

  /// The focused machine and the open project, as one key.
  var laneShareFocusScope: String { "\(focusedMachineKey ?? "")|\(activeProjectId ?? "")" }

  /// False once the focused machine or the open project changed since the
  /// target was made: its calls would reach another machine or project.
  func laneShareTargetIsCurrent(_ target: LaneShareTarget) -> Bool {
    target.focusScope.map { $0 == laneShareFocusScope } ?? true
  }

  /// The lane's own machine answers now: the focused link for its lanes
  /// (`focusedLive`, the screen's own live check), that machine's link for another's.
  func laneShareMachineIsLive(_ machine: ProjectCopyMachine, focusedLive: Bool) -> Bool {
    machine.isFocused ? focusedLive : machineFleet?.isLive(machine.id) == true
  }

  /// The command list of the machine a lane share call goes to.
  private func laneShareDescriptor(_ action: String, on machine: ProjectCopyMachine) -> SyncRemoteCommandDescriptor? {
    machine.isFocused
      ? commandDescriptor(for: action)
      : machineFleet?.connection(for: machine.id)?.commandDescriptor(for: action)
  }

  /// Whether the machine can list its shares for this phone. A cloud
  /// computer's lanes can be shared too (guests get in while it is awake).
  func supportsLaneShareList(on machine: ProjectCopyMachine) -> Bool {
    laneShareDescriptor("laneShare.list", on: machine)?.policy.allowsPhone == true
  }

  /// Whether the machine has share links and requests (a newer host).
  func supportsLaneShareLinks(on machine: ProjectCopyMachine) -> Bool {
    laneShareDescriptor("laneShare.links", on: machine)?.policy.allowsPhone == true
  }

  /// Whether this phone may share lanes of the machine: it answers the
  /// list and lets this phone (a controlling device) make a share.
  func supportsLaneSharing(on machine: ProjectCopyMachine) -> Bool {
    return supportsLaneShareList(on: machine)
      && laneShareDescriptor("laneShare.create", on: machine)?.policy.allowsPhone == true
  }

  /// Whether the lane can be shared from the phone: a lane (not the main
  /// checkout), not archived, on a live machine that takes shares from the
  /// phone. `focusedLive` gates only the focused machine's lanes; another
  /// machine's lane needs its own link, whatever the focused one does.
  func canShareLane(_ lane: LaneSummary, focusedLive: Bool) -> Bool {
    guard lane.laneType != "primary", lane.archivedAt == nil,
          let target = laneShareTarget(laneId: lane.id, laneName: lane.name),
          laneShareMachineIsLive(target.machine, focusedLive: focusedLive) else { return false }
    return supportsLaneSharing(on: target.machine)
  }

  // MARK: Commands

  private func sendLaneShareCommand<T: Decodable>(
    _ action: String,
    args: [String: Any],
    on machine: ProjectCopyMachine,
    as type: T.Type
  ) async throws -> T {
    guard laneShareDescriptor(action, on: machine) != nil else {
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
        fallbackToActiveProjectScope: machine.isFocused,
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

  /// Invites a person to a lane. The directory emails the invite; the rights stay on the lane's machine.
  func createLaneShare(
    _ target: LaneShareTarget,
    receiverEmail: String,
    rights: LaneShareRights,
    confirmHighRisk: Bool
  ) async throws -> LaneShareCreateResult {
    var args: [String: Any] = [
      "laneId": target.laneId,
      "receiverEmail": receiverEmail,
      "rights": rights.commandArgs,
      "endsAt": rights.limits.endsAt.map { NSNumber(value: Int64($0.rounded())) as Any } ?? NSNull(),
    ]
    if confirmHighRisk { args["confirmHighRisk"] = true }
    let result = try await sendLaneShareCommand("laneShare.create", args: args, on: target.machine, as: LaneShareCreateResult.self)
    ProductAnalytics.shared.captureFeature(.laneShare, outcome: .completed)
    return result
  }

  /// Changes a person's rights; `endsAt` goes only when it changed.
  func updateLaneShareRights(
    grantId: String,
    rights: LaneShareRights,
    endsAtChanged: Bool,
    confirmHighRisk: Bool,
    on machine: ProjectCopyMachine
  ) async throws -> LaneShareUpdateRightsResult {
    var args: [String: Any] = ["grantId": grantId, "rights": rights.commandArgs]
    if endsAtChanged { args["endsAt"] = rights.limits.endsAt.map { NSNumber(value: Int64($0.rounded())) as Any } ?? NSNull() }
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

  /// One key per machine and project: a project switch never shows another project's shares.
  static func key(_ machine: ProjectCopyMachine, sync: SyncService) -> String {
    machine.isFocused
      ? "focused|\(sync.focusedMachineKey ?? "")|\(sync.activeProjectId ?? "")"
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
        // Drop the answer if the focused machine or active project switched while waiting.
        guard Self.key(machine, sync: sync) == key else { return }
        // A newer list was stored while this read waited: keep that one.
        guard storeCount[key, default: 0] == countAtStart else { return }
        store(result, forKey: key)
      } catch {
        failedAt[key] = Date()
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
    )) { sheetTarget in
      LaneShareSheet(target: sheetTarget, model: presenter.model, onClose: { presenter.close() })
        .id(sheetTarget.id)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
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
