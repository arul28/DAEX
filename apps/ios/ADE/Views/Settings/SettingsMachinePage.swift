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
          accountsPage: settingsMachineCanManageAccounts(machine, syncService: service, fleet: fleet)
            ? { provider in
              SettingsProviderAccountsPage(
                syncService: syncService,
                provider: provider,
                machineKey: machine.machineKey,
                showsMachinePicker: false
              )
            }
            : nil
        )

        SettingsMachinePageContent(
          machine: machine,
          isCloud: isCloud,
          syncService: service,
          busy: controller.busyMachineIds.contains(machine.id),
          error: controller.errors[machine.id],
          updateOrigin: updateOrigin,
          actions: actions,
          memoryFleetKey: machine.machineKey,
          loadStats: { [syncService] in
            guard let fleetKey = machine.machineKey else { return nil }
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
        .alert(AccountMachineActionCopy.unpairConfirmTitle(machine.spokenName), isPresented: $confirmForget) {
          Button("Unpair", role: .destructive) {
            controller.forget(machine)
            finishRemoval()
          }
          Button("Cancel", role: .cancel) {}
        } message: {
          Text(AccountMachineActionCopy.unpairConfirmBody)
        }
        .alert(AccountMachineActionCopy.removeConfirmTitle(machine.spokenName), isPresented: $confirmRemove) {
          Button(AccountMachineActionCopy.removeConfirmLabel, role: .destructive) {
            let targetId = machine.id
            controller.removeFromAccount(machine) {
              finishRemovalIfActive(machineId: targetId)
            }
          }
          Button("Cancel", role: .cancel) {}
        } message: {
          let base = AccountMachineActionCopy.removeConfirmBody
          if let scoutWarning = bots.scoutsLivingOnDeviceWarning(machine.account?.deviceId) {
            Text("\(base) \(scoutWarning)")
          } else {
            Text(base)
          }
        }
        .alert(AccountMachineActionCopy.forgetConfirmTitle(machine.spokenName), isPresented: $confirmForgetOnAccount) {
          Button(AccountMachineActionCopy.forgetConfirmLabel) {
            let targetId = machine.id
            controller.forgetOnAccount(machine) {
              finishRemovalIfActive(machineId: targetId)
            }
          }
          Button("Cancel", role: .cancel) {}
        } message: {
          Text(AccountMachineActionCopy.forgetConfirmBody)
        }
        .sheet(isPresented: $confirmWipe) {
          SettingsMachineWipeSheet(machine: machine) {
            let targetId = machine.id
            controller.wipeFromAccount(machine) {
              finishRemovalIfActive(machineId: targetId)
            }
          }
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

/// The ask before "Sign out and wipe": a sheet, because what goes and what
/// stays is a list. The lists match desktop's `MACHINE_WIPE_REMOVES` and
/// `MACHINE_WIPE_KEEPS` (`apps/desktop/src/shared/machineWipe.ts`);
/// `check-repo-invariants.mjs` checks that they stay equal.
struct SettingsMachineWipeSheet: View {
  let machine: SettingsMachine
  let onConfirm: () -> Void

  @Environment(\.dismiss) private var dismiss
  @State private var contentHeight: CGFloat = 440
  @State private var footerHeight: CGFloat = 130

  static let removes = [
    "\(Brand.name) sign-in, API keys and pairing",
    "Chats, CTO memory, logs and caches",
    "Personal chats and their folders",
    "Extra AI accounts and copied sign-ins",
    "In-app browser sign-ins",
  ]

  static let keeps = [
    "Repos, lane folders and unpushed commits",
    "Templates, skills and workflows",
    "Each AI tool's main sign-in",
    "The \(Brand.name) app",
  ]

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 20) {
        VStack(alignment: .leading, spacing: 6) {
          Text("Sign out and wipe?")
            .font(.title2.weight(.bold))
            .foregroundStyle(ADEColor.textPrimary)
            .accessibilityAddTraits(.isHeader)
          HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: machine.symbol).accessibilityHidden(true)
            Text(machine.spokenName)
          }
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
          Text(machine.isLive || (machine.online && !machine.isAsleep)
            ? "It leaves your account now, then wipes itself."
            : "It leaves your account now and wipes itself when it’s next online.")
            .font(.subheadline)
            .foregroundStyle(ADEColor.textSecondary)
        }
        group("Erased", lines: Self.removes, symbol: "xmark.circle.fill", tint: ADEColor.danger)
        group("Stays", lines: Self.keeps, symbol: "checkmark.circle.fill", tint: ADEColor.success)
        Text("Anything it can’t remove shows in your computer list.")
          .font(.footnote)
          .foregroundStyle(ADEColor.textMuted)
      }
      .fixedSize(horizontal: false, vertical: true)
      .frame(maxWidth: ADESettingsPageLayout.readingWidth, alignment: .leading)
      .frame(maxWidth: .infinity)
      .padding(.horizontal, 20)
      .padding(.top, 30)
      .padding(.bottom, 12)
      .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { contentHeight = $0 }
    }
    .scrollBounceBehavior(.basedOnSize)
    // The answer stays on screen at any text size; only the lists scroll.
    .safeAreaInset(edge: .bottom, spacing: 0) {
      VStack(spacing: 10) {
        Button("Sign out and wipe") {
          dismiss()
          onConfirm()
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true, brand: ADEColor.danger))
        .accessibilityIdentifier("machine-wipe-confirm-button")
        Button("Cancel") { dismiss() }
          .buttonStyle(ADEKitButtonStyle(wide: true))
      }
      .frame(maxWidth: ADESettingsPageLayout.readingWidth)
      .frame(maxWidth: .infinity)
      .padding(.horizontal, 20)
      .padding(.vertical, 12)
      .background(ADEColor.pageBackground)
      .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { footerHeight = $0 }
    }
    .background(ADEColor.pageBackground.ignoresSafeArea())
    .presentationDetents([.height(contentHeight + footerHeight), .large])
    .presentationDragIndicator(.visible)
  }

  private func group(_ title: String, lines: [String], symbol: String, tint: Color) -> some View {
    VStack(alignment: .leading, spacing: 9) {
      ADEFlatSectionHeader(title)
      ForEach(lines, id: \.self) { line in
        Label {
          Text(line).foregroundStyle(ADEColor.textPrimary)
        } icon: {
          Image(systemName: symbol).foregroundStyle(tint)
        }
        .font(.subheadline)
      }
    }
    .accessibilityElement(children: .contain)
  }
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

/// A live machine whose accounts the phone can manage.
@MainActor
func settingsMachineCanManageAccounts(
  _ machine: SettingsMachine,
  syncService: SyncService,
  fleet: MachineFleet
) -> Bool {
  guard machine.isLive, let key = machine.machineKey else { return false }
  // The fleet can retain a stopped connection after this computer opens a project.
  if key == syncService.workspaceMachineKey { return syncService.connectionState == .connected }
  return fleet.connection(for: key)?.supportsProviderAccounts == true
}

private struct MachineTerminalSignInItem: Identifiable {
  let id = UUID()
  let provider: String
  let host: ProviderAccountsHost
}

/// The unified per-computer page body: compact flat inline status header on top,
/// then flat sections with hairlines (Screen, Updates, Projects, System, Memory,
/// AI accounts, Details). Disconnect and destructive actions live in the toolbar
/// management menu. Shared by live pages and DEBUG previews.
struct SettingsMachinePageContent<Screens: View>: View {
  let machine: SettingsMachine
  var isCloud = false
  var syncService: SyncService? = nil
  @State private var terminalSignIn: MachineTerminalSignInItem? = nil

  private var claudeHost: ProviderAccountsHost? {
    guard let key = machine.machineKey else { return nil }
    if key == syncService?.workspaceMachineKey { return syncService }
    return syncService?.machineFleet?.connection(for: key)
  }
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

        SettingsMachineChecksSection(
          accountMachineKey: machine.account?.machineKey,
          fleetKey: machine.machineKey,
          machineName: machine.title,
          isCloud: isCloud,
          syncService: syncService
        )

        if machine.isLive, let claudeHost {
          let antigravity = claudeHost.supportsProviderAccountsAction(settingsProviderSignInAction(.antigravity)) ? ["antigravity"] : []
          ForEach(["claude", "codex"] + antigravity, id: \.self) { signInProvider in
            let signedIn = (machine.account?.inventory?.providers.first { $0.provider == signInProvider }?.accounts ?? 0) > 0
            HStack {
              WorkProviderLogo(provider: signInProvider, tint: providerTint(signInProvider), size: 22)
              Text(signInProvider == "claude" ? "Claude" : workProviderSignInLabel(signInProvider))
              Spacer()
              Button(signedIn ? "Sign in again" : "Sign in") {
                terminalSignIn = MachineTerminalSignInItem(provider: signInProvider, host: claudeHost)
              }
              .buttonStyle(ADEKitButtonStyle())
            }
          }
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
    .scrollIndicators(.hidden)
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
    .sheet(item: $terminalSignIn) { item in
      if item.provider == "antigravity" {
        AntigravitySheet(route: .init(step: .google, host: item.host, machineName: machine.title))
          .onDisappear { Task { await onRefresh?() } }
      } else {
        ClaudeTerminalSignInSheet(provider: item.provider, host: item.host, machineName: machine.title) { _ in
          Task { await onRefresh?() }
        }
      }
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
      // A computer that has been away for hours no longer knows it is plugged in.
      if syncMachinePowerReadingIsFresh(directoryOnline: machine.online, lastSeenAt: machine.lastSeenAt),
         let power = accountMachinePowerClause(account.power) {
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
    // The status line already says "Live", "Online" or "Last seen 3h ago",
    // unless it shows an error or "Connecting…" in its place.
    if !machine.isLive, !machine.online {
      let lastSeen = machineReachabilityText(isConnected: false, directoryOnline: false, lastSeenAt: machine.lastSeenAt)
      if error != nil || busy || !machine.subtitle.contains(lastSeen) {
        facts.append(Fact(label: "Last seen", value: lastSeen.replacingOccurrences(of: "Last seen ", with: "")))
      }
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
      return "Open \(Brand.name) on \(machine.title) to connect."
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

// MARK: - Per-computer automatic checks trust (`machine.checks-allowed.<machineKey>`)

/// Native iOS parity for Settings › Your computers › `<computer>` ›
/// "Let agents run checks here without asking". Reads and writes strictly to
/// the signed-in account (`/attention/account/settings`, scope `all`), verifies
/// non-Cloud status fail-closed before saving, and stays visible & dimmed with
/// reason for DAEX Cloud computers, signed-out accounts, or load failures.
/// Pure key resolution & validation for per-computer automatic checks trust
/// (`machine.checks-allowed.<accountMachineKey>`). Fleet keys (`machine:<deviceId>`)
/// contain a colon rejected by push-relay's `parseSettingKey`; callers must resolve
/// the real account machine key first.
enum SettingsMachineChecksKey {
  private static let allowedChars = CharacterSet(
    charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-"
  )

  static func validate(_ rawKey: String?) -> String? {
    guard let key = rawKey?.trimmingCharacters(in: .whitespacesAndNewlines), !key.isEmpty else { return nil }
    guard key.unicodeScalars.allSatisfy({ allowedChars.contains($0) }) else { return nil }
    return key
  }

  static func resolve(
    accountMachineKey: String?,
    fleetKey: String?,
    mapFleetKey: (String) -> String?
  ) -> String? {
    if let direct = validate(accountMachineKey) { return direct }
    if let fleetKey, let mapped = mapFleetKey(fleetKey), let valid = validate(mapped) { return valid }
    return nil
  }

  /// Whether a `/cloud/instances` failure should fall back to `/cloud/bootstrap?instances=0`
  /// for authoritative Cloud-key verification (matching Desktop & hosted web).
  static func shouldTryBootstrapFallback(after error: Error) -> Bool {
    guard let cloudError = error as? CloudServerClient.Failure else { return false }
    switch cloudError {
    case .noAccess:
      return true
    case .refused(let code, _, _):
      return code == "account_blocked"
    default:
      return false
    }
  }
}

private struct SettingsMachineChecksSection: View {
  let accountMachineKey: String?
  let fleetKey: String?
  let machineName: String
  let isCloud: Bool
  let syncService: SyncService?

  @ObservedObject private var account = AccountService.shared
  @State private var loaded = false
  @State private var loadError: String? = nil
  @State private var allowed = true
  @State private var saving = false
  @State private var saveError: String? = nil

  private static let keyPrefix = "machine.checks-allowed."
  private static let isoFormatter: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f
  }()

  private var validKey: String? {
    SettingsMachineChecksKey.resolve(
      accountMachineKey: accountMachineKey,
      fleetKey: fleetKey,
      mapFleetKey: { account.accountMachineKey(forFleetKey: $0) }
    )
  }

  private var signedIn: Bool { account.phase == .signedIn }

  private var disabled: Bool {
    isCloud || validKey == nil || !signedIn || !loaded || loadError != nil || saving
  }

  private var effectiveChecked: Bool {
    !isCloud && validKey != nil && signedIn && loaded && loadError == nil && allowed
  }

  private var hint: String {
    if isCloud {
      return "\(Brand.cloudName) computers use credits, so agents always ask before running checks there."
    }
    if validKey == nil {
      if account.machinesState == .loaded && fleetKey != nil {
        return "Sign this computer into your \(Brand.name) account to sync automatic checks."
      }
      return "Still identifying this computer…"
    }
    if !signedIn {
      return "Sign in to \(Brand.name) to sync this across your computers."
    }
    if !loaded {
      return "Checking your account setting…"
    }
    if let loadError {
      return loadError
    }
    if effectiveChecked {
      return "iPhone simulators and Android emulators from your other computers run here automatically while this computer has room. Still asks if it’s busy or low on memory."
    }
    return "Always asks you with a card before agents on your other computers run simulators or emulators here."
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      ADEFlatSectionHeader("Agent checks")
      Toggle(isOn: Binding(
        get: { effectiveChecked },
        set: { next in
          guard !disabled, let key = validKey else { return }
          Task { await save(machineKey: key, next: next) }
        }
      )) {
        VStack(alignment: .leading, spacing: 3) {
          Text("Let agents run checks here without asking")
            .font(.body)
            .foregroundStyle(disabled ? ADEColor.textSecondary : ADEColor.textPrimary)
          Text(hint)
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
      .disabled(disabled)
      .opacity(disabled ? 0.65 : 1)
      .padding(.vertical, 6)

      if let saveError {
        Text(saveError)
          .font(.footnote)
          .foregroundStyle(ADEColor.danger)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .task(id: "\(validKey ?? ""):\(account.phase == .signedIn):\(isCloud)") {
      await load()
    }
  }

  @MainActor
  private func load() async {
    saveError = nil
    guard !isCloud, signedIn, let key = validKey else {
      loaded = true
      loadError = nil
      allowed = !isCloud
      return
    }
    loaded = false
    loadError = nil
    do {
      let raw = try await AccountSettingsClient().read(scope: "all", key: Self.keyPrefix + key)
      guard !Task.isCancelled else { return }
      allowed = Self.parseAllowed(raw)
      loaded = true
    } catch {
      guard !Task.isCancelled else { return }
      if !Self.isExpectedError(error) {
        CrashReporting.capture(error, context: ["area": "settings_machine_checks", "op": "load"])
      }
      loaded = true
      loadError = "Couldn't load your account setting. Try again in a moment."
    }
  }

  @MainActor
  private func save(machineKey key: String, next: Bool) async {
    saving = true
    saveError = nil
    defer { saving = false }
    let expectedOwnerId = account.identity?.userId
    guard signedIn, expectedOwnerId != nil else {
      saveError = "Sign in to \(Brand.name) to change automatic checks for your computers."
      return
    }
    guard let syncService else {
      saveError = "Couldn't verify whether that computer is a \(Brand.cloudName) computer right now. Try again in a moment."
      return
    }
    // Authoritative fail-closed directory + Cloud verification matching desktop & hosted web.
    async let machinesRefresh: Void = account.loadMachines()
    async let verifiedCloudKeysTask: Set<String>? = Self.fetchVerifiedCloudKeys(syncService: syncService)
    _ = await machinesRefresh
    let verifiedCloudKeys = await verifiedCloudKeysTask
    guard !Task.isCancelled else { return }
    guard account.phase == .signedIn, account.identity?.userId == expectedOwnerId else {
      saveError = "Your signed-in \(Brand.name) account changed. Try again."
      return
    }
    guard account.machinesState == .loaded else {
      saveError = "Couldn't refresh your computers right now. Try again in a moment."
      return
    }
    guard let verifiedCloudKeys else {
      saveError = "Couldn't verify whether that computer is a \(Brand.cloudName) computer right now. Try again in a moment."
      return
    }
    let lowerKey = key.lowercased()
    let match = account.machines.first { $0.machineKey.caseInsensitiveCompare(key) == .orderedSame }
    if isCloud
      || verifiedCloudKeys.contains(lowerKey)
      || match?.cloud != nil
      || (match.map { settingsMachineIsCloud($0, syncService: syncService) } == true) {
      saveError = "\(Brand.cloudName) computers use credits, so agents always ask before running checks there."
      return
    }
    if next && match == nil {
      saveError = "Couldn't verify that computer on your \(Brand.name) account right now. Try again in a moment."
      return
    }
    let payload: [String: Any] = [
      "allowed": next,
      "updatedAt": Self.isoFormatter.string(from: Date()),
    ]
    do {
      try await AccountSettingsClient().write(scope: "all", key: Self.keyPrefix + key, value: payload)
      guard !Task.isCancelled, account.phase == .signedIn, account.identity?.userId == expectedOwnerId else { return }
      allowed = next
    } catch {
      guard !Task.isCancelled else { return }
      if !Self.isExpectedError(error) {
        CrashReporting.capture(error, context: ["area": "settings_machine_checks", "op": "save"])
      }
      saveError = error.localizedDescription
    }
  }

  private static func fetchVerifiedCloudKeys(syncService: SyncService) async -> Set<String>? {
    guard let client = await syncService.cloudServerClient() else { return nil }
    do {
      let instances = try await client.instances()
      return Set(
        instances
          .compactMap { $0.machineKey?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
          .filter { !$0.isEmpty }
      )
    } catch {
      if SettingsMachineChecksKey.shouldTryBootstrapFallback(after: error) {
        // Match desktop (`cloudBrainAccess.ts`) and hosted web (`accountSettings.ts`):
        // HTTP 404 (`.noAccess`) or HTTP 403 `account_blocked` (`.refused(code: "account_blocked")`)
        // on `/cloud/instances` does not alone prove zero Cloud computers. Verify through
        // `/cloud/bootstrap?instances=0` and fail closed if absent/unreachable.
        do {
          guard let bootstrap = try await client.bootstrap(includeInstances: false) else { return nil }
          return Set(
            bootstrap.machines.machines
              .filter { $0.cloud != nil }
              .map { $0.machineKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
              .filter { !$0.isEmpty }
          )
        } catch {
          if !isExpectedError(error) {
            CrashReporting.capture(error, context: ["area": "settings_machine_checks", "op": "verify_cloud_bootstrap"])
          }
          return nil
        }
      }
      if !isExpectedError(error) {
        CrashReporting.capture(error, context: ["area": "settings_machine_checks", "op": "verify_cloud_instances"])
      }
      return nil
    }
  }

  private static func isExpectedError(_ error: Error) -> Bool {
    if error is CancellationError || error is URLError { return true }
    if let clientError = error as? AccountSettingsClient.ClientError {
      switch clientError {
      case .signedOut, .unsupported, .refused, .transport:
        return true
      }
    }
    if let cloudError = error as? CloudServerClient.Failure {
      switch cloudError {
      case .noAccess, .unauthorized, .refused:
        return true
      default:
        return false
      }
    }
    return false
  }

  private static func parseAllowed(_ raw: Any?) -> Bool {
    if let flag = raw as? Bool { return flag }
    if let dict = raw as? [String: Any], let flag = dict["allowed"] as? Bool { return flag }
    return true
  }
}
