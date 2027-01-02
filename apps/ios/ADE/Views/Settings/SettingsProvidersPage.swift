import SwiftUI

/// One provider list across project, account-only and offline connections.
/// The Cloud catalog and live computer reads contribute to the same rows.
struct SettingsProvidersPage: View {
  let syncService: SyncService
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var account = AccountService.shared
  @EnvironmentObject private var fleet: MachineFleet
  @StateObject private var logins: ProviderLoginsModel
  @StateObject private var model: SettingsEverywhereProvidersModel
  @ObservedObject private var launches = AccountCloudLaunchStore.shared
  @State private var toast: ADEToastMessage?

  /// The id the cloud place carries: the reserved id every ADE picker uses for
  /// it, so it can never collide with a machine key.
  static let cloudScopeId = ADECloudMachine.id

  /// Kept for the fixture screens that name it (`CloudPreviews`). The page is
  /// provider-first now, so it picks no place of its own.
  enum ProvidersPlace: Hashable { case machine, cloud }

  init(syncService: SyncService) {
    self.syncService = syncService
    _logins = StateObject(wrappedValue: ProviderLoginsModel(host: syncService))
    _model = StateObject(wrappedValue: SettingsEverywhereProvidersModel(scope: Self.memoryScope(syncService)))
  }

  /// Whose answers the list shows: the account's computers, seen from the
  /// computer and project the phone works on.
  static func memoryScope(_ sync: SyncService) -> String {
    "\(AccountService.shared.identity?.userId ?? "-")|\(sync.settingsScope)"
  }

  private var connected: Bool { syncService.connectionState == .connected }
  private var machine: String { syncService.machineDisplayName }
  private var cloudOffered: Bool {
    guard account.identity != nil else { return false }
    return syncService.cloudSettingsOffered || !syncService.accountHasOwnComputer(account.machines)
  }

  var body: some View {
    let computers = self.computers
    ADESettingsPage(route: .providers) {
      if connected && !syncService.supportsRemoteAction("ai.getStatus") {
        ADESettingsNotice(message: SettingsPageCopy.updateADE(on: machine), tone: .neutral)
      } else if !connected && account.identity == nil {
        ADESettingsNotice(message: SettingsPageCopy.connectMachine, tone: .neutral)
      }

      SettingsEverywhereProvidersList(
        syncService: syncService,
        computers: computers,
        model: model,
        logins: logins,
        cloudOffered: cloudOffered,
        onToast: { toast = $0 }
      )
      .id(account.identity?.userId)

      if cloudOffered, let error = launches.catalogError {
        ADESettingsNotice(
          message: "Couldn't check \(Brand.cloudName). \(error)", tone: .warn,
          actionTitle: "Retry", action: { Task { await launches.loadCatalogIfNeeded(using: syncService) } }
        )
      }
    }
    .adeToast($toast)
    .task(id: cloudOffered ? account.identity?.userId : nil) {
      guard cloudOffered else { return }
      #if DEBUG
      if account.isPreviewSeeded { return }
      #endif
      await launches.loadCatalogIfNeeded(using: syncService)
    }
    .task(id: readKey(computers)) {
      if connected { await logins.load() }
    }
    .task(id: readKey(computers)) {
      await model.load(computers: computers, syncService: syncService, fleet: fleet)
    }
  }

  /// `.task(id:)` keys on the live computers and the link, so one reconnect
  /// reads once.
  private func readKey(_ computers: [SettingsProviderComputer]) -> String {
    computers.filter(\.isLive).map(\.id).joined(separator: "|") + "|\(connected)"
  }

  // MARK: - The computers

  /// Every computer a provider can be on: the one this phone drives, each
  /// other live computer of the account, each account computer that is offline
  /// (last known only, never woken), then the cloud as one place.
  ///
  /// Deduplicated by device identity and then by name, as `settingsMachines`
  /// does it. Cloud lane computers stay out: they collapse into the one cloud
  /// place.
  private var computers: [SettingsProviderComputer] {
    let workspaceLinkKey = syncService.workspaceMachineKey
    var result: [SettingsProviderComputer] = []
    var seenIdentities = Set<String>()
    var seenNames = Set<String>()

    func remember(fleetKey: String?, row: AccountMachine?, name: String) {
      if let value = fleetKey.flatMap(HiddenMachineStore.identity(fromFleetKey:)) {
        seenIdentities.insert(value.lowercased())
      }
      if let value = row?.deviceId?.lowercased() { seenIdentities.insert(value) }
      seenNames.insert(name.lowercased())
      if let value = row?.displayName.lowercased() { seenNames.insert(value) }
    }

    if connected, syncService.supportsRemoteAction("ai.getStatus"), !syncService.isCloudFleetKey(workspaceLinkKey) {
      let workspaceRow = account.machine(forFleetKey: workspaceLinkKey)
      let workspaceOwnerName = workspaceRow?.rowComputerName ?? machine
      result.append(SettingsProviderComputer(
        id: workspaceLinkKey ?? "open-checkout",
        name: workspaceOwnerName,
        symbol: settingsProviderComputerSymbol(
          deviceType: workspaceRow?.deviceType,
          platform: workspaceRow?.platform
        ),
        kind: .projectLink,
        fleetKey: workspaceLinkKey,
        inventory: workspaceRow?.inventory,
        colorKey: account.accountMachineKey(forFleetKey: workspaceLinkKey)
      ))
      remember(fleetKey: workspaceLinkKey, row: workspaceRow, name: workspaceOwnerName)
    }

    for other in fleet.machines where other.machineKey != workspaceLinkKey {
      guard other.state == .live, !syncService.isCloudFleetKey(other.machineKey) else { continue }
      guard fleet.connection(for: other.machineKey)?.supportsAction("ai.getStatus") == true else { continue }
      let row = account.machine(forFleetKey: other.machineKey)
      let identity = HiddenMachineStore.identity(fromFleetKey: other.machineKey)?.lowercased()
      if let identity, seenIdentities.contains(identity) { continue }
      let name = row?.rowComputerName ?? other.name
      result.append(SettingsProviderComputer(
        id: other.machineKey,
        name: name,
        symbol: settingsProviderComputerSymbol(deviceType: row?.deviceType, platform: row?.platform),
        kind: .live,
        fleetKey: other.machineKey,
        inventory: row?.inventory,
        colorKey: account.accountMachineKey(forFleetKey: other.machineKey)
      ))
      remember(fleetKey: other.machineKey, row: row, name: name)
    }

    for row in account.machines {
      guard !settingsMachineIsCloud(row, syncService: syncService) else { continue }
      let identity = (row.deviceId ?? row.machineKey).lowercased()
      guard !seenIdentities.contains(identity) else { continue }
      guard !seenNames.contains(row.displayName.lowercased()) else { continue }
      seenIdentities.insert(identity)
      seenNames.insert(row.displayName.lowercased())
      result.append(SettingsProviderComputer(
        id: row.deviceId.map { HiddenMachineStore.fleetKey(deviceId: $0) } ?? "account-\(row.machineKey)",
        name: row.rowComputerName,
        symbol: settingsProviderComputerSymbol(deviceType: row.deviceType, platform: row.platform),
        kind: .offline,
        inventory: row.inventory,
        colorKey: row.machineKey
      ))
    }

    if cloudOffered {
      result.append(SettingsProviderComputer(
        id: Self.cloudScopeId,
        name: Brand.cloudName,
        symbol: ADECloudMachine.symbol,
        kind: .cloud
      ))
    }
    return result
  }
}

// MARK: - One computer

/// One place a provider can be signed in: a computer of the account, or the
/// cloud as one place.
struct SettingsProviderComputer: Identifiable, Equatable {
  enum Kind: Equatable {
    /// The computer this phone drives. Only there can the phone sign in.
    case projectLink
    /// Another live computer of the account, read over its roster link.
    case live
    /// An account computer with no link: last known only, never woken.
    case offline
    /// The cloud, as one place.
    case cloud
  }

  /// The fleet key of a live computer, `account-<key>` for an offline one, or
  /// `SettingsProvidersPage.cloudScopeId`.
  let id: String
  let name: String
  let symbol: String
  let kind: Kind
  /// The fleet key, for the link a command runs over.
  var fleetKey: String?
  /// What the account directory last heard this computer holds.
  var inventory: AccountMachineInventorySummary?
  /// The account's key for this computer: the key the desktop picks its
  /// color from, so "the teal one" is the same computer on every device.
  var colorKey: String? = nil

  /// Reachable right now, so the phone may read it.
  var isLive: Bool { kind == .projectLink || kind == .live }

  /// The key the machine color comes from (`MachineAvatar`'s `colorKey`).
  var identityColorKey: String { colorKey ?? fleetKey ?? id }
}

/// Default target computer on a per-computer provider page: prefer own
/// computers (live first, then offline) before falling back to `DAEX Cloud`.
func defaultSelectedProviderComputer(from choices: [SettingsProviderComputer]) -> SettingsProviderComputer? {
  choices.first(where: { $0.kind != .cloud && $0.isLive })
    ?? choices.first(where: { $0.kind != .cloud })
    ?? choices.first(where: { $0.kind == .cloud })
    ?? choices.first
}

/// A computer's glyph, with Windows getting its own. `machineDeviceSymbol`
/// answers by device type first, where a Windows desktop reads as a Mac.
func settingsProviderComputerSymbol(deviceType: String?, platform: String?) -> String {
  if (platform ?? "").lowercased().contains("win") { return "pc" }
  return machineDeviceSymbol(deviceType: deviceType, platform: platform)
}

// MARK: - Reading every computer

/// Every live computer's `ai.getStatus`, read at once and published as each
/// one answers, so the list never waits for the slowest computer.
///
/// Only live, non-cloud computers are read: a read must never wake a sleeping
/// computer or a cloud one. An offline computer contributes what the account
/// directory last heard it hold, marked last known, and is never called "not
/// signed in".
@MainActor
final class SettingsEverywhereProvidersModel: ObservableObject {
  /// One computer's answer.
  struct Read: Equatable {
    var status: SettingsAiStatus?
    var error: String?

    var answered: Bool { status != nil || error != nil }
  }

  @Published private(set) var reads: [String: Read] = [:]
  /// The providers switched off for the open project, on the workspace owner.
  @Published private(set) var disabled: Set<String> = []
  /// Per-project auto-compaction settings by provider id.
  @Published private(set) var compaction: [String: SettingsProjectCompaction] = [:]
  /// The project's list was read. A write before that would save an empty
  /// list over the one the project holds.
  @Published private(set) var disabledLoaded = false
  /// A Re-check is asking every live computer to look again.
  @Published private(set) var reprobing = false
  /// The Custom harness presets the account saved. Nil while unread.
  @Published private(set) var presets: [SyncMachineInventoryPreset]?
  @Published private(set) var presetsError: String?
  /// Per-provider account counts reported by `account.getMachineInventory`.
  @Published private(set) var inventoryProviderCounts: [String: Int] = [:]
  /// The workspace owner predates `account.getMachineInventory`.
  @Published private(set) var presetsUnsupported = false

  /// The live computers of the last read, so one set is read once.
  private var readKey: String?
  /// Monotonic owner token so a newer load (e.g. a computer joining or
  /// reconnecting) always supersedes an older in-flight read cleanly.
  private var loadGeneration = 0

  /// The list as it was last read, kept in `ScreenMemory`, so the providers
  /// open in their order instead of sorting as each computer answers.
  /// `disabledLoaded` stays false: a write still waits for the project's list.
  private struct Known {
    var reads: [String: Read]
    var disabled: Set<String>
    var compaction: [String: SettingsProjectCompaction]
    var presets: [SyncMachineInventoryPreset]?
    var inventoryProviderCounts: [String: Int]
    var presetsUnsupported: Bool
  }

  init(scope: String? = nil) {
    guard let scope, let known: Known = ScreenMemory.shared.value("settings-providers", scope: scope) else { return }
    reads = known.reads
    disabled = known.disabled
    compaction = known.compaction
    presets = known.presets
    inventoryProviderCounts = known.inventoryProviderCounts
    presetsUnsupported = known.presetsUnsupported
  }

  private func remember(_ scope: String) {
    ScreenMemory.shared.store(
      Known(
        reads: reads.compactMapValues { $0.status.map { Read(status: $0) } },
        disabled: disabled,
        compaction: compaction,
        presets: presets,
        inventoryProviderCounts: inventoryProviderCounts,
        presetsUnsupported: presetsUnsupported
      ),
      "settings-providers",
      scope: scope
    )
  }

  func read(for id: String) -> Read? { reads[id] }

  /// The optimistic copy of the project's list, while a write runs (and the
  /// old one again when the write fails).
  func setDisabled(_ next: Set<String>) { disabled = next }

  func setCompaction(_ next: [String: SettingsProjectCompaction]) { compaction = next }

  /// `reprobe` asks each computer to look at its providers again
  /// (`ai.getStatus` with `force: true`) instead of its cached answer: the
  /// page's Re-check.
  func load(
    computers: [SettingsProviderComputer],
    syncService: SyncService,
    fleet: MachineFleet,
    force: Bool = false,
    reprobe: Bool = false
  ) async {
    let live = computers.filter(\.isLive)
    let key = live.map(\.id).joined(separator: "|")
    // Drop answers for computers that are no longer live before checking cache.
    if !live.contains(where: { $0.kind == .projectLink }) {
      disabledLoaded = false
      disabled = []
      inventoryProviderCounts = [:]
    }
    reads = reads.filter { entry in live.contains { $0.id == entry.key } }
    // Only treat a live computer's cached read as satisfied when it succeeded;
    // failed reads and reconnects always re-read automatically.
    if !force, readKey == key, live.allSatisfy({ reads[$0.id]?.status != nil }) { return }
    readKey = key
    loadGeneration &+= 1
    let gen = loadGeneration
    let scope = SettingsProvidersPage.memoryScope(syncService)
    reprobing = reprobe
    defer {
      if loadGeneration == gen { reprobing = false }
    }
    await withTaskGroup(of: Void.self) { group in
      for computer in live {
        group.addTask { @MainActor [weak self] in
          guard let self else { return }
          let read = await self.readStatus(computer, syncService: syncService, fleet: fleet, reprobe: reprobe)
          guard self.loadGeneration == gen else { return }
          self.take(read, for: computer.id, asked: reprobe)
        }
      }
      guard live.contains(where: { $0.kind == .projectLink }) else { return }
      group.addTask { @MainActor [weak self] in
        await self?.loadDisabled(syncService: syncService, generation: gen)
      }
      group.addTask { @MainActor [weak self] in
        await self?.loadPresets(syncService: syncService, generation: gen)
      }
    }
    if loadGeneration == gen, scope == SettingsProvidersPage.memoryScope(syncService) { remember(scope) }
  }

  /// A read that failed keeps the computer's last answer on screen, and is
  /// asked again by the next load. Its error shows only when the person asked
  /// (Re-check) or there is no answer to keep.
  private func take(_ read: Read, for id: String, asked: Bool) {
    var next = read
    if read.status == nil {
      readKey = nil
      if let last = reads[id]?.status { next = Read(status: last, error: asked ? read.error : nil) }
    }
    if reads[id] != next { reads[id] = next }
  }

  private func readStatus(
    _ computer: SettingsProviderComputer,
    syncService: SyncService,
    fleet: MachineFleet,
    reprobe: Bool
  ) async -> Read {
    do {
      if computer.kind == .projectLink {
        return Read(status: try await syncService.fetchAiSettingsStatus(force: reprobe))
      }
      guard let key = computer.fleetKey, let connection = fleet.connection(for: key) else {
        return Read(error: "\(computer.name) is no longer connected.")
      }
      // The host files `ai.getStatus` under a project, even though the provider
      // statuses it answers are machine-wide. Prefer an already-open project so
      // reading Providers never wakes or opens a closed project on that machine.
      let machineProjects = fleet.machine(for: key)?.projects ?? []
      let targetProject = machineProjects.first(where: \.booted) ?? machineProjects.first
      let raw = try await connection.sendCommand(
        action: "ai.getStatus",
        args: reprobe ? ["force": true] : [:],
        projectId: targetProject?.projectId,
        projectRootPath: targetProject?.rootPath,
        timeoutNanoseconds: 35_000_000_000
      )
      let data = try adeJSONData(withJSONObject: raw)
      return Read(status: try JSONDecoder().decode(SettingsAiStatus.self, from: data))
    } catch {
      return Read(error: SyncUserFacingError.message(for: error))
    }
  }

  /// Best effort: the open project's switched-off providers read "Off for this
  /// project", as they do on the desktop. Only the workspace owner holds the
  /// open project's copy.
  private func loadDisabled(syncService: SyncService, generation: Int) async {
    guard syncService.activeProjectId != nil,
          syncService.supportsRemoteAction("projectConfig.get"),
          let config = try? await syncService.fetchProjectChatConfig(),
          loadGeneration == generation else { return }
    disabled = config.disabledProviders
    compaction = config.compaction
    disabledLoaded = true
  }

  /// Best effort, and silent against a host that never registered the
  /// command: the section then says where Agent presets come from.
  private func loadPresets(syncService: SyncService, generation: Int) async {
    guard loadGeneration == generation else { return }
    presetsError = nil
    guard syncService.supportsRemoteAction("account.getMachineInventory"),
          let key = syncService.workspaceHostInventoryMachineKey else {
      if loadGeneration == generation { presetsUnsupported = true }
      return
    }
    let detail: SyncMachineInventoryDetail
    do {
      detail = try await syncService.fetchMachineInventory(machineKey: key)
    } catch {
      guard loadGeneration == generation, !Task.isCancelled else { return }
      presetsError = SyncUserFacingError.message(for: error)
      return
    }
    guard loadGeneration == generation else { return }
    presets = detail.presets
    if let providers = detail.providers {
      var counts: [String: Int] = [:]
      for entry in providers where !entry.accounts.isEmpty {
        counts[entry.provider.lowercased()] = entry.accounts.count
      }
      inventoryProviderCounts = counts
    }
    presetsUnsupported = false
  }
}

// MARK: - One provider, on every computer

/// One provider across every computer: what it is on each place, how many
/// accounts it holds, and the one line and one action its row needs.
struct SettingsEverywhereProvider: Identifiable, Equatable {
  /// One provider on one computer.
  struct Place: Identifiable, Equatable {
    let computer: SettingsProviderComputer
    let state: SettingsProviderState
    /// The account, the source line, or what is wrong.
    let fact: String?
    let account: String?
    /// From the account's last inventory, not from a read of that computer.
    let lastKnown: Bool
    /// How many logins that computer's inventory last counted.
    var inventoryAccounts: Int?

    var id: String { computer.id }
  }

  let id: String
  let label: String
  /// A preview tier, as the desktop tags it (`PreviewChip`).
  let preview: Bool
  /// Every place that has something to say about this provider.
  var places: [Place]
  /// Live computers still being read.
  let checking: [SettingsProviderComputer]
  /// Computers nobody could ask: offline, or a read that failed. "Not set up"
  /// never speaks for these, and neither does "not signed in".
  let unchecked: [SettingsProviderComputer]
  /// How many live computers answered. With none, nothing here is a fact yet.
  let answeredLive: Int
  /// The cloud's own tile, for the source line on the provider's page.
  let cloud: ProviderCloudTile?
  /// The models the live computers report for it, the workspace owner's first,
  /// each model once.
  var models: [SettingsAiStatus.ModelDescriptor] = []
  /// The runtime version a live computer reports, the workspace owner's first.
  var runtimeVersion: String? = nil

  /// Cloud can advertise models and login options even with no live computer.
  var catalog: CloudCatalogProvider? = nil
  var cloudDetail: String? = nil

  /// OpenCode works with nobody signed in, so "connected" says only that it is
  /// ready there, never that an account is.
  var isOpenCode: Bool { id == "opencode" }

  /// The computers it works on, the cloud included.
  var signedInPlaces: [Place] { places.filter { $0.state == .connected } }

  /// The computers of the person's own that it works on.
  var ownSignedInPlaces: [Place] { signedInPlaces.filter { $0.computer.kind != .cloud } }

  var readyOnCloud: Bool { signedInPlaces.contains { $0.computer.kind == .cloud } }

  /// Its login stays on each computer: Claude and Codex accounts,
  /// Antigravity's one sign-in, and the accounts OpenCode keeps for its model
  /// providers. Copilot's page is also about one chosen computer. A computer
  /// without it needs nothing.
  var isPerComputer: Bool { ProviderAccountProvider(rawValue: id) != nil || id == "antigravity" || id == "copilot" || isOpenCode }

  /// The one live computer that wants a sign-in, the workspace owner first: that
  /// is the computer this phone can sign in on.
  var liveProblem: Place? {
    let perComputer = isPerComputer
    let problems = places.filter {
      $0.computer.isLive && !$0.lastKnown
        && ($0.state == .attention || (!perComputer && $0.state == .signIn))
    }
    return problems.first { $0.computer.kind == .projectLink } ?? problems.first
  }

  /// Its sign-in there stopped working, or it still works on another computer:
  /// "Sign in again", never a flat "Sign in".
  var signsInAgain: Bool {
    guard let problem = liveProblem else { return false }
    if problem.state == .attention { return true }
    return signedInPlaces.contains { $0.computer.id != problem.computer.id }
  }

  /// Nothing is signed in anywhere and no computer that answered has the tool.
  var isUnset: Bool {
    guard catalog == nil, signedInPlaces.isEmpty, liveProblem == nil else { return false }
    if answeredLive == 0 { return false }
    let answered = places.filter { $0.computer.isLive && !$0.lastKnown }
    return !answered.isEmpty && answered.allSatisfy { $0.state.isUnset }
  }

  /// How many accounts it holds, as the desktop counts them: a named account
  /// each, and an unnamed sign-in only where no named one stands beside it.
  var accounts: Int {
    if isOpenCode { return 0 }
    let own = ownSignedInPlaces
    let named = Set(own.compactMap { $0.account?.lowercased() })
    let counted = own.compactMap(\.inventoryAccounts).max() ?? 0
    if !named.isEmpty { return max(named.count, counted) }
    return own.isEmpty ? 0 : max(1, counted)
  }

  /// "2 accounts", or nil where there is none to count.
  var accountWord: String? {
    let count = accounts
    guard count > 0 else { return nil }
    return count == 1 ? "1 account" : "\(count) accounts"
  }

  /// The amber line under the name: what the person has to do, and where.
  var problemLine: (text: String, tone: ADEKitTone)? {
    if liveProblem == nil && (isPerComputer || cloudDetail != nil) { return nil }
    if let problem = liveProblem {
      // Its one problem is a failed read there, which no sign-in fixes.
      if isOpenCode { return ("Couldn't read OpenCode on \(problem.computer.name)", .warn) }
      let word = signsInAgain ? "Sign in again on" : "Sign in on"
      return ("\(word) \(problem.computer.name)", problem.state == .attention ? .crit : .warn)
    }
    // Only a computer that answered may say there is no sign-in.
    if answeredLive > 0, signedInPlaces.isEmpty, !isUnset { return ("No sign-in found", .warn) }
    return nil
  }

  /// The providers the desktop tags as a preview tier.
  static let previewProviders: Set<String> = ["devin", "antigravity"]

  /// Every provider, from each live computer's answer and each offline
  /// computer's last inventory, in the desktop's order and then by rank.
  @MainActor
  static func build(
    computers: [SettingsProviderComputer],
    model: SettingsEverywhereProvidersModel,
    cloudStatus: ProviderLoginsPhoneStatus?,
    catalog: [CloudCatalogProvider] = [],
    signIns: CloudAccountSignIns? = nil,
    hasConnection: Bool? = nil
  ) -> [SettingsEverywhereProvider] {
    var entries = SettingsProviderRow.catalogueEntries
    for item in catalog where !entries.contains(where: { $0.id == item.provider }) {
      entries.append((id: item.provider, label: item.label))
    }
    entries.removeAll { $0.id == "cursor" }
    return entries.map { entry in
      var provider = one(id: entry.id, label: entry.label, computers: computers, model: model, cloudStatus: cloudStatus)
      if let item = catalog.first(where: { $0.provider == entry.id }) {
        provider.catalog = item
        let plan = CloudPlanProvider(rawValue: entry.id)
        let saved = signIns?.signIns.contains { $0.saved && $0.providers.contains(entry.id) } == true
        let connected = provider.isOpenCode && (hasConnection ?? item.models.contains { $0.id.hasPrefix("opencode/daex-") })
        let count = item.models.count
        let models = count > 0 ? "\(count) model\(count == 1 ? "" : "s")" : nil
        let fact: String?
        if connected { fact = "API connected" }
        else if let plan, signIns?.planRuns(plan) == true { fact = "All Cloud computers" }
        else if saved { fact = entry.id == "copilot" ? "Token saved" : "Key saved" }
        else if let plan, signIns?.planOn(plan.rawValue) == true {
          fact = CloudPlan.ended(plan) ? "Sign in ended" : "Sign in once"
        }
        else if entry.id == "copilot" { fact = "GitHub sign-in" }
        else if item.remoteSignIn == "terminal" || item.remoteSignIn == "url_paste" || provider.isPerComputer { fact = "Per computer" }
        else if item.remoteSignIn == "desktop" { fact = "Desktop sign-in" }
        else if item.remoteSignIn == "api_key" { fact = "API key" }
        else { fact = nil }
        provider.cloudDetail = [models, fact].compactMap { $0 }.joined(separator: " · ")
        // Only a key or connection the account has now puts OpenCode on the cloud;
        // a connected Claude/ChatGPT plan reaches Cloud even with no own computer linked (`cloudStatus == nil`).
        if provider.isOpenCode, connected || saved, let cloud = computers.first(where: { $0.kind == .cloud }) {
          provider.places.append(Place(computer: cloud, state: .connected, fact: fact, account: nil, lastKnown: false))
        } else if let plan, signIns?.planRuns(plan) == true,
                  let cloud = computers.first(where: { $0.kind == .cloud }),
                  !provider.places.contains(where: { $0.computer.kind == .cloud }) {
          provider.places.append(Place(computer: cloud, state: .connected, fact: "On all your cloud computers", account: nil, lastKnown: false))
        }
      }
      return provider
    }
  }

  @MainActor
  private static func one(
    id: String,
    label: String,
    computers: [SettingsProviderComputer],
    model: SettingsEverywhereProvidersModel,
    cloudStatus: ProviderLoginsPhoneStatus?
  ) -> SettingsEverywhereProvider {
    var places: [Place] = []
    var checking: [SettingsProviderComputer] = []
    var unchecked: [SettingsProviderComputer] = []
    var answeredLive = 0
    var cloudTile: ProviderCloudTile?
    var models: [SettingsAiStatus.ModelDescriptor] = []
    var modelIds = Set<String>()
    var runtimeVersion: String?

    for computer in computers {
      let directoryCount = computer.inventory?.providers.first { $0.provider == id }?.accounts
      let liveInventoryCount = computer.kind == .projectLink ? model.inventoryProviderCounts[id] : nil
      let counted: Int? = {
        // An older computer still counts Zen and Go logins that no longer work.
        if id == "opencode" { return nil }
        switch (directoryCount, liveInventoryCount) {
        case let (a?, b?): return max(a, b)
        case let (a?, nil): return a
        case let (nil, b?): return b
        case (nil, nil): return nil
        }
      }()
      switch computer.kind {
      case .cloud:
        // OpenCode logins no longer reach the cloud; `build` adds its keys.
        guard let cloudStatus, id != "opencode" else { continue }
        let tile = providerCloudTile(id, status: cloudStatus)
        cloudTile = tile
        // Only a cloud place that works earns a chip. "Not signed in" there
        // belongs on the provider's page, beside what to do about it.
        guard tile.state == .signedIn else { continue }
        places.append(Place(
          computer: computer,
          state: .connected,
          fact: tile.source,
          account: tile.account,
          lastKnown: false
        ))
      case .offline:
        // Never read, never woken. The inventory is the only honest answer,
        // and nothing in it is not the same as "not signed in".
        if let counted, counted > 0 {
          places.append(Place(
            computer: computer,
            state: .connected,
            fact: "Last known",
            account: nil,
            lastKnown: true,
            inventoryAccounts: counted
          ))
        } else {
          unchecked.append(computer)
        }
      case .projectLink, .live:
        let read = model.read(for: computer.id)
        if let status = read?.status {
          answeredLive += 1
          for descriptor in status.models?[id] ?? [] where modelIds.insert(descriptor.id).inserted {
            models.append(descriptor)
          }
          if runtimeVersion == nil,
             let version = status.providerConnections?[id]?.runtimeVersion?
               .trimmingCharacters(in: .whitespacesAndNewlines),
             !version.isEmpty {
            runtimeVersion = version
          }
          if let row = SettingsProviderRow.row(
            provider: id,
            status: status,
            disabled: computer.kind == .projectLink ? model.disabled : []
          ) {
            places.append(Place(
              computer: computer,
              state: row.state,
              fact: row.fact,
              account: row.account,
              lastKnown: false,
              inventoryAccounts: counted
            ))
          }
        } else if read?.error != nil {
          unchecked.append(computer)
        } else if let counted, counted > 0 {
          // The first render, before the read lands: what the account last
          // heard, so the list opens with its chips rather than empty rows.
          places.append(Place(
            computer: computer,
            state: .connected,
            fact: "Last known",
            account: nil,
            lastKnown: true,
            inventoryAccounts: counted
          ))
          checking.append(computer)
        } else {
          checking.append(computer)
        }
      }
    }

    return SettingsEverywhereProvider(
      id: id,
      label: label,
      preview: previewProviders.contains(id),
      places: places,
      checking: checking,
      unchecked: unchecked,
      answeredLive: answeredLive,
      cloud: cloudTile,
      models: models,
      runtimeVersion: runtimeVersion
    )
  }
}

// MARK: - The unified list

/// One list of every provider and the account's API keys, then the cloud,
/// then the Agent presets.
///
/// A narrow screen shows the grouped rows. A wide one (the open Duo, an iPad)
/// shows the desktop's `EverywhereGrid`: one card per provider, two across.
struct SettingsEverywhereProvidersList: View {
  let syncService: SyncService
  let computers: [SettingsProviderComputer]
  @ObservedObject var model: SettingsEverywhereProvidersModel
  @ObservedObject var logins: ProviderLoginsModel
  let cloudOffered: Bool
  @ObservedObject private var launches = AccountCloudLaunchStore.shared
  @ObservedObject private var connections = ApiConnectionsStore.shared
  var onToast: ((ADEToastMessage) -> Void)? = nil
  @EnvironmentObject private var fleet: MachineFleet
  @Environment(\.duoLayout) private var duo
  @State private var destinationId: String?
  @State private var signingIn: SettingsEverywhereProvider?
  /// The width the list has, measured, so the grid shows only where two
  /// cards fit side by side.
  @State private var listWidth: CGFloat = 0

  /// A place in the list: a provider, or the account's own API keys.
  private enum Item: Identifiable {
    case provider(SettingsEverywhereProvider)
    case apiKeys

    var id: String {
      switch self {
      case .provider(let provider): return provider.id
      case .apiKeys: return workApiKeysGroupKey
      }
    }
  }

  /// API keys always stands right after GitHub Copilot, as in the model picker.
  private static func items(_ providers: [SettingsEverywhereProvider]) -> [Item] {
    var items = providers.map { Item.provider($0) }
    let copilot = providers.firstIndex { $0.id == "copilot" }
    items.insert(.apiKeys, at: copilot.map { $0 + 1 } ?? items.endIndex)
    return items
  }

  /// Two cards across from this width of the column. Below it a card's
  /// computer tags wrap to more lines than a row's do.
  static let gridWidth: CGFloat = 540

  private var projectLink: SettingsProviderComputer? {
    computers.first { $0.kind == .projectLink }
  }

  /// The open Duo is the case this is for, but the column decides: held
  /// upright, Settings is one narrow stack even on the inner display.
  private var showsGrid: Bool {
    listWidth >= Self.gridWidth || (duo.isWide && listWidth >= Self.gridWidth - 40)
  }

  var body: some View {
    let providers = SettingsEverywhereProvider.build(
      computers: computers,
      model: model,
      cloudStatus: cloudOffered && logins.supported ? logins.status : nil,
      catalog: cloudOffered ? launches.catalog?.providers ?? [] : [],
      signIns: cloudOffered ? launches.accountSignIns : nil,
      hasConnection: connections.hasLoaded && connections.loadError == nil
        ? connections.connections.contains { $0.whereScope.allowsCloud && $0.effectiveHarnesses.contains(.opencode) } : nil
    )
    // Keep the same rows in catalogue order while computers and the account
    // answer. A provider can always be opened, including before first use.
    let unchecked = settingsProviderUncheckedNames(providers)
    let items = Self.items(providers)

    if let computer = projectLink, let error = model.read(for: computer.id)?.error {
      SettingsReadErrorCard(title: "Couldn't read the providers on \(computer.name).", message: error, retry: reload)
    }
    ADESettingsSection {
      if showsGrid {
        grid(items)
      } else {
        VStack(spacing: 9) {
          ForEach(items) { item in
            switch item {
            case .provider(let provider): row(provider).adeKitCard(padding: nil, radius: 16)
            case .apiKeys: apiKeysRow
            }
          }
        }
      }
    }
    // On the list, which never leaves: a dropped link redraws the rows below
    // and must not close a sign-in that runs.
    .sheet(item: $signingIn) { provider in
      makeProviderSignInSheet(
        provider: provider,
        machineName: projectLink?.name ?? syncService.machineDisplayName,
        syncService: syncService,
        onDone: { reload() }
      )
    }
    .onGeometryChange(for: CGFloat.self) { $0.size.width.rounded() } action: { listWidth = $0 }
    // The tile's count. The store keeps a recent answer and reads nothing while signed out.
    .task { await connections.load(using: syncService) }
    .navigationDestination(item: $destinationId) { id in
      if id == workApiKeysGroupKey {
        SettingsApiKeysPage(
          syncService: syncService,
          keyHost: settingsAccountKeyHost(computers, syncService: syncService, fleet: fleet)
        )
      } else if let provider = providers.first(where: { $0.id == id }) {
        detail(provider)
      }
    }
    if !unchecked.isEmpty {
      ADESettingsNotice(message: settingsProviderUncheckedNote(unchecked), tone: .neutral)
    }

    Group {
      if projectLink != nil, cloudOffered, logins.supported, let status = logins.status {
        ADESettingsRows {
          ADESettingsToggleRow(
            title: "Share sign-ins with \(Brand.cloudName)",
            hint: "Applies to providers that support sharing.",
            isOn: Binding(
              get: { logins.pendingAll ?? status.cloud.enabled },
              set: { next in Task { await logins.setAll(next) } }
            ),
            tint: ADEColor.accent, disabled: !logins.canWrite || logins.pendingAll != nil
          )
        }
        if let error = logins.error {
          ADESettingsNotice(message: error, tone: .crit, dismiss: { logins.error = nil })
        }
      }
      if projectLink != nil || model.presets?.isEmpty == false {
        SettingsCustomProvidersSection(model: model, retry: reload)
      }
    }
  }

  /// Two cards across, each row as tall as its taller card.
  private func grid(_ items: [Item]) -> some View {
    let rows: [(id: String, items: [Item])] = stride(from: 0, to: items.count, by: 2).compactMap { start in
      let slice = Array(items[start..<min(start + 2, items.count)])
      guard let first = slice.first else { return nil }
      return (id: first.id, items: slice)
    }
    return Grid(horizontalSpacing: 12, verticalSpacing: 12) {
      ForEach(rows, id: \.id) { row in
        GridRow {
          ForEach(row.items) { item in
            switch item {
            case .provider(let provider): card(provider)
            case .apiKeys: apiKeysCard
            }
          }
          if row.items.count == 1 { Color.clear.gridCellUnsizedAxes(.vertical) }
        }
      }
    }
  }

  private var apiKeysRow: some View {
    Button { destinationId = workApiKeysGroupKey } label: {
      SettingsApiKeysTile(keyCount: connections.connections.count)
    }
    .buttonStyle(ADEKitRowButtonStyle())
    .adeKitCard(padding: nil, radius: 16)
    .modifier(SettingsLinkTarget(title: SettingsApiKeysTile.title))
  }

  private var apiKeysCard: some View {
    VStack(spacing: 0) {
      Button { destinationId = workApiKeysGroupKey } label: {
        SettingsApiKeysTile(keyCount: connections.connections.count, isCard: true)
      }
      .buttonStyle(ADEPressableCardStyle())
      Spacer(minLength: 0)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
    .adeKitCard(padding: nil, radius: 16)
    .modifier(SettingsLinkTarget(title: SettingsApiKeysTile.title))
  }

  /// One provider as a card: the link to its page, and its one-tap Sign in
  /// under the link, never inside it.
  private func card(_ provider: SettingsEverywhereProvider) -> some View {
    VStack(spacing: 0) {
      Button { destinationId = provider.id } label: {
        SettingsProviderEverywhereCard(provider: provider)
      }
      .buttonStyle(ADEPressableCardStyle())
      Spacer(minLength: 0)
      if canSignIn(provider) {
        ADESettingsHairline()
        HStack {
          if let line = provider.problemLine {
            Text(line.text)
              .font(.system(size: 12, weight: .medium))
              .foregroundStyle(line.tone.textColor)
              .lineLimit(1)
              .truncationMode(.middle)
          }
          Spacer(minLength: 8)
          Button("Sign in") { signingIn = provider }
            .buttonStyle(ADEKitButtonStyle())
            .fixedSize()
            .accessibilityLabel("Sign in to \(provider.label) on \(projectLink?.name ?? "this computer")")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
    .adeKitCard(padding: nil, radius: 16)
  }

  /// One row: the link to the provider's page, with its one-tap Sign in beside
  /// the link rather than inside it. SwiftUI gives a button nested in another
  /// button's label no taps of its own, so inside the link Sign in needed a
  /// second tap and VoiceOver read one control where there are two.
  @ViewBuilder
  private func row(_ provider: SettingsEverywhereProvider) -> some View {
    if canSignIn(provider) {
      HStack(spacing: 10) {
        Button { destinationId = provider.id } label: {
          SettingsProviderEverywhereRow(provider: provider, showsTrailing: false)
        }
        .buttonStyle(ADEKitRowButtonStyle())
        // "Sign in", never "Sign in again": the line above already says
        // "again", and the longer label squeezed the name beside it.
        Button("Sign in") { signingIn = provider }
          .buttonStyle(ADEKitButtonStyle())
          .fixedSize()
          .accessibilityLabel("Sign in to \(provider.label) on \(projectLink?.name ?? "this computer")")
        ADESettingsChevron()
          .padding(.trailing, ADEKit.inset)
      }
    } else {
      Button { destinationId = provider.id } label: {
        SettingsProviderEverywhereRow(provider: provider, showsTrailing: true)
      }
      .buttonStyle(ADEKitRowButtonStyle())
    }
  }

  private func detail(_ provider: SettingsEverywhereProvider) -> some View {
    SettingsProviderDetailPage(
      syncService: syncService,
      provider: provider,
      logins: logins,
      model: model,
      computers: computers,
      cloudOffered: cloudOffered,
      onChanged: { reload() }
    )
  }

  /// The phone can start this provider's sign-in on the computer it drives,
  /// and that computer is the one asking for it.
  private func canSignIn(_ provider: SettingsEverywhereProvider) -> Bool {
    let kind = workProviderSignInKind(provider.id)
    guard ProviderAccountProvider(rawValue: provider.id) == nil, kind != .settings,
          syncService.canInvokeRemoteAction(settingsProviderSignInAction(kind)),
          let computer = projectLink,
          let place = provider.places.first(where: { $0.computer.id == computer.id }),
          !place.lastKnown
    else { return false }
    return place.state == .signIn || place.state == .attention || place.state == .unknown
  }

  private func reload() {
    Task { await model.load(computers: computers, syncService: syncService, fleet: fleet, force: true) }
  }
}

/// Which command a provider's sign-in runs on the computer.
func settingsProviderSignInAction(_ kind: WorkProviderSignInKind) -> String {
  switch kind {
  case .terminal: return "pty.createAuthTerminal"
  case .antigravity: return "ai.antigravitySignInStart"
  default: return "ai.cliLoginStart"
  }
}

/// The computers nobody could ask, named once however many providers list them.
func settingsProviderUncheckedNames(_ providers: [SettingsEverywhereProvider]) -> [String] {
  var names: [String] = []
  var seen = Set<String>()
  for provider in providers {
    for computer in provider.unchecked where seen.insert(computer.id).inserted {
      names.append(computer.name)
    }
  }
  return names
}

/// "Not checked: windows" — the computers nobody could ask, so no list claims
/// a provider is missing there.
func settingsProviderUncheckedNote(_ names: [String]) -> String {
  let shown = names.count > 2 ? "\(names.count) computers" : names.joined(separator: ", ")
  return "Not checked: \(shown)"
}

/// The name line of a provider, as the desktop's tile draws it
/// (`ProviderTileView`): the name, a quiet Preview, and the account count in
/// plain muted text beside it.
struct SettingsProviderNameLine: View {
  let provider: SettingsEverywhereProvider
  var size: CGFloat = 15

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 7) {
      Text(provider.label)
        .font(.system(size: size, weight: .semibold))
        .foregroundStyle(provider.isUnset ? ADEColor.textSecondary : ADEColor.textPrimary)
        .lineLimit(1)
        .layoutPriority(1)
      if provider.preview {
        SettingsProviderPreviewBadge()
      }
      if let word = provider.accountWord {
        Text(word)
          .font(.system(size: 12))
          .foregroundStyle(ADEColor.textMuted)
          .lineLimit(1)
          .fixedSize()
      }
    }
  }
}

/// The desktop's `PreviewChip`: a whisper of a hairline capsule.
struct SettingsProviderPreviewBadge: View {
  var onBanner = false
  var light = false

  var body: some View {
    let ink: Color = onBanner
      ? (light ? Color.black.opacity(0.62) : Color.white.opacity(0.85))
      : ADEColor.textMuted
    Text("Preview")
      .font(.system(size: 10.5, weight: .medium))
      .foregroundStyle(ink)
      .padding(.horizontal, 6)
      .padding(.vertical, 1.5)
      .background(
        Capsule(style: .continuous)
          .fill(onBanner ? (light ? Color.white.opacity(0.5) : Color.white.opacity(0.14)) : Color.clear)
      )
      .overlay(
        Capsule(style: .continuous)
          .strokeBorder(onBanner ? ink.opacity(0.45) : ADEColor.textMuted.opacity(0.55), lineWidth: 0.5)
      )
      .fixedSize()
  }
}

/// The line under a provider's name: what the person has to do, or that it
/// is not set up, or that the computers are still being asked.
private struct SettingsProviderStateLine: View {
  let provider: SettingsEverywhereProvider

  var body: some View {
    if let line = provider.problemLine {
      Text(line.text)
        .font(.system(size: 12.5, weight: .medium))
        .foregroundStyle(line.tone.textColor)
        .lineLimit(2)
        .fixedSize(horizontal: false, vertical: true)
    } else if let detail = provider.cloudDetail, !detail.isEmpty, provider.signedInPlaces.isEmpty {
      Text(detail)
        .font(.subheadline)
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
    } else if provider.isUnset {
      Text("Not set up")
        .font(.system(size: 12.5))
        .foregroundStyle(ADEColor.textMuted)
        .lineLimit(1)
    } else if provider.answeredLive == 0, !provider.checking.isEmpty, provider.signedInPlaces.isEmpty {
      SettingsConnectionPill(text: "Checking your computers…", tone: .neutral)
    }
  }
}

/// One provider in the unified list: the maker's tile, the name with its
/// preview tag and quiet account count, the one thing to do, and each
/// computer it is signed in on, by its colored tile and name.
struct SettingsProviderEverywhereRow: View {
  let provider: SettingsEverywhereProvider
  /// False leaves the trailing chevron out, for a row whose Sign in button
  /// stands beside the link.
  var showsTrailing = true

  var body: some View {
    HStack(spacing: 12) {
      ADEBrandTile(brand: .provider(provider.id), size: 36, dimmed: provider.isUnset)
      VStack(alignment: .leading, spacing: 5) {
        SettingsProviderNameLine(provider: provider)
        SettingsProviderStateLine(provider: provider)
        if !provider.signedInPlaces.isEmpty {
          SettingsProviderComputerChips(places: provider.signedInPlaces)
            .padding(.top, 1)
        }
      }
      .layoutPriority(1)
      Spacer(minLength: 8)
      if showsTrailing { ADESettingsChevron() }
    }
    .padding(.leading, ADEKit.inset)
    .padding(.trailing, showsTrailing ? ADEKit.inset : 0)
    .padding(.vertical, 12)
    .frame(maxWidth: .infinity, minHeight: 58, alignment: .leading)
    .accessibilityElement(children: .combine)
    .accessibilityLabel(settingsProviderAccessibilityText(provider))
  }
}

/// One provider as a card of the wide grid (`EverywhereGrid`): the maker tile,
/// untruncated name + optional Preview badge on line 1, quiet account count
/// underneath so narrow two-column Duo cards never clip names, and the desktop
/// computer tiles below.
struct SettingsProviderEverywhereCard: View {
  let provider: SettingsEverywhereProvider

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(alignment: .top, spacing: 12) {
        ADEBrandTile(brand: .provider(provider.id), size: 36, dimmed: provider.isUnset)
          .padding(.top, 1)
        VStack(alignment: .leading, spacing: 3) {
          HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(provider.label)
              .font(.system(size: 15, weight: .semibold))
              .foregroundStyle(provider.isUnset ? ADEColor.textSecondary : ADEColor.textPrimary)
              .lineLimit(1)
              .layoutPriority(1)
            if provider.preview {
              SettingsProviderPreviewBadge()
            }
          }
          if let word = provider.accountWord {
            Text(word)
              .font(.system(size: 12))
              .foregroundStyle(ADEColor.textMuted)
              .lineLimit(1)
          }
          SettingsProviderStateLine(provider: provider)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
      }
      if !provider.signedInPlaces.isEmpty {
        SettingsProviderComputerChips(places: provider.signedInPlaces)
      }
    }
    .padding(14)
    .frame(maxWidth: .infinity, alignment: .topLeading)
    .contentShape(Rectangle())
    .accessibilityElement(children: .combine)
    .accessibilityLabel(settingsProviderAccessibilityText(provider))
  }
}

/// The account's API keys among the providers, drawn as their row
/// (`SettingsProviderEverywhereRow`) or their card (`SettingsProviderEverywhereCard`).
struct SettingsApiKeysTile: View {
  static let title = "API keys"

  let keyCount: Int
  var isCard = false

  private var subtitle: String {
    switch keyCount {
    case 0: return "OpenAI-compatible and more"
    case 1: return "1 key"
    default: return "\(keyCount) keys"
    }
  }

  var body: some View {
    HStack(alignment: isCard ? .top : .center, spacing: 12) {
      ADESettingsIconTile(symbol: "key.fill", tint: .violet, size: 36, solid: true)
        .padding(.top, isCard ? 1 : 0)
      VStack(alignment: .leading, spacing: isCard ? 3 : 5) {
        Text(Self.title)
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
        Text(subtitle)
          .font(.subheadline)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      if !isCard { ADESettingsChevron() }
    }
    .padding(.horizontal, isCard ? 14 : ADEKit.inset)
    .padding(.vertical, isCard ? 14 : 12)
    .frame(maxWidth: .infinity, minHeight: isCard ? nil : 58, alignment: .leading)
    .contentShape(Rectangle())
    .accessibilityElement(children: .combine)
    .accessibilityLabel("\(Self.title), \(subtitle)")
  }
}

private func settingsProviderAccessibilityText(_ provider: SettingsEverywhereProvider) -> String {
  var parts = [provider.label]
  if provider.preview { parts.append("preview") }
  if let word = provider.accountWord { parts.append(word) }
  if let line = provider.problemLine { parts.append(line.text) }
  else if let detail = provider.cloudDetail, provider.signedInPlaces.isEmpty { parts.append(detail) }
  let names = provider.signedInPlaces.map(\.computer.name)
  if !names.isEmpty { parts.append("\(provider.isOpenCode ? "Ready" : "Signed in") on \(names.joined(separator: ", "))") }
  return parts.joined(separator: ", ")
}

/// Every computer a provider is signed in on, as the desktop draws them
/// (`ComputerTile` in `AccountPlaces.tsx`): the computer's colored tile and
/// its name in plain text, no box around the name. They wrap on a narrow
/// iPhone instead of cutting a name in half.
struct SettingsProviderComputerChips: View {
  let places: [SettingsEverywhereProvider.Place]

  var body: some View {
    LaneChipFlowLayout(spacing: 10, lineSpacing: 5) {
      ForEach(places) { place in
        HStack(spacing: 4) {
          SettingsMachineIdentityTile(
            colorKey: place.computer.identityColorKey,
            symbol: place.computer.symbol,
            dimmed: place.lastKnown,
            isCloud: place.computer.kind == .cloud
          )
          Text(place.computer.name)
            .font(.system(size: 11.5))
            .foregroundStyle(place.lastKnown ? ADEColor.textMuted : ADEColor.textSecondary)
            .lineLimit(1)
            .truncationMode(.middle)
            .frame(maxWidth: 150, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
    }
    .accessibilityHidden(true)
  }
}

// MARK: - Machine identity (desktop `MachineIdentity.tsx`)

/// The desktop's machine colors (`MACHINE_COLORS`): Indigo, Teal, Amber,
/// Pink, Sky, Lime, Orange. Distinct in dark and light, and none reads as an
/// error or a warning.
let settingsMachineColors: [UInt32] = [0x7C83FF, 0x2BC4B4, 0xE8A33D, 0xE26FB1, 0x3AA8E8, 0x8FC93A, 0xF08A4B]

/// A machine's color from its stable key, by the desktop's own FNV-1a hash
/// (`defaultMachineColor`), so one computer wears one color on every device.
func settingsMachineColor(_ key: String) -> Color {
  settingsProviderHexColor(settingsMachineColors[Int(settingsMachineColorHash(key) % UInt32(settingsMachineColors.count))])
}

/// FNV-1a over the key's UTF-16 code units, as `hashKey` in
/// `MachineIdentity.tsx` runs it over `charCodeAt`.
func settingsMachineColorHash(_ key: String) -> UInt32 {
  var hash: UInt32 = 2_166_136_261
  for unit in key.utf16 {
    hash ^= UInt32(unit)
    hash = hash &* 16_777_619
  }
  return hash
}

func settingsProviderHexColor(_ hex: UInt32, _ alpha: Double = 1) -> Color {
  Color(
    red: Double((hex >> 16) & 0xFF) / 255,
    green: Double((hex >> 8) & 0xFF) / 255,
    blue: Double(hex & 0xFF) / 255,
    opacity: alpha
  )
}

/// A computer's tile (`MachineAvatar`, `ComputerTile`): its device glyph in
/// the machine's own color on a faint wash of it. The cloud wears its own
/// mark: the violet-to-sky gradient cloud.
struct SettingsMachineIdentityTile: View {
  let colorKey: String
  let symbol: String
  var size: CGFloat = 15
  var dimmed = false
  var isCloud = false

  /// The cloud's colors (`CloudMark brand`).
  static let cloudGradient = LinearGradient(
    colors: [settingsProviderHexColor(0xA855F7), settingsProviderHexColor(0x6366F1), settingsProviderHexColor(0x38BDF8)],
    startPoint: .topLeading,
    endPoint: .bottomTrailing
  )

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: size * 0.27, style: .continuous)
    Group {
      if isCloud {
        shape
          .fill(LinearGradient(
            colors: [settingsProviderHexColor(0xA855F7, 0.16), settingsProviderHexColor(0x38BDF8, 0.12)],
            startPoint: .topLeading,
            endPoint: .bottomTrailing
          ))
          .overlay(shape.strokeBorder(settingsProviderHexColor(0x8B5CF6, 0.30), lineWidth: 0.75))
          .overlay(
            Image(systemName: "cloud.fill")
              .font(.system(size: size * 0.58, weight: .semibold))
              .foregroundStyle(Self.cloudGradient)
          )
      } else {
        let color = settingsMachineColor(colorKey)
        shape
          .fill(color.opacity(0.10))
          .overlay(shape.strokeBorder(color.opacity(0.22), lineWidth: 0.75))
          .overlay(
            Image(systemName: symbol)
              .font(.system(size: size * 0.6, weight: .semibold))
              .foregroundStyle(color)
          )
      }
    }
    .frame(width: size, height: size)
    .saturation(dimmed ? 0.35 : 1)
    .opacity(dimmed ? 0.55 : 1)
    .accessibilityHidden(true)
  }
}

// MARK: - Agent presets

/// The Custom harnesses the account saved: any harness on a model the person
/// already pays for. They are made on the desktop and saved to the account, so
/// the phone shows them and says where they come from.
struct SettingsCustomProvidersSection: View {
  @ObservedObject var model: SettingsEverywhereProvidersModel
  let retry: () -> Void

  var body: some View {
    ADESettingsSection(
      "Agent presets",
      hint: "Save an agent and model together for use across your computers.",
      symbol: "slider.horizontal.3",
      tint: .teal
    ) {
      if let error = model.presetsError {
        SettingsReadErrorCard(title: "Couldn't load agent presets", message: error, retry: retry)
      }
      if let presets = model.presets, !presets.isEmpty {
        ADESettingsRows {
          ForEach(presets) { preset in SettingsCustomProviderRow(preset: preset) }
        }
      } else if model.presetsError == nil {
        if model.presets == nil, !model.presetsUnsupported {
          ADELoadingStateView(title: "Reading your agent presets…").adeKitCard(padding: nil)
        } else {
          ADEEmptyStateView(
            symbol: "slider.horizontal.3",
            title: "None saved yet",
            message: "Create an agent preset on your computer in Settings › Providers › Agent presets. It syncs across your computers."
          )
        }
      }
    }
  }
}

/// One saved Custom provider: its mark, its name, the harness and model it
/// runs, and whether the computer still holds what it needs.
struct SettingsCustomProviderRow: View {
  let preset: SyncMachineInventoryPreset

  var body: some View {
    let harness = workHarnessPresetBodyLabel(preset.harness)
    let modelName = workPrettyModelNameFromId(preset.model) ?? preset.model
    HStack(spacing: 12) {
      WorkHarnessPresetMark(logo: preset.logo, accentColor: preset.accentColor, size: 36)
      VStack(alignment: .leading, spacing: 2) {
        Text(preset.name)
          .font(.system(size: 15, weight: .medium))
          .foregroundStyle(preset.bound ? ADEColor.textPrimary : ADEColor.textSecondary)
          .lineLimit(1)
        Text("\(harness) · \(modelName)")
          .font(.system(size: 12.5))
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(2)
          .fixedSize(horizontal: false, vertical: true)
      }
      .layoutPriority(1)
      Spacer(minLength: 8)
      SettingsConnectionPill(
        text: preset.bound ? "Ready" : "Needs sign-in",
        tone: preset.bound ? .ok : .warn
      )
      .layoutPriority(2)
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 11)
    .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
    .accessibilityElement(children: .combine)
    .accessibilityLabel("\(preset.name), \(harness), \(modelName), \(preset.bound ? "ready" : "needs sign-in")")
  }
}

// MARK: - One provider's page

/// One provider on every computer, on one page: what it is on each of them,
/// the sign-in this phone can run where it can, the logins of Claude and Codex
/// with their smart switching, and the account's sign-ins.
///
/// Provider-first, as the desktop's `ProviderDetailPage` is: the page is about
/// the provider, and the computers are rows inside it. The maker's banner
/// (`ProviderHero`) carries the name, so the bar carries no second copy of it.
struct SettingsProviderDetailPage: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  let syncService: SyncService
  let provider: SettingsEverywhereProvider
  @ObservedObject var logins: ProviderLoginsModel
  @ObservedObject var model: SettingsEverywhereProvidersModel
  /// The computers the list reads, so Re-check asks the same ones.
  var computers: [SettingsProviderComputer] = []
  var cloudOffered = false
  let onChanged: () -> Void
  @EnvironmentObject private var fleet: MachineFleet
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  @StateObject private var directory = ProviderAccountsMachineDirectory()
  /// Pin the chosen target. A disconnect must never move account actions
  /// to the first available computer.
  @State private var accountsComputer: SettingsProviderComputer?
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @State private var signingIn = false
  /// Antigravity's open sheet, with the connection it started on.
  @State private var antigravityRoute: AntigravitySheetRoute?
  /// OpenCode's open sign-in sheet, with the connection it started on.
  @State private var openCodeRoute: OpenCodeSignInRoute?
  /// The computer that still holds an OpenCode sign-in from before API keys.
  @State private var openCodeOldSignIn: String?
  @State private var usage: SettingsProviderHeroUsage?
  @State private var modelsExpanded = false
  @State private var modelQuery = ""
  @State private var savingProject = false
  /// The account's keys, for the computer menu's one line on each computer.
  @StateObject private var accountKeys = AccountProviderKeysStore()
  /// Goes up when a key changed on this page, so the menu reads it again.
  @State private var accountKeysEpoch = 0
  /// What the open computer's section knows better than the status: whether it
  /// runs on a key, or Antigravity's account.
  @State private var openSummary: (computerId: String, text: String)?
  @State private var toast: ADEToastMessage?

  private var brand: SettingsProviderBrand { .of(provider.id) }
  private var kind: WorkProviderSignInKind { workProviderSignInKind(provider.id) }
  private var projectLink: SettingsProviderComputer? {
    provider.places.first { $0.computer.kind == .projectLink }?.computer
      ?? provider.checking.first { $0.kind == .projectLink }
      ?? provider.unchecked.first { $0.kind == .projectLink }
  }
  private var workspaceOwnerName: String { projectLink?.name ?? syncService.machineDisplayName }
  /// The phone can start this provider's sign-in on the computer it drives.
  private var canSignIn: Bool {
    projectLink?.id == (syncService.workspaceMachineKey ?? "open-checkout") &&
      kind != .settings && syncService.canInvokeRemoteAction(settingsProviderSignInAction(kind))
  }
  /// Claude and Codex keep several logins on one computer, with one of them
  /// taking new chats. Every other provider has one.
  private var multiAccount: ProviderAccountProvider? { ProviderAccountProvider(rawValue: provider.id) }
  /// The page is about one chosen computer: Claude and Codex, Antigravity with
  /// its one sign-in on each computer, and OpenCode's model provider accounts.
  private var machineFirst: Bool { provider.isPerComputer }
  private var nativeAccountKeyProvider: NativeApiKeyProvider? { NativeApiKeyProvider(settingsProviderId: provider.id) }
  private var isOpenCode: Bool { provider.isOpenCode }
  private var offForProject: Bool { model.disabled.contains(provider.id) }
  /// Optional override host for DEBUG fixture previews of the native API key section.
  var previewAccountKeyHost: ProviderAccountsHost? = nil
  var previewMachineOptions: [IntegrationMachineOption]? = nil

  var body: some View {
    // The banner carries the name, so the bar shows none: no second, plain
    // copy of it above the banner. VoiceOver and the back button keep it.
    ADESettingsPage(title: provider.label, showsBarTitle: false) {
      // On the page's content only: the bar's Close keeps the color it has on
      // every other settings page.
      Group {
        if machineFirst {
          machineDetails(multiAccount)
        } else {
          hero
          if let nativeKey = nativeAccountKeyProvider {
            let keyTarget = settingsAccountKeyHostAndPlace(
              choices,
              syncService: syncService,
              fleet: fleet,
              projectLink: projectLink,
              cloudOffered: cloudOffered,
              fallbackName: workspaceOwnerName,
              previewHost: previewAccountKeyHost
            )
            SettingsProviderNativeApiKeySection(
              provider: nativeKey,
              host: keyTarget.host,
              place: keyTarget.place,
              machineOptions: apiKeyMachineOptions,
              store: accountKeys,
              onToast: { toast = $0 },
              onChanged: keysChanged
            )
          }
          if cloudOffered, let item = provider.catalog {
            #if DEBUG
            SettingsCloudProviderAccess(
              syncService: syncService,
              provider: item,
              fixtureSignIns: previewAccountKeyHost != nil
                ? (try? JSONDecoder().decode(CloudAccountSignIns.self, from: Data(#"{"signIns":[],"unknown":false,"carried":{}}"#.utf8)))
                : nil
            )
            #else
            SettingsCloudProviderAccess(syncService: syncService, provider: item)
            #endif
          }
          computerStatus
          projectSection
          modelsSection(models: provider.models.isEmpty ? catalogModels : provider.models)
          if let projectLink, syncService.connectionState == .connected, let projectId = syncService.activeProjectId {
            SettingsProviderStartingContextSection(
              providerId: provider.id,
              providerLabel: provider.label,
              computerId: projectLink.id,
              projectId: projectId,
              host: syncService
            )
          }
          if projectLink != nil {
            ProviderMachineSignIns(
              model: logins, provider: provider.id, machineName: workspaceOwnerName,
              cloudOn: syncService.cloudAvailable && syncService.cloudSupported
            )
          }
        }
      }
      .tint(brand.accent)
    }
    .adeToast($toast)
    .task(id: provider.id) {
      if projectLink != nil && !machineFirst { await loadUsage() }
    }
    .task(id: accountKeysToken) {
      guard machineFirst || nativeAccountKeyProvider != nil else { return }
      await accountKeys.load(using: accountApiKeyHost)
    }
    .sheet(isPresented: $signingIn) {
      makeProviderSignInSheet(
        provider: provider,
        machineName: workspaceOwnerName,
        syncService: syncService,
        onDone: onChanged
      )
    }
    // On the page: neither a reconnect nor another chosen computer closes it.
    .sheet(item: $antigravityRoute) { AntigravitySheet(route: $0) }
    .sheet(item: $openCodeRoute) { OpenCodeSignInSheet(route: $0, syncService: syncService) }
  }

  @ViewBuilder
  private var computerStatus: some View {
    if computers.contains(where: { $0.kind != .cloud }) {
      ADESettingsSection("On your computers", trailing: { recheckButton }) {
        ADESettingsRows {
          ForEach(provider.places.filter { $0.computer.kind != .cloud }) { place in placeRow(place) }
          ForEach(provider.unchecked) { computer in uncheckedRow(computer) }
          ForEach(provider.checking.filter { checking in !provider.places.contains { $0.id == checking.id } }) { computer in
            ADESettingsLoadingRow(title: "Checking \(computer.name)…")
          }
        }
      }
    } else if provider.catalog == nil {
      ADESettingsNotice(message: "Connect a computer to set up \(provider.label).", tone: .neutral)
    }
    if cloudOffered, logins.supported, let status = logins.status,
       status.provider(provider.id)?.carry == "carried" {
      ADESettingsRows {
        NavigationLink {
          ProviderCloudProviderPage(model: logins, provider: provider.id)
        } label: {
          ProviderCloudProviderRow(tile: providerCloudTile(provider.id, status: status))
        }
        .buttonStyle(ADEKitRowButtonStyle())
      }
    }
  }

  private var catalogModels: [SettingsAiStatus.ModelDescriptor] {
    guard let item = provider.catalog else { return [] }
    return item.models.map { .init(id: $0.id, label: $0.displayName, isDefault: $0.id == item.defaultModelId) }
  }

  // MARK: Hero

  private var hero: some View {
    SettingsProviderHeroBanner(
      providerId: provider.id,
      title: provider.label,
      preview: provider.preview,
      status: provider.answeredLive == 0 ? nil : heroStatus,
      chips: [provider.runtimeVersion.map(settingsProviderVersionLabel)].compactMap { $0 },
      summary: provider.answeredLive == 0 && provider.signedInPlaces.isEmpty ? provider.cloudDetail : summaryLine,
      usage: usage,
      dimmed: provider.isUnset || offForProject,
      action: heroAction
    )
  }

  /// The one Sign in the banner offers: on the computer this phone drives,
  /// when that is where the sign-in is missing.
  private var heroAction: SettingsProviderHeroBanner.Action? {
    guard canSignIn, let problem = provider.liveProblem, problem.computer.kind == .projectLink else { return nil }
    return .init(
      title: provider.signsInAgain ? "Sign in again" : "Sign in",
      accessibility: "Sign in to \(provider.label) on \(problem.computer.name)",
      run: { signingIn = true }
    )
  }

  /// The banner's state chip, in the desktop's words.
  private var heroStatus: (text: String, tone: ADEKitTone, checking: Bool) {
    if offForProject { return ("Off", .neutral, false) }
    if let problem = provider.liveProblem {
      return (provider.signsInAgain ? "Sign in again" : "Sign in needed", problem.state == .attention ? .crit : .warn, false)
    }
    if !provider.signedInPlaces.isEmpty { return ("Ready", .ok, false) }
    if provider.answeredLive == 0 {
      return provider.checking.isEmpty ? ("Not checked", .warn, false) : ("Checking…", .neutral, true)
    }
    if provider.isUnset { return ("Not set up", .neutral, false) }
    return ("No sign-in found", .warn, false)
  }

  /// "2 accounts · 3 computers + DAEX Cloud", or what it needs.
  private var summaryLine: String {
    var parts: [String] = []
    if let word = provider.accountWord { parts.append(word) }
    let own = provider.ownSignedInPlaces.count
    if own > 0 {
      parts.append("\(own) computer\(own == 1 ? "" : "s")"
        + (provider.readyOnCloud ? " + \(Brand.cloudName)" : ""))
    } else if provider.readyOnCloud {
      parts.append(Brand.cloudName)
    }
    if let problem = provider.liveProblem {
      parts.append("\(provider.signsInAgain ? "Sign in again" : "Needs sign-in") on \(problem.computer.name)")
    }
    if parts.isEmpty {
      if provider.answeredLive == 0 {
        return provider.checking.isEmpty ? "Re-check your computers to see sign-ins." : "Checking your computers…"
      }
      parts.append(provider.isUnset
        ? "Not on your computers yet"
        : "No sign-in found on your computers")
    }
    return parts.joined(separator: " · ")
  }

  /// This provider's slice of the account's last 30 days, from every
  /// computer. Best effort: a host without the read, or with nothing for
  /// this provider, leaves the banner without its panel.
  private func loadUsage() async {
    guard syncService.supportsRemoteAction("usage.getAdeStats"),
          let stats = try? await syncService.fetchAdeUsageStats(preset: "30d", scope: "account") else { return }
    usage = SettingsProviderHeroUsage.from(stats, providerId: provider.id)
  }

  // MARK: Re-check

  /// Asks every live computer to look at its providers again, not to repeat
  /// what it last saw (`ai.getStatus` with `force: true`).
  private var recheckButton: some View {
    Button(action: recheck) {
      HStack(spacing: 5) {
        if model.reprobing && ADEMotion.allowsAnimation(reduceMotion: reduceMotion, scenePhase: scenePhase) {
          ProgressView().controlSize(.mini)
        } else {
          Image(systemName: "arrow.clockwise")
            .font(.system(size: 11, weight: .bold))
        }
        Text(model.reprobing ? "Checking…" : "Re-check")
      }
    }
    .buttonStyle(ADEKitButtonStyle())
    .disabled(model.reprobing || computers.allSatisfy { !$0.isLive })
    .accessibilityLabel(model.reprobing ? "Checking each computer" : "Re-check \(provider.label) on each computer")
  }

  private func recheck() {
    guard !model.reprobing else { return }
    Task {
      await model.load(computers: computers, syncService: syncService, fleet: fleet, force: true, reprobe: true)
    }
  }

  /// What keeps the provider itself from running on a live computer. Each
  /// account says how its own sign-in is.
  private func providerProblem(on computer: SettingsProviderComputer) -> SettingsProviderProblem? {
    guard computer.isLive, let read = model.read(for: computer.id) else { return nil }
    let row = read.status.flatMap {
      SettingsProviderRow.row(
        provider: provider.id, status: $0, disabled: computer.kind == .projectLink ? model.disabled : []
      )
    }
    return SettingsProviderProblem.find(label: provider.label, computerName: computer.name, row: row, readError: read.error)
  }

  private func report(_ text: String?, for computerId: String) {
    if let text {
      openSummary = (computerId, text)
    } else if openSummary?.computerId == computerId {
      openSummary = nil
    }
  }

  // MARK: Project

  /// The workspace owner's provider toggle (`ai.disabledProviders`, computer-wide
  /// across projects on that computer) plus the open project's compaction rule.
  @ViewBuilder
  private var projectSection: some View {
    if let projectLink, projectLink.id == (syncService.workspaceMachineKey ?? "open-checkout"),
       syncService.connectionState == .connected, syncService.activeProjectId != nil,
       syncService.supportsRemoteAction("ai.updateConfig"),
       model.disabledLoaded {
      ADESettingsSection("Preferences", symbol: "slider.horizontal.3", tint: .teal) {
        ADESettingsRows {
          ADESettingsToggleRow(
            title: "Enabled on \(workspaceOwnerName)",
            hint: offForProject
              ? "New chats on \(workspaceOwnerName) can't use \(provider.label)."
              : "Turn off to keep \(provider.label) out of new chats on \(workspaceOwnerName).",
            isOn: Binding(get: { !offForProject }, set: { setEnabled($0) }),
            tint: brand.accent,
            disabled: savingProject
          )
          projectCompactionRow
        }
      }
    }
  }

  private var projectCompactionRow: some View {
    let key = provider.id.lowercased()
    let defaultMode = key == "claude" ? "ask" : "never"
    let current = model.compaction[key]?.idleMode ?? defaultMode
    let label: String = {
      switch current {
      case "always": return "Always"
      case "ask": return "Ask first"
      default: return "Never"
      }
    }()
    return ADESettingsRow(
      title: "Compact idle chats",
      hint: "Offer or run context compaction when a chat sits idle"
    ) {
      ADEMenu {
        ForEach([("ask", "Ask first"), ("always", "Always"), ("never", "Never")], id: \.0) { value, title in
          Button {
            setIdleCompaction(value)
          } label: {
            if current == value {
              Label(title, systemImage: "checkmark")
            } else {
              Text(title)
            }
          }
        }
      } label: {
        ADESettingsMenuLabel(text: label)
      }
      .disabled(savingProject)
    }
  }

  private func setIdleCompaction(_ mode: String) {
    guard !savingProject else { return }
    let key = provider.id.lowercased()
    let previous = model.compaction
    var entry = previous[key] ?? SettingsProjectCompaction()
    entry.idleMode = mode
    var next = previous
    next[key] = entry
    model.setCompaction(next)
    savingProject = true
    let id = provider.id
    Task {
      defer { savingProject = false }
      let result = await SettingsPageCopy.commit(
        failure: "Couldn't save compaction setting.",
        on: workspaceOwnerName,
        revert: { _ in model.setCompaction(previous) }
      ) {
        try await syncService.setProjectProviderCompaction(id, settings: entry)
      }
      if let result { toast = result }
    }
  }

  private func setEnabled(_ enabled: Bool) {
    let previous = model.disabled
    guard !savingProject, previous.contains(provider.id) == enabled else { return }
    var next = previous
    if enabled { next.remove(provider.id) } else { next.insert(provider.id) }
    model.setDisabled(next)
    savingProject = true
    let id = provider.id
    let label = provider.label
    let expectedMachineKey = syncService.workspaceMachineKey
    let expectedProjectId = syncService.activeProjectId
    let targetName = workspaceOwnerName
    Task {
      defer { savingProject = false }
      let result = await SettingsPageCopy.commit(
        failure: enabled ? "Couldn't turn \(label) on." : "Couldn't turn \(label) off.",
        on: targetName,
        revert: { _ in model.setDisabled(previous) }
      ) {
        // Re-read the freshest disabled list immediately before writing so
        // concurrent changes to sibling providers are preserved, and abort if
        // automatic failover moved focus away from the computer the user tapped.
        let latestDisabled = (try? await syncService.fetchProjectChatConfig())?.disabledProviders ?? previous
        guard syncService.workspaceMachineKey == expectedMachineKey,
              syncService.activeProjectId == expectedProjectId else {
          throw NSError(
            domain: "ADESettings",
            code: 1,
            userInfo: [NSLocalizedDescriptionKey: "Active computer changed before saving. Try again."]
          )
        }
        return try await syncService.setProjectProviderDisabled(id, disabled: !enabled, currentDisabled: latestDisabled)
      }
      toast = result ?? ADEToastMessage(text: enabled ? "\(label) is on for \(targetName)" : "\(label) is off for \(targetName)")
    }
  }

  // MARK: Models

  /// The models the computers report for it (`descriptor.models`). A long
  /// list folds to its first few, with a search once it is open, so a
  /// provider with 80 models never turns the page into a list of them.
  @ViewBuilder
  private func modelsSection(models: [SettingsAiStatus.ModelDescriptor]) -> some View {
    if !models.isEmpty {
      let folds = models.count > Self.modelsFolded
      let query = modelQuery.trimmingCharacters(in: .whitespacesAndNewlines)
      let shown: [SettingsAiStatus.ModelDescriptor] = {
        if folds && !modelsExpanded { return Array(models.prefix(Self.modelsFolded)) }
        guard !query.isEmpty else { return models }
        return models.filter {
          $0.label.localizedCaseInsensitiveContains(query) || $0.id.localizedCaseInsensitiveContains(query)
        }
      }()
      ADESettingsSection(
        "Models · \(models.count)",
        symbol: "cpu",
        tint: .violet,
        trailing: {
          if folds {
            Button(modelsExpanded ? "Show fewer" : "Show all \(models.count)") {
              withAnimation(ADEMotion.animation(.snappy(duration: 0.22), reduceMotion: reduceMotion, scenePhase: scenePhase)) {
                modelsExpanded.toggle()
                if !modelsExpanded { modelQuery = "" }
              }
            }
            .buttonStyle(ADEKitButtonStyle())
          }
        }
      ) {
        if folds && modelsExpanded {
          SettingsConnectionSearchField(
            placeholder: "Search \(provider.label) models", text: $modelQuery, clearLabel: "Clear the search"
          )
        }
        if shown.isEmpty {
          ADEEmptyStateView(
            symbol: "magnifyingglass",
            title: "No models match “\(query)”",
            message: "Try a different model name or ID."
          ) {
            Button("Clear the search") { modelQuery = "" }
              .buttonStyle(ADEKitButtonStyle())
          }
        } else {
          SettingsLazyRows(items: shown, id: \.id) { descriptor in
            modelRow(descriptor)
          }
        }
      }
    }
  }

  private static let modelsFolded = 6

  private func modelRow(_ descriptor: SettingsAiStatus.ModelDescriptor) -> some View {
    let isDefault = descriptor.isDefault == true
    let detail = Self.modelDetail(descriptor.description)
    // The page names the provider, so its prefix only pushed the id into "…".
    let id = descriptor.id.split(separator: "/", maxSplits: 1).last.map(String.init) ?? descriptor.id
    return HStack(alignment: .firstTextBaseline, spacing: 8) {
      VStack(alignment: .leading, spacing: 2) {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
          Text(descriptor.label)
            .font(.system(size: 14.5, weight: isDefault ? .semibold : .regular))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
          if isDefault {
            Image(systemName: "star.fill")
              .font(.system(size: 10, weight: .semibold))
              .foregroundStyle(brand.accent)
              .accessibilityHidden(true)
          }
        }
        if let detail {
          Text(detail)
            .font(.system(size: 12))
            .foregroundStyle(ADEColor.textMuted)
            .lineLimit(2)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
      .layoutPriority(1)
      Spacer(minLength: 8)
      if id != descriptor.label {
        Text(id)
          .font(.adeMono(11))
          .foregroundStyle(ADEColor.textMuted)
          .lineLimit(1)
          .truncationMode(.middle)
          .frame(maxWidth: 150, alignment: .trailing)
      }
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 10)
    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
    .accessibilityElement(children: .combine)
    .accessibilityLabel(isDefault ? "\(descriptor.label), default" : descriptor.label)
  }

  /// A model's own description. The host fills an empty one with "anthropic
  /// (CLI)", the same internal words on every row, which says nothing here.
  private static func modelDetail(_ raw: String?) -> String? {
    guard let detail = nonEmptyTrimmed(raw) else { return nil }
    return detail.range(of: #"^\S+ \((CLI|API/local)\)$"#, options: .regularExpression) == nil ? detail : nil
  }

  // MARK: One computer's row

  @ViewBuilder
  private func placeRow(_ place: SettingsEverywhereProvider.Place) -> some View {
    let line = placeLine(place)
    if place.computer.kind == .projectLink, canSignIn, !place.state.isUnset, !place.lastKnown {
      computerRow(place.computer, line: line, showsChevron: false) {
        Button(place.state == .connected ? "Sign in again" : "Sign in") { signingIn = true }
          .buttonStyle(ADEKitButtonStyle())
          .fixedSize()
          .accessibilityLabel("Sign in to \(provider.label) on \(place.computer.name)")
      }
    } else {
      computerRow(place.computer, line: line, showsChevron: false) { EmptyView() }
    }
  }

  /// A computer nobody could ask. Never "not signed in": nobody asked it.
  private func uncheckedRow(_ computer: SettingsProviderComputer) -> some View {
    let text = computer.kind == .offline ? "Offline · not checked" : "Couldn't read it"
    return computerRow(computer, line: (text, .neutral), showsChevron: false) { EmptyView() }
  }

  private func computerRow<Control: View>(
    _ computer: SettingsProviderComputer,
    line: (text: String, tone: ADEKitTone),
    showsChevron: Bool,
    @ViewBuilder control: () -> Control
  ) -> some View {
    HStack(spacing: 12) {
      SettingsMachineIdentityTile(
        colorKey: computer.identityColorKey,
        symbol: computer.symbol,
        size: 36,
        dimmed: !computer.isLive && computer.kind != .cloud,
        isCloud: computer.kind == .cloud
      )
      VStack(alignment: .leading, spacing: 2) {
        Text(computer.name)
          .font(.system(size: 15, weight: .medium))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
        Text(line.text)
          .font(.system(size: 12.5))
          .foregroundStyle(line.tone.textColor)
          .lineLimit(2)
          .truncationMode(.middle)
          .fixedSize(horizontal: false, vertical: true)
      }
      .layoutPriority(1)
      Spacer(minLength: 8)
      control()
      if showsChevron { ADESettingsChevron() }
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 11)
    .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
    .accessibilityElement(children: .combine)
    .accessibilityLabel("\(computer.name), \(line.text)")
  }

  /// What one computer says about this provider, in that place's own words.
  private func placeLine(_ place: SettingsEverywhereProvider.Place) -> (text: String, tone: ADEKitTone) {
    switch place.computer.kind {
    case .cloud:
      if provider.id == "claude", !CloudPlan.isOn(provider.id) { return ("Not shared. Sign in on each cloud computer", .neutral) }
      return (streamerMode && place.account != nil ? place.state.label : place.fact ?? place.state.label, place.state == .connected ? .ok : .warn)
    case .offline:
      // Offline is never worded as "not signed in": nobody asked it.
      return (place.state == .connected ? "Offline · last known" : "Offline", .neutral)
    case .projectLink, .live:
      if place.lastKnown { return ("Checking… · last known", .neutral) }
      switch place.state {
      case .connected:
        return (streamerMode ? "Signed in" : place.account.map { "Signed in · \($0)" } ?? "Signed in", .ok)
      case .attention:
        return (place.fact ?? "Sign in again", .crit)
      case .signIn:
        return ("Not signed in", .warn)
      case .unknown:
        return ("\(Brand.name) can't tell from here", .neutral)
      case .notInstalled:
        return ("Not downloaded", .neutral)
      case .disabled:
        return ("Off for this project", .neutral)
      }
    }
  }

  // MARK: Accounts and smart switching

  private var choices: [SettingsProviderComputer] {
    computers.filter { $0.kind != .cloud || cloudOffered }
  }

  private var selectedComputer: SettingsProviderComputer? {
    guard let pinned = accountsComputer else {
      return defaultSelectedProviderComputer(from: choices)
    }
    if let match = choices.first(where: { $0.id == pinned.id }) { return match }
    if let key = pinned.colorKey, let match = choices.first(where: { $0.colorKey == key }) { return match }
    if pinned.id == "open-checkout", let link = choices.first(where: { $0.kind == .projectLink }),
       link.name == pinned.name { return link }
    return nil
  }

  private var selectedId: String? { selectedComputer?.id }

  private var accountApiKeyHost: ProviderAccountsHost? {
    previewAccountKeyHost ?? settingsAccountKeyHost(choices, syncService: syncService, fleet: fleet)
  }

  private var accountKeysToken: String {
    let host = accountApiKeyHost.map { "\(ObjectIdentifier($0))|\($0.providerAccountsConnected)" } ?? "none"
    return "\(provider.id)|\(AccountService.shared.identity?.userId ?? "-")|\(host)|\(accountKeysEpoch)"
  }

  private func keysChanged() {
    accountKeysEpoch += 1
    onChanged()
  }

  private var apiKeyMachineOptions: [IntegrationMachineOption] {
    previewMachineOptions ?? integrationMachineOptions(account: AccountService.shared, syncService: syncService)
  }

  private func accountHost(for computer: SettingsProviderComputer) -> ProviderAccountsHost? {
    settingsAccountHost(computer, syncService: syncService, fleet: fleet)
  }

  private func cloudKeySection(
    _ machines: [IntegrationMachineOption],
    keys: AccountProviderKeysStore? = nil
  ) -> SettingsCloudNativeApiKeySection {
    SettingsCloudNativeApiKeySection(
      syncService: syncService,
      providerId: provider.id,
      catalogProvider: provider.catalog,
      accountKeyHost: accountApiKeyHost,
      machineOptions: machines,
      apiKeys: keys ?? accountKeys,
      onChanged: keysChanged
    )
  }

  @ViewBuilder
  private func machineDetails(_ account: ProviderAccountProvider?) -> some View {
    let selected = selectedComputer
    let scopeMachines = apiKeyMachineOptions
    let openCodeMachine = selected.flatMap { computer in
      scopeMachines.first { computer.kind == .cloud ? $0.isCloud : $0.key == computer.colorKey }
    }
    Group {
      if isOpenCode {
        OpenCodePageHeader()
      } else {
        SettingsProviderHeroBanner(
          providerId: provider.id, title: provider.label, subtitle: selected?.name ?? "Choose a computer"
        )
      }
    }
    .onChange(of: selected?.id, initial: true) {
      if let selected { accountsComputer = selected }
    }

    if choices.count > 1 || selected == nil && !choices.isEmpty {
      machineBar
    }
    if isOpenCode {
      OpenCodePlansSection(
        syncService: syncService, placeName: selected?.name, machine: openCodeMachine,
        oldSignIn: selected != nil && openCodeOldSignIn == selected?.id
      )
    }
    if let selected, selected.kind == .cloud {
      if isOpenCode {
        SettingsCloudProviderAccess(syncService: syncService, provider: provider.catalog ?? fallbackCloudCatalogProvider(for: provider.id))
        SettingsAgentKeysSection(
          syncService: syncService, agent: .opencode, machineKey: IntegrationWhereScope.cloudKey,
          placeName: Brand.cloudName, machines: scopeMachines, onToast: { toast = $0 }
        )
      } else if provider.id == "copilot" {
        CopilotAccountsSection(
          syncService: syncService,
          machineName: Brand.cloudName,
          machineKey: nil,
          isCloudOverview: true,
          isCloudComputer: false,
          host: accountApiKeyHost,
          machineOptions: scopeMachines,
          cloudTokenSection: { cloudKeySection(scopeMachines, keys: $0) },
          cloudTokenFallback: {
            SettingsCloudProviderAccess(
              syncService: syncService,
              provider: provider.catalog ?? fallbackCloudCatalogProvider(for: provider.id),
              startEditing: true
            )
          },
          onChanged: keysChanged
        )
        SettingsAgentKeysSection(
          syncService: syncService, agent: .copilot, machineKey: IntegrationWhereScope.cloudKey,
          placeName: Brand.cloudName, machines: scopeMachines, onToast: { toast = $0 }
        )
      } else {
        if let plan = CloudPlanProvider(rawValue: provider.id), CloudPlan.showsInSettings(plan) {
          CloudPlanConnection(plan: plan, syncService: syncService).adeKitCard()
        }
        // The key's section sits ABOVE the cloud computers list for every upgraded provider,
        // independent of catalog load. Copilot's is inside its accounts section.
        cloudKeySection(scopeMachines)
      }
      SettingsProviderCloudComputers(
        syncService: syncService,
        provider: account,
        isCopilot: provider.id == "copilot",
        antigravityRoute: $antigravityRoute,
        openCodeRoute: isOpenCode ? $openCodeRoute : nil,
        machineOptions: scopeMachines,
        onChanged: onChanged
      )
      modelsSection(models: catalogModels)
    } else if let selected {
      let host = accountHost(for: selected)
      let isCopilot = provider.id == "copilot"
      let live = host.flatMap { host in
        (isCopilot ? true
          : isOpenCode ? host.supportsProviderAccountsAction("ai.opencodeAccounts")
          : account == nil ? host.supportsProviderAccountsAction(settingsProviderSignInAction(.antigravity))
          : host.supportsProviderAccounts)
          ? host : nil
      }
      let identity = accountsComputer?.identityColorKey ?? selected.identityColorKey
      let known = live.map { directory.machine(id: identity, name: selected.name, host: $0) }
        ?? (isOpenCode && host != nil ? nil : directory.lastKnown(id: identity))
      let targetMachineKey = selected.colorKey ?? selected.fleetKey
      if let problem = providerProblem(on: selected) {
        ADESettingsNotice(
          message: problem.message,
          tone: problem.state == .disabled ? .neutral : .warn,
          actionTitle: model.reprobing ? "Checking…" : "Re-check",
          action: { recheck() }
        )
      }
      if isOpenCode {
        if known != nil {
          OpenCodeComputerSection(
            syncService: syncService,
            machineName: selected.name,
            machineKey: targetMachineKey,
            host: live,
            onSummaryChange: { report($0, for: selected.id) },
            onOldSignInChange: { old in
              if old { openCodeOldSignIn = selected.id } else if openCodeOldSignIn == selected.id { openCodeOldSignIn = nil }
            },
            route: $openCodeRoute,
            onChanged: onChanged
          )
          .id(identity)
        }
      } else if isCopilot {
        CopilotAccountsSection(
          syncService: syncService,
          machineName: selected.name,
          machineKey: targetMachineKey,
          isCloudOverview: false,
          isCloudComputer: false,
          host: live,
          machineOptions: scopeMachines,
          onSummaryChange: { report($0, for: selected.id) },
          onChanged: keysChanged
        )
        .id(identity)
        SettingsAgentKeysSection(
          syncService: syncService, agent: .copilot, machineKey: selected.colorKey,
          placeName: selected.name, machines: scopeMachines, onToast: { toast = $0 }
        )
      } else if account == nil {
        if known != nil {
          AntigravityComputerSection(
            machineName: selected.name,
            machineKey: targetMachineKey,
            isCloudComputer: false,
            host: live,
            machineOptions: scopeMachines,
            onSummaryChange: { report($0, for: selected.id) },
            route: $antigravityRoute,
            onChanged: keysChanged
          )
          .id(identity)
        }
      } else if let account, let machine = known {
        ProviderAccountsInlineSection(
          provider: account,
          machine: machine,
          store: machine.store(for: account),
          machineName: selected.name,
          machineKey: targetMachineKey,
          isCloudComputer: false,
          machineOptions: scopeMachines,
          onSummaryChange: { report($0, for: selected.id) },
          onKeysChanged: keysChanged,
          canChange: live?.canChangeProviderAccounts == true
        )
        .id(identity)
        .disabled(live == nil)
      }
      // The account keeps these, so they stay in reach while the computer is
      // away. Antigravity takes only its own Gemini key or a Google account.
      if let account {
        if let machine = known {
          ProviderAccountSavedKeys(
            syncService: syncService,
            provider: account,
            store: machine.store(for: account),
            host: live,
            keysEpoch: accountKeysEpoch,
            machineKey: selected.colorKey,
            placeName: selected.name,
            machines: scopeMachines,
            onToast: { toast = $0 }
          )
          .id(identity)
        } else {
          SettingsAgentKeysSection(
            syncService: syncService,
            agent: account == .claude ? .claude : .codex,
            machineKey: selected.colorKey,
            placeName: selected.name,
            machines: scopeMachines,
            defaultBlocked: selected.isLive
              ? "Checking the accounts on \(selected.name) first." : "Connect \(selected.name) to check its accounts first.",
            onToast: { toast = $0 }
          )
        }
      }
      if !selected.isLive, !(account == nil && known != nil) {
        ADESettingsNotice(message: provider.id == "copilot"
          ? "\(selected.name) is offline."
          : account == nil
            ? "\(selected.name) is offline. You can sign in when it reconnects."
            : "\(selected.name) is offline. Accounts will be available when it reconnects.", tone: .neutral)
      } else if host != nil, live == nil {
        ADESettingsNotice(message: SettingsPageCopy.updateADE(on: selected.name), tone: .neutral)
      } else if selected.isLive, live == nil {
        ADESettingsNotice(message: account == nil
          ? "Connecting to \(selected.name)…" : "Checking accounts on \(selected.name)…", tone: .neutral)
      }
      if isOpenCode {
        if known == nil { openCodeOtherProviders }
        SettingsAgentKeysSection(
          syncService: syncService, agent: .opencode, machineKey: selected.colorKey,
          placeName: selected.name, machines: scopeMachines, onToast: { toast = $0 }
        )
      }
      if selected.kind == .projectLink { projectSection }
      if selected.isLive, let status = model.read(for: selected.id)?.status {
        modelsSection(models: status.models?[provider.id] ?? [])
      }
      // The inventory is about the open project, and only the project link has one.
      if selected.kind == .projectLink, let host, let projectId = syncService.activeProjectId {
        SettingsProviderStartingContextSection(
          providerId: provider.id,
          providerLabel: provider.label,
          computerId: selected.id,
          projectId: projectId,
          host: host
        )
      }
    } else {
      ADESettingsNotice(message: choices.isEmpty
        ? "Connect a computer to manage \(provider.label)\(account == nil && !isOpenCode ? "" : " accounts")."
        : "This computer is unavailable. Choose another computer above.", tone: .neutral)
      if isOpenCode { openCodeOtherProviders }
    }
  }

  /// API keys belong to the account, so they need no computer.
  private var openCodeOtherProviders: some View {
    ADESettingsSection("Other providers") {
      ADESettingsRows { OpenCodeApiKeysRow(syncService: syncService) }
    }
  }

  private var machineBar: some View {
    let own = choices.filter { $0.kind != .cloud }
    let selected = own.first { $0.id == selectedId }
    // Side by side, both pills take the taller one's height. At the
    // accessibility text sizes half a row can't hold a name, so they stack.
    let layout = dynamicTypeSize.isAccessibilitySize
      ? AnyLayout(VStackLayout(spacing: 8)) : AnyLayout(HStackLayout(spacing: 8))
    return layout {
      if !own.isEmpty {
        ADEMenu {
          ForEach(own) { computer in
            Button { accountsComputer = computer } label: {
              Label(computer.name, systemImage: computer.id == selectedId ? "checkmark" : computer.symbol)
              Text(machineSummary(computer))
            }
          }
        } label: {
          choiceLabel(selected, cloud: false)
        }
        .accessibilityLabel("Choose computer")
      }
      if let cloud = choices.first(where: { $0.kind == .cloud }) {
        Button { accountsComputer = cloud } label: {
          choiceLabel(cloud, cloud: true)
        }
        .buttonStyle(.plain)
      }
    }
    .fixedSize(horizontal: false, vertical: true)
  }

  private func machineSummary(_ computer: SettingsProviderComputer) -> String {
    guard computer.isLive else { return "Offline" }
    guard let place = provider.places.first(where: { $0.id == computer.id }) else {
      return model.read(for: computer.id)?.error == nil ? "Checking…" : "Couldn't read it"
    }
    let shown = computer.id == selectedId && openSummary?.computerId == computer.id ? openSummary?.text : nil
    // Its status says that OpenCode runs, not which model providers are signed in.
    if isOpenCode { return shown ?? (place.state == .connected ? "Ready" : place.state.label) }
    let machineKey = computer.colorKey ?? computer.fleetKey
    return settingsProviderComputerSummary(
      place: place,
      multiAccount: multiAccount != nil,
      openSummary: shown,
      accountKey: NativeApiKeyProvider(settingsProviderId: provider.id).flatMap { accountKeys.summary(for: $0) },
      machineKey: machineKey,
      keptSeparate: apiKeyMachineOptions.contains { $0.key == machineKey && $0.keptSeparate },
      hidesAccount: streamerMode
    )
  }

  private func choiceLabel(_ computer: SettingsProviderComputer?, cloud: Bool) -> some View {
    let active = computer != nil && computer?.id == selectedId
    let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
    return HStack(spacing: 10) {
      if cloud { CloudLogo(size: 18) }
      else if let computer {
        SettingsMachineIdentityTile(colorKey: computer.identityColorKey, symbol: computer.symbol, size: 28)
      } else {
        Image(systemName: "desktopcomputer").font(.system(size: 16, weight: .medium))
          .foregroundStyle(ADEColor.textSecondary)
      }
      VStack(alignment: .leading, spacing: 2) {
        Text(computer?.name ?? "Computers").font(.subheadline.weight(.semibold))
          .lineLimit(1).minimumScaleFactor(0.82).truncationMode(.middle)
        if !cloud, let computer {
          Text(machineSummary(computer)).font(.caption).foregroundStyle(ADEColor.textSecondary)
            .lineLimit(1).minimumScaleFactor(0.82)
        }
      }
    }
    // The menu's chevron sits on the trailing edge, and both sides keep the
    // room it takes: the icon and name stay on the pill's true center.
    .padding(.horizontal, cloud ? 12 : 28)
    .padding(.vertical, 10)
    .frame(maxWidth: .infinity, minHeight: 60, maxHeight: .infinity)
    .overlay(alignment: .trailing) {
      if !cloud {
        Image(systemName: "chevron.down")
          .font(.system(size: 11, weight: .bold))
          .foregroundStyle(ADEColor.textSecondary)
          .padding(.trailing, 12)
      }
    }
    .foregroundStyle(ADEColor.textPrimary)
    .background(active ? brand.accent.opacity(0.14) : ADEColor.recessedBackground, in: shape)
    .overlay(shape.strokeBorder(active ? brand.accent : ADEKit.edge, lineWidth: 1))
    .contentShape(shape)
    .accessibilityAddTraits(active ? .isSelected : [])
  }
}

/// Account-scoped native API key section for non-machine-first providers
/// (Grok Build's xAI API key), mirroring desktop `ProviderApiKeysPanel` for `xai`.
private struct SettingsProviderNativeApiKeySection: View {
  let provider: NativeApiKeyProvider
  let host: ProviderAccountsHost?
  let place: AccountProviderApiKeySheet.Place
  let machineOptions: [IntegrationMachineOption]
  @ObservedObject var store: AccountProviderKeysStore
  let onToast: (ADEToastMessage) -> Void
  let onChanged: () -> Void

  @State private var keySheetMode: KeySheetMode?

  private enum KeySheetMode: Identifiable {
    case add
    case manage(AccountProviderKeySummary)
    var id: String {
      switch self {
      case .add: return "add"
      case .manage(let summary): return "manage:\(summary.id)"
      }
    }
  }

  private var summary: AccountProviderKeySummary? {
    store.summary(for: provider)?.keyInUse(isCloud: place.isCloud)
  }

  private var dismissTargetId: String {
    place.scopeKey ?? place.name
  }

  var body: some View {
    ADESettingsSection("API key", hint: provider.billingNote, symbol: "key.fill", tint: .amber) {
      if let host, !store.unsupported {
        if let error = store.keyReadError(for: provider) {
          ProviderKeyReadNotice(store: store, provider: provider, host: host, message: error)
        }
        ADESettingsRows {
          if store.loading && summary == nil {
            ADESettingsLoadingRow(title: "Checking saved \(provider.keyName)…")
          } else if let summary {
            let whereLabel = summary.whereScope.providerKeyWhereSummary(machines: machineOptions)
            let availableHere = place.isCloud ? summary.availableOnCloud : summary.availableHere
            if availableHere {
              AccountProviderApiKeyCard(
                summary: summary,
                whereLabel: whereLabel,
                activeBadge: place.isCloud && summary.startsCloudChats ? "New Cloud chats" : nil,
                statusNote: summary.isRejected
                  ? nil
                  : place.isCloud
                    ? (summary.startsCloudChats ? "Used for new Cloud chats. Bills API credit, not the Grok or Grok Build plan." : "Off for new Cloud chats. Explicit choices still work.")
                    : (summary.useWhenSignedOut ? "Used when signed out on your computers." : "Manual use only."),
                canSelect: false,
                busy: store.busy,
                canManage: host.canChangeProviderAccounts,
                showsManualOnly: !place.isCloud,
                onTestConnection: host.supportsProviderAccountsAction("ai.testProviderApiKey") ? {
                  Task {
                    if let result = await store.testProviderApiKey(provider: provider, using: host) {
                      onToast(ADEToastMessage(text: result.displayMessage))
                      if result.kind == .ok {
                        ADEHaptics.success()
                        onChanged()
                      }
                    } else if let error = store.errorMessage {
                      onToast(ADEToastMessage(text: error))
                    }
                  }
                } : nil,
                onManage: { openSheet() }
              )
            } else if !store.isMutedDismissed(provider: provider, targetId: dismissTargetId) {
              AccountProviderApiKeyMutedCard(
                summary: summary,
                whereLabel: whereLabel,
                placeName: place.name,
                needsExplicitName: summary.whereScope.needsExplicitName(for: place.scopeKey, in: machineOptions),
                busy: store.busy,
                canUseHere: host.canChangeProviderAccounts && place.scopeKey != nil,
                canManage: host.canChangeProviderAccounts,
                onUseHere: { useHere(summary, host: host) },
                onManage: { openSheet() },
                onDismiss: { store.dismissMuted(provider: provider, targetId: dismissTargetId) }
              )
            } else {
              ADESettingsRow(
                title: summary.label,
                hint: "Off on \(place.name) · \(whereLabel)",
                symbol: "key.fill",
                tint: .slate,
                symbolSize: 32
              ) {
                Button("Manage") { openSheet() }
                  .buttonStyle(ADEKitButtonStyle())
                  .disabled(store.busy || !host.canChangeProviderAccounts)
              }
            }
          } else if store.canAddKey(provider, using: host), host.canChangeProviderAccounts {
            ADESettingsRow(
              title: provider.keyName,
              hint: "Use when signed out on your computers, or choose it for Cloud chats.",
              symbol: "key.fill",
              tint: .amber,
              symbolSize: 32
            ) {
              Button("Add key") { keySheetMode = .add }
                .buttonStyle(ADEKitButtonStyle())
                .disabled(store.busy)
                .accessibilityLabel("Add \(provider.keyNameWithArticle)")
            }
          }
        }
      } else {
        ADESettingsNotice(
          message: "Connect a computer with the latest \(Brand.name) to manage your \(provider.keyName).",
          tone: .neutral
        )
      }
    }
    .sheet(item: $keySheetMode) { mode in
      if let host {
        AccountProviderApiKeySheet(
          provider: provider,
          host: host,
          place: place,
          machineOptions: machineOptions,
          store: store,
          existing: {
            if case .manage(let existing) = mode { return existing }
            return nil
          }(),
          onSaved: { _ in
            onToast(ADEToastMessage(text: "\(provider.keyName) saved"))
            onChanged()
          },
          onRemoved: {
            onToast(ADEToastMessage(text: "\(provider.keyName) removed"))
            onChanged()
          }
        )
      }
    }
  }

  private func openSheet() {
    if let raw = store.summary(for: provider) {
      keySheetMode = .manage(raw)
    } else if store.canAddKey(provider, using: host) {
      keySheetMode = .add
    }
  }

  private func useHere(_ summary: AccountProviderKeySummary, host: ProviderAccountsHost) {
    guard let scopeKey = place.scopeKey else { return }
    Task {
      let nextWhere = summary.whereScope.addingMachine(scopeKey)
      if await store.setWhere(provider: provider, whereScope: nextWhere, using: host) != nil {
        ADEHaptics.success()
        onToast(ADEToastMessage(text: "\(provider.keyName) enabled on \(place.name)"))
        onChanged()
      } else if let error = store.errorMessage {
        onToast(ADEToastMessage(text: error))
      }
    }
  }
}

/// A computer's live connection, for its accounts and keys.
@MainActor
func settingsAccountHost(
  _ computer: SettingsProviderComputer, syncService: SyncService, fleet: MachineFleet
) -> ProviderAccountsHost? {
  guard computer.isLive else { return nil }
  if computer.kind == .projectLink {
    guard computer.id == (syncService.workspaceMachineKey ?? "open-checkout"),
          syncService.providerAccountsConnected else { return nil }
    return syncService
  }
  guard let key = computer.fleetKey, let link = fleet.connection(for: key),
        link.providerAccountsConnected else { return nil }
  return link
}

/// Resolves the exact target `Place` (`name`, `scopeKey`, `isCloud`) matching the
/// answering `ProviderAccountsHost`, so `AccountProviderApiKeySheet` always scopes
/// `availableHere`, `localDiffers`, and default Cloud settings to the same target.
@MainActor
func settingsProviderKeyPlace(
  for host: ProviderAccountsHost?,
  machineName: String,
  syncService: SyncService? = nil
) -> AccountProviderApiKeySheet.Place {
  let sync = syncService ?? SyncMenuSafePublisher.shared.service
  if let hostSync = host as? SyncService {
    let fleetKey = hostSync.workspaceMachineKey
    let isCloud = hostSync.isCloudFleetKey(fleetKey) || hostSync.isADECloudMachineKey(fleetKey)
    let scopeKey = isCloud
      ? IntegrationWhereScope.cloudKey
      : fleetKey.map { AccountService.shared.accountMachineKey(forFleetKey: $0) ?? $0 }
    return .init(name: isCloud ? Brand.cloudName : machineName, scopeKey: scopeKey, isCloud: isCloud)
  }
  if let conn = host as? MachineConnection {
    let isCloud = sync.isCloudFleetKey(conn.machineKey) || sync.isADECloudMachineKey(conn.machineKey)
    let scopeKey = isCloud
      ? IntegrationWhereScope.cloudKey
      : (AccountService.shared.accountMachineKey(forFleetKey: conn.machineKey) ?? conn.machineKey)
    return .init(name: isCloud ? Brand.cloudName : machineName, scopeKey: scopeKey, isCloud: isCloud)
  }
  return .init(name: machineName, scopeKey: nil, isCloud: false)
}

@MainActor
func settingsAccountKeyHostAndPlace(
  _ computers: [SettingsProviderComputer],
  syncService: SyncService,
  fleet: MachineFleet,
  projectLink: SettingsProviderComputer?,
  cloudOffered: Bool,
  fallbackName: String,
  previewHost: ProviderAccountsHost? = nil
) -> (host: ProviderAccountsHost?, place: AccountProviderApiKeySheet.Place) {
  if let previewHost {
    let isCloud = projectLink == nil && cloudOffered
    let place = AccountProviderApiKeySheet.Place(
      name: projectLink?.name ?? (cloudOffered ? Brand.cloudName : fallbackName),
      scopeKey: projectLink?.colorKey ?? (cloudOffered ? IntegrationWhereScope.cloudKey : nil),
      isCloud: isCloud
    )
    return (previewHost, place)
  }
  if syncService.providerAccountsConnected, syncService.supportsRemoteAction("ai.listAccountProviderApiKeys") {
    let place = settingsProviderKeyPlace(
      for: syncService,
      machineName: projectLink?.name ?? fallbackName,
      syncService: syncService
    )
    return (syncService, place)
  }
  for computer in computers where computer.kind != .cloud {
    if let host = settingsAccountHost(computer, syncService: syncService, fleet: fleet),
       host.supportsProviderAccountsAction("ai.listAccountProviderApiKeys") {
      let place = settingsProviderKeyPlace(for: host, machineName: computer.name, syncService: syncService)
      let resolvedScope = place.isCloud ? IntegrationWhereScope.cloudKey : (computer.colorKey ?? place.scopeKey)
      return (host, .init(name: place.name, scopeKey: resolvedScope, isCloud: place.isCloud))
    }
  }
  let isCloud = projectLink == nil && cloudOffered
  return (
    nil,
    .init(
      name: projectLink?.name ?? (cloudOffered ? Brand.cloudName : fallbackName),
      scopeKey: isCloud ? IntegrationWhereScope.cloudKey : projectLink?.colorKey,
      isCloud: isCloud
    )
  )
}

/// A live computer that can read the account's Claude Code, Codex,
/// Antigravity and Grok Build keys. The one this phone drives answers first.
@MainActor
func settingsAccountKeyHost(
  _ computers: [SettingsProviderComputer], syncService: SyncService, fleet: MachineFleet
) -> ProviderAccountsHost? {
  if syncService.providerAccountsConnected, syncService.supportsRemoteAction("ai.listAccountProviderApiKeys") {
    return syncService
  }
  for computer in computers where computer.kind != .cloud {
    if let host = settingsAccountHost(computer, syncService: syncService, fleet: fleet),
       host.supportsProviderAccountsAction("ai.listAccountProviderApiKeys") {
      return host
    }
  }
  return nil
}

/// Why a provider can't run on one computer, whatever its accounts say
/// (desktop `providerProblem`). Nil when there is nothing to do.
struct SettingsProviderProblem: Equatable {
  /// Nil: the computer's status could not be read.
  let state: SettingsProviderState?
  let message: String

  static func find(label: String, computerName: String, row: SettingsProviderRow?, readError: String?) -> SettingsProviderProblem? {
    if let readError {
      return SettingsProviderProblem(state: nil, message: "Couldn't check \(label) on \(computerName). \(readError)")
    }
    guard let row else { return nil }
    switch row.state {
    case .disabled:
      return SettingsProviderProblem(state: .disabled, message: "\(label) is off on \(computerName). New chats there can't use it.")
    case .notInstalled:
      return SettingsProviderProblem(state: .notInstalled, message: "\(label) isn't ready on \(computerName). It isn't downloaded there yet.")
    case .attention:
      // The fact falls back to the account, which is not a reason.
      let reason = row.fact.flatMap { $0 == row.account ? nil : $0 } ?? "Its sign-in is saved, but it can't use it."
      return SettingsProviderProblem(state: .attention, message: "\(label) can't start on \(computerName). \(reason)")
    case .connected, .signIn, .unknown:
      return nil
    }
  }
}

/// The computer menu's one line for a live computer: its accounts, or the key
/// that new chats start on there when nobody is signed in.
func settingsProviderComputerSummary(
  place: SettingsEverywhereProvider.Place,
  multiAccount: Bool,
  openSummary: String?,
  accountKey: AccountProviderKeySummary?,
  machineKey: String?,
  keptSeparate: Bool,
  hidesAccount: Bool
) -> String {
  if place.state == .attention { return "Sign-in expired" }
  if let openSummary { return openSummary }
  // Only a key that new chats start on by themselves says how a signed-out
  // computer runs, and only where the key's own list lets it go.
  let keyWord: String? = {
    guard let accountKey, accountKey.useWhenSignedOut, let machineKey,
          accountKey.whereScope.allowsMachine(machineKey, keptSeparate: keptSeparate) else { return nil }
    return accountKey.isRejected ? "Key rejected" : "API key"
  }()
  if multiAccount {
    if let count = place.inventoryAccounts, count > 0 { return count == 1 ? "1 account" : "\(count) accounts" }
    switch place.state {
    // Nobody is counted there, so what makes it run is the key.
    case .connected: return place.inventoryAccounts == 0 && place.account == nil ? keyWord ?? "Signed in" : "Signed in"
    case .signIn: return keyWord ?? "No accounts"
    default: return "No accounts"
    }
  }
  switch place.state {
  case .connected: return hidesAccount ? "Signed in" : place.account ?? "Signed in"
  case .unknown: return "\(Brand.name) can't tell"
  case .signIn: return keyWord ?? "Not signed in"
  default: return "Not signed in"
  }
}

/// "v2.1.4" from what a host reports ("2.1.4", "v2.1.4", "claude 2.1.4").
func settingsProviderVersionLabel(_ raw: String) -> String {
  let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
  let last = value.split(separator: " ").last.map(String.init) ?? value
  return last.lowercased().hasPrefix("v") ? last : "v\(last)"
}

// MARK: - Starting context card (Desktop `ProviderContextPanel` parity)

struct ProviderContextMeasurementDTO: Decodable, Equatable {
  let firstTurnTokens: Int
  let sampleCount: Int
  let since: String?
  let scope: String?
}

struct ProviderContextItemDTO: Decodable, Equatable, Identifiable {
  let id: String
  let owner: String
  let kind: String
  let label: String
  let source: String?
  let path: String?
  let setIn: String?
  let tokens: Int?
  let sizeKind: String
  let timing: String
  let detail: String?
  let children: [ProviderContextItemDTO]?

  var startingTokens: Int {
    timing == "on-demand" ? 0 : (tokens ?? 0)
  }

  var formattedTokens: String {
    guard let tokens, sizeKind != "unknown" else { return "—" }
    let formatted = adeUsageCompact(tokens)
    return sizeKind == "measured" ? formatted : "≈\(formatted)"
  }

  var timingLabel: String? {
    switch timing {
    case "chat-start": return "Chat start"
    case "on-demand": return "When used"
    default: return nil
    }
  }
}

struct ProviderContextInventoryDTO: Decodable, Equatable {
  let provider: String
  let generatedAt: String?
  let cwd: String?
  let coverage: String
  let coverageNote: String?
  let items: [ProviderContextItemDTO]
  let listedTokens: Int
  let measured: ProviderContextMeasurementDTO?

  var totalTokens: Int {
    measured?.firstTurnTokens ?? listedTokens
  }

  var formattedTotalTokens: String {
    let value = adeUsageCompact(totalTokens)
    return measured != nil ? value : "≈\(value)"
  }

  /// Counts distinct files contributing to starting context (mirrors Desktop `contextFileCount`).
  var fileCount: Int {
    var paths = Set<String>()
    func visit(_ item: ProviderContextItemDTO) {
      let hasChildren = !(item.children ?? []).isEmpty
      let isDirectory = item.kind == "skills"
        || (provider == "claude" && item.kind == "plugin")
        || (item.kind != "instructions" && hasChildren)
      if let path = item.path, !path.isEmpty, !isDirectory {
        paths.insert(path)
      }
      for child in item.children ?? [] { visit(child) }
    }
    for item in items { visit(item) }
    return paths.count
  }

  static func ownerLabel(_ owner: String, providerLabel: String) -> String {
    switch owner {
    case "harness": return "\(providerLabel) itself"
    case "ade": return Brand.name
    case "user": return "Your setup"
    case "project": return "This project"
    default: return owner.capitalized
    }
  }

  static let ownerOrder = ["harness", "ade", "user", "project"]
}

/// Fetches and caches `ai.getProviderContextInventory` for one project on one
/// computer. It names that project's files, so nothing of it may show for
/// another project or another DAEX account.
/// Suppresses cleanly on unsupported or legacy-refusal (`"Choose Claude Code."`) hosts.
@MainActor
final class ProviderContextInventoryStore: ObservableObject {
  enum State: Equatable {
    case idle
    case loading
    case loaded(ProviderContextInventoryDTO)
    case unsupported
    case failed(String)
  }

  private struct Target: Hashable {
    let userId: String?
    let computerId: String
    let projectId: String
    let providerId: String
  }

  private static var cache: [Target: ProviderContextInventoryDTO] = [:]
  @Published private(set) var state: State = .idle

  /// What `state` is about.
  private var target: Target?
  /// Goes up with every load, so a slow answer never replaces a newer one.
  private var loadGeneration = 0
  private let currentUserId: @MainActor () -> String?

  init(currentUserId: @escaping @MainActor () -> String? = { AccountService.shared.identity?.userId }) {
    self.currentUserId = currentUserId
  }

  func load(providerId: String, computerId: String, projectId: String, host: ProviderAccountsHost?, force: Bool = false) async {
    loadGeneration &+= 1
    let generation = loadGeneration
    let wanted = Target(userId: currentUserId(), computerId: computerId, projectId: projectId, providerId: providerId)
    if target != wanted {
      target = wanted
      state = .idle
    }
    guard let host, host.providerAccountsConnected else {
      if let cached = Self.cache[wanted] {
        state = .loaded(cached)
      } else {
        state = .unsupported
      }
      return
    }
    guard host.supportsProviderAccountsAction("ai.getProviderContextInventory") else {
      state = .unsupported
      return
    }
    if !force, let cached = Self.cache[wanted] {
      state = .loaded(cached)
      return
    }
    state = .loading
    let next: State
    do {
      let raw = try await host.runProviderAccountsCommand("ai.getProviderContextInventory", args: ["provider": providerId])
      if raw is NSNull {
        next = .unsupported
      } else {
        let data = try JSONSerialization.data(withJSONObject: raw)
        next = .loaded(try JSONDecoder().decode(ProviderContextInventoryDTO.self, from: data))
      }
    } catch {
      if isUnsupportedProviderActionError(error) {
        next = .unsupported
      } else {
        reportProviderReadFailure(error, op: "starting_context")
        next = .failed(signInFailureMessage(error))
      }
    }
    guard generation == loadGeneration else { return }
    guard wanted.userId == currentUserId() else {
      state = .idle
      return
    }
    if case .loaded(let inventory) = next { Self.cache[wanted] = inventory }
    state = next
  }
}

/// Read-only collapsible "Starting context" card (Desktop `ProviderContextPanel` parity).
/// Hidden automatically on unsupported hosts and legacy `<= v1.2.157` refusals.
struct SettingsProviderStartingContextSection: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  let providerId: String
  let providerLabel: String
  let computerId: String
  let projectId: String
  let host: ProviderAccountsHost
  @StateObject private var store = ProviderContextInventoryStore()
  @State private var expanded = false

  private var taskToken: String {
    "\(AccountService.shared.identity?.userId ?? "-")|\(computerId)|\(projectId)|\(providerId)|\(ObjectIdentifier(host))|\(host.providerAccountsConnected)"
  }

  var body: some View {
    Group {
      switch store.state {
      case .idle, .unsupported:
        EmptyView()
      case .loading:
        ADESettingsRows {
          ADESettingsLoadingRow(title: "Checking starting context…")
        }
      case .failed(let message):
        ADESettingsSection("Starting context", symbol: "square.stack.3d.up", tint: .slate) {
          ADESettingsNotice(
            message: "Couldn't read starting context. \(message)",
            tone: .warn,
            actionTitle: "Try again",
            action: {
              Task { await store.load(providerId: providerId, computerId: computerId, projectId: projectId, host: host, force: true) }
            }
          )
        }
      case .loaded(let inventory):
        loadedCard(inventory)
      }
    }
    .task(id: taskToken) {
      await store.load(providerId: providerId, computerId: computerId, projectId: projectId, host: host)
    }
  }

  private func loadedCard(_ inventory: ProviderContextInventoryDTO) -> some View {
    let files = inventory.fileCount
    let summary = "\(files) \(files == 1 ? "file" : "files") · \(inventory.formattedTotalTokens) tokens"
    return ADESettingsRows {
      DisclosureGroup(isExpanded: $expanded) {
        VStack(alignment: .leading, spacing: 12) {
          HStack(alignment: .center, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
              Text("\(inventory.formattedTotalTokens) tokens")
                .font(.system(size: 14, weight: .semibold).monospacedDigit())
                .foregroundStyle(ADEColor.textPrimary)
              if let note = inventory.coverageNote, !note.isEmpty {
                Text(note)
                  .font(.system(size: 12))
                  .foregroundStyle(ADEColor.textSecondary)
                  .fixedSize(horizontal: false, vertical: true)
              }
            }
            Spacer(minLength: 8)
            Button {
              Task { await store.load(providerId: providerId, computerId: computerId, projectId: projectId, host: host, force: true) }
            } label: {
              Image(systemName: "arrow.clockwise")
            }
            .buttonStyle(ADEKitButtonStyle())
            .accessibilityLabel("Refresh starting context")
          }

          ForEach(ProviderContextInventoryDTO.ownerOrder, id: \.self) { owner in
            let ownerItems = inventory.items.filter { $0.owner == owner }
            if !ownerItems.isEmpty {
              VStack(alignment: .leading, spacing: 6) {
                Text(ProviderContextInventoryDTO.ownerLabel(owner, providerLabel: providerLabel))
                  .font(.system(size: 12, weight: .semibold))
                  .foregroundStyle(ADEColor.textMuted)
                ForEach(ownerItems) { item in
                  contextItemRow(item)
                }
              }
            }
          }
        }
        .padding(.horizontal, ADEKit.inset)
        .padding(.vertical, 12)
      } label: {
        HStack(spacing: 12) {
          ADESettingsIconTile(symbol: "square.stack.3d.up", tint: .slate, size: 28)
          VStack(alignment: .leading, spacing: 2) {
            Text("Starting context")
              .font(.system(size: 15, weight: .medium))
              .foregroundStyle(ADEColor.textPrimary)
            Text(summary)
              .font(.system(size: 12.5))
              .foregroundStyle(ADEColor.textSecondary)
          }
        }
      }
      .disclosureGroupStyle(ADESettingsDisclosureStyle())
    }
  }

  private func contextItemRow(_ item: ProviderContextItemDTO) -> some View {
    HStack(alignment: .top, spacing: 8) {
      VStack(alignment: .leading, spacing: 2) {
        HStack(spacing: 6) {
          Text(item.label)
            .font(.system(size: 13.5, weight: .medium))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(2)
          if let count = item.children?.count, count > 0 {
            Text("\(count)")
              .font(.adeMono(10.5, weight: .medium))
              .foregroundStyle(ADEColor.textMuted)
          }
        }
        if let source = item.source, !source.isEmpty {
          Text(streamerMode ? StreamerMode.homePath(source) : source)
            .font(.adeMono(11))
            .foregroundStyle(ADEColor.textMuted)
            .lineLimit(1)
            .truncationMode(.middle)
        }
        if let detail = item.detail, !detail.isEmpty {
          Text(detail)
            .font(.system(size: 11.5))
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)

      VStack(alignment: .trailing, spacing: 2) {
        Text(item.formattedTokens)
          .font(.adeMono(11.5, weight: .medium))
          .foregroundStyle(ADEColor.textSecondary)
        if let timing = item.timingLabel {
          Text(timing)
            .font(.system(size: 10.5))
            .foregroundStyle(ADEColor.textMuted)
        }
      }
    }
    .padding(.vertical, 2)
  }
}

// MARK: - The maker's banner (desktop `providerBrand.tsx`, `ProviderHero.tsx`)

/// One maker's colors, as the desktop's provider page wears them: the
/// accent that tints the page, the banner's gradient and its soft lights,
/// whether the banner is light (dark text), and the side of the standing logo.
struct SettingsProviderBrand {
  /// A soft light on the banner (`radial-gradient(… at x y)`).
  struct Glow {
    let color: Color
    let center: UnitPoint
    /// How far it reaches, as a share of the banner.
    let reach: CGFloat
  }

  let accentHex: UInt32
  /// A black-and-white maker: the accent mixes with the text color, so it
  /// reads in light and dark alike.
  var neutral = false
  let stops: [UInt32]
  var glows: [Glow] = []
  var lightBanner = false
  /// A saturated banner white text reads on without a heavy shade.
  var softShade = false
  /// The standing logo's side, a dark shade of the maker's color.
  let side: UInt32

  /// The page's accent.
  var accent: Color {
    guard neutral else { return settingsProviderHexColor(accentHex) }
    let hex = accentHex
    return Color(uiColor: UIColor { traits in
      let mix: CGFloat = 0.45
      let target: CGFloat = traits.userInterfaceStyle == .dark ? 1 : 0
      func channel(_ shift: UInt32) -> CGFloat {
        let value = CGFloat((hex >> shift) & 0xFF) / 255
        return value * (1 - mix) + target * mix
      }
      return UIColor(red: channel(16), green: channel(8), blue: channel(0), alpha: 1)
    })
  }

  var ink: Color { lightBanner ? settingsProviderHexColor(0x141414) : .white }

  private static func glow(_ hex: UInt32, _ alpha: Double, _ x: CGFloat, _ y: CGFloat, reach: CGFloat) -> Glow {
    Glow(color: settingsProviderHexColor(hex, alpha), center: UnitPoint(x: x, y: y), reach: reach)
  }

  private static func white(_ alpha: Double, _ x: CGFloat, _ y: CGFloat, reach: CGFloat = 0.6) -> Glow {
    glow(0xFFFFFF, alpha, x, y, reach: reach)
  }

  static func of(_ providerId: String) -> SettingsProviderBrand {
    switch ADESharedTheme.providerFamilyKey(for: providerId) {
    case "claude":
      return .init(accentHex: 0xD97757, stops: [0xC9653F, 0xD97757, 0xE0896A],
                   glows: [white(0.16, 0.85, 0)], softShade: true, side: 0x9C3E1C)
    case "codex":
      return .init(accentHex: 0x5866F5, stops: [0x3D48D8, 0x5866F5, 0x717DFF],
                   glows: [white(0.20, 0.88, 0), glow(0x1F2A9C, 0.45, 0.05, 1.1, reach: 0.7)], softShade: true, side: 0x1F2A9C)
    case "copilot":
      return .init(accentHex: 0x7448FF, stops: [0x2A00B8, 0x5E35E8, 0x7448FF],
                   glows: [white(0.18, 0.88, 0)], side: 0x2A0C8F)
    case "qwen":
      return .init(accentHex: 0x615CED, stops: [0x3F38D6, 0x615CED, 0x7A4FE8],
                   glows: [white(0.22, 0.9, 0, reach: 0.55), glow(0x8C50FF, 0.55, 0.1, 1, reach: 0.6)], softShade: true, side: 0x231C8C)
    case "kimi":
      return .init(accentHex: 0x1783FF, stops: [0x111214, 0x050506],
                   glows: [glow(0x1783FF, 0.55, 0.82, 0.2, reach: 0.55), white(0.10, 0.1, 1.2)], side: 0x0E4C9E)
    case "antigravity":
      return .init(accentHex: 0x4B8DF8, stops: [0x1B1C20, 0x0E0F12],
                   glows: [glow(0x4285F4, 0.50, 0.7, 0, reach: 0.6), glow(0x9B72CB, 0.42, 0.88, 1, reach: 0.55),
                           glow(0x34A853, 0.24, 0.52, 1.1, reach: 0.5)], side: 0x22242C)
    case "droid":
      return .init(accentHex: 0xF98A07, stops: [0xF98A07, 0xFFB300],
                   glows: [white(0.28, 0.85, 0)], lightBanner: true, side: 0x7A4300)
    case "muse":
      return .init(accentHex: 0x0866FF, stops: [0xE9EEF5, 0xD6E1F0],
                   glows: [white(0.7, 0.85, 0), glow(0x0866FF, 0.10, 0.1, 1.1, reach: 0.6)], lightBanner: true, side: 0x8FA3C0)
    case "pi":
      return .init(accentHex: 0x8E8E8E, neutral: true, stops: [0x2B2B2B, 0x0E0E0E],
                   glows: [white(0.12, 0.85, 0.05), white(0.05, 0.1, 1.1)], side: 0x3A3A3A)
    case "opencode":
      return .init(accentHex: 0xA39E9E, neutral: true, stops: [0x1A1717, 0x0F0D0D],
                   glows: [glow(0xF1ECEC, 0.12, 0.8, 0.5, reach: 0.65)], side: 0x3A3434)
    case "grok":
      return .init(accentHex: 0xA8A8A8, neutral: true, stops: [0x0A0A0A, 0x000000],
                   glows: [white(0.24, 0.78, 0.5, reach: 0.6), white(0.16, 0.78, 0.5, reach: 0.3)], side: 0x45454A)
    case "devin":
      return .init(accentHex: 0xB4B4B4, neutral: true, stops: [0x16181D, 0x050505],
                   glows: [glow(0x7AA8FF, 0.22, 0.86, 0.05, reach: 0.55), white(0.08, 0.1, 1.1)], side: 0x3C3C40)
    default:
      return .init(accentHex: 0x7C83FF, stops: [0x2A2A2F, 0x0B0B0D],
                   glows: [white(0.12, 0.85, 0)], side: 0x2A2A2F)
    }
  }
}

/// This provider's slice of the account's last 30 days (`usageFor` in
/// `ProviderHero.tsx`).
struct SettingsProviderHeroUsage: Equatable {
  struct Model: Equatable, Identifiable {
    let id: String
    let label: String
    let tokens: Int
  }

  let tokens: Int
  let costUsd: Double
  /// The figures add up every computer of the account, not just one.
  let allMachines: Bool
  let models: [Model]

  /// Nil when it ran nothing, so the banner stays compact.
  static func from(_ stats: MobileAdeUsageStats, providerId: String) -> SettingsProviderHeroUsage? {
    let family = ADESharedTheme.providerFamilyKey(for: providerId)
    let rows = (stats.providers ?? []).filter { ADESharedTheme.providerFamilyKey(for: $0.provider) == family }
    let tokens = rows.reduce(0) { $0 + ($1.totalTokens ?? 0) }
    guard tokens > 0 else { return nil }
    let cost = rows.reduce(0.0) { $0 + ($1.rangeCostUsd ?? 0) }
    var byModel: [String: Int] = [:]
    for row in stats.models ?? [] where ADESharedTheme.providerFamilyKey(for: row.provider) == family {
      byModel[row.model, default: 0] += row.totalTokens ?? 0
    }
    let models = byModel
      .filter { $0.value > 0 }
      .sorted { $0.value == $1.value ? $0.key < $1.key : $0.value > $1.value }
      .prefix(3)
      .map { Model(id: $0.key, label: workPrettyModelNameFromId($0.key) ?? $0.key, tokens: $0.value) }
    return SettingsProviderHeroUsage(
      tokens: tokens,
      costUsd: cost,
      allMachines: stats.scope == "account",
      models: models
    )
  }
}

/// The top of a provider's page (`ProviderHero`): the maker's banner, its
/// logo standing on it, the name once, its state, and what the account ran
/// on it in the last 30 days.
struct SettingsProviderHeroBanner: View {
  struct Action {
    let title: String
    let accessibility: String
    let run: () -> Void
  }

  let providerId: String
  let title: String
  /// A line under the name ("On DAEX Cloud").
  var subtitle: String? = nil
  var preview = false
  var status: (text: String, tone: ADEKitTone, checking: Bool)? = nil
  /// Short facts as chips after the state: the account, the version.
  var chips: [String] = []
  var summary: String? = nil
  var usage: SettingsProviderHeroUsage? = nil
  /// Not set up, or off for the project: the logo steps back.
  var dimmed = false
  var action: Action? = nil
  @State private var width: CGFloat = 0
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var scenePhase

  private var brand: SettingsProviderBrand { .of(providerId) }
  /// Room for the usage panel beside the name rather than under it.
  private var wide: Bool { width >= 620 }

  var body: some View {
    let brand = self.brand
    let shape = RoundedRectangle(cornerRadius: 20, style: .continuous)
    Group {
      if wide, let usage {
        HStack(alignment: .center, spacing: 22) {
          identity.frame(maxWidth: .infinity, alignment: .leading)
          SettingsProviderHeroUsagePanel(usage: usage, light: brand.lightBanner)
            .frame(width: min(340, width * 0.42))
        }
      } else {
        VStack(alignment: .leading, spacing: 16) {
          identity
          if let usage {
            SettingsProviderHeroUsagePanel(usage: usage, light: brand.lightBanner)
          }
        }
      }
    }
    .padding(.horizontal, 18)
    .padding(.top, 20)
    .padding(.bottom, 18)
    .frame(maxWidth: .infinity, alignment: .leading)
    .foregroundStyle(brand.ink)
    .background { SettingsProviderBannerBackground(brand: brand) }
    .clipShape(shape)
    .overlay(ADEKitRim(shape: shape, tint: brand.ink))
    .onGeometryChange(for: CGFloat.self) { $0.size.width.rounded() } action: { width = $0 }
    .accessibilityElement(children: .contain)
  }

  private var identity: some View {
    let brand = self.brand
    return VStack(alignment: .leading, spacing: 12) {
      HStack(alignment: .center, spacing: 16) {
        SettingsProviderStandingMark(providerId: providerId, side: settingsProviderHexColor(brand.side), dimmed: dimmed)
        VStack(alignment: .leading, spacing: 5) {
          HStack(alignment: .center, spacing: 8) {
            Text(title)
              .font(.system(size: 24, weight: .bold))
              .tracking(-0.3)
              .lineLimit(2)
              .minimumScaleFactor(0.8)
              .accessibilityAddTraits(.isHeader)
            if preview { SettingsProviderPreviewBadge(onBanner: true, light: brand.lightBanner) }
          }
          if let subtitle {
            Text(subtitle)
              .font(.system(size: 13, weight: .medium))
              .opacity(0.85)
              .lineLimit(1)
          }
        }
        .layoutPriority(1)
        Spacer(minLength: 0)
      }
      if status != nil || !chips.isEmpty {
        LaneChipFlowLayout(spacing: 6, lineSpacing: 6) {
          if let status {
            SettingsProviderHeroChip(light: brand.lightBanner) {
              HStack(spacing: 6) {
                if status.checking && ADEMotion.allowsAnimation(reduceMotion: reduceMotion, scenePhase: scenePhase) {
                  ProgressView().controlSize(.mini).tint(brand.ink)
                } else {
                  Circle()
                    .fill(heroDot(status.tone, light: brand.lightBanner))
                    .frame(width: 7, height: 7)
                }
                Text(status.text)
              }
            }
          }
          ForEach(chips, id: \.self) { chip in
            SettingsProviderHeroChip(light: brand.lightBanner) { Text(chip).lineLimit(1).truncationMode(.middle) }
          }
        }
      }
      if let summary {
        Text(summary)
          .font(.system(size: 13))
          .opacity(0.95)
          .fixedSize(horizontal: false, vertical: true)
      }
      if let action {
        Button(action.title, action: action.run)
          .font(.system(size: 13.5, weight: .semibold))
          .foregroundStyle(brand.lightBanner ? Color.white : settingsProviderHexColor(0x141414))
          .padding(.horizontal, 16)
          .frame(minHeight: 34)
          .background(brand.lightBanner ? settingsProviderHexColor(0x141414) : Color.white, in: Capsule(style: .continuous))
          .buttonStyle(.plain)
          .accessibilityLabel(action.accessibility)
      }
    }
  }

  /// The state dot, bright enough to read on the banner.
  private func heroDot(_ tone: ADEKitTone, light: Bool) -> Color {
    switch tone {
    case .ok: return settingsProviderHexColor(light ? 0x15803D : 0x4ADE80)
    case .warn: return settingsProviderHexColor(light ? 0xB45309 : 0xFBBF24)
    case .crit: return settingsProviderHexColor(light ? 0xB91C1C : 0xF87171)
    case .accent: return light ? settingsProviderHexColor(0x141414) : .white
    case .neutral: return light ? Color.black.opacity(0.4) : Color.white.opacity(0.6)
    }
  }
}

/// The banner's paint: the maker's gradient, its soft lights, and a shade so
/// the text reads on any of them.
struct SettingsProviderBannerBackground: View {
  let brand: SettingsProviderBrand

  var body: some View {
    ZStack {
      LinearGradient(
        colors: brand.stops.map { settingsProviderHexColor($0) },
        startPoint: .topLeading,
        endPoint: .bottomTrailing
      )
      ForEach(Array(brand.glows.enumerated()), id: \.offset) { _, glow in
        EllipticalGradient(
          colors: [glow.color, glow.color.opacity(0)],
          center: glow.center,
          startRadiusFraction: 0,
          endRadiusFraction: glow.reach
        )
      }
      shade
    }
  }

  @ViewBuilder
  private var shade: some View {
    if brand.lightBanner {
      LinearGradient(
        colors: [Color.white.opacity(0.42), Color.white.opacity(0.10), Color.white.opacity(0.18)],
        startPoint: .leading,
        endPoint: .trailing
      )
    } else if brand.softShade {
      LinearGradient(colors: [Color.black.opacity(0.14), .clear], startPoint: .leading, endPoint: .center)
      LinearGradient(colors: [Color.black.opacity(0.14), .clear], startPoint: .bottom, endPoint: .center)
    } else {
      LinearGradient(
        colors: [Color.black.opacity(0.34), Color.black.opacity(0.10), Color.black.opacity(0.18)],
        startPoint: .leading,
        endPoint: .trailing
      )
      LinearGradient(colors: [Color.black.opacity(0.26), .clear], startPoint: .bottom, endPoint: .center)
    }
  }
}

/// A frosted chip on the banner (`.ade-pv-hero-chip`).
struct SettingsProviderHeroChip<Label: View>: View {
  var light = false
  @ViewBuilder var label: () -> Label

  var body: some View {
    label()
      .font(.system(size: 11.5, weight: .semibold))
      .padding(.horizontal, 10)
      .frame(height: 25)
      .background(light ? Color.white.opacity(0.68) : Color.black.opacity(0.30), in: Capsule(style: .continuous))
      .overlay(
        Capsule(style: .continuous)
          .strokeBorder(light ? Color.black.opacity(0.10) : Color.white.opacity(0.24), lineWidth: 0.75)
      )
      .fixedSize(horizontal: false, vertical: true)
  }
}

/// The maker's tile standing on the banner as a solid block: its side in a
/// dark shade of the maker's color and a gloss across the face (`.ade-pv-logo3d`).
struct SettingsProviderStandingMark: View {
  let providerId: String
  let side: Color
  var size: CGFloat = 56
  var dimmed = false

  private static let depth = 6

  var body: some View {
    let radius = size * 0.27
    ZStack(alignment: .topLeading) {
      ForEach((1...Self.depth).reversed(), id: \.self) { layer in
        RoundedRectangle(cornerRadius: radius, style: .continuous)
          .fill(side)
          .brightness(-Double(layer) * 0.025)
          .frame(width: size, height: size)
          .offset(x: CGFloat(layer) * 0.7, y: CGFloat(layer) * 0.9)
      }
      ADEBrandTile(brand: .provider(providerId), size: size)
        .overlay {
          RoundedRectangle(cornerRadius: radius, style: .continuous)
            .fill(LinearGradient(
              colors: [Color.white.opacity(0.42), Color.white.opacity(0.08), .clear],
              startPoint: .topLeading,
              endPoint: .center
            ))
            .blendMode(.softLight)
        }
        .overlay {
          RoundedRectangle(cornerRadius: radius, style: .continuous)
            .strokeBorder(
              LinearGradient(colors: [Color.white.opacity(0.5), .clear], startPoint: .top, endPoint: .center),
              lineWidth: 1
            )
        }
    }
    .frame(
      width: size + CGFloat(Self.depth) * 0.7,
      height: size + CGFloat(Self.depth) * 0.9,
      alignment: .topLeading
    )
    .saturation(dimmed ? 0.25 : 1)
    .opacity(dimmed ? 0.75 : 1)
    .accessibilityHidden(true)
  }
}

/// The 30-day panel on the banner (`.ade-pv-hero-stats`): tokens, the cost
/// at list price, and the models it ran most, each with a thin bar.
struct SettingsProviderHeroUsagePanel: View {
  let usage: SettingsProviderHeroUsage
  var light = false

  var body: some View {
    let top = max(1, usage.models.first?.tokens ?? 1)
    VStack(alignment: .leading, spacing: 12) {
      Text(usage.allMachines ? "Last 30 days · All machines" : "Last 30 days · One machine")
        .font(.system(size: 9.5, weight: .semibold, design: .monospaced))
        .tracking(0.9)
        .textCase(.uppercase)
        .opacity(0.72)
      HStack(alignment: .firstTextBaseline, spacing: 22) {
        figure(adeUsageCompact(usage.tokens), "Tokens")
        figure(adeUsageCost(usage.costUsd), "At list price")
        Spacer(minLength: 0)
      }
      if !usage.models.isEmpty {
        VStack(alignment: .leading, spacing: 8) {
          ForEach(usage.models) { model in
            VStack(alignment: .leading, spacing: 4) {
              HStack(spacing: 8) {
                Text(model.label)
                  .font(.system(size: 11.5, weight: .medium))
                  .lineLimit(1)
                  .truncationMode(.middle)
                Spacer(minLength: 6)
                Text(adeUsageCompact(model.tokens))
                  .font(.system(size: 11, weight: .medium).monospacedDigit())
                  .opacity(0.75)
              }
              Capsule(style: .continuous)
                .fill(light ? Color.black.opacity(0.10) : Color.white.opacity(0.16))
                .frame(height: 3)
                .overlay(alignment: .leading) {
                  Capsule(style: .continuous)
                    .fill(.foreground.opacity(0.85))
                    .scaleEffect(x: max(0.04, Double(model.tokens) / Double(top)), y: 1, anchor: .leading)
                }
            }
            .accessibilityElement(children: .combine)
          }
        }
      }
    }
    .padding(14)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(
      light ? Color.white.opacity(0.50) : Color(red: 10 / 255, green: 10 / 255, blue: 12 / 255).opacity(0.34),
      in: RoundedRectangle(cornerRadius: 14, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 14, style: .continuous)
        .strokeBorder(light ? Color.black.opacity(0.08) : Color.white.opacity(0.14), lineWidth: 0.75)
    )
    .accessibilityElement(children: .contain)
  }

  private func figure(_ value: String, _ label: String) -> some View {
    VStack(alignment: .leading, spacing: 1) {
      Text(value)
        .font(.system(size: 19, weight: .bold).monospacedDigit())
        .tracking(-0.2)
      Text(label)
        .font(.system(size: 10.5))
        .opacity(0.72)
    }
    .accessibilityElement(children: .combine)
  }
}

// MARK: - Presentation

@MainActor @ViewBuilder
private func makeProviderSignInSheet(
  provider: SettingsEverywhereProvider,
  machineName: String,
  syncService: SyncService,
  onDone: @escaping () -> Void
) -> some View {
  if provider.id == "claude" || provider.id == "codex" {
    ClaudeTerminalSignInSheet(provider: provider.id, host: syncService, machineName: machineName,
      expectedEmail: provider.signsInAgain ? provider.liveProblem?.account : nil) { _ in onDone() }
  } else {
    ProviderSignInSheet(
      provider: provider.id,
      machineName: machineName,
      host: syncService,
      expected: provider.signsInAgain ? provider.liveProblem?.account : nil,
      readAccount: { [syncService, id = provider.id] in
        let status = try? await syncService.fetchAiSettingsStatus()
        let email = status?.providerConnections?[id]?.accountEmail?
          .trimmingCharacters(in: .whitespacesAndNewlines)
        return email?.isEmpty == false ? email : nil
      },
      onDone: onDone
    )
    .presentationDetents([.large])
  }
}

/// A provider's state on one computer (minus "Checking…", which the row shows
/// while `ai.getStatus` runs), in the desktop's sign-in words
/// (`providerSignInView.ts`).
enum SettingsProviderState: Int {
  case connected, unknown, attention, signIn, notInstalled, disabled

  /// The word next to the dot.
  var label: String {
    switch self {
    case .connected: return "Signed in"
    case .unknown: return "Unknown"
    case .attention: return "Needs attention"
    case .signIn: return "Not signed in"
    case .notInstalled: return "Not downloaded"
    case .disabled: return "Off"
    }
  }

  /// Folded under "Not set up", as on the desktop.
  var isUnset: Bool { self == .notInstalled || self == .disabled }
}

/// One provider on one computer: its desktop name, state and the one fact
/// worth a line.
struct SettingsProviderRow: Identifiable, Equatable {
  let id: String
  let label: String
  let state: SettingsProviderState
  let fact: String?
  /// The signed-in account's email, when the provider records one.
  var account: String? = nil

  private enum Kind { case claude, cli, muse, pi, opencode, acp }

  /// The desktop's provider order (`PROVIDER_DESCRIPTORS`, then the ACP ones).
  private static let catalogue: [(id: String, label: String, kind: Kind)] = [
    ("claude", "Claude Code", .claude),
    ("codex", "Codex CLI", .cli),
    ("droid", "Droid", .cli),
    ("copilot", "GitHub Copilot", .cli),
    ("muse", "Muse Code", .muse),
    ("pi", "Pi", .pi),
    ("opencode", "OpenCode", .opencode),
    ("qwen", "Qwen Code", .acp),
    ("kimi", "Kimi", .acp),
    ("grok", "Grok Build", .acp),
    ("devin", "Devin", .acp),
    ("antigravity", "Antigravity", .acp),
  ]

  /// Every provider's id and name, in the desktop's order.
  static var catalogueEntries: [(id: String, label: String)] {
    catalogue.map { (id: $0.id, label: $0.label) }
  }

  /// One provider's row from one computer's status, or nil for an id the
  /// catalogue does not carry.
  static func row(provider: String, status: SettingsAiStatus, disabled: Set<String>) -> SettingsProviderRow? {
    guard let entry = catalogue.first(where: { $0.id == provider }) else { return nil }
    return makeRow(entry.id, label: entry.label, kind: entry.kind, status: status, disabled: disabled)
  }

  private static func makeRow(
    _ id: String,
    label: String,
    kind: Kind,
    status: SettingsAiStatus,
    disabled: Set<String>
  ) -> SettingsProviderRow {
    if disabled.contains(id) {
      return SettingsProviderRow(id: id, label: label, state: .disabled, fact: nil)
    }
    let connection = status.providerConnections?[id]
    // Whether a chat can run now, and whether ADE's copy of the runtime is
    // there; the host's sign-in word then decides (`signInStatusView`).
    var connected = false
    var detected = false
    var problem: String?
    switch kind {
    case .claude:
      let claude = status.availableProviders?.claude
      detected = claude?.binary?.present == true
      connected = detected && claude?.auth?.ready == true
    case .opencode:
      if status.opencodeBinaryInstalled == false {
        return SettingsProviderRow(id: id, label: label, state: .notInstalled, fact: nil)
      }
      if let error = trimmed(status.opencodeInventoryError) {
        return SettingsProviderRow(id: id, label: label, state: .attention, fact: error)
      }
      return SettingsProviderRow(id: id, label: label, state: .connected, fact: trimmed(connection?.accountEmail), account: trimmed(connection?.accountEmail))
    case .muse:
      detected = connection?.runtimeDetected == true
      connected = connection?.runtimeAvailable == true && connection?.authAvailable == true
    case .pi:
      let installation = status.piInstallation
      connected = connection?.runtimeAvailable == true
      detected = installation?.installed == true || connection?.runtimeDetected == true
      if installation?.installed == true, installation?.sdkAvailable != true, !connected {
        problem = trimmed(connection?.blocker) ?? "Pi is installed but \(Brand.name) can't load it."
        return SettingsProviderRow(id: id, label: label, state: .attention, fact: problem)
      }
    case .cli:
      connected = connection?.runtimeAvailable == true
      detected = connection?.runtimeDetected == true || connection?.authAvailable == true
    case .acp:
      connected = connection?.runtimeAvailable == true
      detected = connection?.runtimeDetected == true
    }
    let word = connection?.signInState ?? "signed-out"
    let account = trimmed(connection?.accountEmail)
    let state: SettingsProviderState
    if connected {
      state = word == "unknown" ? .unknown : .connected
    } else if !detected {
      state = .notInstalled
    } else if word == "signed-in" {
      // A saved sign-in the runtime can't use yet: something else is wrong.
      state = .attention
      problem = trimmed(connection?.blocker)
    } else if word == "unknown" {
      state = .unknown
    } else {
      state = .signIn
    }
    let fact: String?
    switch state {
    case .connected: fact = account
    case .attention: fact = problem ?? account
    case .unknown: fact = "\(Brand.name) can't tell from here"
    case .signIn, .notInstalled, .disabled: fact = nil
    }
    return SettingsProviderRow(id: id, label: label, state: state, fact: fact, account: account)
  }

  private static func trimmed(_ value: String?) -> String? {
    guard let value = value?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else { return nil }
    return value
  }
}
