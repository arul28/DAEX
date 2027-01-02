import SwiftUI

// MARK: - Routing

/// Where new chats go, as one account's badge (desktop `ProviderAccountsPanel`):
/// "Next chat" on smart balance's next pick, "New chats" on the default when
/// smart balance and API-key preference are off. Nil for every other account,
/// and for one that cannot take chats (signed out, broken, or a copy of another login).
func providerAccountRoutingBadge(
  _ account: ProviderAccount,
  smartBalance: Bool,
  preferApiKey: Bool = false,
  isNext: Bool
) -> String? {
  guard account.canTakeChats else { return nil }
  if smartBalance { return isNext ? "Next chat" : nil }
  if preferApiKey { return nil }
  return account.isDefault ? "New chats" : nil
}

/// Desktop `SMART_BALANCE_HINT`, in the two halves the phone shows.
///
/// A row's hint has room for about three short lines before iOS cuts it, so
/// each setting has a phone-length line here as well. The long one belongs in
/// a section hint, which wraps as far as it needs.
enum ProviderAccountRoutingCopy {
  static let smartBalanceOn = "New chats go to the account with the most weekly room to use before it resets. A chat at a limit moves to one with room."
  /// One line, for a row beside a switch.
  static let smartBalanceOnShort = "Chats go to the account with the most room left."
}

// MARK: - Account settings

/// One account's own settings (desktop `AccountCard` menu pages): Claude's two
/// prompt cache lifetimes and what extra usage does, and the account's own
/// compaction when the machine holds more than one account.
struct ProviderAccountSettingsSection: View {
  let account: ProviderAccount
  @ObservedObject var store: ProviderAccountsStore
  let showsCompaction: Bool

  var body: some View {
    let isClaude = account.provider == ProviderAccountProvider.claude.rawValue
    if isClaude || showsCompaction {
      ADESettingsSection("Settings", hint: "For \(Brand.name) chats on this account, on this machine. New sessions use them.") {
        ADESettingsRows {
          if showsCompaction {
            ADESettingsLink(
              title: "Auto-compact",
              symbol: "arrow.down.right.and.arrow.up.left",
              value: account.compaction == nil ? "Default" : "Custom",
              tint: .violet
            ) {
              ProviderAccountCompactionPage(store: store, accountId: account.id)
            }
          }
          if isClaude {
            choiceRow(
              "Main chat cache",
              hint: "How long Claude keeps a chat ready between your messages.",
              symbol: "clock.arrow.circlepath",
              tint: .blue,
              selected: account.mainPromptCacheTtl,
              choices: [
                (nil, "Automatic", "1 hour on a subscription, 5 minutes on an API key or extra usage."),
                ("5m", "5 minutes", "Each save costs less. A pause over 5 minutes re-sends the whole chat."),
                ("1h", "1 hour", "Each save costs more. The chat stays ready through breaks up to an hour."),
              ],
              change: ProviderAccountSettingChange.mainPromptCache
            )
            choiceRow(
              "Subagent cache",
              hint: "How long Claude keeps a subagent ready between its requests.",
              symbol: "person.2",
              tint: .teal,
              selected: account.subagentPromptCacheTtl,
              choices: [
                (nil, "5 minutes", "Default. The lowest cost per save."),
                ("1h", "1 hour", "Each save costs more. Worth it only when subagents often wait over 5 minutes."),
              ],
              change: ProviderAccountSettingChange.subagentPromptCache
            )
            choiceRow(
              "Extra usage",
              hint: "When a turn passes the plan limit and Claude starts to bill extra usage.",
              symbol: "creditcard",
              tint: .amber,
              selected: account.onExtraUsage,
              choices: [
                (nil, "Continue", "Default. The turn keeps going and Claude bills the extra usage."),
                ("stop", "Stop the turn", "\(Brand.name) stops the turn, as it does at a plan limit. One request can be billed before the stop."),
              ],
              change: ProviderAccountSettingChange.onExtraUsage
            )
          }
        }
      }
    }
  }

  /// A menu of a few values of one setting; each value says what it costs.
  private func choiceRow(
    _ title: String,
    hint: String,
    symbol: String,
    tint: ADESettingsTint,
    selected: String?,
    choices: [(value: String?, title: String, note: String)],
    change: @escaping (String?) -> ProviderAccountSettingChange
  ) -> some View {
    let current = choices.first { $0.value == selected }?.title ?? choices[0].title
    return ADESettingsRow(title: title, hint: hint, symbol: symbol, tint: tint) {
      ADEMenu {
        ForEach(choices, id: \.title) { choice in
          Button {
            guard choice.value != selected else { return }
            Task { await store.setAccountSetting(id: account.id, change(choice.value)) }
          } label: {
            Text(choice.title)
            Text(choice.note)
            if choice.value == selected { Image(systemName: "checkmark") }
          }
        }
      } label: {
        ADESettingsMenuLabel(text: current)
      }
      .disabled(store.busyAccountId == account.id)
    }
  }
}

// MARK: - Compaction

/// Claude's compaction windows, in the 100k steps it accepts.
private let claudeCompactWindowSteps = (1...10).map { $0 * 100_000 }

/// One account's compaction (desktop `CompactionSettings` with `account`):
/// the provider's settings, or this account's own.
struct ProviderAccountCompactionPage: View {
  @ObservedObject var store: ProviderAccountsStore
  let accountId: String
  @State private var codexAtTokens = ""
  @FocusState private var codexFieldFocused: Bool

  var body: some View {
    ADESettingsPage(title: "Auto-compact") {
      if let account = store.account(id: accountId) {
        content(account)
          // Each control writes the whole compaction object from the last
          // read, so a second edit waits for the first write and read back.
          .disabled(store.busyAccountId == accountId)
      }
    }
    .settingsPageClose()
  }

  @ViewBuilder
  private func content(_ account: ProviderAccount) -> some View {
    let isClaude = account.provider == ProviderAccountProvider.claude.rawValue
    let custom = account.compaction
    if let error = store.errorMessage {
      ADESettingsNotice(message: error, tone: .crit)
    }
    ADESettingsSection("This account") {
      ADESettingsRows {
        ADESettingsRow(title: "Compaction", hint: custom == nil ? "Same as the provider default." : "This account's own settings.") {
          ADEMenu {
            Button { save(account, nil) } label: {
              Text("Same as provider default")
              if custom == nil { Image(systemName: "checkmark") }
            }
            Button { save(account, ProviderAccount.Compaction()) } label: {
              Text("Custom")
              if custom != nil { Image(systemName: "checkmark") }
            }
          } label: {
            ADESettingsMenuLabel(text: custom == nil ? "Default" : "Custom")
          }
        }
      }
    }
    if let custom {
      ADESettingsSection("Compaction") {
        ADESettingsRows {
          if isClaude {
            windowRow(account, custom, key: \.atTokens, autoKey: \.atTokensAuto, title: "Compact at", hint: "Applies at the next query start.", autoLabel: "Auto")
            windowRow(
              account,
              custom,
              key: \.subagentAtTokens,
              autoKey: \.subagentAtTokensAuto,
              title: "Subagents compact at",
              hint: subagentHint(custom),
              autoLabel: "Same as main"
            )
          } else {
            ADESettingsRow(title: "Compact at", hint: "Token count, capped at the model's window. Empty is Auto.") {
              TextField("Auto", text: $codexAtTokens)
                .keyboardType(.numberPad)
                .multilineTextAlignment(.trailing)
                .font(.adeMono(14))
                .frame(width: 110)
                .focused($codexFieldFocused)
                .onAppear { codexAtTokens = custom.atTokens.map(String.init) ?? "" }
                .onChange(of: codexFieldFocused) { _, focused in
                  if !focused { saveCodexAtTokens(account, custom) }
                }
                .toolbar {
                  ToolbarItemGroup(placement: .keyboard) {
                    Spacer()
                    Button("Done") { codexFieldFocused = false }
                  }
                }
            }
          }
          idleRow(account, custom, isClaude: isClaude)
        }
      }
    }
  }

  private func windowRow(
    _ account: ProviderAccount,
    _ custom: ProviderAccount.Compaction,
    key: WritableKeyPath<ProviderAccount.Compaction, Int?>,
    autoKey: WritableKeyPath<ProviderAccount.Compaction, Bool>,
    title: String,
    hint: String,
    autoLabel: String
  ) -> some View {
    let value = custom[keyPath: key]
    return ADESettingsRow(title: title, hint: hint, hintLineLimit: nil) {
      ADEMenu {
        // Auto is sent as null, so it overrides a token limit set on the provider.
        Button { var next = custom; next[keyPath: key] = nil; next[keyPath: autoKey] = true; save(account, next) } label: {
          Text(autoLabel)
          if value == nil { Image(systemName: "checkmark") }
        }
        ForEach(claudeCompactWindowSteps, id: \.self) { step in
          Button { var next = custom; next[keyPath: key] = step; next[keyPath: autoKey] = false; save(account, next) } label: {
            Text("\(step / 1000)k")
            if value == step { Image(systemName: "checkmark") }
          }
        }
      } label: {
        ADESettingsMenuLabel(text: value.map { "\($0 / 1000)k" } ?? autoLabel)
      }
    }
  }

  private func idleRow(_ account: ProviderAccount, _ custom: ProviderAccount.Compaction, isClaude: Bool) -> some View {
    // Desktop `compactionIdleModeDefault`: Claude has always offered; others start at never.
    let mode = custom.idleMode ?? (isClaude ? "ask" : "never")
    let choices: [(value: String, title: String)] = [
      ("ask", "Ask (pill)"),
      ("always", isClaude ? "Always compact first" : "On by default"),
      ("never", "Never"),
    ]
    return ADESettingsRow(
      title: "After the cache expires",
      hint: isClaude
        ? "After an hour idle, or 5 minutes on the 5-minute cache. In Always, \(Brand.name) also compacts a large chat 54 minutes in, while the cache is still warm."
        : "OpenAI's prompt cache lasts 30 minutes, so the pill offers to compact a large chat once it is idle that long. Nothing runs on its own.",
      hintLineLimit: nil
    ) {
      ADEMenu {
        ForEach(choices, id: \.value) { choice in
          Button { var next = custom; next.idleMode = choice.value; save(account, next) } label: {
            Text(choice.title)
            if choice.value == mode { Image(systemName: "checkmark") }
          }
        }
      } label: {
        ADESettingsMenuLabel(text: choices.first { $0.value == mode }?.title ?? mode)
      }
    }
  }

  /// Desktop `claudeSubagentWindowIneffective`: subagents can only compact earlier.
  private func subagentHint(_ custom: ProviderAccount.Compaction) -> String {
    if let main = custom.atTokens, let subagent = custom.subagentAtTokens, subagent >= main {
      return "No effect: subagents can only compact earlier than the main chat. Pick a lower number, or raise Compact at."
    }
    return "Subagents can only compact earlier than the main chat, never later."
  }

  private func saveCodexAtTokens(_ account: ProviderAccount, _ custom: ProviderAccount.Compaction) {
    let raw = codexAtTokens.trimmingCharacters(in: .whitespaces)
    let parsed: Int?
    if raw.isEmpty {
      parsed = nil
    } else if let number = Int(raw), number > 0 {
      parsed = number
    } else {
      // Put the saved value back rather than keep text that was never saved.
      codexAtTokens = custom.atTokens.map(String.init) ?? ""
      store.errorMessage = "Compact at: enter a whole number above 0."
      return
    }
    guard parsed != custom.atTokens else { return }
    var next = custom
    next.atTokens = parsed
    if parsed != nil { next.atTokensAuto = false }
    save(account, next)
  }

  private func save(_ account: ProviderAccount, _ next: ProviderAccount.Compaction?) {
    guard next != account.compaction else { return }
    Task { await store.setAccountSetting(id: account.id, .compaction(next)) }
  }
}


// MARK: - The default and the switches of one computer

/// What new chats on one computer start on, from the computer's own registry
/// and the account's saved choices. Both account pages use it.
struct ProviderAccountChoices {
  let connections: SettingsAgentConnections
  let provider: ProviderAccountProvider
  let accounts: [ProviderAccount]
  let settings: ProviderAccountSettings?
  let loaded: Bool
  let choice: ProviderApiKeyChoice
  /// The provider's own key, only while it is on this computer.
  let key: AccountProviderKeySummary?

  var smart: Bool { provider != .codex && settings?.smartBalance == true }
  /// New chats are set to use a key that can't start one.
  private var stopped: Bool { choice.missing || (choice.rejected && settings?.prefersApiKey == true) }

  func selection(_ account: ProviderAccount) -> ConnectionSelection {
    .account(connections.agent, instanceId: account.id)
  }

  /// The exact key this computer uses. A different key of its own has its own
  /// version, and none when the computer doesn't report it.
  var keySelection: ConnectionSelection? {
    key.map { .key(provider.nativeApiKeyProvider, keyVersion: $0.keyVersion) }
  }

  func isOn(_ account: ProviderAccount) -> Bool { connections.isOn(selection(account).id) }

  /// What the computer itself starts new chats on. Nil while Smart switching
  /// picks, or while nothing can start.
  private var registryDefault: ConnectionSelection? {
    if choice.inUse { return keySelection }
    if smart || stopped { return nil }
    return accounts.first(where: \.isDefault).map(selection)
  }

  var current: ConnectionSelection? { connections.apiDefault ?? registryDefault }

  func role(_ selection: ConnectionSelection) -> SettingsConnectionStrip.Role {
    guard current?.id == selection.id else { return .none }
    // The key was replaced after the person made it the default.
    if let saved = connections.savedDefault, saved.id == selection.id, selection.keyVersion != nil, !saved.matches(selection) {
      return .confirm
    }
    return .isDefault
  }

  /// The tag on a login's row. "Default" once the account keeps the choice.
  func badge(_ routingBadge: String?, for account: ProviderAccount) -> String? {
    guard connections.offered, routingBadge != nil else { return routingBadge }
    guard connections.apiDefault == nil, isOn(account) else { return nil }
    return smart ? routingBadge : "Default"
  }

  func name(_ id: String?, masked: Bool) -> String? {
    guard let id else { return nil }
    if id == keySelection?.id { return key?.label }
    if let row = connections.used.first(where: { $0.connectionId == id }) { return row.item.name }
    return accounts.first { selection($0).id == id }?.displayName(masked: masked)
  }

  /// The source tabs of the logins and the provider's own key.
  func sources(masked: Bool) -> [SettingsConnectionSource] {
    var sources = [SettingsConnectionSource(
      id: connections.agent.accountSource,
      label: provider == .claude ? "Claude subscriptions" : "ChatGPT subscriptions",
      options: accounts.filter { $0.sameLoginAs == nil && $0.canTakeChats }.map {
        .init(selection: selection($0), label: $0.displayName(masked: masked), off: !isOn($0))
      }
    )]
    if let keySelection, let key, choice.usable {
      sources.append(SettingsConnectionSource(
        id: keySelection.source, label: provider == .claude ? "Anthropic API" : "OpenAI API",
        options: [.init(selection: keySelection, label: key.label, off: !connections.isOn(keySelection.id))]
      ))
    }
    return sources
  }
}

/// What is wrong with the default of one computer, and the one press that
/// settles it. Nothing here picks another account or key by itself.
struct ProviderAccountDefaultNotices: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  let choices: ProviderAccountChoices
  @ObservedObject var writer: SettingsConnectionWriter
  let placeName: String

  var body: some View {
    let connections = choices.connections
    if let error = writer.error {
      ADESettingsNotice(message: error, tone: .crit, dismiss: { writer.error = nil })
    }
    if connections.offered, choices.loaded {
      let account = choices.provider == .claude ? "Claude" : "ChatGPT"
      if connections.onCloud, CloudPlan.isOn(choices.provider.rawValue), let destination = URL(string: "daex://settings/integrations.ade-cloud-sign-ins") {
        Link("Manage \(account) for all \(Brand.cloudName) computers", destination: destination)
      } else if connections.onCloud {
        ADESettingsNotice(
          message: "On \(Brand.cloudName), \(account) subscriptions run in the CLI only right now. Chats need an API key. A switch here applies to every cloud computer.",
          tone: .neutral
        )
      }
      let current = choices.current
      if let current, !connections.isOn(current.id), !(connections.onCloud && current.id == choices.keySelection?.id) {
        ADESettingsNotice(
          message: "\(choices.name(current.id, masked: streamerMode) ?? "The default") is the default, and it is off for new chats. New chats wait until you turn it on or choose another default.",
          tone: .warn,
          actionTitle: connections.lockedReason == nil ? "Turn it on" : nil,
          action: connections.lockedReason == nil ? { turnOn(current.id) } : nil
        )
      }
      let pickable = choices.accounts.filter { $0.sameLoginAs == nil && $0.canTakeChats }
      if choices.smart, connections.apiDefault == nil, !pickable.isEmpty, !pickable.contains(where: choices.isOn) {
        ADESettingsNotice(
          message: "Smart switching has no account to pick. Every account here is off for new chats. Turn one on, or choose another default.",
          tone: .warn
        )
      }
      if !connections.onCloud, connections.lockedReason == nil, let saved = connections.savedDefault,
         connections.apiDefault == nil, saved.id != current?.id {
        let used = choices.smart ? "Smart switching" : choices.name(current?.id, masked: streamerMode) ?? "no account"
        ADESettingsNotice(
          message: "The default on \(placeName) doesn't match the one saved in your account. It uses \(used). Your account has \(choices.name(saved.id, masked: streamerMode) ?? "another connection"). New chats wait until you confirm one.",
          tone: .warn,
          actionTitle: current == nil && !choices.smart ? "Clear saved default" : "Use \(used)",
          action: {
            Task {
              if let current { await writer.shareDefault(current, connections, using: SyncService.shared) }
              else { await writer.clearSharedDefault(connections, using: SyncService.shared) }
            }
          }
        )
      }
    }
  }

  private func turnOn(_ id: String) {
    guard let target = choices.connections.target, let syncService = SyncService.shared else { return }
    Task { await writer.save(.enabled(target: target, id: id, enabled: true), using: syncService) }
  }
}

/// The switch line under one login. A copy of another login is no choice of
/// its own, and a signed-out one can't take a chat.
struct ProviderAccountStrip: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  let account: ProviderAccount
  let choices: ProviderAccountChoices
  @ObservedObject var writer: SettingsConnectionWriter
  var busy = false
  /// Nil: this login can't become the default here.
  let onMakeDefault: (() -> Void)?

  static func shows(_ account: ProviderAccount, _ choices: ProviderAccountChoices) -> Bool {
    choices.connections.offered && account.sameLoginAs == nil && (account.canTakeChats || !choices.isOn(account))
  }

  var body: some View {
    if Self.shows(account, choices), let syncService = SyncService.shared {
      let selection = choices.selection(account)
      SettingsConnectionStrip(
        connections: choices.connections,
        writer: writer,
        syncService: syncService,
        id: selection.id,
        name: account.displayName(masked: streamerMode),
        role: choices.role(selection),
        taggedAbove: true,
        busy: busy,
        onMakeDefault: onMakeDefault
      )
    }
  }
}

/// The switch line under the provider's own key.
struct ProviderAccountKeyStrip: View {
  let summary: AccountProviderKeySummary
  let choices: ProviderAccountChoices
  @ObservedObject var writer: SettingsConnectionWriter
  var busy = false
  let onMakeDefault: (() -> Void)?

  var body: some View {
    if choices.connections.offered, let selection = choices.keySelection, let syncService = SyncService.shared {
      SettingsConnectionStrip(
        connections: choices.connections,
        writer: writer,
        syncService: syncService,
        id: selection.id,
        name: summary.label,
        role: choices.role(selection),
        taggedAbove: true,
        defaultBlocked: summary.isRejected ? summary.rejectionText
          : choices.choice.smartBalance ? "Turn off Smart switching to use this API key for new chats." : nil,
        busy: busy,
        onMakeDefault: onMakeDefault
      )
    }
  }
}

/// The saved API keys of Claude Code or Codex on one computer, beside its
/// logins. They belong to the account, so they work while the computer is away.
struct ProviderAccountSavedKeys: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  let syncService: SyncService
  let provider: ProviderAccountProvider
  @ObservedObject var store: ProviderAccountsStore
  /// The computer that can say which key it uses. Nil while it is away.
  let host: ProviderAccountsHost?
  /// Goes up when a key changed on the page.
  var keysEpoch = 0
  let machineKey: String?
  let placeName: String
  let machines: [IntegrationMachineOption]
  var onToast: ((ADEToastMessage) -> Void)?
  @ObservedObject private var saved = ApiConnectionsStore.shared
  @StateObject private var apiKeys = AccountProviderKeysStore()

  private var keysToken: String {
    let link = host.map { "\(ObjectIdentifier($0))|\($0.providerAccountsConnected)" } ?? "none"
    return "\(AccountService.shared.identity?.userId ?? "-")|\(link)|\(keysEpoch)"
  }

  var body: some View {
    let agent: ConnectionHarness = provider == .claude ? .claude : .codex
    let summary = apiKeys.summary(for: provider.nativeApiKeyProvider)?.keyInUse(isCloud: false)
    let keySummary = summary?.availableHere == true ? summary : nil
    let choices = ProviderAccountChoices(
      connections: SettingsAgentConnections(agent: agent, machineKey: machineKey, placeName: placeName, machines: machines),
      provider: provider,
      accounts: store.accounts,
      settings: store.settings,
      loaded: store.loaded,
      choice: providerApiKeyChoice(
        provider: provider,
        accounts: store.accounts,
        settings: store.settings,
        keyAvailableHere: keySummary != nil,
        keysLoading: apiKeys.loading || !apiKeys.loaded,
        keysError: apiKeys.keyReadError(for: provider.nativeApiKeyProvider),
        useWhenSignedOut: keySummary?.useWhenSignedOut ?? true,
        isRejected: keySummary?.isRejected == true
      ),
      key: keySummary
    )
    SettingsAgentKeysSection(
      syncService: syncService,
      agent: agent,
      machineKey: machineKey,
      placeName: placeName,
      machines: machines,
      ownSources: store.loaded ? choices.sources(masked: streamerMode) : [],
      ownDefaultId: choices.current?.id,
      defaultBlocked: choices.smart ? "Turn off Smart switching to make this the default for new chats." : nil,
      onToast: onToast
    )
    .task(id: keysToken) { await apiKeys.load(using: host) }
  }
}

// MARK: - Every login on one computer

/// Every login of one provider on one computer, inside that provider's own
/// page: the switch that spreads chats over them, each login with its limits,
/// and one way to add another.
///
/// This used to be a page of its own ("AI accounts") with a machine picker of
/// its own, so Claude's logins were two taps and one more picker away from
/// Claude's state. Now the provider's page holds both.
struct ProviderAccountsInlineSection: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  let provider: ProviderAccountProvider
  @ObservedObject var machine: ProviderAccountsMachine
  @ObservedObject var store: ProviderAccountsStore
  let machineName: String
  /// Account machine key (or `IntegrationWhereScope.cloudKey` on Cloud) for 1-click "Use here".
  var machineKey: String? = nil
  var isCloudComputer = false
  /// Options for the computer scope picker in the unified API key sheet.
  var machineOptions: [IntegrationMachineOption] = []
  /// The computer menu's line while nobody is signed in here and a key decides
  /// it; nil when the accounts do.
  var onSummaryChange: ((String?) -> Void)? = nil
  /// A key was saved, removed, tested or given to another computer here.
  var onKeysChanged: (() -> Void)? = nil
  /// The phone may change these on that computer right now.
  var canChange = true
  @StateObject private var apiKeys = AccountProviderKeysStore()
  @ObservedObject private var savedKeys = ApiConnectionsStore.shared
  @StateObject private var writer = SettingsConnectionWriter()
  @State private var adding = false
  @State private var signIn: ProviderAccountSignInRoute?
  @State private var removing: ProviderAccount?
  @State private var signingOut: ProviderAccount?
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
  private var dismissTargetId: String { targetScopeKey ?? machineName }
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
        agent: provider == .claude ? .claude : .codex, machineKey: targetScopeKey, placeName: machineName, machines: machineOptions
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
  private var smartBalanceOn: Bool { keyChoice.smartBalance }
  private var keySummaryLine: String? {
    guard store.loaded, let keySummary, keyAvailableHere,
          !store.accounts.contains(where: { $0.signedIn || $0.loginBroken == true }) else { return nil }
    if keyChoice.inUse { return "API key" }
    if keySummary.isRejected { return "Key rejected" }
    return keySummary.useWhenSignedOut ? "API key" : nil
  }
  private var apiKeySelectedForNewChats: Bool { keyChoice.inUse }
  private var hostTaskToken: String {
    guard let host = machine.host else { return "nil" }
    return "\(AccountService.shared.identity?.userId ?? "-")|\(ObjectIdentifier(host))|\(host.providerAccountsConnected)"
  }

  var body: some View {
    let choice = keyChoice
    let choices = self.choices
    let connections = choices.connections
    ADESettingsSection(
      store.accounts.isEmpty ? "Accounts" : "Accounts · \(providerAccountLoginCount(store.accounts))",
      hint: "Logins live on \(machineName). A running chat keeps the account it started on.",
      symbol: "person.2",
      tint: .violet
    ) {
      if canChange, store.loaded {
        ProviderAccountsActionBar(
          addAccountTitle: "Add account",
          addAccountBusy: adding,
          addApiKeyTitle: keySummary == nil ? "Add API key" : "Manage API key",
          addApiKeyDisabled: apiKeys.busy || machine.host == nil,
          headerPlacement: true,
          onAddAccount: { addAccount() },
          onAddApiKey: isCloudComputer || keyRowShown
            || (keySummary == nil && !apiKeys.canAddKey(nativeKeyProvider, using: machine.host)) ? nil : { openKeySheet() }
        )
      }
      if let error = store.errorMessage {
        ADESettingsNotice(
          message: error,
          tone: .crit,
          actionTitle: "Retry",
          action: { Task { await store.load(refresh: true) } }
        )
      }
      if choice.missing {
        ADESettingsNotice(
          message: "New chats are set to use an API key that isn't on this computer. Choose an account below, or add the key.",
          tone: .warn
        )
      }
      if stoppedOnRejectedKey(choice) {
        ADESettingsNotice(
          message: "New chats are set to use an API key that was rejected. Test or replace the key, or choose an account below.",
          tone: .warn
        )
      }
      if let keyError = apiKeys.keyReadError(for: nativeKeyProvider) {
        ProviderKeyReadNotice(store: apiKeys, provider: nativeKeyProvider, host: machine.host, message: keyError)
      }
      ProviderAccountDefaultNotices(choices: choices, writer: writer, placeName: machineName)
      ADESettingsRows {
        if !store.loaded {
          ADESettingsLoadingRow(title: "Reading the logins on \(machineName)…")
        }
        ForEach(store.accounts) { account in
          accountRow(account)
        }
        if let keySummary {
          let whereLabel = keySummary.whereScope.providerKeyWhereSummary(machines: machineOptions)
          if keyAvailableHere {
            VStack(alignment: .leading, spacing: 0) {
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
                canManage: canChange,
                showsManualOnly: !isCloudComputer,
                onSelect: { selectApiKeyForNewChats(keySummary) },
                onTestConnection: machine.host?.supportsProviderAccountsAction("ai.testProviderApiKey") == true ? {
                  testApiKey()
                } : nil,
                onManage: { openKeySheet() }
              )
              // The cloud's key has its switch at the top of its tab.
              if !isCloudComputer {
                ProviderAccountKeyStrip(
                  summary: keySummary, choices: choices, writer: writer, busy: apiKeys.busy || store.loading || !canChange,
                  onMakeDefault: { selectApiKeyForNewChats(keySummary) }
                )
              }
            }
          } else if mutedKeyShown {
            AccountProviderApiKeyMutedCard(
              summary: keySummary,
              whereLabel: whereLabel,
              placeName: machineName,
              needsExplicitName: keySummary.whereScope.needsExplicitName(for: targetScopeKey, in: machineOptions),
              busy: apiKeys.busy,
              canUseHere: canChange && targetScopeKey != nil && machine.host != nil,
              canManage: canChange && machine.host != nil,
              onUseHere: { useApiKeyHere(keySummary) },
              onManage: { openKeySheet() },
              onDismiss: { apiKeys.dismissMuted(provider: nativeKeyProvider, targetId: dismissTargetId) }
            )
          }
        }
        if showsSmartBalance {
          switchRow(
            "Smart switching",
            symbol: "arrow.triangle.branch",
            tint: .teal,
            hint: smartBalanceHint,
            isOn: store.settings?.smartBalance ?? false
          ) { value in setSmartBalance(value) }
        }
        if store.settings?.ownLoginRemoved == true {
          ADESettingsRow(
            title: "Removed login hidden",
            hint: "Your original login on \(machineName) is hidden from \(Brand.name).",
            symbol: "eye.slash",
            tint: .slate,
            symbolSize: 32
          ) {
            if canChange {
              Button("Use again") {
                Task {
                  if await store.restoreOwnLogin() {
                    ADEHaptics.success()
                    toast = ADEToastMessage(text: "Restored login on \(machineName)")
                  }
                }
              }
              .buttonStyle(ADEKitButtonStyle())
            }
          }
        }
      }
    }
    .task(id: "\(provider.rawValue):\(ObjectIdentifier(store)):\(hostTaskToken)") {
      if !store.loaded && !store.loading { await store.load() }
      if machine.quota == nil { await machine.loadQuota() }
      await apiKeys.load(using: machine.host)
      if let syncService = SyncService.shared { await ApiConnectionsStore.shared.load(using: syncService) }
    }
    .onAppear { onSummaryChange?(keySummaryLine) }
    .onChange(of: keySummaryLine) { _, line in onSummaryChange?(line) }
    .onDisappear { onSummaryChange?(nil) }
    .adeToast($toast)
    .sheet(item: $keySheetMode) { mode in
      if let host = machine.host {
        AccountProviderApiKeySheet(
          provider: nativeKeyProvider,
          host: host,
          place: .init(name: machineName, scopeKey: targetScopeKey, isCloud: isCloudComputer),
          machineOptions: machineOptions,
          store: apiKeys,
          existing: {
            if case .manage(let summary) = mode { return summary }
            return nil
          }(),
          onSaved: { _ in
            toast = ADEToastMessage(text: "API key saved")
            Task { await refreshAfterKeyChange() }
          },
          onRemoved: {
            toast = ADEToastMessage(text: "API key removed")
            Task { await refreshAfterKeyChange() }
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
          Task { await refreshAfterKeyChange() }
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
      Text(providerAccountRemoveMessage(hostName: machineName))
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
      Text(signingOut.map { providerAccountSignOutMessage($0, hostName: machineName) } ?? "")
    }
  }

  // MARK: Rows

  private func accountRow(_ account: ProviderAccount) -> some View {
    let choices = self.choices
    return VStack(alignment: .leading, spacing: 0) {
      accountLine(account)
        .padding(.bottom, ProviderAccountStrip.shows(account, choices) ? 8 : 12)
      ProviderAccountStrip(
        account: account, choices: choices, writer: writer, busy: store.busyAccountId != nil || !canChange,
        onMakeDefault: canMakeDefault(account) ? { useForNewChats(account) } : nil
      )
    }
    .adeContextMenu { contextMenu(account) }
  }

  private func accountLine(_ account: ProviderAccount) -> some View {
    HStack(spacing: 8) {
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
        HStack(spacing: 10) {
          ProviderAccountRow(
            account: account,
            ownerLabel: ownerLabel(account),
            windows: providerAccountWindows(account, snapshot: machine.quota),
            routingBadge: routingBadge(account),
            busy: store.busyAccountId == account.id
          )
          .layoutPriority(1)
          ADESettingsChevron()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
      }
      .buttonStyle(ADEKitRowButtonStyle())

      if !isCloudComputer, !choices.connections.offered, apiKeySelectedForNewChats, canChange, account.canTakeChats {
        Button("Use") { useForNewChats(account) }
          .buttonStyle(ADEKitButtonStyle())
          .disabled(store.busyAccountId == account.id)
      }
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.top, 12)
  }

  /// One switch for every login of this provider on this computer: what it
  /// does on its own line, then the switch. The text takes the row's width
  /// before the switch does, so a long line wraps rather than being cut.
  private func switchRow(
    _ title: String,
    symbol: String,
    tint: ADESettingsTint,
    hint: String,
    isOn: Bool,
    set: @escaping (Bool) -> Void
  ) -> some View {
    ADESettingsRow(title: title, hint: hint, symbol: symbol, tint: tint, symbolSize: 32) {
      Toggle(title, isOn: Binding(get: { isOn }, set: set))
        .labelsHidden()
        .tint(ADEColor.accent)
        .disabled(!canChange || store.settings == nil)
    }
    .accessibilityElement(children: .combine)
    .accessibilityLabel(title)
  }

  // MARK: State

  /// Smart switching means something for Claude with two logins to spread chats over.
  /// Disabled for Codex (OpenAI Terms §3.1).
  private var showsSmartBalance: Bool {
    !cloudKeyStartsChats && provider != .codex && (providerAccountLoginCount(store.accounts) >= 2 || store.settings?.smartBalance == true)
  }

  private var smartBalanceHint: String {
    guard store.settings?.smartBalance == true else {
      if apiKeySelectedForNewChats {
        return "New chats use \(keySummary?.label ?? "your API key")."
      }
      let fallback = store.accounts.first(where: \.isDefault)?.displayName(masked: streamerMode) ?? "the default account"
      return "New chats use \(fallback)."
    }
    if store.accounts.filter(\.canTakeChats).count < 2 {
      return "Sign in a second account to spread chats across them."
    }
    // The account that is next carries the "Next chat" tag.
    return ProviderAccountRoutingCopy.smartBalanceOnShort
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
      // The host refuses both on the default, and Remove on the machine's own login.
      if !account.isDefault {
        Divider()
        if account.hasLogin {
          Button(role: .destructive) { signingOut = account } label: {
            Label("Sign out", systemImage: "rectangle.portrait.and.arrow.right")
          }
        }
        if !account.isMachineLogin {
          Button(role: .destructive) { removing = account } label: { Label("Remove", systemImage: "trash") }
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
    guard !smartBalanceOn else { return }
    Task {
      if await store.setPreferApiKey(true, machineName: machineName) {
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
        toast = ADEToastMessage(text: "\(summary.label) enabled on \(machineName)")
        await refreshAfterKeyChange()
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
        onKeysChanged?()
      }
    }
  }

  private func refreshAfterKeyChange() async {
    await store.load(refresh: true)
    await apiKeys.load(using: machine.host)
    onKeysChanged?()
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
