import CryptoKit
import SwiftUI

// MARK: - Presentation helpers

/// The quota windows the usage snapshot holds for one account, short window first.
func providerAccountWindows(_ account: ProviderAccount, snapshot: MobileUsageQuotaSnapshot?) -> [MobileUsageQuotaWindow] {
  guard let snapshot else { return [] }
  let usageIds = Set((snapshot.accounts ?? []).filter { $0.instanceId == account.id }.map(\.id))
  let windows = snapshot.windows.filter { window in
    guard window.provider == account.provider, let accountId = window.accountId else { return false }
    return usageIds.contains(accountId) || accountId == account.id
  }
  var seen = Set<String>()
  return windows
    .sorted { adeUsageWindowRank(adeUsageWindowLabel($0)) < adeUsageWindowRank(adeUsageWindowLabel($1)) }
    .filter { seen.insert(adeUsageWindowLabel($0)).inserted }
}

/// The one-line state under an account's name. The name is the email; the
/// internal id is never shown.
func providerAccountDetailLine(_ account: ProviderAccount) -> String? {
  if account.loginBroken == true { return "Sign in again" }
  if account.signedIn { return account.plan.map(providerAccountPlanName) }
  if account.apiKeyLogin == true { return "API key detected" }
  if account.cloudToken == true { return "On all your Cloud computers" }
  if account.environmentLogin == true { return "Signed in via environment" }
  return "Sign in to use it for chats"
}

/// A plan name for display: "pro" reads "Pro". `capitalized` also lowers the
/// other letters, which turned "ChatGPT Pro" into "Chatgpt Pro".
func providerAccountPlanName(_ plan: String) -> String {
  plan.split(separator: " ").map { $0.prefix(1).uppercased() + $0.dropFirst() }.joined(separator: " ")
}

/// How many distinct logins the accounts hold: a copy (`sameLoginAs`) adds no
/// quota, so it is not another account. Desktop `countProviderLogins`.
func providerAccountLoginCount(_ accounts: [ProviderAccount]) -> Int {
  accounts.filter { $0.sameLoginAs == nil }.count
}

/// The provider's name, for an account of either provider.
func providerAccountProviderTitle(_ account: ProviderAccount) -> String {
  ProviderAccountProvider(rawValue: account.provider)?.title ?? account.provider.capitalized
}

/// What removing an account does, for both places that offer it.
func providerAccountRemoveMessage(hostName: String?) -> String {
  "\(Brand.name) signs this account out on \(hostName ?? "the machine") and stops using it. Adding it back starts with a fresh sign-in."
}

/// What "Remove login" does, in one line (desktop `removeOwnLogin.tsx`).
func providerAccountRemoveLoginMessage(_ account: ProviderAccount, hostName: String?) -> String {
  let there = hostName ?? "the machine"
  return "Stays signed in on \(there). \(Brand.name) stops using it."
}

/// What signing an account out does. The machine's own login is the one the
/// terminal's CLI uses, so that is said (desktop `onAction` "signOut").
func providerAccountSignOutMessage(_ account: ProviderAccount, hostName: String?) -> String {
  let provider = providerAccountProviderTitle(account)
  if account.isMachineLogin {
    return "This is \(hostName ?? "the machine")'s own \(provider) login, so \(provider) in its terminal is signed out too."
  }
  return "The account stays. Sign in puts a login back."
}

/// An account's tags: where new chats go, a broken login, a copy of another
/// login, and Claude's long subagent cache (desktop `AccountCard` header).
struct ProviderAccountBadges: View {
  let account: ProviderAccount
  var routingBadge: String?

  var body: some View {
    // Tags never shrink, so several of them wrap instead of leaving the row.
    LaneChipFlowLayout(spacing: 6, lineSpacing: 4) {
      if let routingBadge { ADEKitTag(text: routingBadge, tone: .accent) }
      if account.apiKeyLogin == true, !account.signedIn, account.loginBroken != true {
        ADEKitTag(text: "API key", tone: .ok, keepsCase: true)
      }
      if account.environmentLogin == true, account.cloudToken != true, !account.signedIn, account.loginBroken != true {
        ADEKitTag(text: "Env", tone: .ok, keepsCase: true)
      }
      if account.loginBroken == true { ADEKitTag(text: "Signed out", tone: .warn) }
      if account.sameLoginAs != nil, account.loginBroken != true { ADEKitTag(text: "Copy") }
      if account.subagentPromptCacheTtl == "1h" { ADEKitTag(text: "1h cache") }
      // The detail page says what happened and offers to sign it back in.
      if account.replacedAccount != nil { ADEKitTag(text: "Login replaced", tone: .warn) }
    }
  }
}

/// An account's state and its tags on one line, under a name that keeps the
/// full width of the row. The tags drop to their own line when both don't fit.
struct ProviderAccountDetailLine<Badges: View>: View {
  let text: String?
  var color: Color = ADEColor.textSecondary
  @ViewBuilder var badges: () -> Badges

  var body: some View {
    ViewThatFits(in: .horizontal) {
      HStack(spacing: 8) {
        if let text { label(text).lineLimit(1) }
        badges().fixedSize()
      }
      VStack(alignment: .leading, spacing: 5) {
        if let text { label(text).fixedSize(horizontal: false, vertical: true) }
        badges()
      }
    }
  }

  private func label(_ text: String) -> some View {
    Text(text)
      .font(.system(size: 12.5))
      .foregroundStyle(color)
  }
}

// MARK: - Page

/// A machine the AI accounts page can show.
struct ProviderAccountsMachineOption: Identifiable, Equatable {
  let id: String
  let name: String
}

/// Settings → AI accounts: the Claude and Codex logins of each connected
/// machine. Logins live on the machine, so each machine has its own accounts,
/// default and smart balance; the picker switches between them without
/// changing connections.
struct SettingsProviderAccountsPage: View {
  let syncService: SyncService
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @EnvironmentObject private var fleet: MachineFleet
  @State private var provider: ProviderAccountProvider
  @State private var selectedMachineId: String?
  @StateObject private var directory = ProviderAccountsMachineDirectory()

  /// Non-nil when the caller opened this page for a specific computer (for
  /// example from its machine page). Preserves explicit cloud selection when
  /// that computer supports provider accounts.
  private let explicitMachineKey: String?

  /// False leaves the machine picker off: the caller already stands on one
  /// machine's page, so a second picker for the same thing only confuses.
  private let showsMachinePicker: Bool

  /// `machineKey` opens on that machine (from its machine page); nil opens on
  /// an available connected computer.
  init(
    syncService: SyncService,
    provider: ProviderAccountProvider = .claude,
    machineKey: String? = nil,
    showsMachinePicker: Bool = true
  ) {
    self.syncService = syncService
    self.explicitMachineKey = machineKey
    self.showsMachinePicker = showsMachinePicker
    _provider = State(initialValue: provider)
    // Pin the machine chosen when the page opened so connection transitions
    // cannot silently retarget an open AI accounts screen onto a different
    // computer. Never default-seed from a disconnected or cloud workspace link;
    // explicit `machineKey` selection is preserved as-is.
    let defaultWorkspaceKey: String? = (!syncService.workspaceDisconnectedByUser
      && !syncService.isCloudFleetKey(syncService.workspaceMachineKey))
      ? syncService.workspaceMachineKey
      : nil
    let initialMachineKey = machineKey ?? defaultWorkspaceKey
    _selectedMachineId = State(initialValue: initialMachineKey)
  }

  private var currentSocketId: String { syncService.workspaceMachineKey ?? "current" }
  /// Machines that have already rendered `ProviderAccountsScreen` during this
  /// visit. Keeping them mounted across a brief reconnect (such as >10 s in
  /// Safari during OAuth) prevents tearing down an open `ProviderAccountSignInSheet`.
  @State private var mountedMachineIds: Set<String> = []

  /// Every live computer that can manage its accounts from here (plus a pinned
  /// computer that is briefly reconnecting so its open sign-in sheet stays alive).
  private var choices: [(option: ProviderAccountsMachineOption, host: ProviderAccountsHost)] {
    var result: [(ProviderAccountsMachineOption, ProviderAccountsHost)] = []
    let socketMounted = mountedMachineIds.contains(currentSocketId) && selectedMachineId == currentSocketId
    let workspaceIsCloud = syncService.isCloudFleetKey(syncService.workspaceMachineKey)
    let allowWorkspaceSocket = !workspaceIsCloud || explicitMachineKey == currentSocketId || socketMounted
    if allowWorkspaceSocket
      && !syncService.workspaceDisconnectedByUser
      && (syncService.providerAccountsConnected || socketMounted) {
      result.append((
        ProviderAccountsMachineOption(id: currentSocketId, name: syncService.hostName ?? "Connected computer"),
        syncService
      ))
    }
    // DAEX Cloud's sign-ins are the account's (the DAEX Cloud sign-ins card),
    // never one cloud computer's, unless that cloud computer was explicitly
    // selected by the caller and supports accounts.
    for machine in fleet.machines where machine.machineKey != syncService.workspaceMachineKey
      && (!syncService.isCloudFleetKey(machine.machineKey) || machine.machineKey == explicitMachineKey) {
      guard let connection = fleet.connection(for: machine.machineKey) else { continue }
      let isMountedSelection = mountedMachineIds.contains(machine.machineKey) && machine.machineKey == selectedMachineId
      guard (machine.state == .live && connection.supportsProviderAccounts) || isMountedSelection else { continue }
      result.append((ProviderAccountsMachineOption(id: machine.machineKey, name: machine.name), connection))
    }
    return result
  }

  var body: some View {
    let choices = self.choices
    let wantedId = selectedMachineId ?? choices.first?.option.id
    let selected = wantedId.flatMap { id in choices.first { $0.option.id == id } }
    let canShowSelected = selected.map {
      $0.host.supportsProviderAccounts || mountedMachineIds.contains($0.option.id)
    } ?? false
    Group {
      if let selected {
        if !canShowSelected {
          ProviderAccountsUnavailableView(hostName: selected.option.name, connected: selected.host.providerAccountsConnected)
        } else {
          let machine = directory.machine(id: selected.option.id, name: selected.option.name, host: selected.host)
          let isCloud = syncService.isCloudFleetKey(selected.option.id)
          let targetMachineKey = isCloud
            ? IntegrationWhereScope.cloudKey
            : (AccountService.shared.accountMachineKey(forFleetKey: selected.option.id) ?? selected.option.id)
          let machineOptions = integrationMachineOptions(account: AccountService.shared, syncService: syncService)
          ProviderAccountsScreen(
            provider: $provider,
            machine: machine,
            store: machine.store(for: provider),
            canChange: selected.host.canChangeProviderAccounts,
            machines: showsMachinePicker ? choices.map(\.option) : [],
            selectedMachineId: showsMachinePicker
              ? Binding(get: { selected.option.id }, set: { selectedMachineId = $0 })
              : nil,
            machineKey: targetMachineKey,
            isCloudComputer: isCloud,
            machineOptions: machineOptions
          )
          .id(machine.id)
          .onAppear {
            if selectedMachineId == nil {
              selectedMachineId = selected.option.id
            }
            if selected.host.supportsProviderAccounts {
              mountedMachineIds.insert(selected.option.id)
            }
          }
        }
      } else if let wantedId {
        // The machine picked here dropped off. Say so rather than quietly
        // showing another computer's accounts, where the next tap would
        // change a different machine than the one the user chose.
        let fallback = choices.first
        ProviderAccountsMachineGoneView(
          machineName: fleet.machine(for: wantedId)?.name
            ?? (wantedId == currentSocketId ? syncService.hostName : nil)
            ?? "That computer",
          fallbackName: fallback?.option.name,
          showFallback: fallback.map { choice in { selectedMachineId = choice.option.id } }
        )
      } else {
        ProviderAccountsUnavailableView(hostName: syncService.hostName, connected: false)
      }
    }
    .onChange(of: selected?.option.id, initial: true) { _, resolvedId in
      if selectedMachineId == nil, let resolvedId {
        selectedMachineId = resolvedId
      }
    }
    .navigationTitle("AI accounts")
    .navigationBarTitleDisplayMode(.inline)
    .settingsPageClose()
  }
}

/// Which machine's accounts are on screen, and a menu to switch when there
/// is more than one.
struct ProviderAccountsMachinePicker: View {
  let machines: [ProviderAccountsMachineOption]
  @Binding var selectedId: String

  private var selected: ProviderAccountsMachineOption? { machines.first { $0.id == selectedId } }

  var body: some View {
    if machines.count > 1 {
      ADEMenu {
        ForEach(machines) { machine in
          Button {
            selectedId = machine.id
          } label: {
            // Two texts make an iOS menu row a title and a subtitle.
            Text(machine.name)
            Text("Connected")
            Image(systemName: machine.id == selectedId ? "checkmark" : "desktopcomputer")
          }
        }
      } label: { label(showsChevron: true) }
      .accessibilityLabel("Machine: \(selected?.name ?? "")")
    } else {
      label(showsChevron: false)
    }
  }

  private func label(showsChevron: Bool) -> some View {
    HStack(spacing: 12) {
      ADESettingsIconTile(symbol: "desktopcomputer", tint: .accent, size: 32)
      VStack(alignment: .leading, spacing: 1) {
        Text(selected?.name ?? "Connected computer")
          .font(.system(size: 15, weight: .medium))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
        Text(showsChevron ? "\(machines.count) computers" : "Connected")
          .font(.system(size: 12.5))
          .foregroundStyle(ADEColor.textSecondary)
      }
      Spacer(minLength: 8)
      if showsChevron {
        Image(systemName: "chevron.up.chevron.down")
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(ADEColor.textMuted)
      }
    }
    .contentShape(Rectangle())
  }
}

/// The page body, with no host of its own: the live page and the fixture
/// screens both render it.
struct ProviderAccountsScreen: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  @Binding var provider: ProviderAccountProvider
  @ObservedObject var machine: ProviderAccountsMachine
  @ObservedObject var store: ProviderAccountsStore
  var canChange = true
  var machines: [ProviderAccountsMachineOption] = []
  var selectedMachineId: Binding<String>?
  /// Account machine key (or `IntegrationWhereScope.cloudKey` on Cloud) for 1-click "Use here".
  var machineKey: String? = nil
  var isCloudComputer = false
  /// Options for the computer scope picker in the unified API key sheet.
  var machineOptions: [IntegrationMachineOption] = []
  @StateObject private var apiKeys = AccountProviderKeysStore()
  @ObservedObject private var savedKeys = ApiConnectionsStore.shared
  @StateObject private var writer = SettingsConnectionWriter()
  @State private var adding = false
  @State private var signIn: ProviderAccountSignInRoute?
  @State private var removing: ProviderAccount?
  @State private var signingOut: ProviderAccount?
  @State private var removingLogin: ProviderAccount?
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

  private var nativeKeyProvider: NativeApiKeyProvider { provider.nativeApiKeyProvider }
  /// The key this place starts chats on.
  private var keySummary: AccountProviderKeySummary? {
    apiKeys.summary(for: nativeKeyProvider)?.keyInUse(isCloud: isCloudComputer)
  }
  private var targetScopeKey: String? { isCloudComputer ? IntegrationWhereScope.cloudKey : machineKey }
  private var dismissTargetId: String { targetScopeKey ?? machine.name }
  private var keyAvailableHere: Bool {
    guard let keySummary else { return false }
    return isCloudComputer ? keySummary.availableOnCloud : keySummary.availableHere
  }
  /// The key has its own row here, with Manage or Use here on it, so the bar
  /// above doesn't offer the same key a second time.
  private var keyRowShown: Bool {
    keySummary != nil && (keyAvailableHere || mutedKeyShown)
  }
  /// The cloud's key is managed at the top of its tab, for every cloud
  /// computer at once, so one cloud computer never offers it.
  private var mutedKeyShown: Bool {
    !isCloudComputer && !apiKeys.isMutedDismissed(provider: nativeKeyProvider, targetId: dismissTargetId)
  }
  /// New chats are set to use a key that the provider refused, so they stop.
  private func stoppedOnRejectedKey(_ choice: ProviderApiKeyChoice) -> Bool {
    !isCloudComputer && choice.rejected && store.settings?.prefersApiKey == true
  }
  /// Opens on the account's key when there is one.
  private func openKeySheet() {
    if let existing = apiKeys.summary(for: nativeKeyProvider) {
      keySheetMode = .manage(existing)
    } else if apiKeys.canAddKey(nativeKeyProvider, using: machine.host) {
      keySheetMode = .add
    }
  }
  private var keyChoice: ProviderApiKeyChoice {
    providerApiKeyChoice(
      provider: provider,
      accounts: store.accounts,
      settings: store.settings,
      keyAvailableHere: keyAvailableHere,
      keysLoading: apiKeys.loading,
      keysError: apiKeys.keyReadError(for: nativeKeyProvider),
      useWhenSignedOut: keySummary?.useWhenSignedOut ?? true,
      isRejected: keySummary?.isRejected == true,
      isCloudComputer: isCloudComputer,
      useForCloudChats: keySummary?.cloudChatsSettingOn == true
    )
  }
  /// The account's choices beside this computer's own.
  private var choices: ProviderAccountChoices {
    ProviderAccountChoices(
      connections: SettingsAgentConnections(
        agent: provider == .claude ? .claude : .codex, machineKey: targetScopeKey, placeName: machine.name, machines: machineOptions
      ),
      provider: provider,
      accounts: store.accounts,
      settings: store.settings,
      loaded: store.loaded,
      choice: keyChoice,
      key: keyAvailableHere ? keySummary : nil
    )
  }
  private var cloudKeyStartsChats: Bool { isCloudComputer && (keyChoice.inUse || choices.connections.apiDefault != nil) }
  private var hostTaskToken: String {
    guard let host = machine.host else { return "nil" }
    return "\(AccountService.shared.identity?.userId ?? "-")|\(ObjectIdentifier(host))|\(host.providerAccountsConnected)"
  }

  var body: some View {
    let choice = keyChoice
    let choices = self.choices
    let connections = choices.connections
    List {
      Section {
        ProviderAccountsProviderPicker(selection: $provider)
        .listRowBackground(Color.clear)
        .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 0))
      }

      Section {
        if let selectedMachineId {
          ProviderAccountsMachinePicker(machines: machines, selectedId: selectedMachineId)
            .adeSettingsListRow()
        }
        if showsSmartBalance {
          routingRow(
            "Smart switching",
            symbol: "arrow.triangle.branch",
            tint: .teal,
            detail: balanceDetail(enabled: store.settings?.smartBalance ?? false),
            isOn: store.settings?.smartBalance ?? false
          ) { value in setSmartBalance(value) }
          .adeSettingsListRow()
        }
      }

      if let error = store.errorMessage {
        Section {
          ADEFlatInlineNotice(message: error, tint: ADEColor.danger) {
            Task { await store.load(refresh: true) }
          }
          .adeSettingsListRow()
        }
      }

      if choice.missing {
        Section {
          ADEFlatInlineNotice(
            message: "New chats are set to use an API key that isn't on this computer. Choose an account below, or add the key.",
            tint: ADEColor.warning
          )
          .adeSettingsListRow()
        }
      }

      if stoppedOnRejectedKey(choice) {
        Section {
          ADEFlatInlineNotice(
            message: "New chats are set to use an API key that was rejected. Test or replace the key, or choose an account below.",
            tint: ADEColor.warning
          )
          .adeSettingsListRow()
        }
      }

      if let keyError = apiKeys.keyReadError(for: nativeKeyProvider) {
        Section {
          ProviderKeyReadNotice(store: apiKeys, provider: nativeKeyProvider, host: machine.host, message: keyError)
          .adeSettingsListRow()
        }
      }

      if connections.offered {
        Section {
          ProviderAccountDefaultNotices(choices: choices, writer: writer, placeName: machine.name)
            .adeSettingsListRow()
        }
      }

      Section {
        if canChange, store.loaded {
          ProviderAccountsActionBar(
            addAccountTitle: "Add account",
            addAccountBusy: adding,
            addApiKeyTitle: keySummary == nil ? "Add API key" : "Manage API key",
            addApiKeyDisabled: apiKeys.busy || machine.host == nil,
            onAddAccount: { addAccount() },
            onAddApiKey: machine.host == nil || isCloudComputer || keyRowShown
              || (keySummary == nil && !apiKeys.canAddKey(nativeKeyProvider, using: machine.host)) ? nil : { openKeySheet() }
          )
          .adeSettingsListRow(insets: EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 0))
        }
        if !store.loaded {
          HStack { ProgressView(); Spacer() }.adeSettingsListRow()
        }
        ForEach(store.accounts) { account in
          NavigationLink {
            ProviderAccountDetailPage(
              machine: machine,
              store: store,
              accountId: account.id,
              canChange: canChange,
              canChooseForNewChats: canUse(account),
              routingBadge: routingBadge(account),
              onMakeDefault: { useForNewChats(account) },
              onSignIn: { signIn = ProviderAccountSignInRoute(account: $0) },
              onRestoreReplaced: { restoreReplaced(account) }
            )
          } label: {
            ProviderAccountRow(
              account: account,
              ownerLabel: ownerLabel(account),
              windows: providerAccountWindows(account, snapshot: machine.quota),
              routingBadge: routingBadge(account),
              busy: store.busyAccountId == account.id
            )
          }
          .adeSettingsListRow(insets: EdgeInsets(top: 12, leading: ADEKit.inset, bottom: 12, trailing: ADEKit.inset))
          .swipeActions(edge: .leading, allowsFullSwipe: true) {
            if canChange, canUse(account) {
              Button { useForNewChats(account) } label: { Label("Use", systemImage: "checkmark.circle.fill") }
                .tint(ADEColor.accent)
            }
          }
          .swipeActions(edge: .trailing) {
            if canChange, account.canRemove {
              Button(role: .destructive) { removing = account } label: { Label("Remove", systemImage: "trash") }
            }
            if canChange, account.canRemoveLogin, store.canRemoveOwnLogin {
              Button(role: .destructive) { removingLogin = account } label: { Label("Remove login", systemImage: "eye.slash") }
            }
            if canChange, account.canSignOut {
              Button { signingOut = account } label: { Label("Sign out", systemImage: "rectangle.portrait.and.arrow.right") }
                .tint(ADEColor.warning)
            }
          }
          .adeContextMenu { contextMenu(account) }
          if ProviderAccountStrip.shows(account, choices) {
            ProviderAccountStrip(
              account: account, choices: choices, writer: writer, busy: store.busyAccountId != nil || !canChange,
              onMakeDefault: canMakeDefault(account) ? { useForNewChats(account) } : nil
            )
            .adeSettingsListRow(insets: EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 0))
          }
        }
        if let keySummary {
          let whereLabel = keySummary.whereScope.providerKeyWhereSummary(machines: machineOptions)
          if keyAvailableHere {
            AccountProviderApiKeyCard(
              summary: keySummary,
              whereLabel: whereLabel,
              activeBadge: !choice.inUse || connections.apiDefault != nil ? nil
                : !connections.offered ? "New chats"
                : choices.keySelection.map { connections.isOn($0.id) } == true ? (isCloudComputer ? "New Cloud chats" : "Default") : nil,
              smartBalanceBlocksSelection: !isCloudComputer && choice.smartBalance,
              // With the account's choices, "Make default" is on the line below.
              canSelect: !isCloudComputer && canChange && !connections.offered
                && !choice.smartBalance && !choice.inUse && !choice.rejected,
              busy: apiKeys.busy || store.loading,
              canManage: canChange && machine.host != nil,
              showsManualOnly: !isCloudComputer,
              onSelect: { selectApiKeyForNewChats(keySummary) },
              onTestConnection: machine.host?.supportsProviderAccountsAction("ai.testProviderApiKey") == true ? {
                testApiKey()
              } : nil,
              onManage: { openKeySheet() }
            )
            .adeSettingsListRow(insets: EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 0))
            if !isCloudComputer, connections.offered {
              ProviderAccountKeyStrip(
                summary: keySummary, choices: choices, writer: writer, busy: apiKeys.busy || store.loading || !canChange,
                onMakeDefault: { selectApiKeyForNewChats(keySummary) }
              )
              .adeSettingsListRow(insets: EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 0))
            }
          } else if mutedKeyShown {
            AccountProviderApiKeyMutedCard(
              summary: keySummary,
              whereLabel: whereLabel,
              placeName: machine.name,
              needsExplicitName: keySummary.whereScope.needsExplicitName(for: targetScopeKey, in: machineOptions),
              busy: apiKeys.busy,
              canUseHere: canChange && targetScopeKey != nil && machine.host != nil,
              canManage: canChange && machine.host != nil,
              onUseHere: { useApiKeyHere(keySummary) },
              onManage: { openKeySheet() },
              onDismiss: { apiKeys.dismissMuted(provider: nativeKeyProvider, targetId: dismissTargetId) }
            )
            .adeSettingsListRow(insets: EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 0))
          }
        }
        if store.settings?.ownLoginRemoved == true {
          HStack(spacing: 6) {
            Image(systemName: "eye.slash")
            Text("A removed login is hidden")
              .lineLimit(1)
            Spacer(minLength: 8)
            if canChange {
              Button("Use again") { useOwnLoginAgain() }
                .buttonStyle(.plain)
                .foregroundStyle(ADEColor.accent)
            }
          }
          .font(.system(size: 13))
          .foregroundStyle(ADEColor.textSecondary)
          .adeSettingsListRow()
        }
      } header: {
        ADESettingsHeader(
          store.accounts.isEmpty ? "Accounts" : "Accounts · \(providerAccountLoginCount(store.accounts))",
          hint: footerText
        )
      }
    }
    .adeSettingsList()
    .refreshable {
      if let syncService = SyncService.shared { await savedKeys.load(using: syncService, force: true) }
      await store.load(refresh: true)
      await machine.loadQuota(refresh: true)
      await apiKeys.load(using: machine.host)
    }
    .task(id: "\(provider.rawValue):\(ObjectIdentifier(store)):\(hostTaskToken)") {
      if !store.loaded && !store.loading { await store.load() }
      if machine.quota == nil { await machine.loadQuota() }
      await apiKeys.load(using: machine.host)
      if let syncService = SyncService.shared { await savedKeys.load(using: syncService) }
    }
    .adeToast($toast)
    .sheet(item: $keySheetMode) { mode in
      if let host = machine.host {
        AccountProviderApiKeySheet(
          provider: nativeKeyProvider,
          host: host,
          place: .init(name: machine.name, scopeKey: targetScopeKey, isCloud: isCloudComputer),
          machineOptions: machineOptions,
          store: apiKeys,
          existing: {
            if case .manage(let summary) = mode { return summary }
            return nil
          }(),
          onSaved: { _ in
            toast = ADEToastMessage(text: "API key saved")
            Task {
              await store.load(refresh: true)
              await apiKeys.load(using: machine.host)
            }
          },
          onRemoved: {
            toast = ADEToastMessage(text: "API key removed")
            Task {
              await store.load(refresh: true)
              await apiKeys.load(using: machine.host)
            }
          }
        )
      }
    }
    .sheet(item: $signIn, onDismiss: { Task { await store.load(refresh: true) } }) { route in
      ProviderAccountSignInSheet(
        account: route.account,
        host: machine.host,
        expectedEmail: route.expectedEmail,
        onKeySaved: {
          signIn = nil
          toast = ADEToastMessage(text: "API key saved")
          Task {
            await store.load(refresh: true)
            await apiKeys.load(using: machine.host)
          }
        },
        onDone: { email in
          signIn = nil
          toast = ADEToastMessage(text: streamerMode ? "Signed in" : email.map { "Signed in as \($0)" } ?? "Signed in")
          Task { await store.refreshAfterSignIn(id: route.account.id) }
        }
      )
      .presentationDetents([.large])
    }
    .alert(
      "Remove \(removing?.displayName(masked: streamerMode) ?? "account")?",
      isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } })
    ) {
      Button("Remove", role: .destructive) {
        guard let account = removing else { return }
        removing = nil
        Task {
          if await store.remove(id: account.id) {
            toast = ADEToastMessage(text: "\(account.displayName(masked: streamerMode)) removed")
          }
        }
      }
      Button("Cancel", role: .cancel) { removing = nil }
    } message: {
      Text(providerAccountRemoveMessage(hostName: machine.name))
    }
    .alert(
      "Sign out \(signingOut?.displayName(masked: streamerMode) ?? "account")?",
      isPresented: Binding(get: { signingOut != nil }, set: { if !$0 { signingOut = nil } })
    ) {
      Button("Sign out", role: .destructive) {
        guard let account = signingOut else { return }
        signingOut = nil
        Task {
          if await store.signOut(id: account.id) {
            toast = ADEToastMessage(text: "\(account.displayName(masked: streamerMode)) signed out")
          }
        }
      }
      Button("Cancel", role: .cancel) { signingOut = nil }
    } message: {
      Text(signingOut.map { providerAccountSignOutMessage($0, hostName: machine.name) } ?? "")
    }
    .alert(
      "Remove \(removingLogin?.displayName(masked: streamerMode) ?? "login")?",
      isPresented: Binding(get: { removingLogin != nil }, set: { if !$0 { removingLogin = nil } })
    ) {
      Button("Remove", role: .destructive) {
        guard let account = removingLogin else { return }
        removingLogin = nil
        Task {
          if await store.removeOwnLogin(account) {
            toast = ADEToastMessage(text: "Removed \(account.displayName(masked: streamerMode))")
          }
        }
      }
      Button("Cancel", role: .cancel) { removingLogin = nil }
    } message: {
      Text(removingLogin.map { providerAccountRemoveLoginMessage($0, hostName: machine.name) } ?? "")
    }
  }

  private func useOwnLoginAgain() {
    Task {
      if await store.restoreOwnLogin() { ADEHaptics.success() }
    }
  }

  /// Smart balance means something with two logins to spread chats over. It
  /// stays while on, so it can be turned off (desktop `showSmartBalance`).
  private var showsSmartBalance: Bool {
    !cloudKeyStartsChats && provider != .codex && (providerAccountLoginCount(store.accounts) >= 2 || store.settings?.smartBalance == true)
  }

  /// One machine-wide switch for this provider's accounts: what it does, then
  /// the switch.
  private func routingRow(
    _ title: String,
    symbol: String,
    tint: ADESettingsTint,
    detail: String,
    isOn: Bool,
    set: @escaping (Bool) -> Void
  ) -> some View {
    HStack(alignment: .center, spacing: 12) {
      ADESettingsIconTile(symbol: symbol, tint: tint, size: 32)
      VStack(alignment: .leading, spacing: 2) {
        Text(title)
          .font(.system(size: 15))
          .foregroundStyle(ADEColor.textPrimary)
          .fixedSize(horizontal: false, vertical: true)
        Text(detail)
          .font(.system(size: 12.5))
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      // The text takes the row's width before the switch does, and wraps as
      // far as it needs: nothing here is ever cut to "…".
      .layoutPriority(1)
      .frame(maxWidth: .infinity, alignment: .leading)
      Toggle(title, isOn: Binding(get: { isOn }, set: set))
        .labelsHidden()
        .tint(ADEColor.accent)
        .disabled(!canChange || store.settings == nil)
    }
    .accessibilityElement(children: .combine)
    .accessibilityLabel(title)
  }

  private func balanceDetail(enabled: Bool) -> String {
    if enabled {
      if store.accounts.filter(\.canTakeChats).count < 2 {
        return "Sign in a second account to spread chats across them."
      }
      // The account that is next carries the "Next chat" tag.
      return ProviderAccountRoutingCopy.smartBalanceOnShort
    }
    if keyChoice.inUse {
      return "New chats use \(keySummary?.label ?? "your API key")."
    }
    let fallback = store.accounts.first(where: \.isDefault)?.displayName(masked: streamerMode) ?? "the default account"
    return "New chats use \(fallback). Swipe right on another to use it."
  }

  private var footerText: String {
    "Running chats keep their account. Tap an account for its limits and settings."
  }

  @ViewBuilder
  private func contextMenu(_ account: ProviderAccount) -> some View {
    if canChange {
      if canUse(account) {
        Button { useForNewChats(account) } label: { Label("Make default", systemImage: "checkmark.circle") }
      }
      Button { signIn = ProviderAccountSignInRoute(account: account) } label: {
        Label(account.hasLogin ? "Sign in again" : "Sign in", systemImage: "person.badge.key")
      }
      let removesLogin = account.canRemoveLogin && store.canRemoveOwnLogin
      if account.canSignOut || account.canRemove || removesLogin {
        Divider()
        if account.canSignOut {
          Button(role: .destructive) { signingOut = account } label: {
            Label("Sign out", systemImage: "rectangle.portrait.and.arrow.right")
          }
        }
        if account.canRemove {
          Button(role: .destructive) { removing = account } label: { Label("Remove", systemImage: "trash") }
        }
        if removesLogin {
          Button(role: .destructive) { removingLogin = account } label: { Label("Remove login…", systemImage: "eye.slash") }
        }
      }
    }
  }

  private func addAccount(expectedEmail: String? = nil) {
    guard !adding else { return }
    adding = true
    Task {
      let created = await store.create()
      adding = false
      if let created { signIn = ProviderAccountSignInRoute(account: created, expectedEmail: expectedEmail) }
    }
  }

  /// The account can become where new chats go, and is not already.
  private func canUse(_ account: ProviderAccount) -> Bool {
    choices.isOn(account) && canMakeDefault(account)
  }

  private func canMakeDefault(_ account: ProviderAccount) -> Bool {
    !cloudKeyStartsChats && account.canTakeChats && (
      (provider != .codex && store.settings?.smartBalance == true)
      || (!isCloudComputer && choices.connections.apiDefault != nil)
      || (!isCloudComputer && store.settings?.prefersApiKey == true)
      || !account.isDefault
    )
  }

  private func useForNewChats(_ account: ProviderAccount) {
    Task {
      if await store.useForNewChats(id: account.id) {
        guard await writer.shareDefault(choices.selection(account), choices.connections, using: SyncService.shared) else { return }
        ADEHaptics.success()
        toast = ADEToastMessage(text: "New chats use \(account.displayName(masked: streamerMode))")
      }
    }
  }

  private func selectApiKeyForNewChats(_ summary: AccountProviderKeySummary) {
    guard !keyChoice.smartBalance else { return }
    Task {
      if await store.setPreferApiKey(true, machineName: machine.name) {
        if let selection = choices.keySelection {
          guard await writer.shareDefault(selection, choices.connections, using: SyncService.shared) else { return }
        }
        ADEHaptics.success()
        toast = ADEToastMessage(text: "New chats use \(summary.label)")
      }
    }
  }

  private func useApiKeyHere(_ summary: AccountProviderKeySummary) {
    guard let host = machine.host, let key = targetScopeKey else { return }
    Task {
      let nextWhere = summary.whereScope.addingMachine(key)
      if await apiKeys.setWhere(provider: nativeKeyProvider, whereScope: nextWhere, using: host) != nil {
        ADEHaptics.success()
        toast = ADEToastMessage(text: "\(summary.label) enabled on \(machine.name)")
        await store.load(refresh: true)
      }
    }
  }

  private func testApiKey() {
    guard let host = machine.host else { return }
    Task {
      if let result = await apiKeys.testProviderApiKey(provider: nativeKeyProvider, using: host) {
        toast = ADEToastMessage(text: result.displayMessage)
        if result.kind == .ok {
          ADEHaptics.success()
          await store.load(refresh: true)
        }
      }
    }
  }

  private func routingBadge(_ account: ProviderAccount) -> String? {
    guard !cloudKeyStartsChats else { return nil }
    return choices.badge(providerAccountRoutingBadge(
      account,
      smartBalance: provider != .codex && store.settings?.smartBalance == true,
      preferApiKey: !isCloudComputer && (keyChoice.inUse || store.settings?.prefersApiKey == true),
      isNext: isBalanceNext(account)
    ), for: account)
  }

  /// Smart switching picks among the logins, so the saved default steps back.
  /// Second, so a failure can't leave new chats on a login nobody chose.
  private func setSmartBalance(_ on: Bool) {
    Task {
      await store.setSmartBalance(on)
      guard on, !isCloudComputer, store.errorMessage == nil, store.settings?.smartBalance == true else { return }
      await writer.clearSharedDefault(choices.connections, using: SyncService.shared)
    }
  }

  /// Brings a replaced login back (desktop `restoreReplaced`). A copy of this
  /// account is the natural slot: signing it in to the replaced email makes
  /// two accounts again. Without one, a new account is added for it.
  private func restoreReplaced(_ account: ProviderAccount) {
    let replacedEmail = account.replacedAccount?.email
    if let slot = store.accounts.first(where: { $0.sameLoginAs == account.id && !$0.isMachineLogin }) {
      signIn = ProviderAccountSignInRoute(account: slot, expectedEmail: replacedEmail)
    } else {
      addAccount(expectedEmail: replacedEmail)
    }
  }

  private func isBalanceNext(_ account: ProviderAccount) -> Bool {
    guard provider != .codex, store.settings?.smartBalance == true else { return false }
    return machine.quota?.balanceNext?.contains { $0.provider == account.provider && $0.instanceId == account.id } == true
  }

  private func ownerLabel(_ account: ProviderAccount) -> String? {
    guard let owner = account.sameLoginAs else { return nil }
    return store.account(id: owner)?.displayName(masked: streamerMode) ?? (streamerMode ? "another account" : owner)
  }
}

struct ProviderAccountSignInRoute: Identifiable {
  let account: ProviderAccount
  var expectedEmail: String? = nil
  var id: String { account.id }
}

extension ProviderAccount {
  /// The label follows the login across list refreshes and restarts. Each
  /// install stores a random salt, never a directory of past accounts.
  private static let labelSalt: String = {
    let key = "ade.streamerMode.accountLabelSalt"
    if let salt = UserDefaults.standard.string(forKey: key) { return salt }
    let salt = UUID().uuidString
    UserDefaults.standard.set(salt, forKey: key)
    return salt
  }()

  var anonymousName: String {
    let identity = [Self.labelSalt, provider, id, email?.lowercased() ?? ""].joined(separator: "\0")
    let tag = SHA256.hash(data: Data(identity.utf8)).prefix(4)
    return "Account " + tag.map { String(format: "%02X", $0) }.joined()
  }

  func displayName(masked: Bool) -> String {
    masked ? anonymousName : displayName
  }
}

// MARK: - Row

struct ProviderAccountRow: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  let account: ProviderAccount
  var ownerLabel: String?
  var windows: [MobileUsageQuotaWindow] = []
  /// "Default", "New chats" or "Next chat"; see `providerAccountRoutingBadge`.
  var routingBadge: String? = nil
  var busy = false

  var body: some View {
    HStack(alignment: .top, spacing: 12) {
      ADEBrandTile(brand: .provider(account.provider), size: 32, dimmed: !account.signedIn && !account.isApiKeyOrEnvLogin)
      rowBody
    }
    .accessibilityElement(children: .combine)
  }

  private var rowBody: some View {
    VStack(alignment: .leading, spacing: 4) {
      HStack(spacing: 6) {
        Text(account.displayName(masked: streamerMode))
          .font(.system(size: 15, weight: .semibold))
          // No email is a state, not a name: it reads quieter than one.
          .foregroundStyle(account.email == nil && !account.isApiKeyOrEnvLogin ? ADEColor.textSecondary : ADEColor.textPrimary)
          .lineLimit(1)
          .truncationMode(.middle)
        Spacer(minLength: 0)
        if busy { ProgressView().controlSize(.mini) }
      }
      ProviderAccountDetailLine(
        text: detailLine,
        color: account.loginBroken == true ? ADEColor.warning : ADEColor.textSecondary
      ) {
        ProviderAccountBadges(account: account, routingBadge: routingBadge)
      }
      if account.signedIn, !windows.isEmpty, ownerLabel == nil {
        ProviderAccountQuotaMeters(windows: Array(windows.prefix(2)), tint: ADEColor.providerBrand(for: account.provider))
          .padding(.top, 6)
      }
    }
  }

  private var detailLine: String? {
    // A broken login shares nothing; its own line says why, like desktop.
    if let ownerLabel, account.loginBroken != true { return "Same login as \(ownerLabel) · shares its limits" }
    return providerAccountDetailLine(account)
  }
}

/// An account's windows, one full-width meter per line. Side by side, a label
/// like "5-hour · Claude & GPT" wrapped and pushed its bar out of line.
struct ProviderAccountQuotaMeters: View {
  let windows: [MobileUsageQuotaWindow]
  let tint: Color
  var showsReset = false

  var body: some View {
    VStack(spacing: showsReset ? 16 : 12) {
      ForEach(windows) { window in
        ProviderAccountQuotaMeter(window: window, tint: tint, showsReset: showsReset)
      }
    }
  }
}

/// One window's headroom: label and percent left on one line, a thin bar under them.
struct ProviderAccountQuotaMeter: View {
  let window: MobileUsageQuotaWindow
  let tint: Color
  var showsReset = false

  var body: some View {
    let left = adeUsageDisplayPercentLeft(window)
    let tone = ADEUsagePressure.tone(percentLeft: left)
    VStack(alignment: .leading, spacing: 5) {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Text(adeUsageWindowLabel(window))
          .font(.system(size: 12))
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(1)
        Spacer(minLength: 0)
        Text("\(Int(left.rounded()))% left")
          .font(.adeMono(10.5, weight: .medium))
          .foregroundStyle(tone == .neutral ? ADEColor.textSecondary : tone.color)
          .lineLimit(1)
          .fixedSize()
      }
      ADEKitMeter(fraction: left / 100, color: ADEUsagePressure.color(percentLeft: left, fallback: tint))
      if showsReset {
        Text(resetLine(window))
          .font(.system(size: 11.5))
          .foregroundStyle(ADEColor.textMuted)
      }
    }
    .frame(maxWidth: .infinity)
    .accessibilityElement(children: .combine)
  }

  private func resetLine(_ window: MobileUsageQuotaWindow) -> String {
    let ms = adeUsageResetsInMs(window)
    guard ms > 0 else { return "Full" }
    return "Resets in \(adeUsageDurationLabel(milliseconds: ms))"
  }
}

// MARK: - Detail

struct ProviderAccountDetailPage: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  @ObservedObject var machine: ProviderAccountsMachine
  @ObservedObject var store: ProviderAccountsStore
  let accountId: String
  var canChange = true
  var canChooseForNewChats = true
  var routingBadge: String? = nil
  /// The page behind this one also saves the choice to the account.
  var onMakeDefault: (() -> Void)? = nil
  var onSignIn: (ProviderAccount) -> Void = { _ in }
  var onRestoreReplaced: () -> Void = {}
  @Environment(\.dismiss) private var dismiss
  @State private var confirmRemove = false
  @State private var confirmSignOut = false
  @State private var confirmRemoveLogin = false

  var body: some View {
    Group {
      if let account = store.account(id: accountId) {
        content(account)
      } else {
        ADEEmptyStateView(symbol: "person.crop.circle.badge.xmark", title: "Account removed", message: "This account is no longer on the machine.") {
          EmptyView()
        }
      }
    }
    .navigationTitle("")
    .navigationBarTitleDisplayMode(.inline)
    .settingsPageClose()
  }

  private func content(_ account: ProviderAccount) -> some View {
    let windows = providerAccountWindows(account, snapshot: machine.quota)
    return ScrollView {
      VStack(alignment: .leading, spacing: ADEKit.sectionGap) {
        VStack(alignment: .leading, spacing: 14) {
          HStack(spacing: 12) {
            ADEBrandTile(brand: .provider(account.provider), size: 44)
            VStack(alignment: .leading, spacing: 3) {
              Text(account.displayName(masked: streamerMode))
                .font(.system(size: 18, weight: .semibold))
                .foregroundStyle(ADEColor.textPrimary)
                .lineLimit(1)
                .truncationMode(.middle)
              ProviderAccountDetailLine(
                text: providerAccountDetailLine(account),
                color: account.loginBroken == true ? ADEColor.warning : ADEColor.textSecondary
              ) {
                ProviderAccountBadges(account: account, routingBadge: routingBadge)
              }
            }
            Spacer(minLength: 0)
          }
          actionBar(account)
        }
        .adeKitCard()

        if let error = store.errorMessage {
          ADESettingsNotice(message: error, tone: .crit)
        }

        if let owner = account.sameLoginAs, account.loginBroken != true {
          let ownerName = store.account(id: owner)?.displayName(masked: streamerMode) ?? "another account"
          ADESettingsNotice(
            message: "Same login as \(ownerName), so this adds no quota." + (account.provider == "claude" ? " Smart switching skips it." : ""),
            tone: .neutral,
            actionTitle: canChange ? "Sign in to another account" : nil,
            action: canChange ? { onSignIn(account) } : nil
          )
        }

        if let replaced = account.replacedAccount {
          ADESettingsNotice(
            message: "\(streamerMode ? "The previous login" : replaced.email) was replaced. A sign-in outside \(Brand.name) put another login in this account.",
            tone: .warn,
            actionTitle: canChange ? "Sign it back in" : nil,
            action: canChange ? onRestoreReplaced : nil,
            dismiss: canChange ? { Task { await store.dismissReplaced(id: account.id) } } : nil
          )
        }

        if account.signedIn, !windows.isEmpty {
          ADESettingsSection("Limits") {
            ProviderAccountQuotaMeters(
              windows: windows, tint: ADEColor.providerBrand(for: account.provider), showsReset: true
            )
            .adeKitCard()
          }
        }

        if canChange {
          ProviderAccountSettingsSection(account: account, store: store, showsCompaction: store.accounts.count > 1)
        }

        ADESettingsSection("Details") {
          ADESettingsRows {
            if let plan = account.plan { ADESettingsValueRow(title: "Plan", value: providerAccountPlanName(plan)) }
            ADESettingsValueRow(title: "Provider", value: providerAccountProviderTitle(account))
            ADESettingsValueRow(title: "Machine", value: machine.name)
            // A path is too long to share the row with its title.
            ADESettingsRow("Folder", hint: streamerMode ? StreamerMode.homePath(account.configHome) : account.configHome)
              .streamerSelection(streamerMode, value: account.configHome, label: "Copy path")
          }
        }

        let removesLogin = account.canRemoveLogin && store.canRemoveOwnLogin
        if canChange, account.canSignOut || account.canRemove || removesLogin {
          ADESettingsRows {
            if account.canSignOut {
              ADESettingsActionRow(title: "Sign out", destructive: true) { confirmSignOut = true }
            }
            if account.canRemove {
              ADESettingsActionRow(title: "Remove account", destructive: true) { confirmRemove = true }
            }
            if removesLogin {
              ADESettingsActionRow(title: "Remove login", destructive: true) { confirmRemoveLogin = true }
            }
          }
        }
      }
      .padding(.horizontal, 16)
      .padding(.top, 8)
      .padding(.bottom, 36)
    }
    .scrollIndicators(.hidden)
    .background(ADEColor.pageBackground.ignoresSafeArea())
    .alert("Remove \(account.displayName(masked: streamerMode))?", isPresented: $confirmRemove) {
      Button("Remove", role: .destructive) {
        Task {
          if await store.remove(id: account.id) { dismiss() }
        }
      }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text(providerAccountRemoveMessage(hostName: machine.name))
    }
    .alert("Sign out \(account.displayName(masked: streamerMode))?", isPresented: $confirmSignOut) {
      Button("Sign out", role: .destructive) {
        Task { await store.signOut(id: account.id) }
      }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text(providerAccountSignOutMessage(account, hostName: machine.name))
    }
    .alert("Remove \(account.displayName(masked: streamerMode))?", isPresented: $confirmRemoveLogin) {
      Button("Remove", role: .destructive) {
        Task {
          if await store.removeOwnLogin(account) { dismiss() }
        }
      }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text(providerAccountRemoveLoginMessage(account, hostName: machine.name))
    }
  }

  @ViewBuilder
  private func actionBar(_ account: ProviderAccount) -> some View {
    if canChange {
      HStack(spacing: 8) {
        if canChooseForNewChats, onMakeDefault != nil || !account.isDefault {
          Button("Make default") {
            if let onMakeDefault { return onMakeDefault() }
            Task {
              if await store.useForNewChats(id: account.id) { ADEHaptics.success() }
            }
          }
          .buttonStyle(ADEKitButtonStyle(prominent: true))
        }
        Button(account.signedIn ? "Sign in again" : "Sign in") { onSignIn(account) }
          .buttonStyle(ADEKitButtonStyle(prominent: !account.signedIn && !account.isApiKeyOrEnvLogin))
        Spacer(minLength: 0)
      }
      .disabled(store.busyAccountId == account.id)
    }
  }
}

// MARK: - Unavailable

/// The machine the page was showing is no longer connected.
struct ProviderAccountsMachineGoneView: View {
  let machineName: String
  var fallbackName: String? = nil
  var showFallback: (() -> Void)? = nil

  var body: some View {
    ADEEmptyStateView(
      symbol: "desktopcomputer.trianglebadge.exclamationmark",
      title: "\(machineName) is not connected",
      message: "Its accounts show here again when it reconnects."
    ) {
      if let fallbackName, let showFallback {
        Button("Show \(fallbackName)", action: showFallback)
          .buttonStyle(ADEKitButtonStyle(prominent: true))
      }
    }
  }
}

struct ProviderAccountsUnavailableView: View {
  var hostName: String?
  var connected: Bool

  var body: some View {
    ADEEmptyStateView(
      symbol: connected ? "arrow.down.circle" : "desktopcomputer.trianglebadge.exclamationmark",
      title: connected ? "Update \(Brand.name) to manage accounts" : "Connect a machine",
      message: connected
        ? "\(hostName ?? "That computer") runs a \(Brand.name) that cannot manage accounts from the phone yet. Update \(Brand.name) there, then reconnect."
        : "AI accounts live on your computer. Connect to it from Settings to manage them here."
    ) {
      EmptyView()
    }
  }
}

/// Claude or Codex, each as its maker's tile and name; the picked one is
/// raised on the track, as a segmented control.
struct ProviderAccountsProviderPicker: View {
  @Binding var selection: ProviderAccountProvider

  var body: some View {
    HStack(spacing: 4) {
      ForEach(ProviderAccountProvider.allCases) { provider in
        let selected = provider == selection
        Button {
          withAnimation(.snappy(duration: 0.18)) { selection = provider }
        } label: {
          HStack(spacing: 8) {
            ADEBrandTile(brand: .provider(provider.rawValue), size: 24, dimmed: !selected)
            Text(provider.title)
              .font(.system(size: 14.5, weight: selected ? .semibold : .medium))
              .foregroundStyle(selected ? ADEColor.textPrimary : ADEColor.textSecondary)
          }
          .frame(maxWidth: .infinity, minHeight: 42)
          .background {
            if selected { ADEKitSegmentThumb(radius: 9) }
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(provider.title)
        .accessibilityAddTraits(selected ? [.isSelected] : [])
      }
    }
    .adeKitSegmentTrack()
  }
}
