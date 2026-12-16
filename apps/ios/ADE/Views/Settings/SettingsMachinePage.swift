import SwiftUI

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
            screensSummary: settingsMachineScreensSummary(machine, syncService: syncService),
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
  /// Which screens it can open ("Desktop, iOS"), under Open a screen.
  var screensSummary: String?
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
  @ScaledMetric(relativeTo: .title3) private var headerAvatar: CGFloat = 56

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
      SettingsMachineAvatar(machine: machine, size: min(headerAvatar, 72), speaksKind: true)
      VStack(alignment: .leading, spacing: 4) {
        HStack(spacing: 8) {
          Text(machine.title)
            .font(.title3.weight(.semibold))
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
        if let install = machine.shownInstall {
          Text(install)
            .font(machine.installIsPath ? .adeMono(13) : .subheadline)
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(1)
            .truncationMode(machine.installIsPath ? .middle : .tail)
            .accessibilityLabel("Install: \(install)")
        }
        SettingsMachineStateLine(machine: machine, busy: busy, error: error)
      }
      Spacer(minLength: 0)
    }
  }

  /// The page's lead action as the dashboard draws it (Open a screen, Retry
  /// or Connect), with Disconnect beside it as a quiet pill: here, on the
  /// machine's own page, it stays in view, but never as the equal of the
  /// action the person came for.
  @ViewBuilder
  private var actionBar: some View {
    HStack(spacing: 10) {
      if busy {
        ProgressView().controlSize(.small)
          .frame(maxWidth: .infinity, minHeight: SettingsMachinePrimaryButton.minHeight)
      } else if machine.isConnectedSet {
        if machine.offersRetry || (!machine.isLive && error != nil) {
          SettingsMachinePrimaryButton(title: "Retry", symbol: "arrow.clockwise", action: actions.retry)
            .accessibilityLabel(machine.retrySpokenLabel)
        } else if let openScreens = actions.openScreens {
          SettingsMachinePrimaryButton(title: "Open a screen", symbol: "display", detail: actions.screensSummary, action: openScreens)
            .accessibilityHint("Shows the lane screens on \(machine.title).")
        } else {
          Spacer(minLength: 0)
        }
        Button("Disconnect", action: actions.disconnect)
          .buttonStyle(ADEKitButtonStyle(adaptive: true))
          .fixedSize()
          .accessibilityLabel("Disconnect \(machine.title)")
      } else {
        // Connecting again is the retry for a machine outside the connected set.
        SettingsMachinePrimaryButton(
          title: error == nil ? "Connect" : "Try again",
          symbol: error == nil ? "bolt.horizontal" : "arrow.clockwise",
          action: actions.connect
        )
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
