import SwiftUI

// MARK: - Unified per-computer page

/// The ONE per-computer page opened from both Hub and Settings: status card,
/// connect/disconnect/wake/retry, screens, updates, projects, system/memory,
/// AI accounts, connection details, and full management actions.
struct SettingsMachinePage: View {
  let syncService: SyncService
  @ObservedObject var controller: SettingsMachineController
  let machineId: String
  /// Overrides `dismiss()` after removing/forgetting/wiping a computer when hosted
  /// as the root of a split-view detail column (so the parent sheet stays open).
  var onRemoved: (() -> Void)? = nil

  @ObservedObject private var account = AccountService.shared
  @ObservedObject private var hidden = HiddenMachineStore.shared
  @ObservedObject private var bots = BotsStore.shared
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var updates = MachineUpdateStore.shared
  @EnvironmentObject private var fleet: MachineFleet
  @Environment(\.dismiss) private var dismiss
  @Environment(\.duoLayout) private var duo
  @State private var confirmForget = false
  @State private var confirmRemove = false
  @State private var confirmWipe = false
  @State private var confirmForgetOnAccount = false
  @State private var refreshToken = 0
  @State private var viewportSize: CGSize = .zero
  @State private var viewportFold: CGRect?
  @State private var activeMachineId: String?

  private var updateOrigin: String { "settings.machine:\(machineId)" }

  var body: some View {
    let service = syncPublishes.service
    let machine = settingsMachines(syncService: service, account: account, fleet: fleet, hidden: hidden)
      .first { $0.id == machineId }
    let desktopSupported = machine.flatMap { current in
      current.machineKey.map { MachineDesktopHost(key: $0).supported(service) }
    } ?? false

    Group {
      if let machine {
        let isConnecting = machine.screenState(busy: controller.busyMachineIds.contains(machine.id)) == .connecting
        let isCloud = machine.account.map { settingsMachineIsCloud($0, syncService: service) } == true
        let actions = SettingsMachinePageActions(
          connect: { controller.connect(machine) },
          disconnect: { controller.disconnect(machine) },
          retry: { controller.retry(machine) },
          rename: machine.account.map { accountMachine in { controller.renaming = accountMachine } },
          forget: { confirmForget = true },
          removeFromAccount: machine.account == nil || isCloud ? nil : { confirmRemove = true },
          // Not for a DAEX Cloud computer: its Delete erases the whole disk.
          wipeFromAccount: machine.account == nil || isCloud ? nil : { confirmWipe = true },
          forgetOnAccount: machine.account == nil || isCloud ? nil : { confirmForgetOnAccount = true },
          accountsPage: settingsMachineCanManageAccounts(machine, fleet: fleet)
            ? { provider in
              SettingsProviderAccountsPage(
                syncService: syncService,
                provider: provider,
                machineKey: machine.isPrimary ? nil : machine.machineKey,
                showsMachinePicker: false
              )
            }
            : nil
        )

        SettingsMachinePageContent(
          machine: machine,
          busy: controller.busyMachineIds.contains(machine.id),
          error: controller.errors[machine.id],
          updateOrigin: updateOrigin,
          actions: actions,
          memoryFleetKey: machine.isPrimary ? (service.focusedMachineKey ?? machine.machineKey) : machine.machineKey,
          loadStats: { [syncService] in
            let fleetKey = machine.isPrimary ? nil : machine.machineKey
            if !machine.isPrimary, fleetKey == nil { return nil }
            return try? await syncService.fetchMachineStats(fleetKey: fleetKey)
          },
          onRefresh: {
            refreshToken += 1
            await account.loadMachines()
            await MachineUpdateStore.shared.refreshLatestBuilds()
          },
          onRefreshScreens: machine.isLive && desktopSupported ? { refreshToken += 1 } : nil
        ) {
          if machine.isLive {
            if desktopSupported {
              MachineScreensSection(
                machine: machine,
                service: syncService,
                viewportSize: viewportSize,
                viewportFold: viewportFold,
                refreshToken: refreshToken,
                returnToListOnClose: onRemoved == nil
              )
            } else {
              oldHostScreensRow(machine: machine)
            }
          } else if isConnecting {
            connectingScreensPlaceholder
          }
        }
        .background {
          GeometryReader { proxy in
            let frame = proxy.frame(in: .global)
            let localFold = duo.fold.frame?.offsetBy(dx: -frame.minX, dy: -frame.minY)
            Color.clear
              .onChange(of: proxy.size, initial: true) { _, next in
                viewportSize = next
                viewportFold = localFold
              }
              .onChange(of: localFold) { _, next in
                viewportFold = next
              }
          }
        }
        .confirmationDialog(AccountMachineActionCopy.localRemoveConfirmTitle(machine.name), isPresented: $confirmForget, titleVisibility: .visible) {
          Button("Remove", role: .destructive) {
            controller.forget(machine)
            finishRemoval()
          }
          Button("Cancel", role: .cancel) {}
        } message: {
          Text(AccountMachineActionCopy.localRemoveConfirmBody(machine.name))
        }
        .confirmationDialog(AccountMachineActionCopy.removeConfirmTitle(machine.name), isPresented: $confirmRemove, titleVisibility: .visible) {
          Button(AccountMachineActionCopy.removeConfirmLabel, role: .destructive) {
            let targetId = machine.id
            controller.removeFromAccount(machine) {
              finishRemovalIfActive(machineId: targetId)
            }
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
          Button(AccountMachineActionCopy.forgetConfirmLabel) {
            let targetId = machine.id
            controller.forgetOnAccount(machine) {
              finishRemovalIfActive(machineId: targetId)
            }
          }
          Button("Cancel", role: .cancel) {}
        } message: {
          Text(AccountMachineActionCopy.forgetConfirmBody(machine.name))
        }
        .confirmationDialog("Sign out and wipe \(machine.name)?", isPresented: $confirmWipe, titleVisibility: .visible) {
          Button("Sign out and wipe", role: .destructive) {
            let targetId = machine.id
            controller.wipeFromAccount(machine) {
              finishRemovalIfActive(machineId: targetId)
            }
          }
          Button("Cancel", role: .cancel) {}
        } message: {
          Text(settingsMachineWipeMessage(machine.name))
        }
      } else {
        ADEEmptyStateView(symbol: "desktopcomputer", title: "Computer gone", message: "This computer is no longer on your list.")
      }
    }
    .onAppear {
      activeMachineId = machineId
      controller.bind(syncService: syncService, fleet: fleet)
      MachineUpdateStore.shared.bind(syncService: syncService, fleet: fleet)
    }
    .onDisappear {
      activeMachineId = nil
    }
    .onChange(of: machineId) { _, next in
      if activeMachineId != nil { activeMachineId = next }
    }
    .navigationTitle(machine?.title ?? "")
    .navigationBarTitleDisplayMode(.large)
    .settingsPageClose()
    .adeToast($controller.toast)
    .task {
      await MachineUpdateStore.shared.refreshLatestBuilds()
      if bots.bots.isEmpty {
        await bots.reload()
      }
    }
    .machineUpdateConfirmation(origin: updateOrigin)
    .sheet(item: $controller.renaming) { machine in
      SettingsMachineRenameSheet(machine: machine)
        .presentationDetents([.medium, .large])
    }
  }

  private func finishRemovalIfActive(machineId targetId: String) {
    guard activeMachineId == targetId else { return }
    finishRemoval()
  }

  private func finishRemoval() {
    if let onRemoved {
      onRemoved()
    } else {
      dismiss()
    }
  }

  private func oldHostScreensRow(machine: SettingsMachine) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      ADEFlatSectionHeader("Screens")
      HStack(spacing: 12) {
        ADESettingsIconTile(symbol: "display", tint: .slate, size: 38)
        VStack(alignment: .leading, spacing: 3) {
          Text("Update to view screens")
            .font(.body.weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
          Text("Update \(Brand.name) on \(machine.title) to view or control its screens.")
            .font(.subheadline)
            .foregroundStyle(ADEColor.textSecondary)
        }
        Spacer(minLength: 8)
        if let target = updates.target(for: machine), !updates.isBusy(machine) {
          Button("Update") { updates.request([target], origin: updateOrigin) }
            .buttonStyle(ADEKitButtonStyle(tone: .accent))
            .fixedSize()
        }
      }
      .padding(.vertical, 8)
    }
  }

  private var connectingScreensPlaceholder: some View {
    VStack(alignment: .leading, spacing: 4) {
      ADEFlatSectionHeader("Screens")
      ForEach(0..<2, id: \.self) { index in
        if index > 0 { Rectangle().fill(ADEFlat.hairline).frame(height: 0.75).padding(.leading, 50) }
        HStack(spacing: 12) {
          RoundedRectangle(cornerRadius: 8, style: .continuous)
            .fill(ADEColor.textPrimary.opacity(0.14))
            .frame(width: 38, height: 38)
          VStack(alignment: .leading, spacing: 6) {
            RoundedRectangle(cornerRadius: 4, style: .continuous)
              .fill(ADEColor.textPrimary.opacity(0.16))
              .frame(width: 130, height: 14)
            RoundedRectangle(cornerRadius: 4, style: .continuous)
              .fill(ADEColor.textPrimary.opacity(0.12))
              .frame(width: 180, height: 11)
          }
          Spacer(minLength: 0)
        }
        .opacity(0.4)
        .padding(.vertical, 10)
      }
    }
    .accessibilityHidden(true)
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

/// The unified per-computer page body: compact flat inline status header on top,
/// then flat sections with hairlines (Screen, Updates, Projects, System, Memory,
/// AI accounts, Details). Disconnect and destructive actions live in the toolbar
/// management menu. Shared by live pages and DEBUG previews.
struct SettingsMachinePageContent<Screens: View>: View {
  let machine: SettingsMachine
  var busy = false
  var error: SettingsMachineError?
  /// Where "Update & restart" asks from; nil leaves the updates card off.
  var updateOrigin: String?
  var actions = SettingsMachinePageActions()
  /// The fleet key the Memory section reads; nil leaves it off.
  var memoryFleetKey: String?
  /// Reads the machine's system stats (`machine_stats.get`) while it is live.
  var loadStats: (() async -> SettingsMachineStats?)?
  /// Optional pull-to-refresh handler.
  var onRefresh: (() async -> Void)? = nil
  /// Optional screen refresh action shown in the management menu when live.
  var onRefreshScreens: (() -> Void)? = nil
  @ViewBuilder var screens: () -> Screens

  @State private var showsAllProjects = false
  @State private var showsMachineDetails = false
  @State private var stats: SettingsMachineStats? = nil

  private static var collapsedProjectCount: Int { 6 }

  var body: some View {
    let projects = showsAllProjects ? machine.projects : Array(machine.projects.prefix(Self.collapsedProjectCount))
    ScrollView {
      VStack(alignment: .leading, spacing: 20) {
        statusHeader

        screens()

        if let updateOrigin, machine.isPaired {
          SettingsMachineUpdateSection(machine: machine, origin: updateOrigin)
        }

        if !machine.projects.isEmpty || machine.isLive {
          projectsSection(projects)
        }

        if machine.isLive, let stats, !systemFacts(stats).isEmpty {
          let facts = systemFacts(stats)
          VStack(alignment: .leading, spacing: 0) {
            ADEFlatSectionHeader("System")
              .padding(.bottom, 4)
            ForEach(Array(facts.enumerated()), id: \.element.label) { index, fact in
              if index > 0 { flatHairline }
              flatFactRow(label: fact.label, value: fact.value, hint: fact.hint, tone: fact.tone)
            }
          }
        }

        if let memoryFleetKey, machine.isLive {
          SettingsMachineMemorySection(fleetKey: memoryFleetKey, machineName: machine.title)
        }

        if let inventory = machine.account?.inventory {
          VStack(alignment: .leading, spacing: 0) {
            ADEFlatSectionHeader("AI accounts")
              .padding(.bottom, 4)
            ForEach(Array(inventory.providers.enumerated()), id: \.element.provider) { index, provider in
              if index > 0 { flatHairline }
              if let page = actions.accountsPage, let kind = ProviderAccountProvider(rawValue: provider.provider) {
                NavigationLink { page(kind) } label: { accountCountRow(provider, link: true) }
                  .buttonStyle(ADEKitRowButtonStyle())
              } else {
                accountCountRow(provider, link: false)
              }
            }
            if !inventory.providers.isEmpty { flatHairline }
            flatFactRow(title: "Presets", value: inventory.presets == 0 ? "Nothing custom" : "\(inventory.presets)")
          }
        }

        if let offlineHelp {
          Text(offlineHelp)
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        machineDetails
      }
      .frame(maxWidth: ADESettingsPageLayout.readingWidth, alignment: .leading)
      .frame(maxWidth: .infinity)
      .padding(.horizontal, 16)
      .padding(.top, 2)
      .padding(.bottom, 36)
    }
    .adeAtmosphericBackground(.ambient)
    .toolbar {
      if hasManagementMenu {
        ToolbarItem(placement: .topBarTrailing) {
          managementMenu
        }
      }
    }
    .refreshable {
      if let onRefresh { await onRefresh() }
    }
    .onChange(of: machine.id) { _, _ in
      showsMachineDetails = false
      showsAllProjects = false
    }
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

  private var unpairsLocally: Bool {
    machine.isPaired && machine.account == nil
  }

  private var hasDestructiveManagementActions: Bool {
    unpairsLocally || actions.forgetOnAccount != nil || actions.removeFromAccount != nil || actions.wipeFromAccount != nil
  }

  private var hasManagementMenu: Bool {
    onRefreshScreens != nil
      || actions.rename != nil
      || machine.isConnectedSet
      || machine.canConnect
      || hasDestructiveManagementActions
  }

  private var managementMenu: some View {
    ADEMenu {
      if let onRefreshScreens {
        Button("Refresh screens", systemImage: "arrow.clockwise", action: onRefreshScreens)
      }
      if let rename = actions.rename {
        Button("Rename", systemImage: "pencil", action: rename)
      }
      if machine.isConnectedSet {
        Button("Disconnect", systemImage: "bolt.slash", role: .destructive, action: actions.disconnect)
      } else if machine.canConnect {
        Button(machine.isAsleep ? "Wake" : "Connect", systemImage: "bolt.horizontal", action: actions.connect)
      }
      if hasDestructiveManagementActions {
        Divider()
      }
      if let forgetOnAccount = actions.forgetOnAccount {
        Button(AccountMachineActionCopy.forgetMenuLabel, systemImage: "eye.slash", action: forgetOnAccount)
      }
      if let removeFromAccount = actions.removeFromAccount {
        Button(AccountMachineActionCopy.removeMenuLabel, systemImage: "minus.circle", role: .destructive, action: removeFromAccount)
      }
      if unpairsLocally {
        Button("Unpair from this phone…", systemImage: "link.badge.minus", role: .destructive, action: actions.forget)
      }
      if let wipeFromAccount = actions.wipeFromAccount {
        Button("Sign out and wipe…", systemImage: "trash", role: .destructive, action: wipeFromAccount)
      }
    } label: {
      Label("More", systemImage: "ellipsis")
    }
    .accessibilityLabel("Manage \(machine.title)")
  }

  private var statusHeader: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .center, spacing: 8) {
        SettingsMachineStateLine(machine: machine, busy: busy, error: error)
        if let tag = machine.inlineInstallTag {
          SettingsMachineInstallTag(text: tag, isFolder: machine.installIsPath)
        }
        Spacer(minLength: 0)
        if machine.showsTrailingBetaTag {
          ADEKitTag(text: "Beta", tone: .warn)
            .fixedSize()
        }
      }
      if machine.needsYouCount > 0 {
        SettingsMachineActivityLine(machine: machine)
      }
      primaryConnectionAction
      if let error {
        SettingsInlineNotice(message: error.message, tone: .crit, inset: false)
          .padding(.top, 2)
      }
    }
  }

  @ViewBuilder
  private var primaryConnectionAction: some View {
    if busy || machine.screenState(busy: busy) == .connecting {
      HStack(spacing: 8) {
        ProgressView().controlSize(.small)
        Text("Connecting…")
          .font(.subheadline)
          .foregroundStyle(ADEColor.textSecondary)
      }
      .padding(.top, 4)
      .frame(maxWidth: .infinity, minHeight: 36, alignment: .leading)
    } else if machine.isConnectedSet {
      if machine.offersRetry || (!machine.isLive && error != nil) {
        SettingsMachinePrimaryButton(
          title: machine.isAsleep ? "Wake" : "Retry",
          symbol: machine.isAsleep ? "bolt.horizontal" : "arrow.clockwise",
          action: actions.retry
        )
        .accessibilityLabel(machine.retrySpokenLabel)
        .padding(.top, 4)
      }
    } else if machine.canConnect {
      SettingsMachinePrimaryButton(
        title: error != nil ? "Try again" : (machine.isAsleep ? "Wake" : "Connect"),
        symbol: error != nil ? "arrow.clockwise" : "bolt.horizontal",
        action: actions.connect
      )
      .padding(.top, 4)
    }
  }

  private var flatHairline: some View {
    Rectangle()
      .fill(ADEFlat.hairline)
      .frame(height: 0.75)
  }

  private func flatFactRow(title: String, value: String) -> some View {
    flatFactRow(label: title, value: value, hint: nil, tone: nil)
  }

  private func flatFactRow(label: String, value: String, hint: String?, tone: ADEKitTone?) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      HStack(alignment: .firstTextBaseline, spacing: 12) {
        Text(label)
          .font(.subheadline)
          .foregroundStyle(ADEColor.textSecondary)
        Spacer(minLength: 8)
        Text(value)
          .font(.subheadline.weight(.medium))
          .foregroundStyle(tone == .warn ? ADEColor.warningText : ADEColor.textPrimary)
          .multilineTextAlignment(.trailing)
      }
      if let hint, !hint.isEmpty {
        Text(hint)
          .font(.caption)
          .foregroundStyle(ADEColor.textMuted)
      }
    }
    .padding(.vertical, 10)
    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
  }

  private struct Fact { let label: String; let value: String }

  private struct SystemFact {
    let label: String
    let value: String
    var hint: String?
    var tone: ADEKitTone?
  }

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

  private var detailFacts: [Fact] {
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
      let endpoints = account.reachableEndpoints
      if !endpoints.isEmpty {
        let kinds = endpoints.map(\.kind.label)
        var seen = Set<String>()
        facts.append(Fact(label: "Routes", value: kinds.filter { seen.insert($0).inserted }.joined(separator: " · ")))
      }
    } else if machine.platform != .unknown {
      facts.append(Fact(label: "Platform", value: machine.platform.label))
    }
    if let version = machine.appVersion {
      facts.append(Fact(label: Brand.name, value: adeVersionValue(version)))
    }
    if !machine.isLive {
      let lastSeen = machineReachabilityText(isConnected: false, directoryOnline: false, lastSeenAt: machine.lastSeenAt)
        .replacingOccurrences(of: "Last seen ", with: "")
      facts.append(Fact(label: "Last seen", value: lastSeen))
    }
    facts.append(Fact(label: "Paired on this phone", value: machine.isPaired ? "Yes" : "No"))
    return facts
  }

  private var offlineHelp: String? {
    guard !machine.isLive else { return nil }
    if case .connected(.needsUpdate, _) = machine.link {
      return "Update \(Brand.name) on \(machine.title), then tap Retry."
    }
    if machine.gaveUp {
      return "Make sure \(Brand.name) is open on \(machine.title), then tap Retry."
    }
    if !machine.online, machine.account != nil {
      return "Open \(Brand.name) on \(machine.title). Away from home, use Tailscale or the \(Brand.name) relay."
    }
    return nil
  }

  private func accountCountRow(_ provider: AccountMachineInventoryProvider, link: Bool) -> some View {
    HStack(spacing: 12) {
      ADEBrandTile(brand: .provider(provider.provider), size: 30)
      Text(ADESharedTheme.providerDisplayName(for: provider.provider) ?? provider.provider.capitalized)
        .font(.body)
        .foregroundStyle(ADEColor.textPrimary)
      Spacer(minLength: 8)
      Text(provider.accounts == 1 ? "1 account" : "\(provider.accounts) accounts")
        .font(.subheadline)
        .foregroundStyle(ADEColor.textSecondary)
      if link { ADESettingsChevron() }
    }
    .padding(.vertical, 10)
    .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
  }

  private func projectsSection(_ projects: [RemoteRosterProject]) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(alignment: .firstTextBaseline, spacing: 7) {
        Text("Projects").font(.headline)
        if !machine.projects.isEmpty {
          Text("\(machine.projects.count)")
            .font(.subheadline.weight(.medium))
            .foregroundStyle(ADEColor.textMuted)
        }
      }
      .accessibilityElement(children: .combine)
      .accessibilityAddTraits(.isHeader)

      if projects.isEmpty {
        Text("No open projects")
          .font(.subheadline)
          .foregroundStyle(ADEColor.textSecondary)
      } else {
        VStack(spacing: 0) {
          ForEach(projects) { project in
            if project.id != projects.first?.id { flatHairline.padding(.leading, 50) }
            projectRow(project)
          }
          if machine.projects.count > Self.collapsedProjectCount {
            flatHairline
            Button(showsAllProjects ? "Show fewer" : "Show all \(machine.projects.count)") {
              showsAllProjects.toggle()
            }
            .font(.subheadline.weight(.medium))
            .foregroundStyle(ADEColor.accentText)
            .buttonStyle(.plain)
            .frame(maxWidth: .infinity, minHeight: 44)
          }
        }
        .padding(.horizontal, 16)
        .background(ADEColor.surfaceBackground, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
      }
    }
  }

  private func projectRow(_ project: RemoteRosterProject) -> some View {
    HStack(spacing: 12) {
      HubProjectIcon(iconDataUrl: project.iconDataUrl, isActive: false, size: 38, name: project.displayName)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 3) {
        Text(project.displayName)
          .font(.body.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(2)
        Text(project.lanes.isEmpty ? "No lanes" : project.lanes.count == 1 ? "1 lane" : "\(project.lanes.count) lanes")
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
      }
      Spacer(minLength: 0)
      if project.runningCount > 0 {
        HStack(spacing: 6) {
          Circle().fill(ADEColor.accent).frame(width: 6, height: 6)
          Text("\(project.runningCount) running")
            .font(.footnote.weight(.medium))
            .foregroundStyle(ADEColor.accentText)
        }
        .fixedSize(horizontal: false, vertical: true)
      }
    }
    .padding(.vertical, 14)
    .accessibilityElement(children: .combine)
  }

  private var machineDetails: some View {
    DisclosureGroup(isExpanded: $showsMachineDetails) {
      VStack(spacing: 0) {
        ForEach(detailFacts, id: \.label) { fact in
          flatHairline
          flatFactRow(title: fact.label, value: fact.value)
        }
      }
      .padding(.bottom, 4)
    } label: {
      HStack(spacing: 12) {
        Image(systemName: "info.circle")
          .foregroundStyle(ADEColor.textSecondary)
          .accessibilityHidden(true)
        Text("Machine details")
          .font(.body.weight(.medium))
          .foregroundStyle(ADEColor.textPrimary)
        Spacer(minLength: 0)
      }
      .frame(minHeight: 54)
      .contentShape(Rectangle())
    }
    .tint(ADEColor.textSecondary)
    .padding(.horizontal, 16)
    .background(ADEColor.surfaceBackground, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
  }
}

extension SettingsMachinePageContent where Screens == EmptyView {
  init(
    machine: SettingsMachine,
    busy: Bool = false,
    error: SettingsMachineError? = nil,
    updateOrigin: String? = nil,
    actions: SettingsMachinePageActions = SettingsMachinePageActions(),
    memoryFleetKey: String? = nil,
    loadStats: (() async -> SettingsMachineStats?)? = nil,
    onRefresh: (() async -> Void)? = nil,
    onRefreshScreens: (() -> Void)? = nil
  ) {
    self.init(
      machine: machine,
      busy: busy,
      error: error,
      updateOrigin: updateOrigin,
      actions: actions,
      memoryFleetKey: memoryFleetKey,
      loadStats: loadStats,
      onRefresh: onRefresh,
      onRefreshScreens: onRefreshScreens,
      screens: { EmptyView() }
    )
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

/// ADE Cloud row used in Settings › Account ("Your computers").
struct SettingsCloudMachineRow: View {
  /// False: the row alone, inside another section's rows (Account's "Your computers").
  var inSection = true
  @ObservedObject private var account = AccountService.shared
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }

  var body: some View {
    let computers = syncService.cloudServerInstances
    let lanes = account.machines.filter { settingsMachineIsCloud($0, syncService: syncService) }.count
    let count = max(computers.count, lanes)
    if account.isSignedIn {
      let rowHint = hint(count: count, awake: computers.filter(\.isAwake).count)
      if inSection {
        ADESettingsSection(ADECloudMachine.name, symbol: ADECloudMachine.symbol, tint: .slate) {
          ADESettingsRows {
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
