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
  /// What it runs ("darwin", "win32"), where nothing on the account says;
  /// the account's own platform wins (`platform`).
  var platformHint: String? = nil

  /// An ADE Cloud computer the phone is waking for this row.
  var isWaking = false
  /// Not reachable because it is installing an update
  /// (`syncMachineUpdatingVerdict`); nil for any other reason or any doubt.
  var updating: SyncMachineUpdatingVerdict? = nil

  /// The row and page title: the computer, with the install shown apart.
  var title: String { computerName ?? name }

  /// The name a question or a toast says: the computer alone for the plain
  /// install, "MacBook Pro · DAEX Beta" for any other, so two installs on one
  /// computer stay apart.
  var spokenName: String {
    install == AccountMachineInstallChannel.stable.displayName ? title : name
  }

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
  if machine.cloud != nil { return true }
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
  // As the screens show the link: dialing again on a return to the app is not
  // "Connecting…".
  let primaryLive = syncService.presentedConnectionState == .connected
  let primaryConnecting = syncService.presentedConnectionState == .connecting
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

/// Connections first (live first, primary first within a state), then available the way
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
    if lhs.isLive != rhs.isLive { return lhs.isLive }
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
        run(machine, success: "\(machine.spokenName) connected") {
          await syncService.wakeCloudComputer(fleetKey: key, reason: .userButton, timeout: .seconds(15))
        }
      } else {
        run(machine, success: "\(machine.spokenName) connected") {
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
        run(machine, success: "\(machine.spokenName) connected") {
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
      run(machine, success: "\(machine.spokenName) connected") {
        await syncService.pairAccountMachineKeepingPrevious(accountMachine, authorization: authorization)
      }
      return
    }
    // A primary is up: pair next to it, like desktop. The primary's connection
    // is never touched, and the toast waits for the new machine's link.
    var live = false
    pairingAlongsideIds.insert(machine.id)
    run(machine, successToast: { live ? "\(machine.spokenName) connected" : "\(machine.spokenName) paired · connecting…" }) {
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
        run(machine, success: "\(machine.spokenName) disconnected") {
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
      run(machine, success: "\(machine.spokenName) connected") {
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
    Task {
      await syncService.forgetMachineOnThisPhone(
        machineKey: machine.machineKey,
        hiddenIdentity: machine.hiddenIdentity
      )
      toast = ADEToastMessage(text: "Unpaired \(machine.spokenName) from this phone")
      ADEHaptics.light()
    }
  }

  /// "Remove from account": the server signs that computer out of DAEX and
  /// takes it off every device's list; this phone drops its pairing too.
  func removeFromAccount(_ machine: SettingsMachine, onSuccess: (@MainActor () -> Void)? = nil) {
    guard let accountMachine = machine.account else { return }
    errors[machine.id] = nil
    run(machine, success: AccountMachineActionCopy.removedToast(machine.spokenName), onSuccess: onSuccess) {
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
      await self.syncService?.forgetMachineOnThisPhone(
        machineKey: machine.machineKey,
        hiddenIdentity: machine.hiddenIdentity
      )
      return true
    }
  }

  /// "Sign out and wipe": the account server revokes it now; the computer
  /// wipes its DAEX data the next time it is online.
  func wipeFromAccount(_ machine: SettingsMachine, onSuccess: (@MainActor () -> Void)? = nil) {
    guard let accountMachine = machine.account else { return }
    errors[machine.id] = nil
    let wipesWhen = machine.isLive || (machine.online && !machine.isAsleep) ? "It wipes itself shortly." : "It wipes when it’s next online."
    run(machine, success: "\(machine.spokenName) signed out. \(wipesWhen)", onSuccess: onSuccess) {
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
      await self.syncService?.forgetMachineOnThisPhone(
        machineKey: machine.machineKey,
        hiddenIdentity: machine.hiddenIdentity
      )
      return true
    }
  }

  /// "Forget": the machine leaves the machine list on every device and stays
  /// signed in. This phone drops its pairing without hiding it, so "Show
  /// again" brings it back here too.
  func forgetOnAccount(_ machine: SettingsMachine, onSuccess: (@MainActor () -> Void)? = nil) {
    guard let accountMachine = machine.account else { return }
    errors[machine.id] = nil
    run(machine, success: AccountMachineActionCopy.forgottenToast(machine.spokenName), onSuccess: onSuccess) {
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
      await self.syncService?.forgetMachineOnThisPhone(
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

  private func run(
    _ machine: SettingsMachine,
    success: String,
    onSuccess: (@MainActor () -> Void)? = nil,
    _ body: @escaping () async -> Bool
  ) {
    run(machine, successToast: { success }, onSuccess: onSuccess, body)
  }

  /// `successToast` is read when the action finishes, so it can describe what
  /// actually happened (connected, or paired and still connecting).
  private func run(
    _ machine: SettingsMachine,
    successToast: @escaping () -> String,
    onSuccess: (@MainActor () -> Void)? = nil,
    _ body: @escaping () async -> Bool
  ) {
    busyMachineIds.insert(machine.id)
    Task { @MainActor in
      let ok = await body()
      busyMachineIds.remove(machine.id)
      if ok {
        ADEHaptics.success()
        toast = ADEToastMessage(text: successToast())
        onSuccess?()
      } else {
        ADEHaptics.error()
        if errors[machine.id] == nil, let syncService {
          errors[machine.id] = .connect(settingsMachineRowErrorMessage(
            attemptFailure: syncService.lastConnectAttemptFailure,
            lastError: syncService.lastError,
            fallback: "\(Brand.name) could not reach \(machine.spokenName). Try again."
          ))
        }
      }
    }
  }
}
