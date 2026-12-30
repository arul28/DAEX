import SwiftUI

struct ProviderKeyReadNotice: View {
  @ObservedObject var store: AccountProviderKeysStore
  let provider: NativeApiKeyProvider
  let host: ProviderAccountsHost?
  let message: String
  @State private var reviewing = false
  @State private var replacementId = ""
  @State private var key = ""
  @State private var result: String?
  @State private var pendingAccess: AccountProviderKeySummary.PersonalCloudAccess?
  @State private var confirmAccess = false

  var body: some View {
    let row = store.keys[provider]
    let canEditAccess = host?.canChangeProviderAccounts == true && store.loaded && row?.settingsIssue == "separate_cloud_key"
      && row?.cloudSlotExcluded != true && host?.supportsProviderAccountsAction("ai.setProviderApiKeyWhere") == true
    if canEditAccess, let host, let access = row?.personalCloudAccess {
      ADESettingsNotice(message: access.allowed ? "Your personal key allows Cloud access." : result ?? message,
                        tone: .warn, actionTitle: access.allowed ? "Remove Cloud access" : "Review personal key sharing", action: {
        pendingAccess = access
        confirmAccess = true
      })
      .disabled(store.busy)
      .alert(pendingAccess?.allowed == true ? "Remove Cloud access?" : "Share your personal key with \(Brand.cloudName)?",
             isPresented: $confirmAccess) {
        Button("Cancel", role: .cancel) {}
        Button(pendingAccess?.allowed == true ? "Remove Cloud access" : "Share personal key") {
          guard let reviewed = pendingAccess else { return }
          Task {
            let saved = await store.changePersonalCloudAccess(provider: provider, access: reviewed, using: host)
            result = saved ? nil : "Couldn't confirm Cloud access. Check Providers again."
          }
        }
      } message: {
        Text(pendingAccess?.allowed == true
          ? "Cloud computers will lose access to both keys. Other computer selections stay the same."
          : "All your Cloud computers will receive your personal key. The separate key takes priority. Automatic use for new Cloud chats will be off. Other computer selections stay the same.")
      }
    }
    if let host, host.canChangeProviderAccounts, store.loaded, store.keys[provider]?.settingsIssue == "separate_cloud_key",
       row?.cloudSlotExcluded != true, row?.personalCloudAccess?.allowed != false,
       let id = store.keys[provider]?.cloudReplacementId, host.supportsProviderAccountsAction("ai.saveAccountProviderApiKey") {
      ADESettingsNotice(message: result ?? message, tone: .warn, actionTitle: "Replace Cloud key", action: {
        key = ""
        replacementId = id
        reviewing = true
      })
      .disabled(store.busy)
      .alert("Replace \(Brand.cloudName) key?", isPresented: $reviewing) {
        SecureField("New \(provider.keyName)", text: $key)
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled()
        Button("Cancel", role: .cancel) { key = "" }
        Button("Replace Cloud key", role: .destructive) {
          let value = key.trimmingCharacters(in: .whitespacesAndNewlines)
          key = ""
          Task {
            let saved = await store.replaceCloudKey(provider: provider, key: value, replacementId: replacementId, using: host)
            result = saved ? "Cloud key replaced. Automatic use for new Cloud chats is off."
              : "Couldn't confirm replacement. Check the saved key before trying again."
          }
        }
        .disabled(key.trimmingCharacters(in: .whitespacesAndNewlines).count <= 4)
      } message: {
        Text("This replaces the separate key on all your Cloud computers. Your personal key stays unchanged. Automatic use for new Cloud chats will be off.")
      }
    } else if !canEditAccess || row?.personalCloudAccess?.allowed != false {
      ADESettingsNotice(message: result ?? message, tone: .crit, actionTitle: "Refresh", action: { Task { await store.load(using: host) } })
    }
  }
}

/// Pure grouping of Cloud computers for `SettingsProviderCloudComputers`:
/// Awake computers stay at the top; sleeping computers collapse into a
/// `DisclosureGroup` by default whenever awake computers exist or there are
/// more than 3 sleeping computers. Sleeping computers are never probed or woken.
struct CloudComputerGroups: Equatable {
  let awake: [CloudServerInstance]
  let sleeping: [CloudServerInstance]
  let other: [CloudServerInstance]

  var sleepingCollapsedByDefault: Bool {
    !awake.isEmpty || sleeping.count > 3
  }
}

func isCloudComputerAvailable(_ computer: CloudServerInstance) -> Bool {
  computer.isAwake && computer.machineKey != nil && computer.unavailable == nil &&
    !computer.signedOut && !computer.pastDue && !computer.isUpdating && !computer.macStopping
}

func groupCloudComputers(_ computers: [CloudServerInstance]) -> CloudComputerGroups {
  var awake: [CloudServerInstance] = []
  var sleeping: [CloudServerInstance] = []
  var other: [CloudServerInstance] = []
  for computer in computers {
    if isCloudComputerAvailable(computer) {
      awake.append(computer)
    } else if computer.isResting {
      sleeping.append(computer)
    } else {
      other.append(computer)
    }
  }
  return CloudComputerGroups(awake: awake, sleeping: sleeping, other: other)
}

/// Fallback catalog descriptor so Cloud API key cards for Codex and Antigravity
/// still render when the remote catalog hasn't loaded or failed.
func fallbackCloudCatalogProvider(for providerId: String) -> CloudCatalogProvider {
  switch providerId.lowercased() {
  case "claude":
    return CloudCatalogProvider(provider: "claude", label: "Claude Code", remoteSignIn: "terminal", defaultModelId: nil, models: [])
  case "codex":
    return CloudCatalogProvider(provider: "codex", label: "Codex", remoteSignIn: "terminal", defaultModelId: nil, models: [])
  case "antigravity":
    return CloudCatalogProvider(provider: "antigravity", label: "Antigravity", remoteSignIn: "terminal", defaultModelId: nil, models: [])
  case "copilot":
    return CloudCatalogProvider(provider: "copilot", label: "GitHub Copilot", remoteSignIn: "device", defaultModelId: nil, models: [])
  default:
    return CloudCatalogProvider(provider: providerId, label: workProviderSignInLabel(providerId), remoteSignIn: "device", defaultModelId: nil, models: [])
  }
}

/// Derives the DAEX Cloud tab API key card's badge and status note. Cloud use is
/// the key's own `useForCloudChats` opt-in, never the personal signed-out setting,
/// and it doesn't depend on sign-ins: when on, new Cloud chats use the key even
/// when signed in. A rejected key never shows `"New chats"`.
func cloudApiKeyCardState(
  availableOnCloud: Bool,
  isAntigravity: Bool,
  isCopilot: Bool = false,
  useForCloudChats: Bool = false,
  isRejected: Bool = false
) -> (activeBadge: String?, statusNote: String) {
  guard availableOnCloud, !isRejected else { return (nil, "") }
  guard useForCloudChats else {
    return (nil, "Off for new Cloud chats. Explicit choices still work.")
  }
  return (
    "New chats",
    isCopilot
      ? "Used when no GitHub account is on. Uses your Copilot plan."
      : isAntigravity
        ? "Used for new Cloud chats instead of a Google sign-in. Billed to your Gemini API account."
        : "Used for new Cloud chats instead of a subscription sign-in. Billed to your API account."
  )
}

/// Top-of-tab API key section for `DAEX Cloud` across all three upgraded
/// providers (`claude`, `codex`, `antigravity`). Uses the unified account-scoped
/// API key contract (`ai.listAccountProviderApiKeys`, `ai.saveAccountProviderApiKey`,
/// `ai.setProviderApiKeyWhere`, `ai.removeProviderApiKey`) when any live computer
/// supports it, and falls back to `SettingsCloudProviderAccess` (never gated on
/// `provider.catalog != nil`) when no live computer is reachable.
struct SettingsCloudNativeApiKeySection: View {
  let syncService: SyncService
  let providerId: String
  let catalogProvider: CloudCatalogProvider?
  let accountKeyHost: ProviderAccountsHost?
  let machineOptions: [IntegrationMachineOption]
  var onChanged: () -> Void

  @StateObject private var apiKeys: AccountProviderKeysStore
  @State private var keySheetMode: KeySheetMode?
  @State private var toast: ADEToastMessage?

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

  /// `keys`: the page's own store, when another section reads the same key.
  init(
    syncService: SyncService,
    providerId: String,
    catalogProvider: CloudCatalogProvider?,
    accountKeyHost: ProviderAccountsHost?,
    machineOptions: [IntegrationMachineOption],
    keys: AccountProviderKeysStore? = nil,
    onChanged: @escaping () -> Void = {}
  ) {
    self.syncService = syncService
    self.providerId = providerId
    self.catalogProvider = catalogProvider
    self.accountKeyHost = accountKeyHost
    self.machineOptions = machineOptions
    self.onChanged = onChanged
    _apiKeys = StateObject(wrappedValue: keys ?? AccountProviderKeysStore())
  }

  private var nativeProvider: NativeApiKeyProvider? {
    NativeApiKeyProvider(settingsProviderId: providerId)
  }

  private var hostTaskToken: String {
    guard let host = accountKeyHost else { return "\(providerId):none" }
    return "\(AccountService.shared.identity?.userId ?? "-"):\(providerId):\(ObjectIdentifier(host)):\(host.providerAccountsConnected)"
  }

  var body: some View {
    if let nativeProvider {
      Group {
        if let host = accountKeyHost, !apiKeys.unsupported {
          unifiedSection(nativeProvider, host: host)
            .adeToast($toast)
            .sheet(item: $keySheetMode) { mode in
              AccountProviderApiKeySheet(
                provider: nativeProvider,
                host: host,
                place: .init(name: Brand.cloudName, scopeKey: IntegrationWhereScope.cloudKey, isCloud: true),
                machineOptions: machineOptions,
                store: apiKeys,
                existing: {
                  if case .manage(let summary) = mode { return summary }
                  return nil
                }(),
                onSaved: { _ in
                  toast = ADEToastMessage(text: isCopilot ? "Copilot token saved" : "API key saved")
                  onChanged()
                },
                onRemoved: {
                  toast = ADEToastMessage(text: isCopilot ? "Copilot token removed" : "API key removed")
                  onChanged()
                }
              )
            }
        } else if providerId == "codex" || providerId == "antigravity" || providerId == "copilot" {
          SettingsCloudProviderAccess(
            syncService: syncService,
            provider: catalogProvider ?? fallbackCloudCatalogProvider(for: providerId)
          )
        } else {
          ADESettingsSection(sectionTitle, hint: sectionHint, symbol: "key.fill", tint: .amber) {
            ADESettingsRows {
              ADESettingsRow(
                title: nativeProvider.keyName,
                hint: "Connect a computer with the latest \(Brand.name) to manage this key."
              ) { EmptyView() }
            }
          }
        }
      }
      // Attached outside `!apiKeys.unsupported` so switching from an older host
      // to a newer live host always re-evaluates and clears `unsupported`.
      .task(id: hostTaskToken) {
        await apiKeys.load(using: accountKeyHost)
      }
    }
  }

  static func title(for providerId: String) -> String {
    providerId == "copilot" ? "Copilot token" : "Cloud API key"
  }

  static func hint(for providerId: String) -> String? {
    providerId == "copilot" ? nil : "One key for all your cloud computers."
  }

  private var isCopilot: Bool { providerId == "copilot" }
  private var sectionTitle: String { Self.title(for: providerId) }
  private var sectionHint: String? { Self.hint(for: providerId) }

  @ViewBuilder
  private func unifiedSection(_ nativeProvider: NativeApiKeyProvider, host: ProviderAccountsHost) -> some View {
    let summary = apiKeys.summary(for: nativeProvider)?.keyInUse(isCloud: true)
    ADESettingsSection(
      sectionTitle,
      hint: sectionHint,
      symbol: "key.fill",
      tint: .amber
    ) {
      if let error = apiKeys.keyReadError(for: nativeProvider) {
        ProviderKeyReadNotice(store: apiKeys, provider: nativeProvider, host: host, message: error)
      }
      ADESettingsRows {
        if apiKeys.loading && summary == nil {
          ADESettingsLoadingRow(title: isCopilot ? "Checking saved Copilot token…" : "Checking saved API keys…")
        } else if let summary {
          let whereLabel = summary.whereScope.providerKeyWhereSummary(machines: machineOptions)
          if summary.availableOnCloud {
            let cardState = cloudApiKeyCardState(
              availableOnCloud: true,
              isAntigravity: nativeProvider == .antigravityGemini,
              isCopilot: nativeProvider == .copilot,
              useForCloudChats: summary.startsCloudChats,
              isRejected: summary.isRejected
            )
            AccountProviderApiKeyCard(
              summary: summary,
              whereLabel: whereLabel,
              activeBadge: cardState.activeBadge,
              statusNote: cardState.statusNote,
              canSelect: false,
              busy: apiKeys.busy,
              canManage: true,
              showsManualOnly: false,
              onTestConnection: host.supportsProviderAccountsAction("ai.testProviderApiKey") ? {
                testOnCloud(provider: nativeProvider, host: host)
              } : nil,
              onManage: { keySheetMode = .manage(summary) }
            )
          } else if !apiKeys.isMutedDismissed(provider: nativeProvider, targetId: IntegrationWhereScope.cloudKey) {
            AccountProviderApiKeyMutedCard(
              summary: summary,
              whereLabel: whereLabel,
              placeName: Brand.cloudName,
              busy: apiKeys.busy,
              canUseHere: true,
              onUseHere: { enableOnCloud(summary, provider: nativeProvider, host: host) },
              onManage: { keySheetMode = .manage(summary) },
              onDismiss: { apiKeys.dismissMuted(provider: nativeProvider, targetId: IntegrationWhereScope.cloudKey) }
            )
          } else {
            ADESettingsRow(
              title: "Not used on \(Brand.cloudName)",
              hint: "Your saved \(nativeProvider.keyName) is off here."
            ) {
              Button("Manage") { keySheetMode = .manage(summary) }
                .buttonStyle(ADEKitButtonStyle())
                .disabled(apiKeys.busy)
            }
          }
        } else if apiKeys.canAddKey(nativeProvider, using: host) {
          ADESettingsRow(
            title: "No \(nativeProvider.keyName)",
            hint: isCopilot
              ? "Optional. Used when no GitHub account is on."
              : "New Cloud chats use a key by default only when you turn that on."
          ) {
            Button(isCopilot ? "Add token" : "Add API key") { keySheetMode = .add }
              .buttonStyle(ADEKitButtonStyle())
              .disabled(apiKeys.busy)
          }
        } else if apiKeys.keyReadError(for: nativeProvider) == nil {
          ADESettingsRow(title: isCopilot ? "Couldn't check your saved token" : "Saved API key status unknown") {
            Button("Check again") { Task { await apiKeys.load(using: host) } }
              .buttonStyle(ADEKitButtonStyle())
          }
        }
      }
    }
  }

  private func enableOnCloud(_ summary: AccountProviderKeySummary, provider: NativeApiKeyProvider, host: ProviderAccountsHost) {
    Task {
      let nextWhere = summary.whereScope.addingMachine(IntegrationWhereScope.cloudKey)
      if await apiKeys.setWhere(provider: provider, whereScope: nextWhere, using: host) != nil {
        ADEHaptics.success()
        toast = ADEToastMessage(text: "\(summary.label) enabled on \(Brand.cloudName)")
        onChanged()
      }
    }
  }

  private func testOnCloud(provider: NativeApiKeyProvider, host: ProviderAccountsHost) {
    Task {
      if let result = await apiKeys.testProviderApiKey(provider: provider, using: host) {
        toast = ADEToastMessage(text: result.displayMessage)
        if result.kind == .ok {
          ADEHaptics.success()
          onChanged()
        }
      }
    }
  }
}

/// Counterpart of CloudComputerList. Opening a provider reads the account
/// directory only. Only an explicit tap on an awake row can connect a host.
struct SettingsProviderCloudComputers: View {
  private struct Selection: Equatable {
    let instance: String
    let machine: String
  }

  let syncService: SyncService
  /// Nil for Antigravity, which keeps one sign-in on each computer, for Copilot and for OpenCode.
  let provider: ProviderAccountProvider?
  /// True when rendering the GitHub Copilot Cloud computers section.
  var isCopilot = false
  /// Antigravity's sheet, held by the page.
  var antigravityRoute: Binding<AntigravitySheetRoute?> = .constant(nil)
  /// OpenCode's sign-in sheet, held by the page. Set only on OpenCode's page.
  var openCodeRoute: Binding<OpenCodeSignInRoute?>? = nil
  var machineOptions: [IntegrationMachineOption] = []
  var onChanged: () -> Void = {}
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @EnvironmentObject private var fleet: MachineFleet
  @StateObject private var directory = ProviderAccountsMachineDirectory()
  @State private var selected: Selection?
  @State private var reading = true
  @State private var failed = false
  @State private var refresh = 0
  @State private var attempt = 0
  @State private var connecting = false
  /// Collapsible sleeping-computers section state (initialized once on data load).
  @State private var sleepingExpanded = false
  @State private var sleepingCollapseInitialized = false
  /// Antigravity's explicit wake of a sleeping computer.
  @State private var askingToWake: CloudServerInstance?
  @State private var waking: String?
  @State private var wakeFailed: String?
  @State private var wakeTask: Task<Void, Never>?

  private func canWake(_ computer: CloudServerInstance) -> Bool {
    provider == nil && !isCopilot && openCodeRoute == nil && computer.isResting && computer.machineKey != nil && computer.unavailable == nil
      && !computer.signedOut && !computer.pastDue && !computer.isUpdating && !computer.macStopping && !computer.isStopping
  }

  private func supported(_ host: ProviderAccountsHost) -> Bool {
    if openCodeRoute != nil { return host.supportsProviderAccountsAction("ai.opencodeAccounts") }
    if isCopilot { return true }
    return provider == nil ? host.supportsProviderAccountsAction(settingsProviderSignInAction(.antigravity)) : host.supportsProviderAccounts
  }

  private static func name(_ computer: CloudServerInstance) -> String {
    computer.laneName ?? computer.name ?? Brand.cloudName
  }

  private var computers: [CloudServerInstance] {
    #if DEBUG
    if ApiConnectionsStore.shared.previewing {
      return [
        CloudServerInstance(id: "preview-1", name: "Website", status: "sleeping", pastDue: false, metadata: [:]),
        CloudServerInstance(id: "preview-2", name: "Mobile app", status: "sleeping", pastDue: false, metadata: [:])
      ]
    }
    #endif
    return syncService.cloudServerInstances.filter { !$0.isGone && !$0.isBorrowed && $0.botId == nil }
      .sorted { $0.isAwake && !$1.isAwake }
  }

  private func available(_ computer: CloudServerInstance) -> Bool {
    isCloudComputerAvailable(computer)
  }

  private func status(_ computer: CloudServerInstance) -> String {
    if let message = computer.unavailable { return message }
    if computer.signedOut { return "Signed out of \(Brand.name)" }
    if computer.pastDue { return "Payment required" }
    if computer.macStopping || computer.idleSaving || computer.isStopping { return "Going to sleep" }
    if computer.isUpdating { return "Updating" }
    if computer.isComingUp { return "Starting" }
    if computer.status == "failed" { return "Unavailable" }
    if computer.isResting { return "Sleeping" }
    return available(computer) ? "Awake" : "Connecting"
  }

  private var resolvedMachineOptions: [IntegrationMachineOption] {
    if !machineOptions.isEmpty { return machineOptions }
    return integrationMachineOptions(account: AccountService.shared, syncService: syncService)
  }

  var body: some View {
    let rows = computers
    let groups = groupCloudComputers(rows)
    let picked = groups.awake.first { $0.id == selected?.instance && $0.machineKey == selected?.machine }
    ADESettingsSection(
      "Cloud computers",
      hint: isCopilot ? nil : openCodeRoute != nil
        ? "Accounts stay on each computer."
        : "Each has its own \(provider?.title ?? "Antigravity") sign-in.",
      symbol: "cloud",
      tint: .violet,
      trailing: {
        Button { refresh += 1 } label: { Image(systemName: "arrow.clockwise") }
          .buttonStyle(ADEKitButtonStyle())
          .accessibilityLabel("Refresh cloud computers")
          .disabled(reading)
      }
    ) {
      if failed {
        ADESettingsNotice(message: "Couldn't check your cloud computers. Refresh to try again.", tone: .warn)
      }
      ADESettingsRows {
        if rows.isEmpty && reading {
          ADESettingsLoadingRow(title: "Checking cloud computers…")
        } else if rows.isEmpty && !failed {
          ADESettingsRow("Your cloud computers will appear here when you start a Cloud chat.")
        }
        ForEach(groups.awake, id: \.id) { computer in
          awakeComputerRow(computer, expanded: picked?.id == computer.id)
        }
        ForEach(groups.other, id: \.id) { computer in
          staticComputerRow(computer)
        }
        if !groups.sleeping.isEmpty {
          DisclosureGroup(isExpanded: $sleepingExpanded) {
            ADESettingsDividedRows {
              ForEach(groups.sleeping, id: \.id) { computer in
                sleepingComputerRow(computer)
              }
            }
          } label: {
            HStack(spacing: 12) {
              ADESettingsIconTile(symbol: "moon.fill", tint: .slate, size: 28)
              Text("Sleeping computers · \(groups.sleeping.count)")
                .font(.system(size: 15))
                .foregroundStyle(ADEColor.textPrimary)
            }
          }
          .disclosureGroupStyle(ADESettingsDisclosureStyle())
        }
      }
      if let computer = picked, let selected {
        let host = failed ? nil : liveHost(computer)
        let name = Self.name(computer)
        let machine = host.map { directory.machine(id: selected.machine, name: name, host: $0) }
          ?? retainedMachine(selected)
        let options = resolvedMachineOptions
        if !failed && (host == nil || host.map(supported) == false) {
          accountControls(computer)
        }
        if let openCodeRoute {
          if machine != nil, host.map(supported) != false {
            OpenCodeComputerSection(
              syncService: syncService,
              machineName: name,
              machineKey: selected.machine,
              host: host,
              isCloudComputer: true,
              route: openCodeRoute,
              onChanged: onChanged
            )
            .id(selected.machine)
          }
        } else if isCopilot {
          CopilotAccountsSection(
            machineName: name,
            machineKey: IntegrationWhereScope.cloudKey,
            isCloudOverview: false,
            isCloudComputer: true,
            host: host,
            machineOptions: options,
            onChanged: onChanged
          )
          .id(selected.machine)
        } else if provider == nil {
          if machine != nil, host.map(supported) != false {
            AntigravityComputerSection(
              machineName: name,
              machineKey: IntegrationWhereScope.cloudKey,
              isCloudComputer: true,
              host: host,
              machineOptions: options,
              route: antigravityRoute,
              onChanged: onChanged
            )
            .id(selected.machine)
          }
        } else if let provider, let machine, host?.supportsProviderAccounts != false {
          // Keep the sign-in sheet in place across a short socket reconnect.
          // A cached section is read-only and scoped to the exact selection.
          ProviderAccountsInlineSection(
            provider: provider,
            machine: machine,
            store: machine.store(for: provider),
            machineName: name,
            machineKey: IntegrationWhereScope.cloudKey,
            isCloudComputer: true,
            machineOptions: options,
            canChange: host?.canChangeProviderAccounts == true
          )
          .id(selected.machine)
          .disabled(host == nil)
        }
      }
    }
    .onChange(of: picked?.id) { _, current in
      if current == nil && !failed { selected = nil }
    }
    .onChange(of: reading) { _, isReading in
      if !isReading && !sleepingCollapseInitialized {
        sleepingExpanded = isCopilot ? false : !groupCloudComputers(computers).sleepingCollapsedByDefault
        sleepingCollapseInitialized = true
      }
    }
    .alert(
      "Wake \(askingToWake.map(Self.name) ?? "this computer")?",
      isPresented: Binding(get: { askingToWake != nil }, set: { if !$0 { askingToWake = nil } }),
      presenting: askingToWake
    ) { computer in
      Button("Wake and sign in") { wake(computer) }
      Button("Cancel", role: .cancel) {}
    } message: { _ in
      Text("Antigravity signs in on that computer, so it has to be on. \(CloudBalanceWords(AccountCloudStore.shared.account).wakingUses)")
    }
    // The page closed during the wake: no sign-in opens on another screen.
    .onDisappear { wakeTask?.cancel() }
    .task(id: refresh) {
      #if DEBUG
      if ApiConnectionsStore.shared.previewing {
        reading = false
        if !sleepingCollapseInitialized {
          sleepingExpanded = !groupCloudComputers(computers).sleepingCollapsedByDefault
          sleepingCollapseInitialized = true
        }
        return
      }
      #endif
      reading = true
      syncService.refreshCloudServerIfStale(force: refresh > 0)
      await syncService.cloudServerReadTask?.value
      guard !Task.isCancelled else { return }
      failed = syncService.cloudServerLastReadFailed
      reading = false
    }
    .task(id: "\(picked?.id ?? "")|\(attempt)") {
      guard let computer = picked, !failed, liveHost(computer) == nil else { connecting = false; return }
      connecting = true
      _ = await syncService.connectLaunchedCloudComputer(
        instanceId: computer.id, chatId: nil, origin: nil, wake: false
      )
      if !Task.isCancelled { connecting = false }
    }
  }

  @ViewBuilder
  private func awakeComputerRow(_ computer: CloudServerInstance, expanded: Bool) -> some View {
    let name = Self.name(computer)
    if let key = computer.machineKey, !failed {
      Button { selected = expanded ? nil : Selection(instance: computer.id, machine: key) } label: {
        ADESettingsRow(title: name, hint: status(computer), symbol: "cloud.fill", tint: .violet) {
          Image(systemName: expanded ? "chevron.up" : "chevron.down")
            .font(.system(size: 12, weight: .semibold)).foregroundStyle(ADEColor.textMuted)
        }
      }
      .buttonStyle(ADEKitRowButtonStyle())
    } else {
      staticComputerRow(computer)
    }
  }

  @ViewBuilder
  private func sleepingComputerRow(_ computer: CloudServerInstance) -> some View {
    let name = Self.name(computer)
    if waking == computer.id || canWake(computer) {
      ADESettingsRow(
        title: name,
        hint: wakeFailed == computer.id ? "Couldn't wake it. Try again." : status(computer),
        symbol: "moon.fill"
      ) {
        Button(waking == computer.id ? "Waking…" : "Wake and sign in") { askingToWake = computer }
          .buttonStyle(ADEKitButtonStyle())
          .disabled(waking != nil || failed)
          .accessibilityLabel("Wake \(name) and sign in to Antigravity")
      }
    } else {
      ADESettingsRow(title: name, hint: status(computer), symbol: "moon.fill") { EmptyView() }
    }
  }

  private func staticComputerRow(_ computer: CloudServerInstance) -> some View {
    ADESettingsRow(
      title: Self.name(computer),
      hint: status(computer),
      symbol: computer.isResting ? "moon.fill" : "cloud.fill"
    ) { EmptyView() }
  }

  private func wake(_ computer: CloudServerInstance) {
    guard waking == nil, let key = computer.machineKey else { return }
    waking = computer.id
    wakeFailed = nil
    wakeTask = Task {
      let host = await syncService.claudeAuthHost(instanceId: computer.id, wake: true)
      waking = nil
      guard !Task.isCancelled else { return }
      guard let host, host.providerAccountsConnected else {
        wakeFailed = computer.id
        return
      }
      selected = Selection(instance: computer.id, machine: key)
      // An older computer shows its own "update" line in the opened row.
      guard supported(host), antigravityRoute.wrappedValue == nil else { return }
      antigravityRoute.wrappedValue = AntigravitySheetRoute(step: .google, host: host, machineName: Self.name(computer))
    }
  }

  private func retainedMachine(_ selection: Selection) -> ProviderAccountsMachine? {
    guard let previous = directory.lastKnown(id: selection.machine) else { return nil }
    if previous.host === syncService,
       syncService.workspaceMachineKey != syncService.cloudFleetKey(accountMachineKey: selection.machine) {
      return nil
    }
    return previous
  }

  private func liveHost(_ computer: CloudServerInstance) -> ProviderAccountsHost? {
    guard available(computer), let key = computer.machineKey,
          let current = syncService.cloudServerInstances.first(where: { $0.id == computer.id }),
          current.machineKey == key, available(current),
          let host = syncService.connectedProviderHost(instanceId: computer.id),
          host.providerAccountsConnected else { return nil }
    return host
  }

  @ViewBuilder private func accountControls(_ computer: CloudServerInstance) -> some View {
    if let host = liveHost(computer), !supported(host) {
      ADESettingsNotice(message: SettingsPageCopy.updateADE(on: Self.name(computer)), tone: .neutral)
    } else if connecting {
      ADESettingsLoadingRow(title: "Connecting…")
    } else {
      ADESettingsNotice(message: "This computer isn't connected.", tone: .neutral,
                        actionTitle: "Retry", action: { attempt += 1 })
    }
  }
}

/// Account keys belong on their provider's detail page and work without a live computer.
struct SettingsCloudProviderAccess: View {
  let syncService: SyncService
  let provider: CloudCatalogProvider
  var startEditing: Bool = false
  @ObservedObject private var launches = AccountCloudLaunchStore.shared
  @State private var signIns: CloudAccountSignIns?
  @State private var signInsError: String?
  @State private var saveGeneration = 0
  @State private var savesOut = 0
  @State private var savesOverlapped = false
  #if DEBUG
  /// Fixture screens show these sign-ins and read nothing.
  var fixtureSignIns: CloudAccountSignIns?
  #endif

  var body: some View {
    let keys = signIns ?? launches.accountSignIns
    // Codex and Antigravity keep their sign-ins under Cloud computers, so this
    // section holds only the key.
    let native = NativeApiKeyProvider(settingsProviderId: provider.provider)
    let signIn = keys?.signIns.first { $0.providers.contains(provider.provider) }
    // OpenCode's providers take their keys on the API keys page. The older
    // OpenRouter key, which Pi shares, shows only while one is saved.
    let isOpenCode = provider.provider == "opencode"
    ADESettingsSection(
      isOpenCode ? "Other providers" : native == nil ? "\(Brand.cloudName) access" : SettingsCloudNativeApiKeySection.title(for: provider.provider),
      hint: native == nil ? nil : SettingsCloudNativeApiKeySection.hint(for: provider.provider),
      symbol: native == nil ? nil : "key.fill",
      tint: .amber
    ) {
      if let signInsError {
        ADESettingsNotice(
          message: "Couldn't read your saved keys. \(signInsError)",
          tone: .crit,
          actionTitle: "Try again",
          action: { Task { await loadSignIns() } }
        )
      } else if keys?.unknown == true {
        ADESettingsNotice(
          message: "Couldn't check your saved keys right now.",
          tone: .warn,
          actionTitle: "Try again",
          action: { Task { await loadSignIns() } }
        )
      }
      ADESettingsRows {
        if isOpenCode { OpenCodeApiKeysRow(syncService: syncService) }
        if !isOpenCode || signIn?.saved == true {
          SettingsCloudProviderRow(
            syncService: syncService,
            provider: provider,
            signIn: signIn,
            vaultUnknown: signInsError != nil || keys == nil || keys?.unknown == true,
            carried: keys?.carried[provider.provider],
            startEditing: startEditing,
            beginSave: beginSave,
            finishSave: finishSave
          )
        }
      }
    }
    .task {
      #if DEBUG
      if ApiConnectionsStore.shared.previewing {
        signIns = ApiConnectionPreview.signIns
        return
      }
      if let fixtureSignIns {
        signIns = fixtureSignIns
        return
      }
      #endif
      if launches.accountSignIns == nil || launches.accountSignIns?.unknown == true {
        await loadSignIns()
      }
    }
  }

  private func beginSave() -> SettingsCloudKeySave {
    saveGeneration += 1
    savesOut += 1
    if savesOut > 1 { savesOverlapped = true }
    return SettingsCloudKeySave(generation: saveGeneration, stamp: launches.signInsStamp(), owner: AccountService.shared.currentPairingAuthorization)
  }

  private func finishSave(_ reply: CloudAccountSignIns?, save: SettingsCloudKeySave) {
    savesOut -= 1
    if let reply, save.generation == saveGeneration, save.owner == AccountService.shared.currentPairingAuthorization {
      signInsError = nil
      // The new chat's free default reads the same answer (`workCloudNothingSignedIn`).
      launches.noteAccountSignIns(reply, savedAt: save.stamp)
    }
    guard savesOut == 0, savesOverlapped else { return }
    savesOverlapped = false
    Task { await loadSignIns() }
  }

  private func loadSignIns() async {
    let stamp = launches.signInsStamp()
    let owner = AccountService.shared.currentPairingAuthorization
    let generation = saveGeneration
    func current() -> Bool {
      owner == AccountService.shared.currentPairingAuthorization && stamp == launches.signInsStamp() && generation == saveGeneration
    }
    guard let client = await syncService.cloudServerClient() else {
      guard current() else { return }
      signInsError = "Sign in to \(Brand.name) again to see your saved keys."
      return
    }
    do {
      let read = try await client.accountSignIns()
      guard current() else { return }
      launches.noteAccountSignIns(read, readAt: stamp)
      signInsError = nil
    } catch {
      guard current() else { return }
      signInsError = cloudServerFailureMessage(error)
    }
  }
}

/// One key save: the view's save counter and the store's sign-in stamp when it started.
private struct SettingsCloudKeySave {
  let generation: Int
  let stamp: AccountSignInsStamp
  let owner: AccountPairingAuthorization?
}

private struct SettingsCloudProviderRow: View {
  let syncService: SyncService
  let provider: CloudCatalogProvider
  let signIn: CloudAccountSignIn?
  let vaultUnknown: Bool
  /// Whether ADE desktop's sign-in reached ADE Cloud (a `desktop` provider); nil when unknown.
  let carried: Bool?
  let startEditing: Bool
  let beginSave: () -> SettingsCloudKeySave
  let finishSave: (CloudAccountSignIns?, _ save: SettingsCloudKeySave) -> Void
  @Environment(\.openURL) private var openURL
  @State private var editing: Bool
  @State private var value = ""
  @State private var busy = false
  @State private var error: String?
  /// Dropped on save: the keyboard would hide the answer under the field.
  @FocusState private var fieldFocused: Bool

  init(
    syncService: SyncService,
    provider: CloudCatalogProvider,
    signIn: CloudAccountSignIn?,
    vaultUnknown: Bool,
    carried: Bool?,
    startEditing: Bool = false,
    beginSave: @escaping () -> SettingsCloudKeySave,
    finishSave: @escaping (CloudAccountSignIns?, _ save: SettingsCloudKeySave) -> Void
  ) {
    self.syncService = syncService
    self.provider = provider
    self.signIn = signIn
    self.vaultUnknown = vaultUnknown
    self.carried = carried
    self.startEditing = startEditing
    self.beginSave = beginSave
    self.finishSave = finishSave
    _editing = State(initialValue: startEditing)
  }

  // Older catalogs still describe Claude as a pasted pass. Subscription
  // sign-in belongs to the computer even if the account reports a saved item.
  private var perComputer: Bool {
    provider.provider == "claude" || provider.provider == "antigravity" || provider.remoteSignIn == "terminal"
  }
  private var isCodex: Bool { provider.provider == "codex" }
  private var isAntigravity: Bool { provider.provider == "antigravity" }
  private var isCopilot: Bool { provider.provider == "copilot" }
  /// The account sign-in stays on each computer (or syncs via GitHub for Copilot), and a saved key/token is a second way.
  private var takesOptionalKey: Bool { isCodex || isAntigravity || isCopilot }
  private var saved: Bool { signIn?.saved == true }
  private var title: String {
    if isOpenRouter { return "OpenRouter" }
    if isCopilot { return "Copilot token" }
    guard takesOptionalKey, let native = NativeApiKeyProvider(settingsProviderId: provider.provider) else { return provider.label }
    return signIn?.keyName ?? native.keyName
  }
  /// The saved OpenRouter key. The row is not shown without one.
  private var isOpenRouter: Bool { provider.provider == "opencode" }

  private var status: (text: String, tone: ADEKitTone) {
    if takesOptionalKey {
      if saved { return (isCopilot ? "Token saved" : "Key saved", .ok) }
      return (vaultUnknown ? "Not checked" : "Not added", .neutral)
    }
    if perComputer { return ("Per computer", .neutral) }
    if isOpenRouter { return ("Key saved", .ok) }
    switch provider.remoteSignIn {
    case "desktop": return carried == true ? ("Signed in from \(Brand.name) desktop", .ok) : ("Sign in from \(Brand.name) desktop", .neutral)
    case "api_key":
      if saved { return ("Key saved", .ok) }
      return vaultUnknown ? ("Couldn't check", .neutral) : ("Needs a key", .warn)
    default: return ("Signs in at your first chat", .neutral)
    }
  }

  private var line: String {
    if isCodex {
      return saved
        ? "Saved to your account and billed to your OpenAI API account."
        : "Optional. Billed to your OpenAI API."
    }
    if isAntigravity {
      return saved
        ? "Saved to your account and billed to your Gemini API account. A Google sign-in takes priority."
        : "Optional. Billed to your Gemini API."
    }
    if isCopilot {
      return saved
        ? "Used when no GitHub account is on. Uses your Copilot plan."
        : "Optional. Used when no GitHub account is on."
    }
    if perComputer { return "Not shared. Sign in on each cloud computer" }
    if isOpenRouter { return "Shared with Pi" }
    switch provider.remoteSignIn {
    case "desktop":
      return carried == true
        ? "Your \(Brand.name) desktop sign-in reached \(Brand.cloudName), so cloud chats can use it."
        : "This provider signs in only in \(Brand.name) desktop. Sign in there, and cloud chats can use it."
    case "api_key": return "\(signIn?.keyName ?? "An API key"), saved to your account."
    case "url_paste": return "Open the provider’s sign-in page and paste the code when prompted."
    default: return "The cloud computer shows a code. Enter it on the provider's page."
    }
  }

  @ViewBuilder var body: some View {
    if takesOptionalKey, !saved, !editing, signIn != nil, !vaultUnknown {
      // Nothing saved: one compact row with its one action.
      ADESettingsRow(title: title, hint: line) {
        Button(isCopilot ? "Add token" : "Add API key") { editing = true }
          .buttonStyle(ADEKitButtonStyle())
      }
    } else {
      fullRow
    }
  }

  private var fullRow: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .center, spacing: 8) {
        Text(title)
          .font(.system(size: 15, weight: .medium))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
        Spacer(minLength: 6)
        ADEKitTag(text: status.text, tone: status.tone, keepsCase: true)
      }
      Text(line)
        .font(.system(size: 12.5))
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
      if !vaultUnknown, (!perComputer && provider.remoteSignIn == "api_key") || takesOptionalKey || isOpenRouter, let signIn {
        if editing {
          HStack(spacing: 8) {
            SecureField(signIn.keyName, text: $value)
              .textInputAutocapitalization(.never)
              .autocorrectionDisabled()
              .font(.system(size: 14))
              .padding(.horizontal, 10)
              .frame(minHeight: 36)
              .background(ADEColor.recessedBackground, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
              .accessibilityLabel("\(signIn.keyName) for \(provider.label)")
              .focused($fieldFocused)
              .onSubmit(save)
            Button(busy ? "Saving…" : "Save", action: save)
              .buttonStyle(ADEKitButtonStyle(prominent: true))
              .disabled(busy || value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
          }
          HStack(spacing: 8) {
            Button("Cancel") {
              editing = false
              value = ""
            }
            .buttonStyle(ADEKitButtonStyle())
            if let link = signIn.keyUrl.flatMap(URL.init(string:)) {
              Button("Get a key") { openURL(link) }
                .buttonStyle(ADEKitButtonStyle())
            }
          }
        } else {
          HStack(spacing: 8) {
            Button(saved ? "Replace" : "Add key") { editing = true }
              .buttonStyle(ADEKitButtonStyle())
            if saved {
              Button("Remove", action: remove)
                .buttonStyle(ADEKitButtonStyle(tone: .crit))
            }
          }
          .disabled(busy)
        }
      }
      if let error {
        Text("Couldn't save the key for \(provider.label). \(error)")
          .font(.system(size: 12.5))
          .foregroundStyle(ADEColor.danger)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .padding(.vertical, 10)
    .padding(.horizontal, 14)
  }

  private func save() {
    let key = value.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let signIn, !key.isEmpty, !busy else { return }
    run {
      try await $0.saveAccountSignIn(signIn.id, key: key)
    } then: {
      value = ""
      editing = false
    }
  }

  private func remove() {
    guard let signIn, !busy else { return }
    run { try await $0.removeAccountSignIn(signIn.id) } then: {}
  }

  private func run(_ call: @escaping (CloudServerClient) async throws -> CloudAccountSignIns, then done: @escaping () -> Void) {
    busy = true
    error = nil
    fieldFocused = false
    let ticket = beginSave()
    Task {
      var reply: CloudAccountSignIns?
      defer {
        busy = false
        finishSave(reply, ticket)
      }
      guard let client = await syncService.cloudServerClient(),
            ticket.owner == AccountService.shared.currentPairingAuthorization else {
        error = "Sign in to \(Brand.name) again, then try again."
        return
      }
      do {
        reply = try await call(client)
        done()
      } catch {
        self.error = cloudServerFailureMessage(error)
      }
    }
  }
}
