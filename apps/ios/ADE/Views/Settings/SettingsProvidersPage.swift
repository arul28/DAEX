import SwiftUI

/// Settings › Providers: your accounts, on every computer.
///
/// Provider-first, as the desktop shows it (`EverywhereGrid` in
/// `settings/providers/ProviderList.tsx`, `computers/computerSignInsModel.ts`,
/// `ProviderDetailPage.tsx`): one list in which each coding agent appears
/// once, with the computers it is signed in on as chips beside it. There is no
/// computer strip at the top. A machine-first strip asked the person to pick a
/// computer before it told them anything, and one Claude signed in on three
/// computers read as three separate facts.
///
/// A row opens that provider's one page, which holds every computer's state
/// for it, the sign-in this phone can run, the logins of Claude and Codex with
/// their smart switching, and the account's sign-ins or Claude passes.
///
/// Below the list: the cloud place, whose chats use the account's sign-ins,
/// and the Custom providers the account saved from the desktop.
struct SettingsProvidersPage: View {
  let syncService: SyncService
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var account = AccountService.shared
  @EnvironmentObject private var fleet: MachineFleet
  @StateObject private var logins: ProviderLoginsModel
  @StateObject private var model = SettingsEverywhereProvidersModel()

  /// The id the cloud place carries: the reserved id every ADE picker uses for
  /// it, so it can never collide with a machine key.
  static let cloudScopeId = ADECloudMachine.id

  /// Kept for the fixture screens that name it (`CloudPreviews`). The page is
  /// provider-first now, so it picks no place of its own.
  enum ProvidersPlace: Hashable { case machine, cloud }

  init(syncService: SyncService) {
    self.syncService = syncService
    _logins = StateObject(wrappedValue: ProviderLoginsModel(host: syncService))
  }

  private var connected: Bool { syncService.connectionState == .connected }
  private var machine: String { syncService.machineDisplayName }
  /// The cloud place is offered only to an account with access, on a machine
  /// that can say.
  private var cloudOffered: Bool { syncService.cloudAvailable && syncService.cloudSupported && logins.supported }

  var body: some View {
    let computers = self.computers
    ADESettingsPage(route: .providers) {
      if !connected && !syncService.accountHasOwnComputer(account.machines) && account.identity != nil {
        // No computer of the person's own: the providers on the cloud.
        SettingsCloudAccountProviders(syncService: syncService)
      } else if !connected {
        // The account's cloud providers need no computer of the person's own:
        // with theirs offline, the cloud ones still show and save.
        if account.identity != nil && syncService.cloudSettingsOffered {
          ADESettingsNotice(message: "Connect a machine to change its own providers.", tone: .neutral)
          SettingsCloudAccountProviders(syncService: syncService)
        } else {
          ADESettingsNotice(message: SettingsPageCopy.connectMachine)
        }
      } else if !syncService.supportsRemoteAction("ai.getStatus") {
        ADESettingsNotice(message: SettingsPageCopy.updateADE(on: machine))
      } else {
        SettingsEverywhereProvidersList(
          syncService: syncService,
          computers: computers,
          model: model,
          logins: logins,
          cloudOffered: cloudOffered
        )
      }
    }
    .task(id: connected) {
      guard connected else { return }
      await logins.load()
    }
    // One read per live computer when the list opens, and again when the link
    // comes back or a computer joins the fleet. `.task(id:)` cancels the last
    // set's reads, so a computer that drops off cannot leave its answer under
    // another computer's name.
    .task(id: readKey(computers)) {
      guard connected else { return }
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
    let focusedKey = syncService.focusedMachineKey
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

    let focusedRow = account.machine(forFleetKey: focusedKey)
    let focusedName = focusedRow?.rowComputerName ?? machine
    result.append(SettingsProviderComputer(
      id: focusedKey ?? "primary",
      name: focusedName,
      symbol: settingsProviderComputerSymbol(
        deviceType: focusedRow?.deviceType,
        platform: focusedRow?.platform
      ),
      kind: .focused,
      fleetKey: focusedKey,
      inventory: focusedRow?.inventory
    ))
    remember(fleetKey: focusedKey, row: focusedRow, name: focusedName)

    for other in fleet.machines where other.machineKey != focusedKey {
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
        inventory: row?.inventory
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
        id: "account-\(row.machineKey)",
        name: row.rowComputerName,
        symbol: settingsProviderComputerSymbol(deviceType: row.deviceType, platform: row.platform),
        kind: .offline,
        inventory: row.inventory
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
    case focused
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

  /// Reachable right now, so the phone may read it.
  var isLive: Bool { kind == .focused || kind == .live }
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
  /// The providers switched off for the open project, on the focused computer.
  @Published private(set) var disabled: Set<String> = []
  /// The Custom harness presets the account saved. Nil while unread.
  @Published private(set) var presets: [SyncMachineInventoryPreset]?
  /// Per-provider account counts reported by `account.getMachineInventory`.
  @Published private(set) var inventoryProviderCounts: [String: Int] = [:]
  /// The focused computer predates `account.getMachineInventory`.
  @Published private(set) var presetsUnsupported = false

  /// The live computers of the last read, so one set is read once.
  private var readKey: String?
  private var reading = false

  func read(for id: String) -> Read? { reads[id] }

  func load(
    computers: [SettingsProviderComputer],
    syncService: SyncService,
    fleet: MachineFleet,
    force: Bool = false
  ) async {
    let live = computers.filter(\.isLive)
    let key = live.map(\.id).joined(separator: "|")
    if !force, readKey == key, live.allSatisfy({ reads[$0.id]?.answered == true }) { return }
    if reading, !force { return }
    readKey = key
    reading = true
    defer { reading = false }
    // A computer that left the fleet keeps no answer: the list must not show
    // its providers under a computer that is gone.
    reads = reads.filter { entry in live.contains { $0.id == entry.key } }
    await withTaskGroup(of: Void.self) { group in
      for computer in live {
        group.addTask { @MainActor [weak self] in
          guard let self else { return }
          let read = await self.readStatus(computer, syncService: syncService, fleet: fleet)
          self.reads[computer.id] = read
        }
      }
      group.addTask { @MainActor [weak self] in
        await self?.loadDisabled(syncService: syncService)
      }
      group.addTask { @MainActor [weak self] in
        await self?.loadPresets(syncService: syncService)
      }
    }
  }

  private func readStatus(
    _ computer: SettingsProviderComputer,
    syncService: SyncService,
    fleet: MachineFleet
  ) async -> Read {
    do {
      if computer.kind == .focused {
        return Read(status: try await syncService.fetchAiSettingsStatus())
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
        args: [:],
        projectId: targetProject?.projectId,
        projectRootPath: targetProject?.rootPath,
        timeoutNanoseconds: 35_000_000_000
      )
      let data = try JSONSerialization.data(withJSONObject: raw)
      return Read(status: try JSONDecoder().decode(SettingsAiStatus.self, from: data))
    } catch {
      return Read(error: SyncUserFacingError.message(for: error))
    }
  }

  /// Best effort: the open project's switched-off providers read "Off for this
  /// project", as they do on the desktop. Only the focused computer holds the
  /// open project's copy.
  private func loadDisabled(syncService: SyncService) async {
    guard syncService.activeProjectId != nil,
          syncService.supportsRemoteAction("projectConfig.get"),
          let config = try? await syncService.fetchProjectChatConfig() else { return }
    disabled = config.disabledProviders
  }

  /// Best effort, and silent against a host that never registered the
  /// command: the section then says where Custom providers come from.
  private func loadPresets(syncService: SyncService) async {
    guard syncService.supportsRemoteAction("account.getMachineInventory"),
          let key = syncService.focusedHostInventoryMachineKey else {
      presetsUnsupported = true
      return
    }
    guard let detail = try? await syncService.fetchMachineInventory(machineKey: key) else { return }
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
  let places: [Place]
  /// Live computers still being read.
  let checking: [SettingsProviderComputer]
  /// Computers nobody could ask: offline, or a read that failed. "Not set up"
  /// never speaks for these, and neither does "not signed in".
  let unchecked: [SettingsProviderComputer]
  /// How many live computers answered. With none, nothing here is a fact yet.
  let answeredLive: Int
  /// The cloud's own tile, for the source line on the provider's page.
  let cloud: ProviderCloudTile?

  /// The computers it works on, the cloud included.
  var signedInPlaces: [Place] { places.filter { $0.state == .connected } }

  /// The computers of the person's own that it works on.
  var ownSignedInPlaces: [Place] { signedInPlaces.filter { $0.computer.kind != .cloud } }

  var readyOnCloud: Bool { signedInPlaces.contains { $0.computer.kind == .cloud } }

  /// The one live computer that wants a sign-in, the focused one first: that
  /// is the computer this phone can sign in on.
  var liveProblem: Place? {
    let problems = places.filter {
      $0.computer.isLive && !$0.lastKnown
        && ($0.state == .signIn || $0.state == .attention || $0.state == .unknown)
    }
    return problems.first { $0.computer.kind == .focused } ?? problems.first
  }

  /// Its sign-in there stopped working, or it still works on another computer:
  /// "Sign in again", never a flat "Sign in".
  var signsInAgain: Bool {
    guard let problem = liveProblem else { return false }
    if problem.state == .attention { return true }
    return signedInPlaces.contains { $0.computer.id != problem.computer.id }
  }

  /// Nothing is signed in anywhere and no computer that answered has the tool.
  /// Folded away under "Not set up".
  var isUnset: Bool {
    guard answeredLive > 0, signedInPlaces.isEmpty, liveProblem == nil else { return false }
    let answered = places.filter { $0.computer.isLive && !$0.lastKnown }
    return !answered.isEmpty && answered.allSatisfy { $0.state.isUnset }
  }

  /// How many accounts it holds, as the desktop counts them: a named account
  /// each, and an unnamed sign-in only where no named one stands beside it.
  var accounts: Int {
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
    if let problem = liveProblem {
      let word = signsInAgain ? "Sign in again on" : "Sign in on"
      return ("\(word) \(problem.computer.name)", problem.state == .attention ? .crit : .warn)
    }
    // Only a computer that answered may say there is no sign-in.
    if answeredLive > 0, signedInPlaces.isEmpty, !isUnset { return ("No sign-in found", .warn) }
    return nil
  }

  /// What works first, then what asks for something, then what is not set up.
  var rank: Int {
    if isUnset { return 5 }
    if liveProblem?.state == .attention { return 1 }
    if liveProblem != nil { return 2 }
    if signedInPlaces.isEmpty { return answeredLive > 0 ? 3 : 4 }
    return 0
  }

  /// The providers the desktop tags as a preview tier.
  static let previewProviders: Set<String> = ["devin", "antigravity"]

  /// Every provider, from each live computer's answer and each offline
  /// computer's last inventory, in the desktop's order and then by rank.
  @MainActor
  static func build(
    computers: [SettingsProviderComputer],
    model: SettingsEverywhereProvidersModel,
    cloudStatus: ProviderLoginsPhoneStatus?
  ) -> [SettingsEverywhereProvider] {
    let built = SettingsProviderRow.catalogueEntries.enumerated().map { offset, entry in
      (order: offset, provider: one(
        id: entry.id,
        label: entry.label,
        computers: computers,
        model: model,
        cloudStatus: cloudStatus
      ))
    }
    return built
      .sorted { lhs, rhs in
        lhs.provider.rank == rhs.provider.rank ? lhs.order < rhs.order : lhs.provider.rank < rhs.provider.rank
      }
      .map(\.provider)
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

    for computer in computers {
      let directoryCount = computer.inventory?.providers.first { $0.provider == id }?.accounts
      let liveInventoryCount = computer.kind == .focused ? model.inventoryProviderCounts[id] : nil
      let counted: Int? = {
        switch (directoryCount, liveInventoryCount) {
        case let (a?, b?): return max(a, b)
        case let (a?, nil): return a
        case let (nil, b?): return b
        case (nil, nil): return nil
        }
      }()
      switch computer.kind {
      case .cloud:
        guard let cloudStatus else { continue }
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
      case .focused, .live:
        let read = model.read(for: computer.id)
        if let status = read?.status {
          answeredLive += 1
          if let row = SettingsProviderRow.row(
            provider: id,
            status: status,
            disabled: computer.kind == .focused ? model.disabled : []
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
      cloud: cloudTile
    )
  }
}

// MARK: - The unified list

/// One list of every provider, then the cloud, then the Custom providers.
struct SettingsEverywhereProvidersList: View {
  let syncService: SyncService
  let computers: [SettingsProviderComputer]
  @ObservedObject var model: SettingsEverywhereProvidersModel
  @ObservedObject var logins: ProviderLoginsModel
  let cloudOffered: Bool
  @EnvironmentObject private var fleet: MachineFleet
  @State private var unsetShown = false
  @State private var signingIn: SettingsEverywhereProvider?

  private var focused: SettingsProviderComputer? {
    computers.first { $0.kind == .focused }
  }

  var body: some View {
    let providers = SettingsEverywhereProvider.build(
      computers: computers,
      model: model,
      cloudStatus: cloudOffered ? logins.status : nil
    )
    let set = providers.filter { !$0.isUnset }
    let unset = providers.filter(\.isUnset)
    let unchecked = settingsProviderUncheckedNames(providers)

    // No heading: the page's own line already says "Your accounts, on every
    // computer", and the desktop puts nothing above its grid either.
    ADESettingsSection {
      ADESettingsRows {
        if set.isEmpty && unset.isEmpty {
          ADESettingsLoadingRow(title: "Checking your computers…")
        }
        ForEach(set) { provider in row(provider) }
      }
    }

    if !unset.isEmpty {
      ADESettingsSection(
        "Not set up · \(unset.count)",
        symbol: "circle.dashed",
        tint: .slate,
        trailing: {
          Button(unsetShown ? "Hide" : "Show") { unsetShown.toggle() }
            .buttonStyle(ADEKitButtonStyle())
            .accessibilityLabel(unsetShown
              ? "Hide the providers that are not set up"
              : "Show the providers that are not set up")
        }
      ) {
        ADESettingsRows {
          if unsetShown {
            ForEach(unset) { provider in row(provider) }
          } else {
            SettingsProviderUnsetSummaryRow(providers: unset, unchecked: unchecked)
          }
        }
      }
    } else if !unchecked.isEmpty {
      ADESettingsNotice(message: settingsProviderUncheckedNote(unchecked), tone: .neutral)
    }

    if let computer = focused, let error = model.read(for: computer.id)?.error {
      ADESettingsNotice(
        message: "Couldn't read the providers on \(computer.name). \(error)",
        actionTitle: "Retry",
        action: { reload() }
      )
    }

    if cloudOffered {
      ADESettingsSection {
        ADESettingsRows {
          NavigationLink {
            SettingsCloudProvidersPage(syncService: syncService, model: logins)
          } label: {
            SettingsCloudProvidersRow()
          }
          .buttonStyle(ADEKitRowButtonStyle())
        }
      }
    }

    SettingsCustomProvidersSection(model: model)
    .sheet(item: $signingIn) { provider in
      ProviderSignInSheet(
        provider: provider.id,
        machineName: focused?.name ?? syncService.machineDisplayName,
        host: syncService,
        expected: provider.signsInAgain ? provider.liveProblem?.account : nil,
        readAccount: { [syncService, id = provider.id] in
          let status = try? await syncService.fetchAiSettingsStatus()
          let email = status?.providerConnections?[id]?.accountEmail?
            .trimmingCharacters(in: .whitespacesAndNewlines)
          return email?.isEmpty == false ? email : nil
        },
        onDone: { reload() }
      )
      .presentationDetents([.large])
    }
  }

  /// One row: the link to the provider's page, with its one-tap Sign in beside
  /// the link rather than inside it. SwiftUI gives a button nested in another
  /// button's label no taps of its own, so inside the link Sign in needed a
  /// second tap and VoiceOver read one control where there are two.
  @ViewBuilder
  private func row(_ provider: SettingsEverywhereProvider) -> some View {
    if canSignIn(provider) {
      HStack(spacing: 10) {
        NavigationLink { detail(provider) } label: {
          SettingsProviderEverywhereRow(provider: provider, showsTrailing: false)
        }
        .buttonStyle(ADEKitRowButtonStyle())
        // "Sign in", never "Sign in again": the line above already says
        // "again", and the longer label squeezed the name beside it.
        Button("Sign in") { signingIn = provider }
          .buttonStyle(ADEKitButtonStyle())
          .fixedSize()
          .accessibilityLabel("Sign in to \(provider.label) on \(focused?.name ?? "this computer")")
        ADESettingsChevron()
          .padding(.trailing, ADEKit.inset)
      }
    } else {
      NavigationLink { detail(provider) } label: {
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
      cloudOffered: cloudOffered,
      onChanged: { reload() }
    )
  }

  /// The phone can start this provider's sign-in on the computer it drives,
  /// and that computer is the one asking for it.
  private func canSignIn(_ provider: SettingsEverywhereProvider) -> Bool {
    let kind = workProviderSignInKind(provider.id)
    guard kind != .settings,
          syncService.canInvokeRemoteAction(settingsProviderSignInAction(kind)),
          let computer = focused,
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
  case .account: return "providerAccounts.loginStart"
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

/// The one row the folded "Not set up" group shows: the makers' marks, the
/// count, and which computers nobody could ask.
struct SettingsProviderUnsetSummaryRow: View {
  let providers: [SettingsEverywhereProvider]
  let unchecked: [String]

  var body: some View {
    HStack(spacing: 12) {
      ADEBrandTileStack(brands: providers.map { ADEBrand.provider($0.id) }, size: 24, limit: 8)
      VStack(alignment: .leading, spacing: 2) {
        Text(providers.count == 1
          ? "1 provider is not set up on your computers"
          : "\(providers.count) providers are not set up on your computers")
          .font(.system(size: 13))
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
        if !unchecked.isEmpty {
          Text(settingsProviderUncheckedNote(unchecked))
            .font(.system(size: 12.5))
            .foregroundStyle(ADEColor.textMuted)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
      Spacer(minLength: 0)
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 11)
    .frame(maxWidth: .infinity, alignment: .leading)
    .accessibilityElement(children: .combine)
  }
}

/// One provider in the unified list: the maker's tile, the name with its
/// preview tag and account count, the one thing to do, and a chip for every
/// computer it is signed in on.
struct SettingsProviderEverywhereRow: View {
  let provider: SettingsEverywhereProvider
  /// False leaves the trailing chevron out, for a row whose Sign in button
  /// stands beside the link.
  var showsTrailing = true

  var body: some View {
    HStack(spacing: 12) {
      ADEBrandTile(brand: .provider(provider.id), size: 32, dimmed: provider.isUnset)
      VStack(alignment: .leading, spacing: 4) {
        HStack(spacing: 6) {
          Text(provider.label)
            .font(.system(size: 15, weight: .medium))
            .foregroundStyle(provider.isUnset ? ADEColor.textSecondary : ADEColor.textPrimary)
            .lineLimit(1)
          if provider.preview { ADEKitTag(text: "Preview") }
          if let word = provider.accountWord { ADEKitTag(text: word, keepsCase: true) }
        }
        if let line = provider.problemLine {
          Text(line.text)
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(line.tone.color)
            .lineLimit(2)
            .fixedSize(horizontal: false, vertical: true)
        } else if provider.isUnset {
          Text("Not on your computers")
            .font(.system(size: 12.5))
            .foregroundStyle(ADEColor.textMuted)
            .lineLimit(1)
        }
        if !provider.signedInPlaces.isEmpty {
          SettingsProviderComputerChips(places: provider.signedInPlaces)
        }
        if provider.answeredLive == 0, !provider.checking.isEmpty, provider.signedInPlaces.isEmpty {
          Text("Checking your computers…")
            .font(.system(size: 12.5))
            .foregroundStyle(ADEColor.textMuted)
            .lineLimit(1)
        }
      }
      .layoutPriority(1)
      Spacer(minLength: 8)
      if showsTrailing { ADESettingsChevron() }
    }
    .padding(.leading, ADEKit.inset)
    .padding(.trailing, showsTrailing ? ADEKit.inset : 0)
    .padding(.vertical, 11)
    .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
    .accessibilityElement(children: .combine)
    .accessibilityLabel(accessibilityText)
  }

  private var accessibilityText: String {
    var parts = [provider.label]
    if provider.preview { parts.append("preview") }
    if let word = provider.accountWord { parts.append(word) }
    if let line = provider.problemLine { parts.append(line.text) }
    let names = provider.signedInPlaces.map(\.computer.name)
    if !names.isEmpty { parts.append("Signed in on \(names.joined(separator: ", "))") }
    return parts.joined(separator: ", ")
  }
}

/// Every computer a provider is signed in on, as compact chips that wrap: a
/// device glyph and the computer's name. A narrow iPhone wraps them instead of
/// cutting a name in half.
struct SettingsProviderComputerChips: View {
  let places: [SettingsEverywhereProvider.Place]

  var body: some View {
    LaneChipFlowLayout(spacing: 6, lineSpacing: 5) {
      ForEach(places) { place in
        HStack(spacing: 4) {
          Image(systemName: place.computer.symbol)
            .font(.system(size: 9.5, weight: .semibold))
            .symbolVariant(place.computer.kind == .cloud ? .fill : .none)
          Text(place.computer.name)
            .font(.system(size: 11.5))
            .lineLimit(1)
            .truncationMode(.middle)
            .frame(maxWidth: 150, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
        }
        .foregroundStyle(place.lastKnown ? ADEColor.textMuted : ADEColor.textSecondary)
        .padding(.horizontal, 6)
        .padding(.vertical, 2.5)
        .background(
          ADEColor.textPrimary.opacity(0.06),
          in: RoundedRectangle(cornerRadius: 5, style: .continuous)
        )
      }
    }
    .accessibilityHidden(true)
  }
}

// MARK: - The cloud as a page

/// The row below the provider list that opens the cloud's own sign-ins.
struct SettingsCloudProvidersRow: View {
  var body: some View {
    HStack(spacing: 12) {
      ADESettingsIconTile(symbol: "cloud", tint: .blue, size: 32, solid: true)
      VStack(alignment: .leading, spacing: 2) {
        Text(Brand.cloudName)
          .font(.system(size: 15, weight: .medium))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
        Text("The accounts its chats use")
          .font(.system(size: 12.5))
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(2)
          .fixedSize(horizontal: false, vertical: true)
      }
      .layoutPriority(1)
      Spacer(minLength: 8)
      ADESettingsChevron()
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 11)
    .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
    .accessibilityElement(children: .combine)
    .accessibilityLabel("\(Brand.cloudName), the accounts its chats use")
  }
}

/// The cloud's own providers, under its own title. `ProviderCloudPlace` stays
/// an embeddable view, so the cloud dashboard cards keep using it as they are.
struct SettingsCloudProvidersPage: View {
  let syncService: SyncService
  @ObservedObject var model: ProviderLoginsModel

  var body: some View {
    ADESettingsPage(title: Brand.cloudName) {
      ProviderCloudPlace(syncService: syncService, model: model)
    }
    .task {
      if model.status == nil { await model.load() }
    }
  }
}

// MARK: - Custom providers

/// The Custom harnesses the account saved: any harness on a model the person
/// already pays for. They are made on the desktop and saved to the account, so
/// the phone shows them and says where they come from.
struct SettingsCustomProvidersSection: View {
  @ObservedObject var model: SettingsEverywhereProvidersModel

  var body: some View {
    ADESettingsSection(
      "Custom providers",
      hint: "Any harness on a model you already pay for — saved to your account, on every machine.",
      symbol: "slider.horizontal.3",
      tint: .teal
    ) {
      ADESettingsRows {
        if let presets = model.presets, !presets.isEmpty {
          ForEach(presets) { preset in SettingsCustomProviderRow(preset: preset) }
        } else if model.presets == nil, !model.presetsUnsupported {
          ADESettingsLoadingRow(title: "Reading your custom providers…")
        } else {
          ADESettingsRow(
            "None saved yet",
            hint: "Make one in \(Brand.name) on your computer, in Settings › Providers › Custom. It saves to your account, so every machine has it.",
            symbol: "slider.horizontal.3",
            tint: .teal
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
      WorkHarnessPresetMark(logo: preset.logo, accentColor: preset.accentColor, size: 26)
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
      ADESettingsStatus(
        text: preset.bound ? "Ready" : "Needs sign-in",
        tone: preset.bound ? .ok : .warn
      )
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
/// with their smart switching, and the account's sign-ins or Claude passes.
///
/// Provider-first, as the desktop's `ProviderDetailPage` is: the page is about
/// the provider, and the computers are rows inside it. It used to be one
/// computer's provider, so one Claude was a different page per computer.
struct SettingsProviderDetailPage: View {
  let syncService: SyncService
  let provider: SettingsEverywhereProvider
  @ObservedObject var logins: ProviderLoginsModel
  var cloudOffered = false
  let onChanged: () -> Void
  @EnvironmentObject private var fleet: MachineFleet
  @StateObject private var directory = ProviderAccountsMachineDirectory()
  /// Which computer's logins the Accounts section shows. Nil takes the first.
  @State private var accountsComputerId: String?
  @State private var signingIn = false

  private var kind: WorkProviderSignInKind { workProviderSignInKind(provider.id) }
  private var focused: SettingsProviderComputer? {
    provider.places.first { $0.computer.kind == .focused }?.computer
      ?? provider.checking.first { $0.kind == .focused }
      ?? provider.unchecked.first { $0.kind == .focused }
  }
  private var focusedName: String { focused?.name ?? syncService.machineDisplayName }
  /// The phone can start this provider's sign-in on the computer it drives.
  private var canSignIn: Bool {
    kind != .settings && syncService.canInvokeRemoteAction(settingsProviderSignInAction(kind))
  }
  /// Claude and Codex keep several logins on one computer, with one of them
  /// taking new chats. Every other provider has one.
  private var multiAccount: ProviderAccountProvider? { ProviderAccountProvider(rawValue: provider.id) }

  var body: some View {
    ADESettingsPage(title: provider.label) {
      hero

      ADESettingsSection(
        "On your computers",
        hint: "Logins live on each computer. A running chat keeps the one it started on.",
        symbol: "desktopcomputer",
        tint: .blue
      ) {
        ADESettingsRows {
          if provider.places.isEmpty, provider.unchecked.isEmpty {
            ADESettingsLoadingRow(title: "Checking your computers…")
          }
          ForEach(provider.places) { place in placeRow(place) }
          ForEach(provider.unchecked) { computer in uncheckedRow(computer) }
        }
      }

      accountsSection

      // The passes and the account's sign-ins, on the provider's own page:
      // without them the person had to look in a second place for the thing
      // that makes this provider work in the cloud.
      if provider.id == "claude", cloudOffered, let status = logins.status {
        ProviderClaudePassesSection(status: status)
      }
      ProviderMachineSignIns(
        model: logins,
        provider: provider.id,
        machineName: focusedName,
        cloudOn: syncService.cloudAvailable && syncService.cloudSupported
      )

      if kind == .settings {
        ADESettingsNotice(
          message: "\(provider.label) signs in with a key or a sub-provider, in Settings › Providers on the computer itself.",
          tone: .neutral
        )
      }
    }
    .sheet(isPresented: $signingIn) {
      ProviderSignInSheet(
        provider: provider.id,
        machineName: focusedName,
        host: syncService,
        expected: provider.signsInAgain ? provider.liveProblem?.account : nil,
        readAccount: { [syncService, id = provider.id] in
          let status = try? await syncService.fetchAiSettingsStatus()
          let email = status?.providerConnections?[id]?.accountEmail?
            .trimmingCharacters(in: .whitespacesAndNewlines)
          return email?.isEmpty == false ? email : nil
        },
        onDone: onChanged
      )
      .presentationDetents([.large])
    }
  }

  // MARK: Hero

  private var hero: some View {
    HStack(spacing: 12) {
      ADEBrandTile(brand: .provider(provider.id), size: 44, dimmed: provider.isUnset)
      VStack(alignment: .leading, spacing: 4) {
        HStack(spacing: 6) {
          Text(provider.label)
            .font(.system(size: 17, weight: .semibold))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
          if provider.preview { ADEKitTag(text: "Preview") }
        }
        Text(summaryLine)
          .font(.system(size: 13))
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
        if let line = provider.problemLine {
          ADESettingsStatus(text: line.text, tone: line.tone, truncates: true)
        } else if !provider.signedInPlaces.isEmpty {
          ADESettingsStatus(text: "Ready", tone: .ok)
        }
      }
      Spacer(minLength: 0)
    }
    .adeKitCard()
    .accessibilityElement(children: .combine)
    .accessibilityLabel("\(provider.label). \(summaryLine)")
  }

  /// "2 accounts · Ready on 3 computers + DAEX Cloud", or what it needs.
  private var summaryLine: String {
    var parts: [String] = []
    if let word = provider.accountWord { parts.append(word) }
    let own = provider.ownSignedInPlaces.count
    if own > 0 {
      parts.append("Ready on \(own) computer\(own == 1 ? "" : "s")"
        + (provider.readyOnCloud ? " + \(Brand.cloudName)" : ""))
    } else if provider.readyOnCloud {
      parts.append("Ready on \(Brand.cloudName)")
    }
    if let problem = provider.liveProblem {
      parts.append("\(provider.signsInAgain ? "Sign in again" : "Needs sign-in") on \(problem.computer.name)")
    }
    if parts.isEmpty {
      if provider.answeredLive == 0 { return "Checking your computers…" }
      parts.append(provider.isUnset
        ? "Not on your computers yet"
        : "No sign-in found on your computers")
    }
    return parts.joined(separator: " · ")
  }

  // MARK: One computer's row

  @ViewBuilder
  private func placeRow(_ place: SettingsEverywhereProvider.Place) -> some View {
    let line = placeLine(place)
    if place.computer.kind == .cloud {
      NavigationLink {
        ProviderCloudProviderPage(model: logins, provider: provider.id)
      } label: {
        computerRow(place.computer, line: line, showsChevron: true) { EmptyView() }
      }
      .buttonStyle(ADEKitRowButtonStyle())
    } else if place.computer.kind == .focused, canSignIn, !place.state.isUnset, !place.lastKnown {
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
      ADESettingsIconTile(
        symbol: computer.symbol,
        tint: computer.isLive ? .accent : .slate,
        size: 32
      )
      VStack(alignment: .leading, spacing: 2) {
        Text(computer.name)
          .font(.system(size: 15, weight: .medium))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
        Text(line.text)
          .font(.system(size: 12.5))
          .foregroundStyle(line.tone == .ok ? ADEColor.textSecondary : line.tone.color)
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
      return (place.fact ?? place.state.label, place.state == .connected ? .ok : .warn)
    case .offline:
      // Offline is never worded as "not signed in": nobody asked it.
      return (place.state == .connected ? "Offline · last known" : "Offline", .neutral)
    case .focused, .live:
      if place.lastKnown { return ("Checking… · last known", .neutral) }
      switch place.state {
      case .connected:
        return (place.account.map { "Signed in · \($0)" } ?? "Signed in", .ok)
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

  /// The live computers that can list this provider's logins. Claude and Codex
  /// only: every other provider has one login per computer.
  private var accountHosts: [(computer: SettingsProviderComputer, host: ProviderAccountsHost)] {
    guard multiAccount != nil else { return [] }
    return provider.places.compactMap { place in
      guard place.computer.isLive, !place.lastKnown else { return nil }
      let host: ProviderAccountsHost? = place.computer.kind == .focused
        ? syncService
        : place.computer.fleetKey.flatMap { fleet.connection(for: $0) }
      guard let host, host.supportsProviderAccounts else { return nil }
      return (place.computer, host)
    }
  }

  @ViewBuilder
  private var accountsSection: some View {
    let hosts = accountHosts
    let picked = hosts.first { $0.computer.id == accountsComputerId } ?? hosts.first
    if let account = multiAccount, let picked {
      VStack(alignment: .leading, spacing: 12) {
        // The one picker on the page, and only for this section: which
        // computer's logins and smart switching are on screen. Never a second
        // picker at the top, which is what the old machine strip was.
        if hosts.count > 1 {
          ADESettingsRows {
            ADESettingsRow(title: "Logins on", symbol: "desktopcomputer", tint: .blue) {
              ADEMenu {
                ForEach(hosts, id: \.computer.id) { entry in
                  Button {
                    accountsComputerId = entry.computer.id
                  } label: {
                    Text(entry.computer.name)
                    Image(systemName: entry.computer.id == picked.computer.id ? "checkmark" : entry.computer.symbol)
                  }
                }
              } label: {
                ADESettingsMenuLabel(text: picked.computer.name)
              }
              .accessibilityLabel("Logins on \(picked.computer.name)")
            }
          }
        }
        inlineAccounts(account, picked)
      }
    }
  }

  private func inlineAccounts(
    _ account: ProviderAccountProvider,
    _ picked: (computer: SettingsProviderComputer, host: ProviderAccountsHost)
  ) -> some View {
    let machine = directory.machine(
      id: picked.computer.id,
      name: picked.computer.name,
      host: picked.host
    )
    return ProviderAccountsInlineSection(
      provider: account,
      machine: machine,
      store: machine.store(for: account),
      machineName: picked.computer.name,
      canChange: picked.host.canChangeProviderAccounts
    )
    .id(machine.id)
  }
}

// MARK: - Presentation

/// A provider's state on one computer (minus "Checking…", which the row shows
/// while `ai.getStatus` runs), in the desktop's sign-in words
/// (`providerSignInView.ts`).
enum SettingsProviderState: Int, Comparable {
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

  var tone: ADEKitTone {
    switch self {
    case .connected: return .ok
    case .attention: return .crit
    case .signIn: return .warn
    case .unknown, .notInstalled, .disabled: return .neutral
    }
  }

  /// Folded under "Not set up", as on the desktop.
  var isUnset: Bool { self == .notInstalled || self == .disabled }

  static func < (lhs: Self, rhs: Self) -> Bool { lhs.rawValue < rhs.rawValue }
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
    ("cursor", "Cursor", .cli),
    ("droid", "Droid", .cli),
    ("copilot", "GitHub Copilot", .cli),
    ("muse", "Muse Code", .muse),
    ("pi", "Pi", .pi),
    ("opencode", "OpenCode", .opencode),
    ("qwen", "Qwen Code", .acp),
    ("kimi", "Kimi", .acp),
    ("grok", "Grok", .acp),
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

  /// Every provider, sorted by state and then by the desktop's order.
  static func build(status: SettingsAiStatus, disabled: Set<String>) -> [SettingsProviderRow] {
    let built: [(order: Int, row: SettingsProviderRow)] = catalogue.enumerated().map {
      (order: $0.offset, row: makeRow($0.element.id, label: $0.element.label, kind: $0.element.kind, status: status, disabled: disabled))
    }
    return built
      .sorted { lhs, rhs in
        lhs.row.state == rhs.row.state ? lhs.order < rhs.order : lhs.row.state < rhs.row.state
      }
      .map(\.row)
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
