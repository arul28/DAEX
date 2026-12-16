import SwiftUI

// Settings > Machines, the desktop machine model. Connected machines (the
// primary one and the ones the user connected) keep a live link and show as
// cards (`SettingsMachineDashboard.swift`); the others stay listed with Connect
// or Retry. Each machine opens its own page with its status, projects,
// accounts, connection help and the two remove actions.

// MARK: - Model

struct SettingsMachine: Identifiable, Equatable {
  enum Link: Equatable {
    /// The focused machine: full sync, serves the GitHub PR list and CTO.
    case primary(live: Bool, connecting: Bool)
    /// In the user's connected set, with its fleet state.
    case connected(MachineFleet.MachineState, gaveUp: Bool)
    /// Listed, not connected.
    case available
  }

  let id: String
  let name: String
  let symbol: String
  /// The fleet / saved-profile key (`machine:<device id>`), when the phone has
  /// a pairing for this machine.
  let machineKey: String?
  let account: AccountMachine?
  let link: Link
  /// Directory presence (account rows) or LAN discovery (saved rows).
  let online: Bool
  let isAsleep: Bool
  let lastSeenAt: Date?
  let hiddenIdentity: String
  /// The rest of the second line after the state word ("Local network · 11% battery").
  let detail: String?
  let projects: [RemoteRosterProject]
  /// This machine's own ADE version, from its last hello or its LAN
  /// advertisement. Nil when the phone has not heard it.
  var appVersion: String? = nil
  /// What its last hello said about its last update (`HostUpdateFacts`).
  var updateFacts: HostUpdateFacts? = nil
  /// The computer alone ("Arul’s Mac Studio"), when `name` also carries the
  /// install. Rows show it as the title so installs on one computer line up.
  var computerName: String? = nil
  /// Which ADE install on that computer ("ADE Beta", or its home such as
  /// `~/.ade-dev`). Shown on its own line under the title.
  var install: String? = nil

  /// An ADE Cloud computer the phone is waking for this row.
  var isWaking = false
  /// Not reachable because it is installing an update
  /// (`syncMachineUpdatingVerdict`); nil for any other reason or any doubt.
  var updating: SyncMachineUpdatingVerdict? = nil

  /// The row and page title: the computer, with the install shown apart.
  var title: String { computerName ?? name }

  /// The install is an ADE home path rather than a channel name.
  var installIsPath: Bool {
    guard let install else { return false }
    return install.hasPrefix("~") || install.hasPrefix("/")
  }

  /// The machine runs a Beta-track build of ADE.
  var runsBeta: Bool { adeVersionIsBetaTrack(appVersion) }

  /// The Beta tag beside the title, unless the install line already says Beta.
  var showsBetaTag: Bool { runsBeta && install != AccountMachineInstallChannel.beta.displayName }

  var isPrimary: Bool {
    if case .primary = link { return true }
    return false
  }

  var isConnectedSet: Bool {
    if case .available = link { return false }
    return true
  }

  var isLive: Bool {
    switch link {
    case .primary(let live, _): return live
    case .connected(let state, _): return state == .live
    case .available: return false
    }
  }

  var isPaired: Bool { machineKey != nil }

  var gaveUp: Bool {
    if case .connected(_, true) = link { return true }
    return false
  }

  /// The row's second line.
  var subtitle: String {
    if isWaking && !isLive { return "Waking up · a cloud computer can take a minute" }
    if !isLive, let updating { return updating.statusLine }
    switch link {
    case .primary(let live, let connecting):
      if live { return detail ?? "Connected" }
      if connecting { return "Connecting…" }
      return isAsleep ? "Asleep" : "Not reachable right now"
    case .connected(let state, let gaveUp):
      switch state {
      case .live: return detail ?? "Connected"
      case .connecting: return "Connecting…"
      case .offline:
        if isAsleep { return "Asleep" }
        return gaveUp ? "Offline" : "Can’t reach it · retrying"
      case .paused: return "Over the \(MachineFleet.liveMachineLimit)-machine limit"
      case .inactive: return "Paused in the background"
      case .needsUpdate: return "Update \(Brand.name) on this computer"
      case .needsAttention(let message): return message
      }
    case .available:
      if isAsleep { return ["Asleep", detail].compactMap { $0 }.joined(separator: " · ") }
      if online { return ["Online", detail].compactMap { $0 }.joined(separator: " · ") }
      return machineReachabilityText(isConnected: false, directoryOnline: false, lastSeenAt: lastSeenAt)
    }
  }

  var subtitleIsProblem: Bool {
    if isWaking && !isLive { return false }
    if !isLive && updating != nil { return false }
    switch link {
    case .primary(let live, let connecting): return !live && !connecting && !isAsleep
    case .connected(let state, _):
      switch state {
      case .offline: return !isAsleep
      case .needsUpdate, .needsAttention: return true
      default: return false
      }
    case .available: return false
    }
  }
}

/// Whether an account machine is an ADE Cloud lane computer.
@MainActor
func settingsMachineIsCloud(_ machine: AccountMachine, syncService: SyncService) -> Bool {
  if syncService.cloudAccountMachineKeys?.contains(machine.machineKey) == true { return true }
  return CloudLaneComputerLabels.label(machineKey: machine.machineKey, hostName: machine.name) != nil
}

/// Builds the machine list from the account directory, the saved pairings and
/// the fleet. Deduplicated by device identity; hidden machines stay out.
@MainActor
func settingsMachines(
  syncService: SyncService,
  account: AccountService,
  fleet: MachineFleet,
  hidden: HiddenMachineStore
) -> [SettingsMachine] {
  let focusedKey = syncService.focusedMachineKey
  let primaryLive = syncService.connectionState == .connected
  let primaryConnecting = syncService.connectionState == .connecting
  let primaryDisconnectedByUser = syncService.primaryDisconnectedByUser
  var seen = Set<String>()
  var result: [SettingsMachine] = []

  func pairedKey(identity: String?) -> String? {
    guard let identity = nonEmptyTrimmed(identity) else { return nil }
    let key = HiddenMachineStore.fleetKey(deviceId: identity)
    if key == focusedKey || fleet.machine(for: key) != nil { return key }
    return nil
  }

  func link(for key: String?) -> SettingsMachine.Link {
    guard let key else { return .available }
    if key == focusedKey {
      if primaryDisconnectedByUser { return .available }
      return .primary(live: primaryLive, connecting: primaryConnecting)
    }
    if let machine = fleet.machine(for: key), machine.isWanted {
      return .connected(machine.state, gaveUp: machine.gaveUp)
    }
    return .available
  }

  func projects(for key: String?) -> [RemoteRosterProject] {
    guard let key else { return [] }
    if key == focusedKey { return syncService.rosterProjects }
    return fleet.machine(for: key)?.projects ?? []
  }

  let discovered = syncService.discoveredHosts

  /// The machine's own version: its connection's last hello first, then what
  /// it advertises on this network. Never another machine's.
  func appVersion(for key: String?, identity: String?) -> String? {
    if let key {
      if key != focusedKey, let version = fleet.machine(for: key)?.appVersion { return version }
      if let version = syncService.hostAppVersionByMachineKey[key] { return version }
    }
    guard let identity = identity?.lowercased() else { return nil }
    let host = discovered.first { $0.hostIdentity?.lowercased() == identity }
    return nonEmptyTrimmed(host?.runtimeVersion) ?? nonEmptyTrimmed(host?.appVersion)
  }

  /// What the machine's connection's last hello said about its last update.
  func updateFacts(for key: String?) -> HostUpdateFacts? {
    guard let key else { return nil }
    if key != focusedKey, let facts = fleet.machine(for: key)?.updateFacts { return facts }
    return syncService.hostUpdateFactsByMachineKey[key]
  }

  for machine in account.machines {
    // ADE Cloud is one machine: its lane computers show as one row
    // (`SettingsCloudMachineRow`), never one row each.
    let identity = nonEmptyTrimmed(machine.deviceId)
    let dedupeKey = (identity ?? machine.machineKey).lowercased()
    // Marked seen first, so its saved pairing below adds no row of its own
    // (it read as the computer's instance id).
    guard seen.insert(dedupeKey).inserted,
          !settingsMachineIsCloud(machine, syncService: syncService)
    else { continue }
    let key = pairedKey(identity: identity)
    let lastSeen = machineLastSeenDate(epochMilliseconds: machine.lastSeenAt)
    let isAsleep = syncMachinePresence(
      connected: key == focusedKey && primaryLive,
      online: machine.online,
      sleepState: machine.sleepState,
      sleepStateAt: machineLastSeenDate(epochMilliseconds: machine.sleepStateAt),
      lastSeenAt: lastSeen
    ) == .asleep
    let power = syncMachinePowerReadingIsFresh(directoryOnline: machine.online, lastSeenAt: lastSeen)
      ? accountMachinePowerClause(machine.power)
      : nil
    // A connected machine names the route its link took, not the routes the
    // directory advertises (a relay link used to read "Local network").
    let route = key == focusedKey
      ? syncService.lastConnectedRouteKind?.label ?? machine.routeLabel
      : key.flatMap { fleet.machine(for: $0)?.routeKind?.label } ?? machine.routeLabel
    let detail = [route, power].compactMap { $0 }.joined(separator: " · ")
    result.append(SettingsMachine(
      id: "account-\(machine.machineKey)",
      name: CloudLaneComputerLabels.label(machineKey: machine.machineKey, hostName: machine.name) ?? machine.rowLabel,
      symbol: machineDeviceSymbol(deviceType: machine.deviceType, platform: machine.platform),
      machineKey: key,
      account: machine,
      link: link(for: key),
      online: machine.online,
      isAsleep: isAsleep,
      lastSeenAt: lastSeen,
      hiddenIdentity: identity ?? "account:\(machine.machineKey)",
      detail: detail.isEmpty ? nil : detail,
      projects: projects(for: key),
      appVersion: appVersion(for: key, identity: identity),
      updateFacts: updateFacts(for: key),
      computerName: machine.installLabel == nil ? nil : CloudLaneComputerLabels.label(machineKey: machine.machineKey, hostName: machine.name) ?? machine.rowComputerName,
      install: machine.installLabel
    ))
  }

  for host in syncService.savedReconnectHosts {
    let identity = nonEmptyTrimmed(host.hostIdentity)
    let dedupeKey = identity?.lowercased() ?? "name:\(host.hostName.lowercased())"
    guard seen.insert(dedupeKey).inserted else { continue }
    let key = pairedKey(identity: identity)
    // DAEX Cloud computers live in the DAEX Cloud sheet, never as individual Settings rows.
    if let key, syncService.isCloudFleetKey(key) { continue }
    result.append(SettingsMachine(
      id: "saved-\(host.id)",
      name: host.hostName,
      symbol: machineDeviceSymbol(deviceType: nil, platform: nil),
      machineKey: key,
      account: nil,
      link: link(for: key),
      online: discovered.contains { sameSyncHost(host, $0) },
      isAsleep: false,
      lastSeenAt: machineLastSeenDate(iso8601: host.lastResolvedAt),
      hiddenIdentity: identity ?? "name:\(host.hostName)",
      detail: key == focusedKey ? syncService.lastConnectedRouteKind?.label : nil,
      projects: projects(for: key),
      appVersion: appVersion(for: key, identity: identity),
      updateFacts: updateFacts(for: key)
    ))
  }

  let waking = syncService.wakingCloudMachineKeys
  let now = Date()
  return result
    .filter { $0.isConnectedSet || !hidden.isHidden(identity: $0.hiddenIdentity) }
    .map { machine in
      let key = machine.machineKey
        ?? nonEmptyTrimmed(machine.account?.deviceId).map(HiddenMachineStore.fleetKey(deviceId:))
      var copy = machine
      if !machine.isLive {
        let manuallyDisconnected = key == focusedKey
          ? primaryDisconnectedByUser
          : key.flatMap { fleet.machine(for: $0)?.isDisconnectedByUser } ?? false
        copy.updating = syncMachineUpdatingVerdict(
          machineKey: key,
          account: machine.account,
          connected: false,
          currentVersion: machine.appVersion,
          facts: machine.updateFacts,
          manuallyDisconnected: manuallyDisconnected,
          syncService: syncService,
          fleet: fleet,
          now: now
        )
      }
      if let key, waking.contains(key) { copy.isWaking = true }
      return copy
    }
}

/// A not-connected computer not seen for longer than this lists under "Older"
/// (desktop `OLDER_MACHINE_AFTER_MS`).
let settingsMachineOlderAfter: TimeInterval = 7 * 24 * 60 * 60

/// Connected first (primary, then the rest by name), then available the way
/// desktop orders it: online first, then most recently seen (never seen last),
/// then by name. A computer not seen for `settingsMachineOlderAfter` goes to
/// `older`, folded under one line, unless `needsAttention` keeps it in view (a
/// connect running or failed). "By name" is what the row shows: the computer,
/// then the install line under it, so installs on one computer sit together.
func settingsMachineSections(
  _ machines: [SettingsMachine],
  now: Date = Date(),
  needsAttention: (SettingsMachine) -> Bool = { _ in false }
) -> (connected: [SettingsMachine], available: [SettingsMachine], older: [SettingsMachine]) {
  func byVisibleName(_ lhs: SettingsMachine, _ rhs: SettingsMachine) -> Bool {
    let titleOrder = lhs.title.localizedCaseInsensitiveCompare(rhs.title)
    if titleOrder != .orderedSame { return titleOrder == .orderedAscending }
    return (lhs.install ?? "").localizedCaseInsensitiveCompare(rhs.install ?? "") == .orderedAscending
  }
  let connected = machines.filter(\.isConnectedSet).sorted { lhs, rhs in
    if lhs.isPrimary != rhs.isPrimary { return lhs.isPrimary }
    return byVisibleName(lhs, rhs)
  }
  let notConnected = machines.filter { !$0.isConnectedSet }.sorted { lhs, rhs in
    if lhs.online != rhs.online { return lhs.online }
    let lhsSeen = lhs.lastSeenAt ?? .distantPast
    let rhsSeen = rhs.lastSeenAt ?? .distantPast
    if lhsSeen != rhsSeen { return lhsSeen > rhsSeen }
    return byVisibleName(lhs, rhs)
  }
  var available: [SettingsMachine] = []
  var older: [SettingsMachine] = []
  for machine in notConnected {
    let stale = !machine.online
      && !machine.isWaking
      && machine.updating == nil
      && (machine.lastSeenAt.map { now.timeIntervalSince($0) > settingsMachineOlderAfter } ?? false)
      && !needsAttention(machine)
    if stale { older.append(machine) } else { available.append(machine) }
  }
  return (connected, available, older)
}

// MARK: - Actions

/// A failed action on one machine: a few words for its row and status line,
/// and the full explanation for its page.
struct SettingsMachineError: Equatable {
  let summary: String
  let message: String

  static func connect(_ message: String) -> SettingsMachineError {
    SettingsMachineError(summary: "Couldn’t connect", message: message)
  }
}

struct SettingsMachineLimitPrompt: Identifiable {
  let target: SettingsMachine
  let candidates: [(key: String, name: String)]
  var id: String { target.id }
}

@MainActor
final class SettingsMachineController: ObservableObject {
  /// Rows with an action in flight. Per row: one machine connecting never
  /// locks the others.
  @Published var busyMachineIds: Set<String> = []
  /// Rows pairing next to the primary right now; each counts toward the limit.
  private var pairingAlongsideIds: Set<String> = []
  @Published var toast: ADEToastMessage?
  @Published var errors: [String: SettingsMachineError] = [:]
  @Published var limitPrompt: SettingsMachineLimitPrompt?
  @Published var renaming: AccountMachine?

  private weak var syncService: SyncService?
  private weak var fleet: MachineFleet?

  func bind(syncService: SyncService, fleet: MachineFleet) {
    self.syncService = syncService
    self.fleet = fleet
  }

  /// A machine that is live disproves its own failure; failures of other
  /// machines stay (see `settingsMachineRowErrorsRetiring`).
  func retireErrors(liveMachineIds: [String]) {
    var next = errors
    for id in liveMachineIds {
      next = settingsMachineRowErrorsRetiring(next, attachedEntryId: id)
    }
    if next != errors { errors = next }
  }

  /// Connected machines right now: the primary plus the fleet's live set.
  func liveCount(_ machines: [SettingsMachine]) -> Int {
    machines.filter(\.isLive).count
  }

  func connect(_ machine: SettingsMachine) {
    guard let syncService, let fleet, !busyMachineIds.contains(machine.id), !machine.isConnectedSet else { return }
    errors[machine.id] = nil
    // With no primary attached the machine becomes primary (see
    // `performConnect`), so it does not count against the limit.
    // A pairing still in flight takes a slot too: two pairings started back to
    // back must not both slip under the limit and silently push a machine out.
    if syncService.primaryIsAttached, fleet.isAtLiveLimit(pending: pairingAlongsideIds.count) {
      var candidates = fleet.connectedMachinesLeastRecentFirst.map { (key: $0.machineKey, name: $0.name) }
      if machine.machineKey != nil, let primary = syncService.focusedMachineKey {
        candidates.append((key: primary, name: syncService.focusedMachineDisplayName))
      }
      guard !candidates.isEmpty else {
        // Only pairings still in flight fill the limit: nothing to disconnect yet.
        errors[machine.id] = .connect("Wait for the machine that is pairing to finish, then connect this one.")
        return
      }
      limitPrompt = SettingsMachineLimitPrompt(target: machine, candidates: candidates)
      return
    }
    performConnect(machine)
  }

  /// The user picked `key` to disconnect so `target` fits under the limit.
  func resolveLimit(disconnecting key: String, then target: SettingsMachine) {
    guard let syncService, let fleet else { return }
    limitPrompt = nil
    if key == syncService.focusedMachineKey {
      // The new machine takes the primary's place; the old primary leaves the
      // connected set.
      guard let targetKey = target.machineKey else {
        performConnect(target)
        return
      }
      run(target, success: "\(target.name) connected") {
        fleet.markConnected(machineKey: targetKey)
        guard await syncService.switchFocus(toMachineKey: targetKey) else {
          fleet.stopKeepingLive(machineKey: targetKey)
          return false
        }
        fleet.stopKeepingLive(machineKey: key)
        return true
      }
      return
    }
    fleet.stopKeepingLive(machineKey: key)
    performConnect(target)
  }

  private func performConnect(_ machine: SettingsMachine) {
    guard let syncService, let fleet else { return }
    // An ADE Cloud computer may be asleep: Connect wakes it first and waits
    // while it starts (the row reads "Waking up"), paired or not.
    if let key = machine.machineKey ?? nonEmptyTrimmed(machine.account?.deviceId).map(HiddenMachineStore.fleetKey(deviceId:)),
       syncService.cloudMachineFleetKeys.contains(key) {
      if syncService.primaryIsAttached {
        run(machine, success: "\(machine.name) connected") {
          await syncService.wakeCloudComputer(fleetKey: key, reason: .userButton, timeout: .seconds(15))
        }
      } else {
        run(machine, success: "\(machine.name) connected") {
          await cloudNotePersonStart(fleetKey: key, sync: syncService)
          return await syncService.switchFocusKeepingPrevious(toMachineKey: key, wakeReason: .userButton)
        }
      }
      return
    }
    if let key = machine.machineKey {
      // No primary attached (none yet, or the user disconnected it): this
      // machine becomes primary instead of a fleet machine beside nothing.
      if !syncService.primaryIsAttached {
        run(machine, success: "\(machine.name) connected") {
          await syncService.switchFocus(toMachineKey: key)
        }
      } else {
        fleet.keepLive(machineKey: key)
        ADEHaptics.light()
      }
      return
    }
    // Never paired on this phone: pair through the account.
    guard let accountMachine = machine.account else { return }
    guard let authorization = AccountService.shared.currentPairingAuthorization else {
      errors[machine.id] = .connect("Your account session ended. Sign in again, then connect.")
      return
    }
    guard syncService.primaryIsAttached else {
      // No primary to keep: this machine becomes the primary.
      run(machine, success: "\(machine.name) connected") {
        await syncService.pairAccountMachineKeepingPrevious(accountMachine, authorization: authorization)
      }
      return
    }
    // A primary is up: pair next to it, like desktop. The primary's connection
    // is never touched, and the toast waits for the new machine's link.
    var live = false
    pairingAlongsideIds.insert(machine.id)
    run(machine, successToast: { live ? "\(machine.name) connected" : "\(machine.name) paired · connecting…" }) {
      let result = await syncService.pairAccountMachineAlongsidePrimary(accountMachine, authorization: authorization)
      // Paired (into the connected set) or failed: no longer pending either way,
      // so it is never counted twice while its link comes up.
      self.pairingAlongsideIds.remove(machine.id)
      switch result {
      case .failure(let failure):
        self.errors[machine.id] = .connect(failure.message)
        return false
      case .success(let key):
        live = await fleet.connect(machineKey: key, timeout: .seconds(15))
        return true
      }
    }
  }

  func disconnect(_ machine: SettingsMachine) {
    guard let syncService, let fleet, let key = machine.machineKey else { return }
    // A failed wake or connect belongs to the attempt the user just stopped.
    syncService.clearCloudWakeFailure(fleetKey: key)
    errors[machine.id] = nil
    switch machine.link {
    case .primary:
      // The most recently connected live machine becomes primary.
      if let next = fleet.connectedMachinesLeastRecentFirst.last(where: { $0.state == .live }) {
        run(machine, success: "\(machine.name) disconnected") {
          guard await syncService.switchFocus(toMachineKey: next.machineKey) else { return false }
          // The old primary is now a fleet machine: out of the connected set.
          fleet.stopKeepingLive(machineKey: key)
          return true
        }
      } else {
        syncService.disconnectForUserConnectionChange()
        ADEHaptics.light()
      }
    case .connected:
      fleet.stopKeepingLive(machineKey: key)
      ADEHaptics.light()
    case .available:
      break
    }
  }

  func retry(_ machine: SettingsMachine) {
    guard let syncService, let fleet else { return }
    errors[machine.id] = nil
    // An ADE Cloud computer that does not answer may be asleep: Retry wakes
    // it and waits while it starts (the row reads "Waking up").
    if let key = machine.machineKey, syncService.cloudMachineFleetKeys.contains(key) {
      syncService.clearCloudWakeFailure(fleetKey: key)
      run(machine, success: "\(machine.name) connected") {
        let ok: Bool
        if machine.isPrimary {
          if await syncService.wakeCloudComputer(fleetKey: key, reason: .userButton) { return true }
          // A wake that failed says why. A reconnect after it would only try
          // the old routes and replace that reason with a vaguer one.
          if syncService.cloudWakeFailure(fleetKey: key) == nil {
            await syncService.reconnectForUserConnectionChange()
          }
          ok = syncService.connectionState == .connected
        } else {
          ok = await syncService.wakeCloudComputer(fleetKey: key, reason: .userButton, timeout: .seconds(15))
        }
        if !ok, let failure = syncService.cloudWakeFailure(fleetKey: key) {
          self.errors[machine.id] = .connect(failure)
        }
        return ok
      }
      return
    }
    if machine.isPrimary {
      Task { await syncService.reconnectForUserConnectionChange() }
    } else if let key = machine.machineKey {
      fleet.retry(machineKey: key)
    }
  }

  /// "Unpair from this phone", for a paired machine with no account row:
  /// drops the pairing and hides the machine on this phone only. Account
  /// machines get the account-wide Forget instead (`forgetOnAccount`).
  func forget(_ machine: SettingsMachine) {
    guard let syncService else { return }
    syncService.forgetMachineOnThisPhone(
      machineKey: machine.machineKey,
      hiddenIdentity: machine.hiddenIdentity
    )
    toast = ADEToastMessage(text: "Unpaired \(machine.name) from this phone")
    ADEHaptics.light()
  }

  /// "Remove from account": the server signs that computer out of DAEX and
  /// takes it off every device's list; this phone drops its pairing too.
  func removeFromAccount(_ machine: SettingsMachine) {
    guard let accountMachine = machine.account else { return }
    run(machine, success: AccountMachineActionCopy.removedToast(machine.name)) {
      do {
        try await AccountService.shared.removeMachineFromAccount(accountMachine)
      } catch {
        ProductAnalytics.shared.captureMachineAction(.removedFromAccount, outcome: .failed)
        self.errors[machine.id] = SettingsMachineError(
          summary: "Couldn’t remove it from your account",
          message: error.localizedDescription
        )
        return false
      }
      ProductAnalytics.shared.captureMachineAction(.removedFromAccount, outcome: .completed)
      self.syncService?.forgetMachineOnThisPhone(
        machineKey: machine.machineKey,
        hiddenIdentity: machine.hiddenIdentity
      )
      return true
    }
  }

  /// "Sign out and wipe": the account server revokes it now; the computer
  /// wipes its DAEX data the next time it is online.
  func wipeFromAccount(_ machine: SettingsMachine) {
    guard let accountMachine = machine.account else { return }
    run(machine, success: "\(machine.name) signed out. It wipes when it is next online.") {
      do {
        // The account changed while it was sent: the wipe stands, but this
        // phone's state now belongs to another account.
        guard try await AccountService.shared.wipeMachineFromAccount(accountMachine) else { return true }
      } catch {
        self.errors[machine.id] = SettingsMachineError(
          summary: "Couldn’t sign it out",
          message: error.localizedDescription
        )
        return false
      }
      self.syncService?.forgetMachineOnThisPhone(
        machineKey: machine.machineKey,
        hiddenIdentity: machine.hiddenIdentity
      )
      return true
    }
  }

  /// "Forget": the machine leaves the machine list on every device and stays
  /// signed in. This phone drops its pairing without hiding it, so "Show
  /// again" brings it back here too.
  func forgetOnAccount(_ machine: SettingsMachine) {
    guard let accountMachine = machine.account else { return }
    run(machine, success: AccountMachineActionCopy.forgottenToast(machine.name)) {
      do {
        try await AccountService.shared.forgetMachineOnAccount(accountMachine)
      } catch {
        ProductAnalytics.shared.captureMachineAction(.forgotten, outcome: .failed)
        self.errors[machine.id] = SettingsMachineError(
          summary: "Couldn’t forget it",
          message: error.localizedDescription
        )
        return false
      }
      ProductAnalytics.shared.captureMachineAction(.forgotten, outcome: .completed)
      self.syncService?.forgetMachineOnThisPhone(
        machineKey: machine.machineKey,
        hiddenIdentity: machine.hiddenIdentity,
        hide: false
      )
      return true
    }
  }

  /// Forgotten machines with a "Show again" in flight.
  @Published var showingAgainKeys: Set<String> = []

  /// "Show again" for a forgotten machine: the account lists it once more.
  func showAgain(_ forgotten: AccountForgottenMachine) {
    guard !showingAgainKeys.contains(forgotten.machineKey) else { return }
    showingAgainKeys.insert(forgotten.machineKey)
    Task { @MainActor in
      defer { showingAgainKeys.remove(forgotten.machineKey) }
      do {
        try await AccountService.shared.showForgottenMachine(forgotten)
        ProductAnalytics.shared.captureMachineAction(.shownAgain, outcome: .completed)
        ADEHaptics.success()
        toast = ADEToastMessage(text: AccountMachineActionCopy.shownAgainToast(forgotten.name))
      } catch {
        ProductAnalytics.shared.captureMachineAction(.shownAgain, outcome: .failed)
        ADEHaptics.error()
        toast = ADEToastMessage(
          text: "Couldn’t show \(forgotten.displayName) again",
          kind: .failure,
          detail: error.localizedDescription
        )
      }
    }
  }

  private func run(_ machine: SettingsMachine, success: String, _ body: @escaping () async -> Bool) {
    run(machine, successToast: { success }, body)
  }

  /// `successToast` is read when the action finishes, so it can describe what
  /// actually happened (connected, or paired and still connecting).
  private func run(
    _ machine: SettingsMachine,
    successToast: @escaping () -> String,
    _ body: @escaping () async -> Bool
  ) {
    busyMachineIds.insert(machine.id)
    Task { @MainActor in
      let ok = await body()
      busyMachineIds.remove(machine.id)
      if ok {
        ADEHaptics.success()
        toast = ADEToastMessage(text: successToast())
      } else {
        ADEHaptics.error()
        if errors[machine.id] == nil, let syncService {
          errors[machine.id] = .connect(settingsMachineRowErrorMessage(
            attemptFailure: syncService.lastConnectAttemptFailure,
            lastError: syncService.lastError,
            fallback: "\(Brand.name) could not reach \(machine.name). Try again."
          ))
        }
      }
    }
  }
}

// MARK: - List

/// The "Older · N" fold under Available: computers not seen for a week,
/// folded as on desktop. The Settings list and its preview both use it.
struct SettingsMachineOlderGroup<Row: View>: View {
  let older: [SettingsMachine]
  @ViewBuilder let row: (SettingsMachine) -> Row

  var body: some View {
    DisclosureGroup {
      VStack(spacing: 0) {
        ForEach(older) { machine in
          ADESettingsHairline()
          row(machine)
        }
      }
    } label: {
      Text("Older · \(older.count)")
        .font(.subheadline)
        .foregroundStyle(ADEColor.textSecondary)
    }
    .tint(ADEColor.textMuted)
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 10)
  }
}

/// The machine dashboard: connected computers as cards, then those one tap
/// connects, then those asleep or offline. Settings > Machines and the Hub's
/// Machines sheet both show it.
struct SettingsMachineSections: View {
  let syncService: SyncService
  @ObservedObject var controller: SettingsMachineController
  /// Wiped and forgotten computers, and the way into DAEX Cloud. Off on the
  /// Hub's sheet, which is for what the person can use now.
  var showsManagement = true
  @State private var screensMachine: SettingsMachine?
  @State private var query = ""
  @ObservedObject private var account = AccountService.shared
  @ObservedObject private var hidden = HiddenMachineStore.shared
  @ObservedObject private var bots = BotsStore.shared
  @EnvironmentObject private var fleet: MachineFleet

  var body: some View {
    let machines = settingsMachines(syncService: syncService, account: account, fleet: fleet, hidden: hidden)
    let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
    let results = SettingsMachineSearch.matches(machines, term: term)
    let sections = settingsMachineSections(results) { !term.isEmpty || needsAttention($0) }
    let ready = sections.available.filter { opensNow($0) }
    let resting = sections.available.filter { !opensNow($0) }
    VStack(alignment: .leading, spacing: ADEKit.sectionGap) {
      if machines.count > 5 || !query.isEmpty {
        SettingsMachineSearch(query: $query)
      }
      if !term.isEmpty && results.isEmpty {
        ContentUnavailableView.search(text: term)
      }
      if term.isEmpty || !sections.connected.isEmpty {
        ADESettingsSection(
          "Connected",
          hint: !term.isEmpty || sections.connected.isEmpty ? nil : "\(controller.liveCount(machines)) of \(MachineFleet.liveMachineLimit) live",
          trailing: {
            SettingsMachineUpdateAllButton(machines: sections.connected, origin: Self.updateOrigin)
          }
        ) {
          if sections.connected.isEmpty {
            ADESettingsRows {
              ADESettingsRow("No computer connected", hint: machines.isEmpty ? "Add your first computer to work from this phone." : "Connect one below.")
            }
          } else {
            VStack(spacing: 10) {
              ForEach(sections.connected) { machine in
                card(machine, prominent: machine.id == sections.connected.first?.id)
              }
            }
          }
        }
      }
      if !ready.isEmpty {
        ADESettingsSection("Ready to connect") {
          ADESettingsRows {
            ForEach(ready) { machine in row(machine) }
          }
        }
      }
      if !resting.isEmpty || !sections.older.isEmpty {
        ADESettingsSection("Asleep or offline") {
          ADESettingsRows {
            ForEach(resting) { machine in row(machine) }
            if !sections.older.isEmpty {
              SettingsMachineOlderGroup(older: sections.older) { machine in row(machine) }
            }
          }
        }
      }
      if showsManagement && term.isEmpty {
        SettingsCloudMachineRow()
        if !account.machineWipes.isEmpty {
          // Signed-out computers are off the account; the server says how far each wipe got.
          ADESettingsSection("Signed out and wiped", symbol: "lock.slash", tint: .slate) {
            ADESettingsRows {
              ForEach(account.machineWipes) { wipe in
                ADESettingsRow(wipe.displayName, hint: wipe.statusLine, symbol: wipe.state == "wiped" ? "checkmark.shield" : "hourglass")
              }
            }
          }
        }
        if !account.forgottenMachines.isEmpty {
          SettingsForgottenMachinesSection(controller: controller, forgotten: account.forgottenMachines)
        }
      } else if term.isEmpty && account.isSignedIn {
        ADESettingsRows { SettingsCloudMachineRow(inSection: false) }
      }
    }
    .onAppear {
      controller.bind(syncService: syncService, fleet: fleet)
    }
    .task { await account.loadMachines() }
    .task {
      await MachineUpdateStore.shared.refreshLatestBuilds()
      if bots.bots.isEmpty {
        await bots.reload()
      }
    }
    .machineUpdateConfirmation(origin: Self.updateOrigin)
    .sheet(item: $screensMachine) { machine in
      SettingsMachineScreensSheet(machine: machine, syncService: syncService)
    }
    .onChange(of: machines.filter(\.isLive).map(\.id)) { _, liveIds in
      controller.retireErrors(liveMachineIds: liveIds)
    }
  }

  static let updateOrigin = "settings.machines"

  private func needsAttention(_ machine: SettingsMachine) -> Bool {
    controller.busyMachineIds.contains(machine.id) || controller.errors[machine.id] != nil
  }

  /// Online now, or already on its way: not one to list as asleep or offline.
  private func opensNow(_ machine: SettingsMachine) -> Bool {
    (machine.online && !machine.isAsleep) || machine.isWaking || machine.updating != nil || needsAttention(machine)
  }

  private func card(_ machine: SettingsMachine, prominent: Bool) -> some View {
    SettingsMachineCard(
      machine: machine,
      prominent: prominent,
      busy: controller.busyMachineIds.contains(machine.id),
      error: controller.errors[machine.id],
      updateOrigin: Self.updateOrigin,
      onOpenScreens: settingsMachineOffersScreens(machine, syncService: syncService) ? { screensMachine = machine } : nil,
      onDisconnect: { controller.disconnect(machine) },
      onRetry: { controller.retry(machine) }
    ) {
      SettingsMachinePage(syncService: syncService, controller: controller, machineId: machine.id)
    }
  }

  private func row(_ machine: SettingsMachine) -> some View {
    SettingsMachineListRow(
      machine: machine,
      busy: controller.busyMachineIds.contains(machine.id),
      error: controller.errors[machine.id],
      updateOrigin: Self.updateOrigin,
      onConnect: { controller.connect(machine) },
      onRetry: { controller.retry(machine) }
    ) {
      SettingsMachinePage(syncService: syncService, controller: controller, machineId: machine.id)
    }
  }
}

/// "Forgotten computers (n)": machines someone chose Forget for, on any
/// device. They are still signed in; "Show again" lists one once more.
/// Collapsed until opened, so the list leads with machines in use.
struct SettingsForgottenMachinesSection: View {
  @ObservedObject var controller: SettingsMachineController
  let forgotten: [AccountForgottenMachine]
  @State private var expanded = false

  var body: some View {
    ADESettingsSection(
      AccountMachineActionCopy.forgottenHeading(forgotten.count),
      hint: expanded ? "Still signed in. Hidden from your machine list on every device." : nil,
      symbol: "eye.slash",
      tint: .slate,
      trailing: {
        Button(expanded ? "Hide" : "Show") { expanded.toggle() }
          .buttonStyle(ADEKitButtonStyle())
          .accessibilityLabel(expanded ? "Hide forgotten computers" : "Show forgotten computers")
      }
    ) {
      if expanded {
        ADESettingsRows {
          ForEach(forgotten) { machine in
            ADESettingsRow(
              title: machine.displayName,
              hint: "Forgotten \(machine.forgottenDate.formatted(date: .abbreviated, time: .omitted))",
              symbol: "desktopcomputer"
            ) {
              if controller.showingAgainKeys.contains(machine.machineKey) {
                ProgressView().controlSize(.small)
              } else {
                Button(AccountMachineActionCopy.showAgainLabel) { controller.showAgain(machine) }
                  .buttonStyle(ADEKitButtonStyle())
              }
            }
          }
        }
      }
    }
  }
}

/// One machine row in the Settings list, with its own tap target for Connect,
/// Retry or Update.
///
/// SwiftUI gives a button nested in another button's label no taps of its own:
/// the outer one takes them. Inside one `NavigationLink` the row's Connect
/// needed a long press or a second tap, and VoiceOver read one control where
/// there were two. So the link covers the machine's name and state, and the
/// control stands beside it. A row whose control is only a status word
/// ("Live", "Offline") keeps the whole row as one tap target, since there is
/// nothing beside the link to press.
struct SettingsMachineListRow<Destination: View>: View {
  let machine: SettingsMachine
  var busy = false
  var error: SettingsMachineError?
  /// Where an Update on this row asks from; nil leaves Update off the row.
  var updateOrigin: String?
  var onConnect: () -> Void = {}
  var onRetry: () -> Void = {}
  @ViewBuilder let destination: () -> Destination
  @ObservedObject private var updates = MachineUpdateStore.shared

  var body: some View {
    let control = SettingsMachineRowControl(
      machine: machine,
      busy: busy,
      error: error,
      updateOrigin: updateOrigin,
      onConnect: onConnect,
      onRetry: onRetry
    )
    if control.isButton(updates: updates) {
      HStack(spacing: 10) {
        NavigationLink(destination: destination) {
          SettingsMachineRow(machine: machine, busy: busy, error: error, showsControl: false)
        }
        .buttonStyle(ADEKitRowButtonStyle())
        // Its own tap target, outside the link, so one tap connects.
        control
          .fixedSize()
        ADESettingsChevron()
          .padding(.trailing, ADEKit.inset)
      }
    } else {
      NavigationLink(destination: destination) {
        SettingsMachineRow(
          machine: machine,
          busy: busy,
          error: error,
          updateOrigin: updateOrigin,
          onConnect: onConnect,
          onRetry: onRetry
        )
      }
      .buttonStyle(ADEKitRowButtonStyle())
    }
  }
}

/// One machine row: icon, computer name, the install, a state
/// line, and one trailing control (live dot, Connect, Retry or a spinner).
struct SettingsMachineRow: View {
  static let iconSize: CGFloat = 36
  static let iconSpacing: CGFloat = 12

  let machine: SettingsMachine
  var busy = false
  var error: SettingsMachineError?
  /// Where an Update on this row asks from; nil leaves Update off the row.
  var updateOrigin: String?
  var onConnect: () -> Void = {}
  var onRetry: () -> Void = {}
  /// False draws the row without its trailing control and chevron, for
  /// `SettingsMachineListRow`, which puts the control beside the row's link.
  var showsControl = true
  @ObservedObject private var updates = MachineUpdateStore.shared

  var body: some View {
    HStack(spacing: Self.iconSpacing) {
      SettingsMachineScreen(symbol: machine.symbol, state: machine.screenState(busy: busy, failed: error != nil), size: Self.iconSize)
      VStack(alignment: .leading, spacing: 2) {
        HStack(spacing: 6) {
          Text(machine.title)
            .font(.system(size: 15, weight: .medium))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
          if machine.showsBetaTag {
            ADEKitTag(text: "Beta", tone: .warn)
          }
        }
        SettingsMachineInstallLabel(machine: machine)
        SettingsMachineStateLine(machine: machine, error: error)
      }
      .layoutPriority(1)
      Spacer(minLength: 8)
      if showsControl {
        // The control keeps its own width; the title truncates instead. Without
        // this a long title squeezed Connect into an empty pill and wrapped
        // "Offline" one letter per line.
        SettingsMachineRowControl(
          machine: machine,
          busy: busy,
          error: error,
          updateOrigin: updateOrigin,
          onConnect: onConnect,
          onRetry: onRetry
        )
        .fixedSize()
        ADESettingsChevron()
      }
    }
    .padding(.leading, ADEKit.inset)
    // Without the control the row ends at the inset the control stands in,
    // so `SettingsMachineListRow` leaves no double gap before it.
    .padding(.trailing, showsControl ? ADEKit.inset : 0)
    .padding(.vertical, 11)
    .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
    .opacity(machine.isConnectedSet || machine.online || machine.isPaired ? 1 : 0.62)
    .accessibilityElement(children: .combine)
  }
}

/// A machine row's one trailing control: the live dot, a status word, a
/// spinner, or the Connect / Retry / Update button.
struct SettingsMachineRowControl: View {
  let machine: SettingsMachine
  var busy = false
  var error: SettingsMachineError?
  var updateOrigin: String?
  var onConnect: () -> Void = {}
  var onRetry: () -> Void = {}

  /// Whether this control is a button, and so needs a tap target of its own
  /// rather than the row's link. Read before the body draws, with the update
  /// store the caller already observes.
  func isButton(updates: MachineUpdateStore) -> Bool {
    if busy { return false }
    if updateOrigin != nil, updates.isBusy(machine) { return false }
    if updateOrigin != nil, updates.target(for: machine) != nil { return true }
    switch machine.link {
    case .primary(let live, let connecting):
      return !live && !connecting
    case .connected(let state, let gaveUp):
      switch state {
      case .live, .connecting: return false
      case .offline: return gaveUp
      case .needsUpdate, .needsAttention: return true
      default: return false
      }
    case .available:
      return machine.canConnect
    }
  }

  @ObservedObject private var updates = MachineUpdateStore.shared

  var body: some View {
    if busy {
      ProgressView().controlSize(.small)
    } else if let updateOrigin, updates.isBusy(machine) || updates.target(for: machine) != nil {
      // A live machine that is behind offers its update where "Live" stood.
      SettingsMachineUpdateControl(machine: machine, origin: updateOrigin)
    } else {
      switch machine.link {
      case .primary(let live, let connecting):
        if live { ADESettingsStatus(text: "Live", tone: .ok) }
        else if connecting { ProgressView().controlSize(.small) }
        else { retryButton }
      case .connected(let state, let gaveUp):
        switch state {
        case .live: ADESettingsStatus(text: "Live", tone: .ok)
        case .connecting: ProgressView().controlSize(.small)
        case .offline where gaveUp: retryButton
        case .needsUpdate, .needsAttention: retryButton
        default: ADEKitDot(tone: .neutral, size: 7)
        }
      case .available:
        if machine.canConnect {
          // After a failed connect the same action reads as a retry.
          if error != nil {
            Button("Retry", action: onConnect)
              .buttonStyle(ADEKitButtonStyle(tone: .warn))
              .accessibilityLabel("Retry connecting to \(machine.title)")
          } else {
            Button("Connect", action: onConnect)
              .buttonStyle(ADEKitButtonStyle())
              .accessibilityLabel("Connect to \(machine.title)")
          }
        } else {
          Text("Offline")
            .font(.system(size: 12.5))
            .foregroundStyle(ADEColor.textMuted)
            .lineLimit(1)
        }
      }
    }
  }

  private var retryButton: some View {
    Button("Retry", action: onRetry)
      .buttonStyle(ADEKitButtonStyle(tone: machine.isAsleep ? .neutral : .warn))
      .accessibilityLabel(machine.retrySpokenLabel)
  }
}

/// The install line under a machine's title ("ADE Beta", or an ADE home like
/// `~/.ade-dev`). Nothing when the machine did not say which install it is.
struct SettingsMachineInstallLabel: View {
  let machine: SettingsMachine
  var size: CGFloat = 12.5

  var body: some View {
    if let install = machine.install {
      Text(install)
        .font(machine.installIsPath ? .adeMono(size - 1) : .system(size: size, weight: .medium))
        .foregroundStyle(ADEColor.textSecondary)
        .lineLimit(1)
        // A home path keeps both ends: "~/.ade-dev…first-run".
        .truncationMode(machine.installIsPath ? .middle : .tail)
        .accessibilityLabel("Install: \(install)")
    }
  }
}

/// The one-line state under a machine's title. A failed action replaces the
/// state with a short failure so the row never reads "Online" next to an
/// error; the page carries the full explanation.
struct SettingsMachineStateLine: View {
  let machine: SettingsMachine
  var error: SettingsMachineError?
  var text: String? = nil
  var size: CGFloat = 12.5
  var showsDot = false

  var body: some View {
    HStack(spacing: 6) {
      if let error {
        Image(systemName: "exclamationmark.circle.fill")
          .font(.system(size: size - 1.5, weight: .semibold))
          .foregroundStyle(ADEColor.danger)
          .accessibilityHidden(true)
        Text(error.summary)
          .font(.system(size: size, weight: .medium))
          .foregroundStyle(ADEColor.danger)
          .lineLimit(2)
          .fixedSize(horizontal: false, vertical: true)
      } else {
        if showsDot {
          ADEKitDot(tone: machine.isLive ? .ok : (machine.subtitleIsProblem ? .warn : .neutral))
        }
        Text(text ?? machine.subtitle)
          .font(.system(size: size))
          .foregroundStyle(machine.subtitleIsProblem ? ADEColor.warning : ADEColor.textSecondary)
          .lineLimit(2)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
  }
}

// MARK: - Machine page

struct SettingsMachinePage: View {
  let syncService: SyncService
  @ObservedObject var controller: SettingsMachineController
  let machineId: String
  @ObservedObject private var account = AccountService.shared
  @ObservedObject private var hidden = HiddenMachineStore.shared
  @ObservedObject private var bots = BotsStore.shared
  @EnvironmentObject private var fleet: MachineFleet
  @Environment(\.dismiss) private var dismiss
  @State private var confirmForget = false
  @State private var confirmRemove = false
  @State private var confirmWipe = false
  @State private var confirmForgetOnAccount = false
  @State private var screensMachine: SettingsMachine?
  @State private var query = ""

  private var updateOrigin: String { "settings.machine:\(machineId)" }

  var body: some View {
    let machine = settingsMachines(syncService: syncService, account: account, fleet: fleet, hidden: hidden)
      .first { $0.id == machineId }
    Group {
      if let machine {
        SettingsMachinePageContent(
          machine: machine,
          busy: controller.busyMachineIds.contains(machine.id),
          error: controller.errors[machine.id],
          updateOrigin: updateOrigin,
          actions: SettingsMachinePageActions(
            connect: { controller.connect(machine) },
            disconnect: { controller.disconnect(machine) },
            retry: { controller.retry(machine) },
            openScreens: settingsMachineOffersScreens(machine, syncService: syncService) ? { screensMachine = machine } : nil,
            rename: machine.account.map { accountMachine in { controller.renaming = accountMachine } },
            forget: { confirmForget = true },
            removeFromAccount: machine.account.map { settingsMachineIsCloud($0, syncService: syncService) } != false
              ? nil
              : { confirmRemove = true },
            // Not for a DAEX Cloud computer: its Delete erases the whole disk.
            wipeFromAccount: machine.account.map { settingsMachineIsCloud($0, syncService: syncService) } != false
              ? nil
              : { confirmWipe = true },
            forgetOnAccount: machine.account.map { settingsMachineIsCloud($0, syncService: syncService) } != false
              ? nil
              : { confirmForgetOnAccount = true },
            accountsPage: settingsMachineCanManageAccounts(machine, fleet: fleet)
              ? { provider in
                SettingsProviderAccountsPage(
                  syncService: syncService,
                  provider: provider,
                  machineKey: machine.isPrimary ? nil : machine.machineKey,
                  // This page already stands on one machine: no second picker.
                  showsMachinePicker: false
                )
              }
              : nil
          ),
          memoryFleetKey: machine.isPrimary ? (syncService.focusedMachineKey ?? machine.machineKey) : machine.machineKey,
          loadStats: { [syncService] in
            // The primary rides the main connection; any other its own.
            let fleetKey = machine.isPrimary ? nil : machine.machineKey
            if !machine.isPrimary, fleetKey == nil { return nil }
            return try? await syncService.fetchMachineStats(fleetKey: fleetKey)
          }
        )
        .confirmationDialog(AccountMachineActionCopy.localRemoveConfirmTitle(machine.name), isPresented: $confirmForget, titleVisibility: .visible) {
          Button("Remove", role: .destructive) {
            controller.forget(machine)
            dismiss()
          }
          Button("Cancel", role: .cancel) {}
        } message: {
          Text(AccountMachineActionCopy.localRemoveConfirmBody(machine.name))
        }
        .confirmationDialog(AccountMachineActionCopy.removeConfirmTitle(machine.name), isPresented: $confirmRemove, titleVisibility: .visible) {
          Button(AccountMachineActionCopy.removeConfirmLabel, role: .destructive) {
            controller.removeFromAccount(machine)
            dismiss()
          }
          Button("Cancel", role: .cancel) {}
        } message: {
          let base = AccountMachineActionCopy.removeConfirmBody(machine.name, online: machine.online)
          if let scoutWarning = bots.scoutsLivingOnDeviceWarning(machine.account?.deviceId) {
            Text("\(base) \(scoutWarning)")
          } else {
            Text(base)
          }
        }
        .confirmationDialog(AccountMachineActionCopy.forgetConfirmTitle(machine.name), isPresented: $confirmForgetOnAccount, titleVisibility: .visible) {
          // Not destructive red: Forget hides the machine, it signs nothing out.
          Button(AccountMachineActionCopy.forgetConfirmLabel) {
            controller.forgetOnAccount(machine)
            dismiss()
          }
          Button("Cancel", role: .cancel) {}
        } message: {
          Text(AccountMachineActionCopy.forgetConfirmBody(machine.name))
        }
        .confirmationDialog("Sign out and wipe \(machine.name)?", isPresented: $confirmWipe, titleVisibility: .visible) {
          Button("Sign out and wipe", role: .destructive) {
            controller.wipeFromAccount(machine)
            dismiss()
          }
          Button("Cancel", role: .cancel) {}
        } message: {
          Text(settingsMachineWipeMessage(machine.name))
        }
      } else {
        ADEEmptyStateView(symbol: "desktopcomputer", title: "Machine gone", message: "This machine is no longer on your list.")
      }
    }
    .onAppear {
      controller.bind(syncService: syncService, fleet: fleet)
    }
    // The computer's own name, so scrolling past the header still says which
    // one this page is about. Inline, because the page's own header is the
    // large title; an empty string left the bar blank on the way down.
    .navigationTitle(machine?.title ?? "")
    .navigationBarTitleDisplayMode(.inline)
    .settingsPageClose()
    .adeToast($controller.toast)
    .task {
      await MachineUpdateStore.shared.refreshLatestBuilds()
      if bots.bots.isEmpty {
        await bots.reload()
      }
    }
    .machineUpdateConfirmation(origin: updateOrigin)
    .sheet(item: $screensMachine) { machine in
      SettingsMachineScreensSheet(machine: machine, syncService: syncService)
    }
    .sheet(item: $controller.renaming) { machine in
      SettingsMachineRenameSheet(machine: machine)
        .presentationDetents([.medium, .large])
    }
  }
}

/// What "Sign out and wipe" erases and keeps. The same lists as the desktop's
/// `MACHINE_WIPE_REMOVES` / `MACHINE_WIPE_KEEPS` (`apps/desktop/src/shared/machineWipe.ts`).
func settingsMachineWipeMessage(_ name: String) -> String {
  """
  \(name) is taken off your account now: it can no longer rejoin, reach your other computers or publish Activity, even if it never comes back online. The next time it is online, \(Brand.name) signs it out and erases the API keys it saved, provider sign-ins it copied in from your account, pairing secrets and \(Brand.name)'s keychain items (those another \(Brand.name) install on it shares stay), \(Brand.name) chats, sessions, CTO memory, logs and caches in each project's \(Brand.name) folder, personal chats including their workspace folders, and the in-app browser's sign-ins.

  Left in place: your repositories, source files, git history, lane worktrees and remote work copies (they can hold unpushed commits), anything your projects commit, a project's \(Brand.name) folder kept elsewhere through a link (not followed; reported), and provider sign-ins made on that computer outside \(Brand.name) (~/.claude, ~/.codex and the like).

  Anything it cannot remove is listed here afterwards.
  """
}

struct SettingsMachinePageActions {
  var connect: () -> Void = {}
  var disconnect: () -> Void = {}
  var retry: () -> Void = {}
  /// Opens the lane screens; set only where this phone may watch one.
  var openScreens: (() -> Void)?
  var rename: (() -> Void)?
  /// "Unpair from this phone": only for a paired machine with no account row.
  var forget: () -> Void = {}
  /// "Remove from account…": signs the computer out of DAEX.
  var removeFromAccount: (() -> Void)?
  var wipeFromAccount: (() -> Void)?
  /// "Forget…": hides it from the machine list on every device; it stays signed in.
  var forgetOnAccount: (() -> Void)?
  /// The machine's AI accounts page; set only for a live machine that can
  /// answer account commands (see `settingsMachineCanManageAccounts`).
  var accountsPage: ((ProviderAccountProvider) -> SettingsProviderAccountsPage)?
}

/// A live machine whose accounts the phone can manage: the primary over its
/// main connection, any other over its roster connection.
@MainActor
func settingsMachineCanManageAccounts(_ machine: SettingsMachine, fleet: MachineFleet) -> Bool {
  switch machine.link {
  case .primary(let live, _):
    return live
  case .connected(.live, _):
    guard let key = machine.machineKey else { return false }
    return fleet.connection(for: key)?.supportsProviderAccounts == true
  default:
    return false
  }
}

/// The machine page body, as a pure view of one `SettingsMachine`.
struct SettingsMachinePageContent: View {
  let machine: SettingsMachine
  var busy = false
  var error: SettingsMachineError?
  /// Where "Update & restart" asks from; nil leaves the ADE card off.
  var updateOrigin: String?
  var actions = SettingsMachinePageActions()
  /// The fleet key the Memory section reads; nil leaves it off.
  var memoryFleetKey: String?
  /// Reads the machine's system stats (`machine_stats.get`) while it is live.
  /// Nil, or a read that fails, leaves the System section off.
  var loadStats: (() async -> SettingsMachineStats?)?
  @State private var showsAllProjects = false
  @State private var stats: SettingsMachineStats? = nil

  /// Long project lists collapse to the first few and one "Show all" row.
  private static let collapsedProjectCount = 6

  var body: some View {
    let projects = showsAllProjects ? machine.projects : Array(machine.projects.prefix(Self.collapsedProjectCount))
    ScrollView {
      VStack(alignment: .leading, spacing: ADEKit.sectionGap) {
        VStack(alignment: .leading, spacing: 14) {
          header
          SettingsMachineActivityLine(machine: machine)
          actionBar
          // The explanation only: the action bar above holds the one way to
          // try again, so the card never offers two. A line of this card, not
          // a notice card inside it: the card already pads its contents.
          if let error {
            SettingsInlineNotice(message: error.message, tone: .crit, inset: false)
          }
        }
        .adeKitCard()

        ADESettingsSection("Status", symbol: "waveform.path.ecg", tint: .green) {
          ADESettingsRows {
            ForEach(statusFacts, id: \.label) { fact in
              ADESettingsValueRow(title: fact.label, value: fact.value)
            }
          }
        }

        if machine.isLive, let stats, !systemFacts(stats).isEmpty {
          ADESettingsSection("System", symbol: "cpu", tint: .slate) {
            ADESettingsRows {
              ForEach(systemFacts(stats), id: \.label) { fact in
                ADESettingsValueRow(title: fact.label, value: fact.value, hint: fact.hint, tone: fact.tone)
              }
            }
          }
        }

        if let updateOrigin, machine.isPaired {
          SettingsMachineUpdateSection(machine: machine, origin: updateOrigin)
        }

        if let memoryFleetKey, machine.isLive {
          SettingsMachineMemorySection(fleetKey: memoryFleetKey, machineName: machine.title)
        }

        ADESettingsSection("Projects", hint: machine.projects.isEmpty ? nil : "\(machine.projects.count) open", symbol: "folder", tint: .blue) {
          ADESettingsRows {
            if machine.projects.isEmpty {
              ADESettingsRow(machine.isLive ? "No projects open on this machine." : "Projects show once the machine is connected.")
            }
            ForEach(projects) { project in
              ADESettingsRow(title: project.displayName, symbol: "folder") {
                Text(projectSummary(project))
                  .font(.adeMono(11))
                  .foregroundStyle(ADEColor.textMuted)
              }
            }
            if machine.projects.count > Self.collapsedProjectCount {
              ADESettingsActionRow(title: showsAllProjects ? "Show fewer" : "Show all \(machine.projects.count)") {
                showsAllProjects.toggle()
              }
            }
          }
        }

        if let inventory = machine.account?.inventory {
          ADESettingsSection("AI accounts", symbol: "person.2", tint: .violet) {
            ADESettingsRows {
              ForEach(inventory.providers, id: \.provider) { provider in
                if let page = actions.accountsPage, let kind = ProviderAccountProvider(rawValue: provider.provider) {
                  NavigationLink { page(kind) } label: { accountCountRow(provider, link: true) }
                    .buttonStyle(ADEKitRowButtonStyle())
                } else {
                  accountCountRow(provider, link: false)
                }
              }
              ADESettingsValueRow(title: "Presets", value: inventory.presets == 0 ? "Nothing custom" : "\(inventory.presets)")
            }
          }
        }

        ADESettingsSection("Connection", hint: offlineHelp, symbol: "network", tint: .teal) {
          ADESettingsRows {
            ForEach(connectionFacts, id: \.label) { fact in
              ADESettingsValueRow(title: fact.label, value: fact.value)
            }
          }
        }

        // An account machine gets the two account actions; a pairing with no
        // account row (the phone's own list is its only list) gets Unpair.
        let unpairsLocally = machine.isPaired && machine.account == nil
        if unpairsLocally || actions.removeFromAccount != nil || actions.forgetOnAccount != nil {
          ADESettingsRows {
            if let forgetOnAccount = actions.forgetOnAccount {
              ADESettingsActionRow(title: AccountMachineActionCopy.forgetMenuLabel, action: forgetOnAccount)
            }
            if let removeFromAccount = actions.removeFromAccount {
              ADESettingsActionRow(title: AccountMachineActionCopy.removeMenuLabel, destructive: true, action: removeFromAccount)
            }
            if unpairsLocally {
              ADESettingsActionRow(title: "Unpair from this phone…", destructive: true, action: actions.forget)
            }
            if let wipeFromAccount = actions.wipeFromAccount {
              ADESettingsActionRow(title: "Sign out and wipe…", destructive: true, action: wipeFromAccount)
            }
          }
        }
      }
      // The same centred reading column as every `ADESettingsPage`.
      .frame(maxWidth: ADESettingsPageLayout.readingWidth, alignment: .leading)
      .frame(maxWidth: .infinity)
      .padding(.horizontal, 16)
      .padding(.top, 8)
      .padding(.bottom, 36)
    }
    .background(ADEColor.pageBackground.ignoresSafeArea())
    // One read per machine while it is live: best effort, and silent when the
    // machine predates `machine_stats.get` or does not answer.
    .task(id: "\(machine.id):\(machine.isLive)") {
      guard machine.isLive, let loadStats else {
        stats = nil
        return
      }
      let read = await loadStats()
      guard !Task.isCancelled else { return }
      stats = read
    }
  }

  private var header: some View {
    HStack(alignment: .center, spacing: 14) {
      SettingsMachineScreen(symbol: machine.symbol, state: machine.screenState(busy: busy, failed: error != nil), size: 56)
      VStack(alignment: .leading, spacing: 4) {
        HStack(spacing: 8) {
          Text(machine.title)
            .font(.system(size: 18, weight: .semibold))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(2)
          if machine.showsBetaTag {
            ADEKitTag(text: "Beta", tone: .warn)
          }
          if let rename = actions.rename {
            Button(action: rename) {
              Image(systemName: "pencil")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(ADEColor.textMuted)
                .adeTapTarget(visual: 20)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Rename")
          }
        }
        SettingsMachineInstallLabel(machine: machine, size: 13.5)
        SettingsMachineStateLine(machine: machine, error: error, text: stateLine, showsDot: true)
      }
      Spacer(minLength: 0)
    }
  }

  private var stateLine: String {
    let state: String
    switch machine.link {
    case .primary(let live, _): state = live ? "Connected" : machine.subtitle
    case .connected(let fleetState, _): state = fleetState == .live ? "Connected" : machine.subtitle
    case .available: return machine.subtitle
    }
    guard machine.isLive, let detail = machine.detail else { return state }
    return "\(state) · \(detail)"
  }

  /// The page's one or two actions, side by side and the same size, each a
  /// full 46pt target: on a phone a 30pt capsule hugging its own word was
  /// both hard to hit and hard to read as the page's action.
  @ViewBuilder
  private var actionBar: some View {
    HStack(spacing: 10) {
      if busy {
        ProgressView().controlSize(.small)
          .frame(maxWidth: .infinity, minHeight: 46)
      } else if machine.isConnectedSet {
        if machine.offersRetry || (!machine.isLive && error != nil) {
          Button("Retry", action: actions.retry)
            .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true))
        } else if let openScreens = actions.openScreens {
          Button(action: openScreens) { Label("Open a screen", systemImage: "display") }
            .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true))
            .accessibilityHint("Shows the lane screens on \(machine.title).")
        }
        Button("Disconnect", action: actions.disconnect)
          .buttonStyle(ADEKitButtonStyle(wide: true))
      } else {
        // Connecting again is the retry for a machine outside the connected set.
        Button(error == nil ? "Connect" : "Try again", action: actions.connect)
          .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true))
      }
    }
  }

  private struct Fact { let label: String; let value: String }

  private struct SystemFact {
    let label: String
    let value: String
    var hint: String?
    var tone: ADEKitTone?
  }

  /// The desktop machine page's load rows (`machineSeams.tsx`), from one
  /// `machine_stats.get` read. A reading the machine has not taken yet is left
  /// out, never shown as zero.
  private func systemFacts(_ stats: SettingsMachineStats) -> [SystemFact] {
    var facts: [SystemFact] = []
    if let os = nonEmptyTrimmed(stats.osName) {
      let arch = nonEmptyTrimmed(stats.arch)
      facts.append(SystemFact(label: "OS", value: arch.map { "\(os) · \($0)" } ?? os))
    }
    if let cpu = stats.cpu {
      var parts: [String] = []
      if let busy = cpu.busyPercent { parts.append("\(Int(busy.rounded()))%") }
      if let cores = cpu.cores, cores > 0 { parts.append("\(cores) cores") }
      if !parts.isEmpty {
        facts.append(SystemFact(label: "CPU", value: parts.joined(separator: " · "), hint: nonEmptyTrimmed(cpu.model)))
      }
    }
    if let memory = stats.memory, let total = memory.totalBytes, total > 0 {
      let value = memory.availableBytes.map {
        "\(Self.bytes($0, style: .memory)) free of \(Self.bytes(total, style: .memory))"
      } ?? Self.bytes(total, style: .memory)
      facts.append(SystemFact(label: "Memory", value: value))
    }
    if let disk = stats.disk, let total = disk.totalBytes, total > 0, let free = disk.freeBytes {
      facts.append(SystemFact(
        label: "Disk",
        value: "\(Self.bytes(free, style: .file)) free of \(Self.bytes(total, style: .file))",
        tone: free / total < 0.15 ? .warn : nil
      ))
    }
    if let xcode = stats.xcode, let version = nonEmptyTrimmed(xcode.version) {
      var value = "Xcode \(version)"
      if let simulators = xcode.simulators {
        value += " · \(simulators) simulator\(simulators == 1 ? "" : "s")"
      }
      facts.append(SystemFact(
        label: "Xcode",
        value: value,
        hint: (xcode.bootedSimulators ?? 0) > 0 ? "\(xcode.bootedSimulators ?? 0) running" : nil
      ))
    }
    return facts
  }

  private static func bytes(_ count: Double, style: ByteCountFormatter.CountStyle) -> String {
    ByteCountFormatter.string(fromByteCount: Int64(max(count, 0)), countStyle: style)
  }

  private var statusFacts: [Fact] {
    var facts: [Fact] = []
    if let account = machine.account {
      if let platform = nonEmptyTrimmed(account.platform) {
        facts.append(Fact(label: "Platform", value: settingsPlatformName(platform)))
      }
      if let install = account.installLabel {
        facts.append(Fact(label: "Install", value: install))
      }
      if let power = accountMachinePowerClause(account.power) {
        facts.append(Fact(label: "Power", value: power.prefix(1).uppercased() + power.dropFirst()))
      }
    }
    facts.append(Fact(
      label: "Last seen",
      value: machine.isLive
        ? "Now"
        : machineReachabilityText(isConnected: false, directoryOnline: false, lastSeenAt: machine.lastSeenAt)
          .replacingOccurrences(of: "Last seen ", with: "")
    ))
    return facts
  }

  private var connectionFacts: [Fact] {
    var facts: [Fact] = []
    if let endpoints = machine.account?.reachableEndpoints, !endpoints.isEmpty {
      let kinds = endpoints.map(\.kind.label)
      var seen = Set<String>()
      facts.append(Fact(label: "Routes", value: kinds.filter { seen.insert($0).inserted }.joined(separator: " · ")))
    }
    facts.append(Fact(label: "Paired on this phone", value: machine.isPaired ? "Yes" : "No"))
    return facts
  }

  private var offlineHelp: String? {
    guard !machine.isLive else { return nil }
    if case .connected(.needsUpdate, _) = machine.link {
      return "This computer runs an older \(Brand.name). Update \(Brand.name) there, then tap Retry."
    }
    if machine.gaveUp {
      return "The phone stopped trying after several attempts. It tries again when you open the app, when the network changes, or when the machine comes online. Make sure \(Brand.name) is open on that computer."
    }
    if !machine.online, machine.account != nil {
      return "Open \(Brand.name) on that computer. Away from its network, connect both devices through Tailscale or the \(Brand.name) relay."
    }
    return nil
  }

  private func accountCountRow(_ provider: AccountMachineInventoryProvider, link: Bool) -> some View {
    HStack(spacing: 12) {
      ADEBrandTile(brand: .provider(provider.provider), size: 30)
      Text(ADESharedTheme.providerDisplayName(for: provider.provider) ?? provider.provider.capitalized)
        .font(.system(size: 15))
        .foregroundStyle(ADEColor.textPrimary)
      Spacer(minLength: 8)
      Text(provider.accounts == 1 ? "1 account" : "\(provider.accounts) accounts")
        .font(.system(size: 14))
        .foregroundStyle(ADEColor.textSecondary)
      if link { ADESettingsChevron() }
    }
    .padding(.horizontal, ADEKit.inset)
    .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
  }

  private func projectSummary(_ project: RemoteRosterProject) -> String {
    let lanes = project.lanes.count == 1 ? "1 lane" : "\(project.lanes.count) lanes"
    guard project.runningCount > 0 else { return lanes }
    return "\(lanes) · \(project.runningCount) running"
  }
}

func settingsPlatformName(_ raw: String) -> String {
  switch raw.lowercased() {
  case "darwin", "macos", "mac": return "macOS"
  case "win32", "windows": return "Windows"
  case "linux": return "Linux"
  default: return raw.capitalized
  }
}

extension ADESettingsRow {
  /// Keep the row's own text inset and reserve the same icon column as a computer.
  func machineIcon(_ symbol: String, tint: ADESettingsTint = .slate) -> some View {
    padding(.leading, SettingsMachineRow.iconSize + SettingsMachineRow.iconSpacing)
      .overlay(alignment: .leading) {
        ADESettingsIconTile(symbol: symbol, tint: tint, size: SettingsMachineRow.iconSize)
          .padding(.leading, ADEKit.inset)
      }
  }
}

/// ADE Cloud as one machine in Settings › Machines: how many lane computers
/// it has and how many are awake. Each lane's computer wakes when work is
/// sent to it, so the row has no Connect.
struct SettingsCloudMachineRow: View {
  /// False: the row alone, inside another section's rows (Account's "Your computers").
  var inSection = true
  @ObservedObject private var account = AccountService.shared
  /// The sync service's changes (the computer list) redraw the row.
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }

  var body: some View {
    let computers = syncService.cloudServerInstances
    let lanes = account.machines.filter { settingsMachineIsCloud($0, syncService: syncService) }.count
    let count = max(computers.count, lanes)
    // Every account has ADE Cloud, also before its first lane.
    if account.isSignedIn {
      let rowHint = hint(count: count, awake: computers.filter(\.isAwake).count)
      if inSection {
        ADESettingsSection(ADECloudMachine.name, symbol: ADECloudMachine.symbol, tint: .slate) {
          ADESettingsRows {
            // The desktop's row opens the DAEX Cloud page (its computers by
            // lane), account-wide: no project or computer of one's own needed.
            if syncService.cloudSettingsOffered {
              ADESettingsLink(title: ADECloudMachine.name, hint: rowHint, symbol: ADECloudMachine.symbol) {
                CloudSettingsPage(syncService: syncService)
              }
            } else {
              ADESettingsRow(ADECloudMachine.name, hint: rowHint, symbol: ADECloudMachine.symbol)
            }
          }
        }
        .adeInspectable("Settings.Machines.ADECloud")
      } else {
        ADESettingsRow(ADECloudMachine.name, hint: rowHint)
          .machineIcon(ADECloudMachine.symbol)
          .adeInspectable("Settings.Account.ADECloud")
      }
    }
  }

  private func hint(count: Int, awake: Int) -> String {
    guard count > 0 else { return "No cloud lanes yet" }
    let lanes = count == 1 ? "1 lane computer" : "\(count) lane computers"
    return "\(lanes), \(awake) awake. A computer wakes when you send it work."
  }
}
