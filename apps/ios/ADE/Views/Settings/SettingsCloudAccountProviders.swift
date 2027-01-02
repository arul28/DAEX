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
/// when signed in. The Copilot token is only a fallback for missing logins.
func cloudApiKeyCardState(
  availableOnCloud: Bool,
  isAntigravity: Bool,
  isCopilot: Bool = false,
  useForCloudChats: Bool = false,
  isRejected: Bool = false
) -> (activeBadge: String?, statusNote: String) {
  guard availableOnCloud, !isRejected else { return (nil, "") }
  if isCopilot {
    return (nil, useForCloudChats
      ? "Used when no GitHub account is on. Uses your Copilot plan."
      : "Off for new Cloud chats.")
  }
  guard useForCloudChats else {
    return (nil, "Off for new Cloud chats. Explicit choices still work.")
  }
  return (
    "New chats",
    isAntigravity
      ? "Used for new Cloud chats instead of a Google sign-in. Billed to your Gemini API account."
      : "Used for new Cloud chats instead of a subscription sign-in. Billed to your API account."
  )
}

/// The billing switch, the new-chat default and a tab preference are separate.
/// Only a verified automatic key matching the saved default can get a badge.
private struct SettingsCloudKeyChoice: Equatable {
  let selection: ConnectionSelection
  let state: CloudSignInKeyState
  let saved: ConnectionSelection?
  let enabled: Bool

  var automatic: Bool { state == .automatic && selection.keyVersion != nil }
  var active: Bool { automatic && enabled && saved?.matches(selection) != false }
  var pinned: Bool { saved?.id.hasPrefix("key:") == true }
  var canConfirm: Bool { automatic && enabled && saved != nil && !active }
  /// The key is off for new chats, but its automatic billing is still on
  /// beside another saved default.
  var offBesideDefault: Bool { automatic && !enabled && saved != nil && !pinned }
  var needsRelease: Bool { pinned && (state == .absent || state == .explicit || state == .rejected) }
}

/// Cloud API key section for Claude, Codex and Antigravity, and the optional
/// token inside Copilot accounts. Uses the unified account-scoped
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
  @ObservedObject var apiKeys: AccountProviderKeysStore
  var onChanged: () -> Void = {}

  @ObservedObject private var launches = AccountCloudLaunchStore.shared
  @ObservedObject private var savedKeys = ApiConnectionsStore.shared
  @StateObject private var writer = SettingsConnectionWriter()
  @State private var keySheetMode: KeySheetMode?
  @State private var toast: ADEToastMessage?
  @State private var confirming: SettingsCloudKeyChoice?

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

  private var nativeProvider: NativeApiKeyProvider? {
    NativeApiKeyProvider(settingsProviderId: providerId)
  }

  /// The account's choices for every cloud computer.
  private var connections: SettingsAgentConnections? {
    // Copilot's optional token belongs to GitHub sign-in. Its saved API keys
    // have their own section even when there is no token.
    guard !isCopilot else { return nil }
    return ConnectionHarness(rawValue: providerId).map {
      SettingsAgentConnections(
        agent: $0, machineKey: IntegrationWhereScope.cloudKey, placeName: Brand.cloudName, machines: machineOptions
      )
    }
  }

  private var unified: Bool { accountKeyHost != nil && !apiKeys.unsupported }

  private func cloudChoice(_ provider: NativeApiKeyProvider, _ connections: SettingsAgentConnections) -> SettingsCloudKeyChoice {
    let state: CloudSignInKeyState
    let version: CloudKeyVersion?
    if unified {
      let summary = apiKeys.summary(for: provider)
      version = CloudKeyVersion(summary?.keyVersion)
      if !apiKeys.loaded || apiKeys.keyReadError(for: provider) != nil { state = .unknown }
      else if let summary, summary.availableOnCloud && summary.whereScope.allowsCloud {
        if summary.isRejected { state = .rejected }
        else if version == nil { state = .unknown }
        else { state = summary.startsCloudChats ? .automatic : .explicit }
      } else { state = .absent }
    } else {
      // No awake computer. Only the account's Cloud slot can answer here.
      let signIns = launches.currentAccountSignIns
      state = signIns?.launchKeyState(providerId) ?? .unknown
      version = signIns?.launchKeyVersion(providerId)
    }
    let selection = ConnectionSelection.key(provider, keyVersion: version?.value)
    return SettingsCloudKeyChoice(
      selection: selection, state: state, saved: connections.savedDefault, enabled: connections.isOn(selection.id)
    )
  }

  var body: some View {
    if let nativeProvider {
      VStack(alignment: .leading, spacing: 16) {
        if let host = accountKeyHost, !apiKeys.unsupported {
          unifiedSection(nativeProvider, host: host)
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
        if let connections {
          let choice = cloudChoice(nativeProvider, connections)
          defaultNotice(choice, connections, provider: nativeProvider)
          if connections.agent != .antigravity {
            SettingsAgentKeysSection(
              syncService: syncService, agent: connections.agent, machineKey: IntegrationWhereScope.cloudKey,
              placeName: Brand.cloudName, machines: machineOptions,
              ownSources: sources(choice, provider: nativeProvider),
              defaultBlocked: defaultBlocked(choice, provider: nativeProvider),
              cloudKeyMayResume: choice.automatic || choice.state == .unknown,
              onToast: { toast = $0 }
            )
          }
        }
      }
      .adeToast($toast)
      .settingsConnectionsLoad(syncService)
      .alert("Use this key for new Cloud chats?", isPresented: Binding(
        get: { confirming != nil }, set: { if !$0 { confirming = nil } }
      ), presenting: confirming) { reviewed in
        Button("Use for new Cloud chats") { confirm(reviewed, provider: nativeProvider) }
        Button("Cancel", role: .cancel) {}
      } message: { _ in
        Text("This replaces the saved default. \(nativeProvider.billingNote) Existing chats keep their choice.")
      }
    }
  }

  private func sources(_ choice: SettingsCloudKeyChoice, provider: NativeApiKeyProvider) -> [SettingsConnectionSource] {
    guard choice.state == .automatic || choice.state == .explicit else { return [] }
    return [SettingsConnectionSource(
      id: choice.selection.source, label: provider.keyName,
      options: [.init(selection: choice.selection, label: provider.keyName, off: !choice.enabled)]
    )]
  }

  private func defaultBlocked(_ choice: SettingsCloudKeyChoice, provider: NativeApiKeyProvider) -> String? {
    if apiKeys.busy || apiKeys.loading { return "Checking the provider’s Cloud key." }
    if choice.state == .unknown { return "Check the provider’s Cloud key first." }
    guard choice.automatic else { return nil }
    if !unified { return "Connect a computer to turn off automatic billing for the Cloud key first." }
    return "Automatic billing is on for your \(provider.keyName). Turn it off under Manage first."
  }

  @ViewBuilder
  private func defaultNotice(
    _ choice: SettingsCloudKeyChoice, _ connections: SettingsAgentConnections, provider: NativeApiKeyProvider
  ) -> some View {
    if let error = writer.error {
      ADESettingsNotice(message: error, tone: .crit, actionTitle: "Retry", action: reload, dismiss: { writer.error = nil })
    } else if connections.agent == .antigravity, let error = savedKeys.preferencesError ?? savedKeys.loadError {
      ADESettingsNotice(message: error, tone: .warn, actionTitle: "Retry", action: reload)
    } else if connections.offered, connections.lockedReason == nil, !apiKeys.busy, !apiKeys.loading {
      if choice.state == .unknown && (!unified || apiKeys.keyReadError(for: provider) == nil) {
        ADESettingsNotice(message: "Couldn’t verify the Cloud key for new chats.", tone: .warn, actionTitle: "Retry", action: reload)
      } else if choice.needsRelease || (connections.agent == .antigravity && connections.apiDefault != nil && !choice.automatic) {
        ADESettingsNotice(
          message: "The saved Cloud key is unavailable or automatic billing is off. New chats need another choice.",
          tone: .warn, actionTitle: "Clear default",
          action: { Task { await writer.clearSharedDefault(connections, using: syncService) } }
        )
      } else if !unified, choice.automatic, !choice.enabled, choice.saved == nil || choice.pinned,
                let target = connections.target {
        ADESettingsNotice(
          message: "The Cloud key is off. New chats wait until you turn it on or choose another default.",
          tone: .warn, actionTitle: "Turn on",
          action: { Task { await writer.save(.enabled(target: target, id: choice.selection.id, enabled: true), using: syncService) } }
        )
      } else if choice.canConfirm {
        ADESettingsNotice(
          message: choice.pinned ? "The saved Cloud key changed. Confirm this key before new chats can use it."
            : connections.apiDefault != nil && !connections.apiDefaultReady
              ? "The saved default can’t start new chats. Confirm your \(provider.keyName) to use it instead."
              : "Automatic billing is on for your \(provider.keyName). The other default stays in place until you change it.",
          tone: .warn, actionTitle: choice.pinned ? "Confirm key" : "Use this key",
          action: { confirming = choice }
        )
      } else if choice.offBesideDefault {
        // Only Manage, on a connected computer, can turn automatic billing off.
        let summary = unified ? apiKeys.summary(for: provider) : nil
        ADESettingsNotice(
          message: "The saved default and Cloud billing choice don’t match. Your \(provider.keyName) is off for new chats, but its automatic billing is on. "
            + (summary != nil ? "Turn it off under Manage before you clear or change the default."
              : "Connect a computer to turn it off before you clear or change the default."),
          tone: .warn, actionTitle: summary != nil ? "Manage" : "Retry",
          action: { if let summary { keySheetMode = .manage(summary) } else { reload() } }
        )
      }
    }
  }

  private func reload() {
    writer.error = nil
    Task {
      await savedKeys.load(using: syncService, force: true)
      if let host = accountKeyHost { await apiKeys.load(using: host) }
      if !unified { await launches.loadCatalogIfNeeded(using: syncService) }
    }
  }

  private func confirm(_ reviewed: SettingsCloudKeyChoice, provider: NativeApiKeyProvider) {
    let owner = AccountService.shared.identity?.userId
    Task {
      if unified, let host = accountKeyHost { await apiKeys.load(using: host) }
      guard let owner, owner == AccountService.shared.identity?.userId, savedKeys.loaded,
            let connections, let target = connections.target, connections.lockedReason == nil,
            !apiKeys.busy, reviewed.canConfirm, cloudChoice(provider, connections) == reviewed else {
        writer.error = "The Cloud key or default changed. Review it again."
        return
      }
      await writer.save(.default(target: target, selection: reviewed.selection, forNewChats: true), using: syncService)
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
            let choice = ownKeyChoice(summary, provider: nativeProvider, cardState: cardState)
            VStack(alignment: .leading, spacing: 0) {
              AccountProviderApiKeyCard(
                summary: summary,
                whereLabel: whereLabel,
                activeBadge: choice.badge,
                statusNote: choice.note,
                canSelect: false,
                busy: apiKeys.busy,
                canManage: true,
                showsManualOnly: false,
                onTestConnection: host.supportsProviderAccountsAction("ai.testProviderApiKey") ? {
                  testOnCloud(provider: nativeProvider, host: host)
                } : nil,
                onManage: { keySheetMode = .manage(summary) }
              )
              // No "Make default" here: the setting under Manage is the one
              // place to say that new Cloud chats bill this key.
              if let selection = choice.selection, let connections, connections.offered {
                SettingsConnectionStrip(
                  connections: connections,
                  writer: writer,
                  syncService: syncService,
                  id: selection.id,
                  name: summary.label,
                  role: choice.role,
                  taggedAbove: choice.badge != nil,
                  busy: apiKeys.busy
                )
              }
            }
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
              : "A new key works on all your computers and \(Brand.cloudName). New Cloud chats start on it only when you turn that on."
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

  /// The card's tag and note beside the account's own choices.
  private func ownKeyChoice(
    _ summary: AccountProviderKeySummary, provider: NativeApiKeyProvider, cardState: (activeBadge: String?, statusNote: String)
  ) -> (selection: ConnectionSelection?, badge: String?, note: String?, role: SettingsConnectionStrip.Role) {
    if isCopilot { return (nil, nil, cardState.statusNote, .none) }
    let selection = ConnectionSelection.key(provider, keyVersion: summary.keyVersion)
    guard let connections, connections.offered, connections.lockedReason == nil else {
      return (selection, nil, nil, .none)
    }
    let choice = cloudChoice(provider, connections)
    if !choice.enabled {
      let isDefault = choice.pinned || choice.automatic && choice.saved == nil
      return (selection, nil, nil, isDefault ? .isDefault : .none)
    }
    if choice.active { return (selection, "New Cloud chats", cardState.statusNote, .isDefault) }
    if choice.state == .explicit, !choice.pinned {
      return (selection, nil, connections.apiDefaultReady ? "New Cloud chats use another saved API key."
        : "Choose this key for one chat, or turn on automatic billing under Manage.", .none)
    }
    return (selection, nil, nil, .none)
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
        : CloudPlan.isOn(provider?.rawValue)
          ? "Each can also keep its own \(provider?.title ?? "") sign-in."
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
            syncService: syncService,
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
    // section holds only the key. Grok Build manages its account-scoped xAI API
    // key in its own API key section; this row describes DAEX Cloud device sign-in.
    let native = NativeApiKeyProvider(settingsProviderId: provider.provider)
    let showsCloudKeyHeader = native != nil && provider.provider != "grok"
    let signIn = keys?.signIns.first { $0.providers.contains(provider.provider) }
    // OpenCode's providers take their keys on the API keys page. The older
    // OpenRouter key, which Pi shares, shows only while one is saved.
    let isOpenCode = provider.provider == "opencode"
    ADESettingsSection(
      isOpenCode ? "Other providers" : !showsCloudKeyHeader ? "\(Brand.cloudName) access" : SettingsCloudNativeApiKeySection.title(for: provider.provider),
      hint: !showsCloudKeyHeader ? nil : SettingsCloudNativeApiKeySection.hint(for: provider.provider),
      symbol: !showsCloudKeyHeader ? nil : "key.fill",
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

  // Older catalogs still describe Claude as a pasted pass. Its sign-in is on
  // the computer, or the subscription saved for every one (`CloudPlan`).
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
    if perComputer {
      guard let plan = CloudPlanProvider(rawValue: provider.provider), CloudPlan.isOn(provider.provider) else { return ("Per computer", .neutral) }
      return CloudPlan.runs(plan) ? ("Connected", .ok) : ("Not connected", .neutral)
    }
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
        ? "A Google sign-in stays on Google. Chats that use this key bill your Gemini API account."
        : "Optional. Billed to your Gemini API."
    }
    if isCopilot {
      return saved
        ? "Used when no GitHub account is on. Uses your Copilot plan."
        : "Optional. Used when no GitHub account is on."
    }
    if perComputer {
      return CloudPlan.isOn(provider.provider) ? "Sign in once for every cloud computer, or on one of them" : "Not shared. Sign in on each cloud computer"
    }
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
