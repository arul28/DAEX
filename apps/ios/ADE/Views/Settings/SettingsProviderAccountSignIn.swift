import SwiftUI

/// Signs in a Claude or Codex provider account on the selected computer via
/// the private sign-in terminal (`ClaudeTerminalSignInSheet`), with an
/// optional API-key save path.
struct ProviderAccountSignInSheet: View {
  let account: ProviderAccount
  private let authHost: ProviderAccountsHost?
  let expectedEmail: String?
  let onKeySaved: (() -> Void)?
  let onDone: (String?) -> Void

  init(
    account: ProviderAccount,
    host: ProviderAccountsHost?,
    expectedEmail: String? = nil,
    onKeySaved: (() -> Void)? = nil,
    onDone: @escaping (String?) -> Void
  ) {
    self.account = account
    authHost = host
    self.expectedEmail = expectedEmail
    self.onKeySaved = onKeySaved
    self.onDone = onDone
  }

  private var machineName: String? {
    (authHost as? MachineConnection)?.hostName ?? (authHost as? SyncService)?.hostName
  }

  private var resolvedExpectedEmail: String? {
    nonEmptyTrimmed(expectedEmail) ?? nonEmptyTrimmed(account.account?.email)
  }

  @ViewBuilder var body: some View {
    if let authHost {
      ClaudeTerminalSignInSheet(
        provider: account.provider,
        host: authHost,
        machineName: machineName ?? "This computer",
        instanceId: account.id,
        expectedEmail: resolvedExpectedEmail,
        onKeySaved: onKeySaved,
        onSignedIn: onDone
      )
    } else {
      Text("Connect to this computer to sign in.")
    }
  }
}

/// Keys go to the selected host's credential store. Saving one never answers
/// a subscription challenge or resends a message on a different billing route.
struct ProviderSignInKeySheet: View {
  let provider: String
  let host: ProviderAccountsHost
  /// When nil, Antigravity probes the host on appear to avoid offering
  /// "Use the key already saved there" when no key exists.
  var hasSavedKey: Bool? = nil
  let onSaved: () -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var name = ""
  @State private var providerId = ""
  @State private var key = ""
  @State private var busy = false
  @State private var saved = false
  @State private var problem: String?
  @State private var legacyWarning: String?
  @State private var existingKeyAvailable: Bool
  /// Antigravity runs on the saved key now.
  @State private var connected = false
  @FocusState private var keyFocused: Bool

  init(
    provider: String,
    host: ProviderAccountsHost,
    hasSavedKey: Bool? = nil,
    onSaved: @escaping () -> Void
  ) {
    self.provider = provider
    self.host = host
    self.hasSavedKey = hasSavedKey
    self.onSaved = onSaved
    _existingKeyAvailable = State(initialValue: hasSavedKey ?? false)
  }

  // The direct vendor choices from providerKeySpecs.ts.
  private static let specs: [String: (vendor: String, variable: String?)] = [
    "claude": ("anthropic", "ANTHROPIC_API_KEY"), "codex": ("openai", "OPENAI_API_KEY"),
    "droid": ("droid", "FACTORY_API_KEY"),
    "pi": ("pi", nil), "muse": ("meta", "META_API_KEY"), "opencode": ("opencode", nil),
    "qwen": ("qwen", "OPENAI_API_KEY"), "kimi": ("moonshotai", "MOONSHOT_API_KEY"),
    "grok": ("xai", "XAI_API_KEY"),
    "copilot": ("copilot", "COPILOT_GITHUB_TOKEN"),
    "devin": ("devin-cli", "WINDSURF_API_KEY"), "antigravity": ("antigravity-gemini", "GEMINI_API_KEY")
  ]

  static func supports(_ provider: String) -> Bool { specs[provider] != nil }

  private var isAntigravity: Bool { provider == "antigravity" }

  var body: some View {
    NavigationStack {
      Form {
        if saved, isAntigravity {
          if let legacyWarning {
            Text(legacyWarning)
              .font(.system(size: 12.5))
              .foregroundStyle(ADEColor.warning)
          }
          AntigravityConnectProgress(method: .geminiKey, host: host, connected: $connected) {
            saved = false
          }
        } else if saved {
          Label("API key saved", systemImage: "checkmark.circle.fill").foregroundStyle(.green)
          Text("Choose this key when you select a model. Your subscription sign-in hasn’t changed.")
        } else {
          Section {
            if provider == "opencode" {
              TextField("Provider ID", text: $providerId).textInputAutocapitalization(.never).autocorrectionDisabled()
            }
            TextField("Key name", text: $name)
            SecureField("API key", text: $key)
              .textInputAutocapitalization(.never).autocorrectionDisabled().focused($keyFocused)
          } footer: {
            Text(isAntigravity
              ? "Antigravity uses one Gemini API key on each computer. This key replaces the one saved there. Google bills your Gemini API account."
              : "Saves a key for \(workProviderSignInLabel(provider)) on the selected computer.")
          }
          if isAntigravity {
            Section {
              Link("Get a key", destination: geminiApiKeyPage)
              if existingKeyAvailable {
                Button("Use the key already saved there") { saved = true }.disabled(busy)
              }
            }
          }
          if let problem { Text(problem).foregroundStyle(ADEColor.danger) }
        }
      }
      .navigationTitle("Add API key")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        if !saved {
          ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(busy) }
          ToolbarItem(placement: .confirmationAction) {
            Button(busy ? "Saving…" : "Save") { Task { await save() } }
              .disabled(busy || nonEmptyTrimmed(key) == nil || (provider == "opencode" && nonEmptyTrimmed(providerId) == nil))
          }
        } else {
          ToolbarItem(placement: .confirmationAction) {
            Button(isAntigravity && !connected ? "Close" : "Done") {
              dismiss()
              if !isAntigravity || connected { onSaved() }
            }
          }
        }
      }
    }
    .onAppear { keyFocused = true }
    .task {
      guard isAntigravity, hasSavedKey == nil else { return }
      if let exists = await host.hasSavedDefaultApiKey(for: .antigravityGemini) {
        existingKeyAvailable = exists
      }
    }
    .interactiveDismissDisabled(busy || saved)
  }

  private func save() async {
    guard !busy, let spec = Self.specs[provider], let value = nonEmptyTrimmed(key) else { return }
    busy = true
    problem = nil
    legacyWarning = nil
    defer { busy = false }
    var args: [String: Any] = [
      "provider": provider == "opencode" ? providerId : spec.vendor,
      "label": nonEmptyTrimmed(name) ?? workProviderSignInLabel(provider),
      "key": value
    ]
    if let variable = spec.variable { args["envVar"] = variable }
    let machineName = (host as? MachineConnection)?.hostName ?? (host as? SyncService)?.hostName
    do {
      if isAntigravity {
        let outcome = try await host.replaceAntigravityKeyOutcome(args)
        key = ""
        switch outcome {
        case .replacedDefault:
          break
        case .legacyMissingId:
          // Legacy <= v1.2.157 host saved without returning credentialId.
          // First-time saves land in default; warn if replacing an older key.
          if existingKeyAvailable {
            legacyWarning = antigravityKeyNotReplaced(on: machineName)
          }
        case .sideKey:
          problem = antigravityKeyNotReplaced(on: machineName)
          return
        }
      } else {
        let reply = try await host.runProviderAccountsCommand("ai.addProviderApiKey", args: args) as? [String: Any]
        guard reply?["saved"] as? Bool == true else { throw URLError(.badServerResponse) }
        key = ""
      }
      saved = true
    } catch { problem = "Couldn’t save this key. Check the connection and try again." }
  }
}

// MARK: - Unified account-scoped API key sheet and cards

/// Unified Add / Manage API key sheet for Claude (`anthropic`), Codex (`openai`),
/// and Antigravity (`antigravity-gemini`) with computer scope selection
/// (`All` / `All except` / `Only`, including `DAEX Cloud` via `__ade_cloud__`).
struct AccountProviderApiKeySheet: View {
  /// Where the person opened the sheet from.
  struct Place: Equatable {
    /// In a sentence: a computer's name, or the cloud.
    var name = "this computer"
    /// How a scope names it: an account machine key, or the cloud key.
    var scopeKey: String?
    var isCloud = false
  }

  let provider: NativeApiKeyProvider
  let host: ProviderAccountsHost
  let place: Place
  let machineOptions: [IntegrationMachineOption]
  @ObservedObject var store: AccountProviderKeysStore
  /// Non-nil opens in Manage mode (change computers, replace key, or delete).
  let existing: AccountProviderKeySummary?
  var onSaved: ((AccountProviderKeySummary?) -> Void)? = nil
  var onRemoved: (() -> Void)? = nil

  @SavedSetting(StreamerMode.key) private var streamerMode = false
  @Environment(\.dismiss) private var dismiss
  @State private var label: String
  @State private var key = ""
  @State private var whereScope: IntegrationWhereScope
  @State private var useWhenSignedOut: Bool
  /// Off unless the person turns it on; separate from `useWhenSignedOut`.
  @State private var useForCloudChats: Bool
  @State private var openingKeyVersion: CloudKeyVersion?
  @State private var whereScopeValid = true
  /// The saved key has a limit, or doesn't reach the place the sheet is about.
  /// Fixed while the sheet is open, so a pick never hides the list.
  @State private var picksComputers: Bool
  @State private var busy = false
  @State private var testing = false
  @State private var testResult: ProviderKeyTestResult?
  @State private var problem: String?
  @State private var confirmDelete = false
  /// The fields for a new key are open. A name is saved only with a key.
  @State private var replacing: Bool
  @FocusState private var keyFocused: Bool
  @ObservedObject private var account = AccountService.shared

  init(
    provider: NativeApiKeyProvider,
    host: ProviderAccountsHost,
    place: Place = Place(),
    machineOptions: [IntegrationMachineOption],
    store: AccountProviderKeysStore,
    existing: AccountProviderKeySummary? = nil,
    onSaved: ((AccountProviderKeySummary?) -> Void)? = nil,
    onRemoved: (() -> Void)? = nil
  ) {
    self.provider = provider
    self.host = host
    self.place = place
    self.machineOptions = machineOptions
    self.store = store
    self.existing = existing
    self.onSaved = onSaved
    self.onRemoved = onRemoved
    let used = existing?.keyInUse(isCloud: place.isCloud)
    _label = State(initialValue: used?.label ?? provider.defaultLabel)
    let startingWhere = Self.startingWhere(existing: used, place: place, machineOptions: machineOptions)
    _whereScope = State(initialValue: startingWhere)
    let isHere = place.isCloud ? used?.availableOnCloud : used?.availableHere
    _picksComputers = State(initialValue: used.map {
      $0.whereScope.whereMode != .everywhere || startingWhere.whereMode != .everywhere || (place.scopeKey != nil && isHere != true)
    } ?? false)
    // Added on the cloud's page, the key also reaches the person's computers.
    // It starts no chats there unless they say so.
    _useWhenSignedOut = State(initialValue: used?.useWhenSignedOut ?? !place.isCloud)
    _useForCloudChats = State(initialValue: existing?.cloudChatsSettingOn ?? false)
    _openingKeyVersion = State(initialValue: CloudKeyVersion(existing?.keyVersion))
    _replacing = State(initialValue: existing == nil)
  }

  /// The computers the sheet opens on. A new key goes to every computer and to
  /// the cloud. A saved one keeps its limit; opened from a place without the
  /// key, that place is what the person came to add.
  private static func startingWhere(
    existing: AccountProviderKeySummary?,
    place: Place,
    machineOptions: [IntegrationMachineOption]
  ) -> IntegrationWhereScope {
    guard let existing else {
      // A computer that is kept separate gets a key only by name.
      if let key = place.scopeKey, IntegrationWhereScope.everywhere.needsExplicitName(for: key, in: machineOptions) {
        return IntegrationWhereScope(whereMode: .only, machines: [key])
      }
      return .everywhere
    }
    let here = place.isCloud ? existing.availableOnCloud : existing.availableHere
    guard let key = place.scopeKey, !here || existing.localDiffers == true else { return existing.whereScope }
    return existing.whereScope.addingMachine(key)
  }

  private var isManaging: Bool { existing != nil }

  /// "Every computer" never reaches one that is kept separate. Says so, after a space.
  private var keptSeparateNote: String {
    let count = machineOptions.filter { $0.keptSeparate && $0.key != place.scopeKey }.count
    guard count > 0 else { return "" }
    return count == 1 ? " The computer you keep separate doesn’t get it." : " The \(count) computers you keep separate don’t get it."
  }

  /// "Every computer" leaves out one that is kept separate, so the list has to
  /// be read before a new key is saved from a computer's page.
  private var checkingComputers: Bool {
    guard !isManaging, !place.isCloud, place.scopeKey != nil, account.identity != nil, account.machines.isEmpty else { return false }
    switch account.machinesState {
    case .idle, .loading: return true
    default: return false
    }
  }
  private var liveSummary: AccountProviderKeySummary? {
    (store.summary(for: provider) ?? existing)?.keyInUse(isCloud: place.isCloud)
  }
  /// This computer uses its own key and the account holds another one. Only a
  /// new key can be shared, so the settings wait for it.
  private var isLocalKey: Bool { liveSummary?.localDiffers == true }
  private var settingsLocked: Bool { isLocalKey && !replacing }
  private var rejectedKey: Bool { !replacing && liveSummary?.isRejected == true }
  private var reachesPersonalComputers: Bool {
    whereScope.whereMode != .only || whereScope.realMachineKeys.contains { $0 != IntegrationWhereScope.cloudKey }
  }
  private var supportsAccountKeys: Bool { host.supportsProviderAccountsAction("ai.saveAccountProviderApiKey") }
  private var supportsRemove: Bool { host.supportsProviderAccountsAction("ai.removeProviderApiKey") }
  private var supportsTest: Bool { host.supportsProviderAccountsAction("ai.testProviderApiKey") }

  private var trimmedKey: String? { nonEmptyTrimmed(key) }
  private var trimmedLabel: String { nonEmptyTrimmed(label) ?? provider.defaultLabel }

  private var scopeIsValid: Bool {
    guard whereScopeValid else { return false }
    if whereScope.whereMode == .only && whereScope.realMachineKeys.isEmpty { return false }
    return true
  }

  /// Cloud chats on, for this key: Cloud is in Where and the toggle is on. Off otherwise.
  private var cloudChatsWanted: Bool { whereScope.allowsCloud && useForCloudChats }

  /// The Cloud-chats value to save, or nil to leave it. Removing Cloud from Where
  /// always sends false, so the saved key can't keep starting Cloud chats.
  private var cloudChatsSaveValue: Bool? {
    guard let existing else { return cloudChatsWanted }
    let cloudRemoved = existing.whereScope.allowsCloud && !whereScope.allowsCloud
    let wasOn = existing.cloudChatsSettingOn
    return cloudRemoved || cloudChatsWanted != wasOn ? cloudChatsWanted : nil
  }

  private var hasManageChanges: Bool {
    guard let existing else { return true }
    if replacing { return trimmedKey != nil }
    if settingsLocked { return false }
    return whereScope != existing.whereScope
      || useWhenSignedOut != existing.useWhenSignedOut
      || cloudChatsSaveValue != nil
  }

  private var canSave: Bool {
    guard !busy && !testing && !checkingComputers else { return false }
    if !isManaging, !store.canAddKey(provider, using: host) { return false }
    if supportsAccountKeys, !scopeIsValid { return false }
    if isManaging {
      return hasManageChanges
    }
    return trimmedKey != nil
  }

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: ADEKit.sectionGap) {
          if let problem {
            ADESettingsNotice(message: problem, tone: .crit)
          }

          if let current = liveSummary, isManaging {
            ADESettingsSection("Saved key") {
              if current.isRejected, testResult == nil {
                ADESettingsNotice(
                  message: "Key rejected: \(current.rejectionText) New chats can't use it until a test passes or you replace it.",
                  tone: .crit
                )
              }
              if let testResult {
                ADESettingsNotice(
                  message: testResult.displayMessage,
                  tone: testResult.displayTone,
                  dismiss: { self.testResult = nil }
                )
              }
              ADESettingsRows {
                ADESettingsValueRow(
                  title: current.label,
                  value: streamerMode ? "••••" : (current.maskedTail ?? "Saved")
                )
                if isLocalKey {
                  ADESettingsRow("Your account has a different key.")
                }
                if supportsTest {
                  ADESettingsRow(
                    title: "Connection check",
                    hint: current.canTest
                      ? "Verifies this saved key directly with the provider."
                      : ProviderKeyTestResult.needsComputerWithKey,
                    symbol: "checkmark.shield",
                    tint: testResult?.kind == .ok ? .green : (current.isRejected ? .red : .accent)
                  ) {
                    Button {
                      Task { await runConnectionTest() }
                    } label: {
                      HStack(spacing: 6) {
                        if testing { ProgressView().controlSize(.mini) }
                        Text(testing ? "Testing…" : "Test connection")
                      }
                    }
                    .buttonStyle(ADEKitButtonStyle())
                    .disabled(busy || testing || !current.canTest)
                  }
                }
                ADESettingsRow(
                  title: "Replace key",
                  hint: "The new key takes the place of this one.",
                  symbol: "arrow.triangle.2.circlepath",
                  tint: .slate
                ) {
                  Button(replacing ? "Keep current" : "Replace") { setReplacing(!replacing) }
                    .buttonStyle(ADEKitButtonStyle())
                    .disabled(busy || testing)
                }
              }
            }
          }

          if replacing {
            ADESettingsSection(
              isManaging ? "New key" : provider.keyName,
              hint: provider.billingNote
            ) {
              ADESettingsRows {
                VStack(alignment: .leading, spacing: 14) {
                  keyField("Name") {
                    TextField(provider.defaultLabel, text: $label)
                      .accessibilityLabel("Key name")
                  }
                  keyField("API key") {
                    SecureField(isManaging ? "Paste a new key" : "Paste your key", text: $key)
                      .onChange(of: trimmedKey) { previous, next in
                        if previous != nil && previous != next && replacing { useForCloudChats = false }
                      }
                      .textInputAutocapitalization(.never)
                      .autocorrectionDisabled()
                      .focused($keyFocused)
                      .accessibilityLabel(provider.keyName)
                  }
                  Link(destination: provider.keyUrl) {
                    HStack(spacing: 6) {
                      Text("Get \(provider.keyNameWithArticle)")
                      Image(systemName: "arrow.up.right")
                        .font(.system(size: 11, weight: .semibold))
                    }
                    .font(.system(size: 13.5, weight: .medium))
                  }
                }
                .padding(.horizontal, ADEKit.inset)
                .padding(.vertical, 12)
              }
            }
          }

          if supportsAccountKeys {
            if reachesPersonalComputers {
              ADESettingsSection("Your computers") {
                ADESettingsRows {
                  ADESettingsToggleRow(
                    title: provider == .copilot
                      ? "Use this token when no GitHub account is signed in"
                      : "Use this key when no subscription is signed in",
                    hint: settingsLocked ? "Replace the key to change this."
                      : rejectedKey ? "Automatic use is paused while this key is rejected."
                      : provider == .copilot
                        ? "Only new chats on your computers are affected. Uses your GitHub Copilot plan."
                        : provider == .xai
                          ? "Only new Grok Build chats and terminals on your computers are affected."
                          : "Only new chats on your computers are affected. Usage is billed to your API account.",
                    isOn: $useWhenSignedOut,
                    disabled: busy || testing || settingsLocked || (rejectedKey && !useWhenSignedOut)
                  )
                }
              }
            }

            if settingsLocked {
              ADESettingsNotice(
                message: "Only \(place.name) has this key. Replace it to use it on more computers.",
                tone: .neutral
              )
            } else {
              if picksComputers {
                ADESettingsSection(
                  "Available on",
                  hint: "This key has a limit. Choose which computers (and \(Brand.cloudName)) receive it."
                ) {
                  SettingsMcpComputersGrid(
                    machines: machineOptions,
                    scope: whereScope,
                    disabled: busy || testing,
                    showsVaultSecurityHint: false,
                    commitStyle: .immediate,
                    onValidityChange: { whereScopeValid = $0 },
                    onChange: { next in
                      if !next.allowsCloud { useForCloudChats = false }
                      whereScope = next
                    }
                  )
                }
              } else {
                ADESettingsNotice(
                  message: checkingComputers ? "Checking your computers…" : whereScope.whereMode == .only
                    ? "You keep \(place.name) separate, so the key is saved for it alone."
                    : "Works on all your computers and \(Brand.cloudName), also on new ones.\(keptSeparateNote)",
                  tone: .neutral
                )
              }

              // Only with Cloud in Where: a key that isn't shared with Cloud can't start Cloud chats.
              if whereScope.allowsCloud {
                ADESettingsSection("Cloud chats") {
                  ADESettingsRows {
                    ADESettingsToggleRow(
                      title: provider == .copilot ? "Use this token when no GitHub account is signed in" : "Default for new Cloud chats",
                      hint: rejectedKey ? "Cloud chats can't use this key until it passes a test or you replace it."
                        : !replacing && openingKeyVersion == nil ? "Refresh or update the computer to confirm this key before turning this on."
                        : provider == .copilot ? "Only new Cloud chats are affected. Uses your GitHub Copilot plan."
                        : provider == .xai ? "When on, new Cloud chats use this key even when you're signed in. When off, choose it for individual chats. This key bills API credit, not the Grok or Grok Build plan."
                        : "When on, new Cloud chats use this key even when you're signed in. When off, choose it for individual chats. \(provider.billingNote)",
                      isOn: $useForCloudChats,
                      disabled: busy || testing || (!replacing && (rejectedKey || openingKeyVersion == nil) && !useForCloudChats)
                    )
                  }
                }
              }
            }
          } else {
            ADESettingsNotice(
              message: "This computer runs an older \(Brand.name). The key saves to this computer; update \(Brand.name) to choose which computers share it.",
              tone: .neutral
            )
          }

          if isManaging, supportsRemove {
            ADESettingsRows {
              ADESettingsActionRow(
                title: provider == .copilot ? "Delete Copilot token" : "Delete API key",
                symbol: "trash",
                destructive: true,
                disabled: busy || testing
              ) {
                confirmDelete = true
              }
            }
          }
        }
        .padding(.horizontal, 16)
        .padding(.top, 12)
        .padding(.bottom, 32)
      }
      .background(ADEColor.pageBackground.ignoresSafeArea())
      .navigationTitle(provider == .copilot
        ? (isManaging ? "Manage Copilot token" : "Add Copilot token")
        : (isManaging ? "Manage API key" : "Add API key"))
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Cancel") { dismiss() }.disabled(busy || testing)
        }
        ToolbarItem(placement: .confirmationAction) {
          Button(busy ? "Saving…" : "Save") { Task { await save() } }
            .disabled(!canSave)
        }
      }
    }
    .onAppear { if !isManaging { keyFocused = true } }
    .onChange(of: machineOptions) { _, options in
      guard !isManaging, !busy else { return }
      whereScope = Self.startingWhere(existing: nil, place: place, machineOptions: options)
    }
    .interactiveDismissDisabled(busy || testing)
    .alert("Delete \(liveSummary?.label ?? provider.keyName)?", isPresented: $confirmDelete) {
      Button("Delete", role: .destructive) { Task { await deleteKey() } }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text(isLocalKey
        ? "The key on \(place.name) and the different key on your account are both deleted, from every computer. Chats on these keys stop until you choose another account or key."
        : "Removes this API key from your \(Brand.name) account across your computers and \(Brand.cloudName).")
    }
  }

  private func setReplacing(_ next: Bool) {
    replacing = next
    problem = nil
    guard !next else {
      // A replacement needs its own Cloud billing choice.
      useForCloudChats = false
      keyFocused = true
      return
    }
    // Back to the saved key: nothing typed for a new one may stay behind.
    let saved = liveSummary
    key = ""
    label = saved?.label ?? provider.defaultLabel
    if saved?.localDiffers == true {
      useWhenSignedOut = saved?.useWhenSignedOut ?? true
    }
    useForCloudChats = saved?.cloudChatsSettingOn == true && whereScope.allowsCloud
  }

  /// One field of the key form, with its name above it: a saved name in a bare
  /// well read as a heading, not as something to edit.
  private func keyField<Field: View>(_ title: String, @ViewBuilder field: () -> Field) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      Text(title)
        .font(.system(size: 12.5, weight: .medium))
        .foregroundStyle(ADEColor.textSecondary)
        .accessibilityHidden(true)
      field()
        .font(.system(size: 15))
        .padding(.horizontal, 12)
        .frame(minHeight: 42)
        .background(ADEColor.recessedBackground, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
    }
  }

  private func runConnectionTest() async {
    guard !busy, !testing else { return }
    testing = true
    problem = nil
    defer { testing = false }
    if let result = await store.testProviderApiKey(provider: provider, using: host) {
      testResult = result
      if result.kind == .ok {
        ADEHaptics.success()
      }
    } else {
      problem = store.errorMessage ?? "Couldn't test this API key."
    }
  }

  private func save() async {
    guard canSave else { return }
    busy = true
    problem = nil
    defer { busy = false }

    if supportsAccountKeys {
      if replacing, let value = trimmedKey {
        if let saved = await store.save(
          provider: provider,
          key: value,
          label: trimmedLabel,
          whereScope: whereScope,
          useWhenSignedOut: useWhenSignedOut,
          useForCloudChats: cloudChatsWanted,
          using: host
        ) {
          key = ""
          ADEHaptics.success()
          dismiss()
          onSaved?(saved)
        } else {
          problem = store.errorMessage ?? "Couldn’t save this API key."
        }
      } else if let existing {
        if cloudChatsSaveValue == true && (openingKeyVersion == nil || liveSummary?.keyVersion != openingKeyVersion?.value) {
          problem = "The saved key changed. Reopen its settings to confirm which key to use."
          return
        }
        if let updated = await store.setWhere(
          provider: provider,
          whereScope: whereScope,
          useWhenSignedOut: useWhenSignedOut == existing.useWhenSignedOut ? nil : useWhenSignedOut,
          useForCloudChats: cloudChatsSaveValue,
          expectedKeyVersion: openingKeyVersion,
          using: host
        ) {
          ADEHaptics.success()
          dismiss()
          onSaved?(updated)
        } else {
          problem = store.errorMessage ?? "Couldn’t update settings for this key."
        }
      } else {
        dismiss()
      }
      return
    }

    // Legacy host fallback: save directly via ai.addProviderApiKey.
    guard let value = trimmedKey else { dismiss(); return }
    do {
      let args: [String: Any] = [
        "provider": provider.rawValue,
        "credentialId": "default",
        "label": trimmedLabel,
        "key": value,
        "envVar": provider.envVar,
      ]
      let reply = try await host.runProviderAccountsCommand("ai.addProviderApiKey", args: args) as? [String: Any]
      guard reply?["saved"] as? Bool == true else { throw URLError(.badServerResponse) }
      key = ""
      ADEHaptics.success()
      dismiss()
      onSaved?(nil)
    } catch {
      problem = signInFailureMessage(error)
    }
  }

  private func deleteKey() async {
    guard !busy else { return }
    busy = true
    problem = nil
    defer { busy = false }
    if await store.remove(provider: provider, fromCloud: place.isCloud, using: host) {
      ADEHaptics.success()
      dismiss()
      onRemoved?()
    } else {
      problem = store.errorMessage ?? "Couldn’t delete this API key."
    }
  }
}

/// Top-level API key card rendered directly inside `Accounts` on own computers
/// and at the top of the `DAEX Cloud` tab.
struct AccountProviderApiKeyCard: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  let summary: AccountProviderKeySummary
  let whereLabel: String
  /// "New chats" when currently selected for new chats (never shown when rejected).
  var activeBadge: String? = nil
  /// Optional note below the scope line (e.g. "No quota for API key").
  var statusNote: String? = nil
  /// True when Smart Balance is ON for Claude Code and blocks selecting the key.
  var smartBalanceBlocksSelection = false
  var canSelect = false
  var busy = false
  var canManage = true
  /// Off on the Cloud card: its use is `useForCloudChats`, not the personal signed-out setting.
  var showsManualOnly = true
  var onSelect: (() -> Void)? = nil
  /// Optional quick test action surfaced directly when the key is rejected.
  var onTestConnection: (() -> Void)? = nil
  let onManage: () -> Void

  private var isRejected: Bool { summary.isRejected }
  private var isToken: Bool { summary.provider == "copilot" }
  /// This computer's own key; the account holds another one.
  private var isLocalKey: Bool { summary.localDiffers == true }
  private var isActive: Bool { !isRejected && activeBadge != nil }
  private var isManualOnly: Bool { showsManualOnly && !isRejected && !isActive && !summary.useWhenSignedOut }
  private var maskedTailText: String {
    streamerMode ? "••••" : (summary.maskedTail ?? "Saved")
  }
  private var tappable: Bool {
    !isRejected && canSelect && !isActive && !smartBalanceBlocksSelection && !busy && onSelect != nil
  }

  var body: some View {
    HStack(alignment: .top, spacing: 12) {
      ADESettingsIconTile(
        symbol: isRejected ? "exclamationmark.triangle.fill" : "key.fill",
        tint: isRejected ? .red : (isActive ? .accent : .amber),
        size: 32
      )
      .opacity(smartBalanceBlocksSelection && !isRejected ? 0.55 : 1)
      VStack(alignment: .leading, spacing: 4) {
        HStack(spacing: 6) {
          Text(summary.label)
            .font(.system(size: 15, weight: .semibold))
            .foregroundStyle(smartBalanceBlocksSelection && !isRejected ? ADEColor.textSecondary : ADEColor.textPrimary)
            .lineLimit(1)
          Text(maskedTailText)
            .font(.adeMono(11.5))
            .foregroundStyle(ADEColor.textMuted)
            .lineLimit(1)
            .fixedSize()
          Spacer(minLength: 0)
          if busy {
            ProgressView().controlSize(.mini)
          }
        }
        ProviderAccountDetailLine(text: "\(isToken ? "" : "API key · ")\(isLocalKey ? "Only this computer" : whereLabel)") {
          if isRejected {
            ADEKitTag(text: isToken ? "Token rejected" : "Key rejected", tone: .crit, keepsCase: true)
          } else if let activeBadge {
            ADEKitTag(text: activeBadge, tone: .accent, keepsCase: true)
          } else if isManualOnly {
            ADEKitTag(text: "Manual only", tone: .neutral, keepsCase: true)
          }
        }
        if isLocalKey {
          Text("Your account has a different \(isToken ? "token" : "key").")
            .font(.system(size: 12))
            .foregroundStyle(ADEColor.textMuted)
            .fixedSize(horizontal: false, vertical: true)
        }
        if isRejected {
          Text(summary.rejectionText)
            .font(.system(size: 12))
            .foregroundStyle(ADEColor.danger)
            .fixedSize(horizontal: false, vertical: true)
          // Under the text: two buttons beside it left the name no room.
          HStack(spacing: 8) {
            if let onTestConnection {
              Button("Test", action: onTestConnection)
                .buttonStyle(ADEKitButtonStyle())
                .disabled(!summary.canTest)
            }
            if canManage {
              Button("Manage", action: onManage)
                .buttonStyle(ADEKitButtonStyle())
            }
          }
          .disabled(busy)
          .padding(.top, 4)
          if onTestConnection != nil, !summary.canTest {
            Text(ProviderKeyTestResult.needsComputerWithKey)
              .font(.system(size: 12))
              .foregroundStyle(ADEColor.textMuted)
              .fixedSize(horizontal: false, vertical: true)
          }
        } else if smartBalanceBlocksSelection {
          Text("Turn off Smart switching to use this API key for new chats.")
            .font(.system(size: 12))
            .foregroundStyle(ADEColor.textMuted)
            .fixedSize(horizontal: false, vertical: true)
        } else if let statusNote, !statusNote.isEmpty {
          Text(statusNote)
            .font(.system(size: 12))
            .foregroundStyle(ADEColor.textMuted)
            .fixedSize(horizontal: false, vertical: true)
        } else if tappable {
          Text("Tap to use for new chats")
            .font(.system(size: 12))
            .foregroundStyle(ADEColor.accent)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .contentShape(Rectangle())
      .onTapGesture {
        if tappable { onSelect?() }
      }

      if canManage, !isRejected {
        Button("Manage", action: onManage)
          .buttonStyle(ADEKitButtonStyle())
          .disabled(busy)
      }
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 10)
    .providerRowHighlight(isRejected ? ADEColor.danger.opacity(0.06) : (isActive ? ADEColor.accent.opacity(0.06) : Color.clear))
    .accessibilityElement(children: .contain)
  }
}

/// Subtle muted card shown when a saved account API key is not enabled for the
/// currently selected computer or `DAEX Cloud`, offering 1-click "Use here"
/// without re-typing and a dismiss "×" button for this tab.
struct AccountProviderApiKeyMutedCard: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  let summary: AccountProviderKeySummary
  let whereLabel: String
  /// The place in a sentence: a computer's name, or the cloud.
  let placeName: String
  /// The place is kept separate, so only a list that names it adds the key.
  var needsExplicitName = false
  var busy = false
  var canUseHere = true
  var canManage = true
  let onUseHere: () -> Void
  let onManage: () -> Void
  let onDismiss: () -> Void

  /// Why "Use here" can't work, with what to do about it.
  private var blocker: String? {
    if summary.isRejected { return "\(summary.rejectionText) Replace it before you use it here." }
    if needsExplicitName {
      return "You keep \(placeName) separate. To use the key here, set it to Only and pick this computer."
    }
    return nil
  }

  var body: some View {
    HStack(alignment: .center, spacing: 0) {
      ADESettingsIconTile(symbol: "key.fill", tint: .slate, size: 32)
        .opacity(0.65)
        .padding(.trailing, 12)
      VStack(alignment: .leading, spacing: 2) {
        HStack(spacing: 6) {
          Text(summary.label)
            .font(.system(size: 14, weight: .medium))
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(1)
          Text(streamerMode ? "••••" : (summary.maskedTail ?? "Saved"))
            .font(.adeMono(11))
            .foregroundStyle(ADEColor.textMuted)
            .lineLimit(1)
            .fixedSize()
        }
        ProviderAccountDetailLine(text: "Off here · \(whereLabel)") {
          if summary.isRejected {
            ADEKitTag(text: "Key rejected", tone: .crit, keepsCase: true)
          }
        }
        if let blocker {
          Text(blocker)
            .font(.system(size: 12))
            .foregroundStyle(summary.isRejected ? ADEColor.danger : ADEColor.textMuted)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)

      if blocker != nil {
        if canManage {
          Button("Manage", action: onManage)
            .buttonStyle(ADEKitButtonStyle())
            .fixedSize()
            .disabled(busy)
            .padding(.leading, 8)
        }
      } else if canUseHere {
        Button(busy ? "Enabling…" : "Use here", action: onUseHere)
          .buttonStyle(ADEKitButtonStyle())
          .fixedSize()
          .disabled(busy)
          .padding(.leading, 8)
      }
      Button(action: onDismiss) {
        Image(systemName: "xmark")
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(ADEColor.textMuted)
          .frame(width: 36, height: 32)
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .disabled(busy)
      .accessibilityLabel("Dismiss \(summary.label) suggestion")
    }
    .padding(.leading, ADEKit.inset)
    // The × is a glyph in a wider target: this puts the glyph on the inset.
    .padding(.trailing, 2)
    .padding(.vertical, 8)
    .providerRowHighlight(ADEKit.track.opacity(0.35))
  }
}

private extension View {
  /// A tint across one row of a card. A plain color background took on the
  /// card's rounded corners, so a tint above another row ended in a curve.
  func providerRowHighlight(_ color: Color) -> some View {
    background { Rectangle().fill(color) }
  }
}

/// Unified two-button action bar for `Accounts` across Claude, Codex, and Antigravity.
struct ProviderAccountsActionBar: View {
  var addAccountTitle = "Add account"
  var addAccountBusy = false
  var addAccountDisabled = false
  var addApiKeyTitle = "Add API key"
  var addApiKeyDisabled = false
  /// Removes horizontal/vertical row padding when placed directly below a section header.
  var headerPlacement = false
  let onAddAccount: (() -> Void)?
  let onAddApiKey: (() -> Void)?

  var body: some View {
    HStack(spacing: 8) {
      if let onAddAccount {
        Button(action: onAddAccount) {
          HStack(spacing: 6) {
            if addAccountBusy {
              ProgressView().controlSize(.mini)
            } else {
              Image(systemName: "person.badge.plus")
                .font(.system(size: 12.5, weight: .semibold))
            }
            Text(addAccountTitle)
          }
          .frame(maxWidth: .infinity)
        }
        .buttonStyle(ADEKitButtonStyle())
        .disabled(addAccountBusy || addAccountDisabled)
      }
      if let onAddApiKey {
        Button(action: onAddApiKey) {
          HStack(spacing: 6) {
            Image(systemName: "key.fill")
              .font(.system(size: 12, weight: .semibold))
            Text(addApiKeyTitle)
          }
          .frame(maxWidth: .infinity)
        }
        .buttonStyle(ADEKitButtonStyle())
        .disabled(addApiKeyDisabled)
      }
    }
    .padding(.horizontal, headerPlacement ? 0 : ADEKit.inset)
    .padding(.vertical, headerPlacement ? 0 : 10)
  }
}

// MARK: - Antigravity on one computer

/// The computer took the key but didn't say that it replaced the one Antigravity uses.
private func antigravityKeyNotReplaced(on machine: String?) -> String {
  "\(machine ?? "This computer") runs an older \(Brand.name), so Antigravity may still use the key saved there before. Update \(Brand.name) on that computer, then enter this key again."
}

/// Makes a key method Antigravity's sign-in on a computer, and shows how it went.
private struct AntigravityConnectProgress: View {
  let method: AntigravitySignInMethod
  @Binding var connected: Bool
  /// Back to the fields, for another key or project.
  let onEdit: () -> Void
  @StateObject private var controller: WorkProviderSignInController
  @Environment(\.scenePhase) private var scenePhase

  init(method: AntigravitySignInMethod, host: ProviderAccountsHost, connected: Binding<Bool>, onEdit: @escaping () -> Void) {
    self.method = method
    _connected = connected
    self.onEdit = onEdit
    _controller = StateObject(wrappedValue: WorkProviderSignInController(provider: "antigravity", host: host, instanceId: nil))
  }

  var body: some View {
    // One row: a form gives each row of a section its own appear and disappear.
    VStack(alignment: .leading, spacing: 12) {
      switch controller.phase {
      case .done:
        Label("Antigravity is connected", systemImage: "checkmark.circle.fill").foregroundStyle(.green)
      case .failed, .idle:
        if let message = controller.message { Text(message).foregroundStyle(ADEColor.danger) }
        Button("Try again") { Task { await controller.start(method: method) } }
        Button("Change the details", action: onEdit)
      case .starting, .waiting, .verifying:
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          Text(controller.reconnecting ? "Reconnecting to the computer…" : "Checking with Google…")
        }
      }
    }
    .buttonStyle(.borderless)
    .task { if controller.phase == .idle { await controller.start(method: method) } }
    .onAppear { controller.setSceneActive(scenePhase == .active) }
    .onChange(of: scenePhase) { _, next in controller.setSceneActive(next == .active) }
    .onChange(of: controller.phase) { _, phase in connected = phase == .done }
    .onDisappear { controller.close() }
  }
}

/// Antigravity on Google Cloud's Agent Platform: an API key, or a project and
/// a location with that computer's own Google Cloud login.
private struct AntigravityAgentPlatformSheet: View {
  let host: ProviderAccountsHost
  let machineName: String
  @State var project: String
  @State var location: String
  @Environment(\.dismiss) private var dismiss
  @State private var key = ""
  @State private var busy = false
  @State private var saved = false
  @State private var connected = false
  @State private var problem: String?

  private var trimmedProject: String { project.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var trimmedLocation: String { location.trimmingCharacters(in: .whitespacesAndNewlines) }

  var body: some View {
    NavigationStack {
      Form {
        if saved {
          AntigravityConnectProgress(
            method: .agentPlatform(project: trimmedProject, location: trimmedLocation),
            host: host, connected: $connected
          ) { saved = false }
        } else {
          Section {
            TextField("Google Cloud project", text: $project)
            TextField("Location, such as us-central1", text: $location)
          } footer: {
            Text("Uses the Google Cloud login on \(machineName). An empty field clears the saved value.")
          }
          Section {
            SecureField("API key (optional)", text: $key)
          } footer: {
            Text("A key you enter replaces the one saved on \(machineName).")
          }
          if let problem { Text(problem).foregroundStyle(ADEColor.danger) }
        }
      }
      .textInputAutocapitalization(.never)
      .autocorrectionDisabled()
      .navigationTitle("Agent Platform")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        if saved {
          ToolbarItem(placement: .confirmationAction) { Button(connected ? "Done" : "Close") { dismiss() } }
        } else {
          ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(busy) }
          ToolbarItem(placement: .confirmationAction) {
            Button(busy ? "Saving…" : "Connect") { Task { await connect() } }.disabled(busy)
          }
        }
      }
    }
    .interactiveDismissDisabled(busy)
  }

  private func connect() async {
    guard !busy else { return }
    busy = true
    problem = nil
    defer { busy = false }
    if let value = nonEmptyTrimmed(key) {
      do {
        let replaced = try await host.replaceAntigravityKey([
          "provider": "antigravity-agent-platform", "label": "Antigravity Agent Platform", "key": value,
        ])
        key = ""
        guard replaced else {
          problem = antigravityKeyNotReplaced(on: machineName)
          return
        }
      } catch {
        problem = "Couldn’t save this key. Check the connection and try again."
        return
      }
    }
    saved = true
  }
}

/// One Antigravity sheet with the connection it started on. The provider's
/// page holds it, so a reconnect that redraws the computer's rows never closes
/// a sign-in that runs.
struct AntigravitySheetRoute: Identifiable {
  enum Step {
    case google
    case geminiKey
    case connectSavedGeminiKey
    case agentPlatform(project: String, location: String)
  }

  let id = UUID()
  let step: Step
  let host: ProviderAccountsHost
  let machineName: String
  var expectedEmail: String? = nil
  var hasSavedGeminiKey: Bool? = nil
}

struct AntigravitySheet: View {
  let route: AntigravitySheetRoute
  @Environment(\.dismiss) private var dismiss
  @State private var savedKeyConnected = false

  var body: some View {
    switch route.step {
    case .google:
      ProviderSignInSheet(
        provider: "antigravity", machineName: route.machineName, host: route.host, expected: route.expectedEmail,
        readAccount: { [host = route.host] in
          if let raw = try? await host.runProviderAccountsCommand("ai.antigravitySignInStatus", args: [:]),
             let parsed = AntigravityComputerState(raw),
             let email = parsed.accountEmail {
            return email
          }
          let status = try? await host.runProviderAccountsCommand("ai.getStatus", args: [:]) as? [String: Any]
          let connection = (status?["providerConnections"] as? [String: Any])?["antigravity"] as? [String: Any]
          return (connection?["accountEmail"] as? String).flatMap { nonEmptyTrimmed($0) }
        },
        onDone: {}
      )
      .presentationDetents([.large])
    case .geminiKey:
      ProviderSignInKeySheet(
        provider: "antigravity",
        host: route.host,
        hasSavedKey: route.hasSavedGeminiKey,
        onSaved: {}
      )
    case .connectSavedGeminiKey:
      NavigationStack {
        Form {
          AntigravityConnectProgress(method: .geminiKey, host: route.host, connected: $savedKeyConnected) {
            dismiss()
          }
        }
        .navigationTitle("Use Gemini API key")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
          ToolbarItem(placement: .confirmationAction) {
            Button(savedKeyConnected ? "Done" : "Close") { dismiss() }
          }
        }
      }
    case .agentPlatform(let project, let location):
      AntigravityAgentPlatformSheet(host: route.host, machineName: route.machineName, project: project, location: location)
    }
  }
}

/// What a computer says about its Antigravity sign-in (`ai.antigravitySignInStatus`).
struct AntigravityComputerState: Equatable {
  let signedIn: Bool
  /// The keychain there didn't answer: neither signed in nor signed out.
  let authUnknown: Bool
  /// The raw `recordedMethod` from `settings.json` (may be nil for Google OAuth).
  let recordedMethod: String?
  /// Effective active method (`oauth-personal`, `gemini-api-key`, `agent-platform`,
  /// `oauth-business`). Normalizes missing `recordedMethod` when `signedIn` is true.
  let effectiveMethod: String?
  let accountEmail: String?
  let accountEmailPending: Bool
  let project: String
  let location: String

  init?(_ raw: Any) {
    guard let dict = raw as? [String: Any], let signedIn = dict["signedIn"] as? Bool else { return nil }
    self.signedIn = signedIn
    authUnknown = dict["authUnknown"] as? Bool ?? false
    let recorded = (dict["recordedMethod"] as? String).flatMap { nonEmptyTrimmed($0) }
    recordedMethod = recorded
    let explicitEffective = (dict["effectiveMethod"] as? String).flatMap { nonEmptyTrimmed($0) }
    effectiveMethod = explicitEffective ?? recorded ?? (signedIn ? "oauth-personal" : nil)
    accountEmail = (dict["accountEmail"] as? String).flatMap { nonEmptyTrimmed($0) }
    accountEmailPending = dict["accountEmailPending"] as? Bool ?? false
    let platform = dict["agentPlatform"] as? [String: Any]
    project = platform?["project"] as? String ?? ""
    location = platform?["location"] as? String ?? ""
  }

  /// Effective method for UI display and action gating.
  var method: String? { effectiveMethod ?? recordedMethod }

  /// Whether new chats start on `key`. Antigravity reports the key as its
  /// method when nothing else is signed in, so a key kept for manual use counts
  /// only when a person picked it (it is recorded). `signedIn` is the last
  /// Re-check's answer when there is one.
  func startsNewChats(on key: AccountProviderKeySummary, signedIn: Bool, isCloudComputer: Bool) -> Bool {
    if isCloudComputer { return key.availableOnCloud && key.startsCloudChats }
    let keyPicked = recordedMethod == "gemini-api-key"
    return signedIn && method == "gemini-api-key" && !key.isRejected && (key.useWhenSignedOut || keyPicked)
  }
  var usesKey: Bool { method == "gemini-api-key" || method == "agent-platform" }
  var isLegacyEnterprise: Bool { method == "oauth-business" }
  var canSignOutGoogle: Bool { signedIn && !usesKey }

  var methodLabel: String {
    switch method {
    case "gemini-api-key": return "Gemini API key"
    case "agent-platform": return "Agent Platform"
    case "oauth-business": return "Gemini Enterprise (legacy)"
    case "oauth-personal": return "Google account"
    case nil: return signedIn ? "Google account" : "Not signed in"
    default: return "Google account"
    }
  }
}

/// Cached Antigravity quota windows from a machine's usage snapshot (no live `/usage` spawn).
func antigravityQuotaWindows(from snapshot: MobileUsageQuotaSnapshot?) -> [MobileUsageQuotaWindow] {
  guard let snapshot else { return [] }
  let windows = snapshot.windows.filter { $0.provider == "antigravity" }
  var seen = Set<String>()
  return windows
    .sorted { adeUsageWindowRank(adeUsageWindowLabel($0)) < adeUsageWindowRank(adeUsageWindowLabel($1)) }
    .filter { seen.insert(adeUsageWindowLabel($0)).inserted }
}

/// Antigravity on the selected computer: signed-in account card (with email,
/// effective method, cached quota meters, and collapsed method switcher),
/// unified Add account / Add API key header, top-level Gemini API key card,
/// and Sign out for Google methods. Reads only over a live connection, so it
/// never wakes a DAEX Cloud computer.
struct AntigravityComputerSection: View {
  let machineName: String
  /// Account machine key (or `IntegrationWhereScope.cloudKey` on Cloud) for 1-click "Use here".
  var machineKey: String? = nil
  var isCloudComputer = false
  /// The computer's live connection; nil while it is away.
  let host: ProviderAccountsHost?
  /// Options for the computer scope picker in the unified API key sheet.
  var machineOptions: [IntegrationMachineOption] = []
  /// The computer menu's line for this computer; nil while it isn't known.
  var onSummaryChange: ((String?) -> Void)? = nil
  @Binding var route: AntigravitySheetRoute?
  /// Something changed on the computer.
  let onChanged: () -> Void

  private enum Question: Equatable { case signOut, inUse(String) }
  private enum Answer { case signedIn, signedOut, unknown }

  @SavedSetting(StreamerMode.key) private var streamerMode = false
  @StateObject private var apiKeys = AccountProviderKeysStore()
  @State private var state: AntigravityComputerState?
  /// The last Re-check's definite answer, until the sign-in changes or the
  /// computer reconnects.
  @State private var checked: Answer?
  /// Goes up when `checked` stops counting, so a Re-check still on its way
  /// from before then can't bring an old answer back.
  @State private var checkEpoch = 0
  @State private var verifiedAccount: String?
  @State private var quota: MobileUsageQuotaSnapshot?
  /// Why the last read of the sign-in failed. The state before it stays.
  @State private var readProblem: String?
  @State private var checking = false
  @State private var signingOut = false
  @State private var question: Question?
  @State private var note: (text: String, tone: ADEKitTone)?
  @State private var refresh = 0
  @State private var changeMethodExpanded = false
  @State private var keySheetMode: KeySheetMode?
  @ObservedObject private var savedKeys = ApiConnectionsStore.shared
  @StateObject private var writer = SettingsConnectionWriter()
  /// The sign-in the person picked as the default. The account hears of it
  /// only after the computer says that it changed.
  @State private var pickedDefault: String?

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

  private var targetScopeKey: String? {
    isCloudComputer ? IntegrationWhereScope.cloudKey : machineKey
  }

  private var dismissTargetId: String {
    targetScopeKey ?? machineName
  }

  private var geminiKeySummary: AccountProviderKeySummary? {
    apiKeys.summary(for: .antigravityGemini)?.keyInUse(isCloud: isCloudComputer)
  }

  private var keyPlace: AccountProviderApiKeySheet.Place {
    .init(name: machineName, scopeKey: targetScopeKey, isCloud: isCloudComputer)
  }

  /// New chats start on the saved key.
  private var geminiKeyActive: Bool {
    guard let state, let geminiKeySummary, geminiKeyAvailableHere else { return false }
    return state.startsNewChats(on: geminiKeySummary, signedIn: answer == .signedIn, isCloudComputer: isCloudComputer)
  }

  /// The computer names the key only because nothing else is signed in, and the
  /// key waits for a person to choose it: new chats have nowhere to start.
  private var geminiKeyNeedsChoice: Bool {
    guard answer != .unknown, let geminiKeySummary, geminiKeyAvailableHere else { return false }
    return state?.method == "gemini-api-key" && !geminiKeyActive && !geminiKeySummary.isRejected
  }

  private var geminiKeyAvailableHere: Bool {
    guard let summary = geminiKeySummary else { return false }
    return isCloudComputer ? summary.availableOnCloud : summary.availableHere
  }

  // MARK: - The default and the switches

  private var connections: SettingsAgentConnections {
    SettingsAgentConnections(agent: .antigravity, machineKey: targetScopeKey, placeName: machineName, machines: machineOptions)
  }

  private static let googleSelection = ConnectionSelection.account(.antigravity, instanceId: "google")

  /// A key from the computer's environment has no version, so it can be off
  /// but it can't be saved as the default.
  private var keySelection: ConnectionSelection {
    .key(.antigravityGemini, keyVersion: geminiKeyAvailableHere ? geminiKeySummary?.keyVersion : nil)
  }

  /// What this computer starts new chats on. Nil for Agent Platform, which has
  /// no switch, and while nothing is signed in.
  private var currentDefault: ConnectionSelection? {
    if geminiKeyActive { return keySelection }
    guard let state, answer == .signedIn else { return nil }
    if state.method == "gemini-api-key" { return geminiKeyAvailableHere || isCloudComputer ? nil : keySelection }
    return state.usesKey ? nil : Self.googleSelection
  }

  private func choiceName(_ id: String?) -> String? {
    switch id {
    case Self.googleSelection.id: return "the Google account"
    case keySelection.id: return "the Gemini API key"
    default: return nil
    }
  }

  private func role(_ selection: ConnectionSelection, _ connections: SettingsAgentConnections) -> SettingsConnectionStrip.Role {
    guard currentDefault?.id == selection.id else { return .none }
    if let saved = connections.savedDefault, saved.id == selection.id, selection.keyVersion != nil, !saved.matches(selection) {
      return .confirm
    }
    return .isDefault
  }

  /// The computer changes first. `load()` then tells the account.
  private func makeDefault(_ selection: ConnectionSelection) {
    if role(selection, connections) == .confirm {
      share(selection)
      return
    }
    pickedDefault = selection.id
    if selection.id == Self.googleSelection.id {
      open(.google, expectedEmail: resolvedEmail)
    } else {
      open(.connectSavedGeminiKey)
    }
  }

  private func share(_ selection: ConnectionSelection) {
    let connections = self.connections
    Task { await writer.shareDefault(selection, connections, using: SyncService.shared) }
  }

  @ViewBuilder
  private func defaultNotices(_ connections: SettingsAgentConnections) -> some View {
    if let error = writer.error {
      ADESettingsNotice(message: error, tone: .crit, dismiss: { writer.error = nil })
    }
    if connections.offered, host != nil, let state, answer != .unknown {
      if isCloudComputer {
        ADESettingsNotice(message: "A switch here applies to every cloud computer.", tone: .neutral)
      }
      let current = currentDefault
      if let current, !connections.isOn(current.id), !(isCloudComputer && current.id == keySelection.id) {
        ADESettingsNotice(
          message: "\(current.id == keySelection.id ? "The Gemini API key" : "The Google account") is the default, and it is off for new chats. New chats wait until you turn it on or choose another sign-in method.",
          tone: .warn,
          actionTitle: connections.lockedReason == nil ? "Turn it on" : nil,
          action: connections.lockedReason == nil ? { turnOn(current.id, connections) } : nil
        )
      }
      if !isCloudComputer, connections.lockedReason == nil, !writer.saving, pickedDefault == nil, apiKeys.loaded,
         let saved = connections.savedDefault, saved.id != current?.id,
         current != nil || (answer == .signedIn && state.method == "agent-platform") {
        mismatchNotice(saved: saved, current: current, connections)
      }
    }
  }

  private func mismatchNotice(
    saved: ConnectionSelection, current: ConnectionSelection?, _ connections: SettingsAgentConnections
  ) -> some View {
    let used = current == nil ? "Agent Platform" : choiceName(current?.id) ?? "another sign-in"
    let shareable = current.flatMap { $0.id == Self.googleSelection.id || $0.keyVersion != nil ? $0 : nil }
    return ADESettingsNotice(
      message: "The default on \(machineName) doesn't match the one saved in your account. It uses \(used). Your account has \(choiceName(saved.id) ?? "another connection"). New chats wait until you confirm one.",
      tone: .warn,
      actionTitle: shareable == nil ? "Clear saved default" : "Use \(used)",
      action: {
        if let shareable {
          share(shareable)
        } else {
          Task { await writer.clearSharedDefault(connections, using: SyncService.shared) }
        }
      }
    )
  }

  private func turnOn(_ id: String, _ connections: SettingsAgentConnections) {
    guard let target = connections.target, let syncService = SyncService.shared else { return }
    Task { await writer.save(.enabled(target: target, id: id, enabled: true), using: syncService) }
  }

  @ViewBuilder
  private func strip(
    _ selection: ConnectionSelection, name: String, defaultBlocked: String? = nil, onMakeDefault: (() -> Void)? = nil
  ) -> some View {
    let connections = self.connections
    if connections.offered, let syncService = SyncService.shared {
      SettingsConnectionStrip(
        connections: connections,
        writer: writer,
        syncService: syncService,
        id: selection.id,
        name: name,
        role: role(selection, connections),
        taggedAbove: true,
        defaultBlocked: defaultBlocked,
        busy: apiKeys.busy || !canChange,
        onMakeDefault: onMakeDefault
      )
    }
  }

  /// "Default" once the account keeps the choice; no tag while it is off.
  private func newChatsTag(_ id: String?) -> String? {
    let connections = self.connections
    guard connections.offered else { return "New chats" }
    if let id, !connections.isOn(id) { return nil }
    return "Default"
  }

  /// The key has its own row here, with Manage or Use here on it, so the bar
  /// above doesn't offer the same key a second time.
  private var keyRowShown: Bool {
    geminiKeySummary != nil && (geminiKeyAvailableHere || mutedKeyShown)
  }

  private var canOpenKeySheet: Bool {
    geminiKeySummary != nil || apiKeys.canAddKey(.antigravityGemini, using: host)
  }

  /// The cloud's key is managed at the top of its tab, for every cloud
  /// computer at once, so one cloud computer never offers it.
  private var mutedKeyShown: Bool {
    !isCloudComputer && !apiKeys.isMutedDismissed(provider: .antigravityGemini, targetId: dismissTargetId)
  }

  private var resolvedEmail: String? {
    verifiedAccount ?? state?.accountEmail
  }

  private var answer: Answer {
    if let checked { return checked }
    guard let state, !state.authUnknown else { return .unknown }
    return state.signedIn ? .signedIn : .signedOut
  }

  private var canChange: Bool {
    host != nil && !signingOut
  }

  /// This computer in one line (desktop `antigravityKeySummary`, then
  /// `antigravityLoginSummary`).
  private var summaryLine: String? {
    guard let state else { return nil }
    switch answer {
    case .unknown: return "\(Brand.name) can't tell"
    case .signedOut: return geminiKeyAvailableHere && geminiKeySummary?.isRejected == true && state.method == "gemini-api-key"
      ? "Key rejected" : "Not signed in"
    case .signedIn: break
    }
    switch state.method {
    case "agent-platform": return "Agent Platform"
    case "gemini-api-key":
      // A key with no row here comes from the computer's environment.
      guard geminiKeyAvailableHere, let geminiKeySummary else { return isCloudComputer ? "API key detected" : "API key" }
      if geminiKeySummary.isRejected { return "Key rejected" }
      return geminiKeyActive ? "API key" : "Not signed in"
    default:
      return streamerMode ? "Signed in" : resolvedEmail ?? "Signed in"
    }
  }

  /// Host identity + connectivity token so reconnects or swapped hosts re-load status and API keys.
  private var hostTaskToken: String {
    guard let host else { return "nil" }
    return "\(AccountService.shared.identity?.userId ?? "-")|\(ObjectIdentifier(host))|\(host.providerAccountsConnected)"
  }

  var body: some View {
    ADESettingsSection(
      "Accounts",
      hint: "Sign-in on \(machineName).",
      symbol: "person.2",
      tint: .violet,
      trailing: {
        Button(checking ? "Checking…" : "Re-check") { recheck() }
          .buttonStyle(ADEKitButtonStyle())
          .disabled(checking || signingOut || host == nil)
          .accessibilityLabel("Re-check Antigravity on \(machineName)")
      }
    ) {
      if canChange, state != nil {
        ProviderAccountsActionBar(
          addAccountTitle: "Add account",
          addAccountDisabled: signingOut,
          addApiKeyTitle: geminiKeySummary == nil ? "Add API key" : "Manage API key",
          addApiKeyDisabled: apiKeys.busy,
          headerPlacement: true,
          onAddAccount: { open(.google, expectedEmail: nil) },
          onAddApiKey: isCloudComputer || keyRowShown || !canOpenKeySheet ? nil : { openKeySheet() }
        )
      }
      if let note {
        ADESettingsNotice(message: note.text, tone: note.tone, dismiss: { self.note = nil })
      }
      if let error = apiKeys.keyReadError(for: .antigravityGemini), host != nil {
        ProviderKeyReadNotice(store: apiKeys, provider: .antigravityGemini, host: host, message: error)
      }
      defaultNotices(connections)
      if host == nil {
        ADESettingsNotice(
          message: "\(machineName) is offline. Sign-in status will refresh when it reconnects.",
          tone: .neutral
        )
      } else if let state {
        if let readProblem { readProblemNotice(readProblem) }
        ADESettingsRows {
          if geminiKeyNeedsChoice {
            keyNeedsChoiceCard
          } else if answer == .signedIn {
            signedInAccountCard(state)
          } else {
            unsignedOrUnknownCard(state)
          }

          geminiApiKeySectionRows

          if answer == .signedIn {
            changeMethodDisclosure(state)
          } else {
            methodPickerRows(state)
          }
        }
        .disabled(host == nil || signingOut)
      } else if let readProblem {
        readProblemNotice(readProblem)
      } else {
        ADESettingsRows { ADESettingsLoadingRow(title: "Checking Antigravity on \(machineName)…") }
      }
    }
    .task(id: "\(hostTaskToken)|\(refresh)") { await load() }
    .task(id: AccountService.shared.identity?.userId) {
      if let syncService = SyncService.shared { await ApiConnectionsStore.shared.load(using: syncService) }
    }
    .onAppear { onSummaryChange?(summaryLine) }
    .onChange(of: summaryLine) { _, line in onSummaryChange?(line) }
    .onDisappear { onSummaryChange?(nil) }
    .onChange(of: host != nil) { _, connected in
      checkEpoch += 1
      checked = nil
      verifiedAccount = nil
      if !connected {
        // Clear stale state while offline so disconnected machines never look live.
        state = nil
        quota = nil
        readProblem = nil
      }
    }
    .onChange(of: route?.id) { _, id in
      // A sheet closed: it may have changed the sign-in here.
      guard id == nil else { return }
      changed()
    }
    .sheet(item: $keySheetMode) { mode in
      if let host {
        AccountProviderApiKeySheet(
          provider: .antigravityGemini,
          host: host,
          place: keyPlace,
          machineOptions: machineOptions,
          store: apiKeys,
          existing: {
            if case .manage(let summary) = mode { return summary }
            return nil
          }(),
          onSaved: { _ in changed() },
          onRemoved: { changed() }
        )
      }
    }
    .alert(
      question == .signOut ? "Sign out of Antigravity on \(machineName)?" : "Antigravity is in use",
      isPresented: Binding(get: { question != nil }, set: { if !$0 { question = nil } }),
      presenting: question
    ) { asked in
      Button(asked == .signOut ? "Sign out" : "Sign out anyway", role: .destructive) { signOut(evenIfInUse: asked != .signOut) }
      Button("Cancel", role: .cancel) {}
    } message: { asked in
      switch asked {
      case .signOut: Text("Antigravity chats there need a new sign-in. Your other computers don't change.")
      case .inUse(let message): Text(message)
      }
    }
  }

  private func readProblemNotice(_ message: String) -> some View {
    ADESettingsNotice(
      message: "Couldn't read Antigravity on \(machineName). \(message)",
      tone: .warn,
      actionTitle: "Retry",
      action: { refresh += 1 }
    )
  }

  /// Opens on the account's key when there is one, so a new key never replaces
  /// it without a word.
  private func openKeySheet() {
    if let existing = apiKeys.summary(for: .antigravityGemini) {
      keySheetMode = .manage(existing)
    } else if canOpenKeySheet {
      keySheetMode = .add
    }
  }

  // MARK: - Signed-in account card

  @ViewBuilder
  private func signedInAccountCard(_ state: AntigravityComputerState) -> some View {
    if state.method == "gemini-api-key", geminiKeySummary != nil, geminiKeyAvailableHere {
      // Rendered as the top-level Gemini API key card directly below with the "In use" badge.
      EmptyView()
    } else {
      let windows = state.usesKey ? [] : antigravityQuotaWindows(from: quota)
      VStack(alignment: .leading, spacing: 0) {
        HStack(alignment: .top, spacing: 12) {
          ADEBrandTile(brand: .provider("antigravity"), size: 32)
          VStack(alignment: .leading, spacing: 4) {
            Text(accountCardTitle(state))
              .font(.system(size: 15, weight: .semibold))
              .foregroundStyle(ADEColor.textPrimary)
              .lineLimit(1)
              .truncationMode(.middle)
            ProviderAccountDetailLine(text: accountCardSubtitle(state)) {
              if isCloudComputer && state.method == "gemini-api-key" {
                ADEKitTag(text: "Detected", tone: .neutral, keepsCase: true)
              } else if !isCloudComputer || !geminiKeyActive, let tag = newChatsTag(currentDefault?.id) {
                ADEKitTag(text: tag, tone: .accent, keepsCase: true)
              }
            }

            if state.usesKey {
              Text(state.method == "agent-platform" ? "No quota for Agent Platform" : "No quota for API key")
                .font(.system(size: 12))
                .foregroundStyle(ADEColor.textMuted)
            } else if !windows.isEmpty {
              // Every window: this account has no page of its own to hold the rest.
              ProviderAccountQuotaMeters(windows: windows, tint: ADEColor.providerBrand(for: "antigravity"))
                .padding(.top, 6)
            }

            // In the text column, under what they act on.
            accountCardActions(state)
              .padding(.top, 8)
          }
          .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, ADEKit.inset)
        .padding(.vertical, 12)
        if !state.usesKey {
          strip(Self.googleSelection, name: accountCardTitle(state))
        } else if state.method == "gemini-api-key", !isCloudComputer {
          // The key comes from the computer's environment, so it has no row of its own.
          strip(keySelection, name: "Gemini API key")
        }
      }
      .providerRowHighlight(ADEColor.accent.opacity(0.06))
    }
  }

  private func accountCardActions(_ state: AntigravityComputerState) -> some View {
    HStack(spacing: 8) {
      if !state.usesKey {
        Button("Sign in again") {
          open(.google, expectedEmail: resolvedEmail)
        }
        .buttonStyle(ADEKitButtonStyle())
        .accessibilityLabel("Sign in to Antigravity with Google on \(machineName)")

        if state.canSignOutGoogle, host?.supportsProviderAccountsAction("providerLogins.setOnComputer") != false {
          Button(signingOut ? "Signing out…" : "Sign out") { question = .signOut }
            .buttonStyle(ADEKitButtonStyle(tone: .crit))
        }
      } else if state.method == "agent-platform" {
        Button("Configure") {
          open(.agentPlatform(project: state.project, location: state.location))
        }
        .buttonStyle(ADEKitButtonStyle())
      } else if !isCloudComputer && canOpenKeySheet {
        Button("Replace key") {
          if host?.supportsProviderAccountsAction("ai.saveAccountProviderApiKey") == true {
            openKeySheet()
          } else {
            open(.geminiKey)
          }
        }
        .buttonStyle(ADEKitButtonStyle())
      }
    }
  }

  private func accountCardTitle(_ state: AntigravityComputerState) -> String {
    if state.method == "agent-platform" { return "Agent Platform" }
    if state.method == "gemini-api-key" { return "Gemini API key" }
    if let email = resolvedEmail {
      return streamerMode ? "Google account" : email
    }
    return state.methodLabel
  }

  private func accountCardSubtitle(_ state: AntigravityComputerState) -> String {
    if state.method == "agent-platform" {
      return platformHint(state)
    }
    if state.method == "gemini-api-key" {
      if isCloudComputer { return "To start new chats on a key, enable it under Cloud API key." }
      return "Billed to your Gemini API account."
    }
    if state.isLegacyEnterprise {
      return "Gemini Enterprise (legacy) · No longer offered as a separate sign-in."
    }
    if state.accountEmailPending && resolvedEmail == nil {
      return "\(state.methodLabel) · Checking email…"
    }
    // Without an email the title already says "Google account".
    return accountCardTitle(state) == state.methodLabel ? "Stays on \(machineName)" : state.methodLabel
  }

  private var keyNeedsChoiceCard: some View {
    let keyOff = !isCloudComputer && !connections.isOn(keySelection.id)
    return ADESettingsRow(
      title: "Not signed in",
      hint: isCloudComputer ? "Add a Google account or enable the key for new Cloud chats."
        : keyOff ? "The key is off for new chats. Turn it on below, or add a Google account."
        : "Nothing is signed in for new chats. Choose the key, or add a Google account.",
      symbol: "person.crop.circle",
      tint: .slate,
      symbolSize: 32
    ) {
      Button(isCloudComputer ? "Manage" : "Use key") {
        if isCloudComputer { openKeySheet() } else { makeDefault(keySelection) }
      }
        .buttonStyle(ADEKitButtonStyle())
        .disabled(!canChange || apiKeys.busy || keyOff)
    }
  }

  @ViewBuilder
  private func unsignedOrUnknownCard(_ state: AntigravityComputerState) -> some View {
    let isUnknown = answer == .unknown
    ADESettingsRow(
      title: isUnknown ? "\(Brand.name) can't tell from here" : "Not signed in",
      hint: isUnknown
        ? "\(machineName) couldn't read its saved sign-ins. Unlock it, then re-check."
        : "Sign in with Google, or use a Gemini API key below.",
      symbol: isUnknown ? "questionmark.circle" : "person.crop.circle",
      tint: .slate,
      symbolSize: 32
    ) {
      Button(isUnknown ? "Sign in again" : "Sign in") {
        open(.google, expectedEmail: resolvedEmail)
      }
      .buttonStyle(ADEKitButtonStyle())
      .accessibilityLabel("Sign in to Antigravity with Google on \(machineName)")
    }
  }

  // MARK: - Top-level Gemini API key card & muted card

  @ViewBuilder
  private var geminiApiKeySectionRows: some View {
    if let summary = geminiKeySummary {
      let whereLabel = summary.whereScope.providerKeyWhereSummary(machines: machineOptions)
      if geminiKeyAvailableHere {
        VStack(alignment: .leading, spacing: 0) {
          AccountProviderApiKeyCard(
            summary: summary,
            whereLabel: whereLabel,
            activeBadge: !geminiKeyActive ? nil : isCloudComputer ? "New Cloud chats" : newChatsTag(keySelection.id),
            // With the account's choices, "Make default" is on the line below.
            canSelect: !isCloudComputer && canChange && !connections.offered && !geminiKeyActive && !summary.isRejected,
            busy: apiKeys.busy,
            canManage: canChange,
            showsManualOnly: !isCloudComputer,
            onSelect: { open(.connectSavedGeminiKey) },
            onTestConnection: host?.supportsProviderAccountsAction("ai.testProviderApiKey") == true ? {
              testGeminiKey()
            } : nil,
            onManage: { openKeySheet() }
          )
          // The cloud's key has its switch at the top of its tab.
          if !isCloudComputer {
            strip(
              keySelection, name: summary.label, defaultBlocked: summary.isRejected ? summary.rejectionText : nil,
              onMakeDefault: { makeDefault(keySelection) }
            )
          }
        }
      } else if mutedKeyShown {
        AccountProviderApiKeyMutedCard(
          summary: summary,
          whereLabel: whereLabel,
          placeName: machineName,
          needsExplicitName: summary.whereScope.needsExplicitName(for: targetScopeKey, in: machineOptions),
          busy: apiKeys.busy,
          canUseHere: canChange && targetScopeKey != nil,
          canManage: canChange,
          onUseHere: { useGeminiKeyHere(summary) },
          onManage: { openKeySheet() },
          onDismiss: { apiKeys.dismissMuted(provider: .antigravityGemini, targetId: dismissTargetId) }
        )
      }
    }
  }

  // MARK: - Collapsed method switcher & direct picker

  private func changeMethodDisclosure(_ state: AntigravityComputerState) -> some View {
    DisclosureGroup(isExpanded: $changeMethodExpanded) {
      ADESettingsDividedRows { methodPickerRows(state) }
    } label: {
      HStack(spacing: 12) {
        ADESettingsIconTile(symbol: "arrow.left.arrow.right", tint: .slate, size: 32)
        Text("Change sign-in method")
          .font(.system(size: 15))
          .foregroundStyle(ADEColor.textPrimary)
      }
    }
    .disclosureGroupStyle(ADESettingsDisclosureStyle())
  }

  @ViewBuilder
  private func methodPickerRows(_ state: AntigravityComputerState) -> some View {
    // Google is a choice only while a key is in use. Otherwise the card above
    // already offers its Sign in, and this row said it a second time.
    if answer == .signedIn && state.usesKey {
      let onLine = connections.offered && !isCloudComputer
      VStack(alignment: .leading, spacing: 0) {
        ADESettingsRow(
          title: "Google account",
          hint: "Uses the account saved on \(machineName), or opens Google's page.",
          symbol: "person.crop.circle",
          tint: .slate,
          symbolSize: 32
        ) {
          if !onLine {
            Button("Use Google") {
              open(.google, expectedEmail: resolvedEmail)
            }
            .buttonStyle(ADEKitButtonStyle())
          }
        }
        strip(Self.googleSelection, name: "Google account", onMakeDefault: onLine ? { makeDefault(Self.googleSelection) } : nil)
      }
    }
    // A key that is here has its own row above, with its switch.
    if !isCloudComputer && canOpenKeySheet && !(connections.offered && geminiKeyAvailableHere) {
      geminiKeyMethodRow(state)
    }
    ADESettingsRow(
      title: "Agent Platform",
      hint: platformHint(state),
      symbol: "building.2.fill",
      tint: state.method == "agent-platform" && answer == .signedIn ? .blue : .slate,
      symbolSize: 32
    ) {
      Button(state.method == "agent-platform" ? "Change" : "Set up") {
        open(.agentPlatform(project: state.project, location: state.location))
      }
      .buttonStyle(ADEKitButtonStyle())
    }
  }

  private func geminiKeyMethodRow(_ state: AntigravityComputerState) -> some View {
    // A key this section has no row for can still be the one in use: one from the computer's environment.
    let inUse = geminiKeyAvailableHere ? geminiKeyActive : state.method == "gemini-api-key" && answer == .signedIn
    let rejected = geminiKeyAvailableHere && geminiKeySummary?.isRejected == true
    return ADESettingsRow(
      title: "Gemini API key",
      hint: "Billed to your Gemini API.",
      symbol: "key.fill",
      tint: inUse ? .amber : .slate,
      symbolSize: 32
    ) {
      if geminiKeyAvailableHere {
        Button(inUse || rejected ? "Manage" : "Use key") {
          if inUse || rejected {
            openKeySheet()
          } else {
            open(.connectSavedGeminiKey)
          }
        }
        .buttonStyle(ADEKitButtonStyle())
      } else {
        Button(state.method == "gemini-api-key" ? "Change" : "Use a key") {
          if host?.supportsProviderAccountsAction("ai.saveAccountProviderApiKey") == true {
            openKeySheet()
          } else {
            open(.geminiKey)
          }
        }
        .buttonStyle(ADEKitButtonStyle())
      }
    }
  }

  private func platformHint(_ state: AntigravityComputerState) -> String {
    let saved = [state.project, state.location].filter { !$0.isEmpty }.joined(separator: " · ")
    return saved.isEmpty || streamerMode ? "Billed to a Google Cloud project." : saved
  }

  private func open(_ step: AntigravitySheetRoute.Step, expectedEmail: String? = nil) {
    guard let host else { return }
    note = nil
    route = AntigravitySheetRoute(
      step: step,
      host: host,
      machineName: machineName,
      expectedEmail: expectedEmail,
      hasSavedGeminiKey: geminiKeySummary != nil ? geminiKeyAvailableHere : nil
    )
  }

  private func useGeminiKeyHere(_ summary: AccountProviderKeySummary) {
    guard let host, let key = targetScopeKey else { return }
    note = nil
    Task {
      let nextWhere = summary.whereScope.addingMachine(key)
      if await apiKeys.setWhere(provider: .antigravityGemini, whereScope: nextWhere, using: host) != nil {
        ADEHaptics.success()
        changed()
      } else if let error = apiKeys.errorMessage {
        note = (error, .crit)
      }
    }
  }

  private func testGeminiKey() {
    guard let host else { return }
    note = nil
    Task {
      if let result = await apiKeys.testProviderApiKey(provider: .antigravityGemini, using: host) {
        note = (result.displayMessage, result.displayTone)
        if result.kind == .ok {
          ADEHaptics.success()
          onChanged()
        }
      } else if let error = apiKeys.errorMessage {
        note = (error, .crit)
      }
    }
  }

  private func changed() {
    checkEpoch += 1
    checked = nil
    verifiedAccount = nil
    refresh += 1
    onChanged()
  }

  private func load() async {
    guard let host else { return }
    if state == nil { readProblem = nil }
    async let status = readStatus(host)
    async let loadKeys: Void = apiKeys.load(using: host)
    async let cachedQuota = readQuota(host)
    let (answered, _, snapshot) = await (status, loadKeys, cachedQuota)
    guard !Task.isCancelled else { return }
    if let snapshot { quota = snapshot }
    switch answered {
    case .success(let read):
      readProblem = nil
      state = read
      // The sheet is closed: either the computer uses the pick now, or the
      // person left it.
      if route == nil, let picked = pickedDefault {
        pickedDefault = nil
        if let current = currentDefault, current.id == picked { share(current) }
      }
    case .failure(let error):
      readProblem = isUnsupportedProviderActionError(error)
        ? SettingsPageCopy.updateADE(on: machineName)
        : error is DecodingError ? "Its answer couldn't be read." : signInFailureMessage(error, machineName: machineName)
    }
  }

  private func readStatus(_ host: ProviderAccountsHost) async -> Result<AntigravityComputerState, Error> {
    do {
      let raw = try await host.runProviderAccountsCommand("ai.antigravitySignInStatus", args: [:])
      guard let read = AntigravityComputerState(raw) else {
        throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "No signedIn in the Antigravity sign-in status."))
      }
      return .success(read)
    } catch {
      reportProviderReadFailure(error, op: "antigravity_status")
      return .failure(error)
    }
  }

  /// Quota is best-effort: without an answer the card shows no meters.
  private func readQuota(_ host: ProviderAccountsHost) async -> MobileUsageQuotaSnapshot? {
    do {
      return try await ProviderAccountsClient(host: host).quotaSnapshot(refresh: false)
    } catch {
      reportProviderReadFailure(error, op: "quota")
      return nil
    }
  }

  private func recheck() {
    guard let host, !checking else { return }
    checking = true
    note = nil
    let epoch = checkEpoch
    Task {
      defer { checking = false }
      do {
        let result = try await host.runProviderAccountsCommand("ai.verifyProviderSignIn", args: ["provider": "antigravity"]) as? [String: Any]
        guard epoch == checkEpoch else { return }
        let rawReason = (result?["reason"] as? String).flatMap { nonEmptyTrimmed($0) }
        let reason = rawReason.map { isLegacyProviderRefusalMessage($0) ? SettingsPageCopy.updateADE(on: machineName) : $0 }
        switch result?["state"] as? String {
        case "signed-in":
          checked = .signedIn
          verifiedAccount = (result?["account"] as? String).flatMap { nonEmptyTrimmed($0) }
        case "signed-out":
          checked = .signedOut
          if let reason { note = (reason, .warn) }
        default:
          // No verdict: what the computer has saved still stands.
          checked = nil
          note = (reason ?? "\(machineName) couldn't check Antigravity now.", .neutral)
        }
        refresh += 1
        onChanged()
      } catch {
        guard epoch == checkEpoch else { return }
        note = (signInFailureMessage(error, machineName: machineName), .crit)
      }
    }
  }

  private func signOut(evenIfInUse: Bool) {
    guard let host, !signingOut else { return }
    signingOut = true
    note = nil
    Task {
      defer { signingOut = false }
      do {
        var args: [String: Any] = ["provider": "antigravity", "on": false]
        if evenIfInUse { args["evenIfInUse"] = true }
        let reply = try await host.runProviderAccountsCommand("providerLogins.setOnComputer", args: args) as? [String: Any]
        let change = reply?["change"] as? [String: Any]
        // The computer writes about itself.
        let message = (change?["message"] as? String).flatMap { nonEmptyTrimmed($0) }?
          .replacingOccurrences(of: "this computer", with: machineName)
        switch change?["result"] as? String {
        case "done", "finishing":
          note = message.map { (text: $0, tone: .ok) }
          changed()
        case "in_use":
          question = .inUse(message ?? "A chat on \(machineName) uses this sign-in.")
        default:
          note = (message ?? "Antigravity couldn't sign out on \(machineName). Try again.", .crit)
        }
      } catch {
        note = (signInFailureMessage(error, machineName: machineName), .crit)
      }
    }
  }
}

// MARK: - GitHub Copilot multi-account OAuth + Copilot token section

/// Unified GitHub Copilot Accounts section for own computers, awake Cloud
/// computers, and the top of the `DAEX Cloud` tab (zero-wake).
struct CopilotAccountsSection: View {
  let syncService: SyncService?
  let machineName: String
  let machineKey: String?
  let isCloudOverview: Bool
  let isCloudComputer: Bool
  let host: ProviderAccountsHost?
  let machineOptions: [IntegrationMachineOption]
  /// The saved token's section on the `DAEX Cloud` tab. It shares this section's
  /// keys, so "Add account" and the saved token never disagree.
  var cloudTokenSection: ((AccountProviderKeysStore) -> SettingsCloudNativeApiKeySection)? = nil
  /// Fallback Cloud token flow when no computer is online or the connected host is older,
  /// so "Add account" and the page's "Add token" button open the same flow.
  var cloudTokenFallback: (() -> SettingsCloudProviderAccess)? = nil
  var onSummaryChange: ((String) -> Void)? = nil
  var onChanged: () -> Void = {}

  @SavedSetting(StreamerMode.key) private var streamerMode = false
  @StateObject private var copilotStore: CopilotAccountsStore
  @ObservedObject private var savedKeys = ApiConnectionsStore.shared
  @StateObject private var writer = SettingsConnectionWriter()
  @StateObject private var apiKeys = AccountProviderKeysStore()
  @State private var addOpen = false
  /// What was picked in the "Add account" sheet. It starts when that sheet is gone.
  @State private var pickedWay: CopilotAddWay?
  @State private var disconnectCandidate: CopilotGithubAccountSummary?
  @State private var keySheetMode: KeySheetMode?
  @State private var cloudFallbackTokenOpen = false
  @State private var toast: ADEToastMessage?

  init(
    syncService: SyncService? = nil,
    machineName: String,
    machineKey: String?,
    isCloudOverview: Bool,
    isCloudComputer: Bool,
    host: ProviderAccountsHost?,
    machineOptions: [IntegrationMachineOption],
    cloudTokenSection: ((AccountProviderKeysStore) -> SettingsCloudNativeApiKeySection)? = nil,
    cloudTokenFallback: (() -> SettingsCloudProviderAccess)? = nil,
    previewStore: CopilotAccountsStore? = nil,
    onSummaryChange: ((String) -> Void)? = nil,
    onChanged: @escaping () -> Void = {}
  ) {
    self.syncService = syncService
    self.machineName = machineName
    self.machineKey = machineKey
    self.isCloudOverview = isCloudOverview
    self.isCloudComputer = isCloudComputer
    self.host = host
    self.machineOptions = machineOptions
    self.cloudTokenSection = cloudTokenSection
    self.cloudTokenFallback = cloudTokenFallback
    self.onSummaryChange = onSummaryChange
    self.onChanged = onChanged
    _copilotStore = StateObject(wrappedValue: previewStore ?? CopilotAccountsStore())
  }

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

  private var loadToken: String {
    let userId = AccountService.shared.identity?.userId ?? "-"
    let hostId = host.map { String(ObjectIdentifier($0).hashValue) } ?? "none"
    return "\(userId):\(machineKey ?? "cloud"):\(isCloudOverview):\(isCloudComputer):\(hostId)"
  }

  /// Every cloud computer shares one switch and one default.
  private var onCloud: Bool { isCloudOverview || isCloudComputer }
  private var targetKey: String? { onCloud ? IntegrationWhereScope.cloudKey : machineKey }

  private var connections: SettingsAgentConnections {
    SettingsAgentConnections(agent: .copilot, machineKey: targetKey, placeName: machineName, machines: machineOptions)
  }

  private var defaultsReady: Bool {
    syncService == nil || AccountService.shared.identity == nil || savedKeys.unsupported || savedKeys.loaded
  }

  private func isOn(_ account: CopilotGithubAccountSummary) -> Bool {
    onCloud ? account.availableOnCloud : account.availableHere
  }

  private var usable: [CopilotGithubAccountSummary] {
    copilotStore.accounts.filter { !$0.needsReauth && isOn($0) }
  }

  /// The account new chats here start on: the chosen one, else the first that
  /// is on. Nil when several are on and their computer can't say which.
  private var defaultAccountId: Int? {
    if usable.count > 1, !onCloud, !copilotStore.machineDefaultKnown { return nil }
    let chosen = onCloud ? copilotStore.defaultCloudGithubUserId : copilotStore.machineDefaultGithubUserId
    return (usable.first { $0.githubUserId == chosen } ?? usable.first)?.githubUserId
  }

  private func canSetDefault(_ choices: SettingsAgentConnections) -> Bool {
    defaultsReady && !writer.saving && copilotStore.loaded && !copilotStore.loading
      && (usable.count > 1 || choices.apiDefault != nil)
      && (onCloud || (copilotStore.machineDefaultKnown && CopilotAccountsStore.supportsMachineDefault(host)))
  }

  private var tokenSummary: AccountProviderKeySummary? {
    apiKeys.summary(for: .copilot)?.keyInUse(isCloud: onCloud)
  }

  private var activeSummaryLine: String {
    if copilotStore.loading && !copilotStore.loaded { return "Checking…" }
    let choices = connections
    if choices.apiDefault != nil { return choices.apiDefaultReady ? "API key" : "Check default key" }
    if usable.count > 1 { return "\(usable.count) accounts" }
    if let first = usable.first { return "@\(first.login)" }
    if let key = tokenSummary, onCloud ? key.availableOnCloud : key.availableHere {
      let enabled = onCloud ? key.useForCloudChats == true : key.useWhenSignedOut
      return key.isRejected ? "Token rejected" : (enabled ? "Copilot token" : "Not signed in")
    }
    if copilotStore.accounts.contains(where: { $0.needsReauth }) { return "Sign-in expired" }
    return "Not signed in"
  }

  /// Why a token can't be added from here now. The row stays, with the reason.
  private var tokenBlocked: String? {
    if tokenSummary != nil { return nil }
    if isCloudComputer { return "Add a token on the \(Brand.cloudName) page. Every cloud computer shares it." }
    guard let host, !apiKeys.unsupported else {
      if isCloudOverview, cloudTokenFallback != nil { return nil }
      return isCloudOverview
        ? "Connect one of your computers to add a token here."
        : "\(machineName) has to be online to add a token."
    }
    if apiKeys.loading { return "Checking for a saved token…" }
    return apiKeys.canAddKey(.copilot, using: host) ? nil : "Couldn't check for a saved token. Close this and try again."
  }

  private func start(_ way: CopilotAddWay) {
    switch way {
    case .reuse:
      guard let reusable = copilotStore.reusableGithubApp else { return }
      reuse(reusable)
    case .github:
      // A second account needs a browser that isn't signed in to the first one.
      connect(ephemeral: !copilotStore.accounts.isEmpty)
    case .token:
      if host != nil, !apiKeys.unsupported {
        keySheetMode = tokenSummary.map { .manage($0) } ?? .add
      } else if cloudTokenFallback != nil {
        cloudFallbackTokenOpen = true
      }
    }
  }

  private func loadAccounts() async {
    await copilotStore.load(machineKey: onCloud ? nil : machineKey, isCloud: onCloud)
    if !onCloud { await copilotStore.loadMachineDefault(using: host) }
  }

  private func connect(ephemeral: Bool) {
    Task {
      if await copilotStore.connect(ephemeralSession: ephemeral) {
        ADEHaptics.success()
        toast = ADEToastMessage(text: "GitHub account connected")
        onChanged()
      }
    }
  }

  private func reuse(_ reusable: CopilotReusableGithubApp) {
    Task {
      if await copilotStore.reuseConnectedGithub() {
        ADEHaptics.success()
        toast = ADEToastMessage(text: streamerMode ? "Copilot enabled" : "Copilot enabled for @\(reusable.login)")
        onChanged()
      }
    }
  }

  var body: some View {
    let choices = connections
    VStack(alignment: .leading, spacing: ADEKit.sectionGap) {
      ADESettingsSection(
        "Accounts",
        symbol: "person.2.fill",
        tint: .accent,
        trailing: {
          Button {
            pickedWay = nil
            addOpen = true
          } label: {
            HStack(spacing: 4) {
              Image(systemName: "plus")
              Text("Add account")
            }
          }
          .buttonStyle(ADEKitButtonStyle())
          .disabled(copilotStore.busy)
        }
      ) {
        if let error = writer.error {
          ADESettingsNotice(message: error, tone: .crit, dismiss: { writer.error = nil })
        }
        if let error = copilotStore.errorMessage {
          if copilotStore.loaded {
            ADESettingsNotice(message: error, tone: .crit, dismiss: { copilotStore.errorMessage = nil })
          } else {
            // Nothing is listed yet, so the way on is to read again, not to hide this.
            ADESettingsNotice(message: error, tone: .crit, actionTitle: "Try again", action: { Task { await loadAccounts() } })
          }
        }
        ADESettingsRows {
          if copilotStore.loading && !copilotStore.loaded {
            ADESettingsLoadingRow(title: "Loading accounts…")
          }
          if let reusable = copilotStore.reusableGithubApp {
            ADESettingsRow(
              title: streamerMode ? "@••••" : "@\(reusable.login)",
              hint: "Connected to \(Brand.name), not used for Copilot yet"
            ) {
              Button("Use") { reuse(reusable) }
                .buttonStyle(ADEKitButtonStyle())
                .disabled(copilotStore.busy)
                .accessibilityLabel("Use for Copilot")
            }
          }
          ForEach(copilotStore.accounts) { account in
            accountRow(account, choices: choices)
          }
          if copilotStore.loaded, copilotStore.accounts.isEmpty, copilotStore.reusableGithubApp == nil {
            ADESettingsRow(
              title: "No accounts yet",
              hint: "Add one to use Copilot on your computers and \(Brand.cloudName)."
            ) { EmptyView() }
          }
        }
      }

      if let cloudTokenSection {
        // Without a connected computer this section has its own way to save a token.
        if host == nil || apiKeys.unsupported || tokenSummary != nil || apiKeys.keyReadError(for: .copilot) != nil {
          cloudTokenSection(apiKeys)
        }
      } else if !onCloud, let host, !apiKeys.unsupported {
        copilotTokenSection(host: host)
      }
    }
    .adeToast($toast)
    .task(id: loadToken) {
      await loadAccounts()
      if let host { await apiKeys.load(using: host) }
      onSummaryChange?(activeSummaryLine)
    }
    .onChange(of: activeSummaryLine) { _, next in
      onSummaryChange?(next)
    }
    .sheet(isPresented: $addOpen, onDismiss: {
      guard let way = pickedWay else { return }
      pickedWay = nil
      start(way)
    }) {
      CopilotAddAccountSheet(
        reusableLogin: copilotStore.reusableGithubApp?.login,
        signInBlocked: copilotStore.copilotAppConfigured ? nil : "GitHub sign-in isn't available yet. Use a token for now.",
        tokenSaved: tokenSummary != nil,
        tokenBlocked: tokenBlocked,
        onPick: { way in
          pickedWay = way
          addOpen = false
        }
      )
    }
    .sheet(item: $keySheetMode) { mode in
      if let host {
        AccountProviderApiKeySheet(
          provider: .copilot,
          host: host,
          place: .init(name: machineName, scopeKey: targetKey, isCloud: onCloud),
          machineOptions: machineOptions,
          store: apiKeys,
          existing: {
            if case .manage(let summary) = mode { return summary }
            return nil
          }(),
          onSaved: { _ in
            toast = ADEToastMessage(text: "Copilot token saved")
            onChanged()
          },
          onRemoved: {
            toast = ADEToastMessage(text: "Copilot token removed")
            onChanged()
          }
        )
      }
    }
    .sheet(isPresented: $cloudFallbackTokenOpen) {
      if let cloudTokenFallback {
        NavigationStack {
          ScrollView {
            cloudTokenFallback()
              .padding(.horizontal, 16)
              .padding(.top, 12)
              .padding(.bottom, 32)
          }
          .background(ADEColor.pageBackground.ignoresSafeArea())
          .navigationTitle("Copilot token")
          .navigationBarTitleDisplayMode(.inline)
          .toolbar {
            ToolbarItem(placement: .cancellationAction) {
              Button("Done") { cloudFallbackTokenOpen = false }
            }
          }
        }
        .presentationDetents([.medium, .large])
      }
    }
    .alert(
      "Disconnect \(disconnectCandidate.map { "@\($0.login)" } ?? "this account") from Copilot?",
      isPresented: Binding(get: { disconnectCandidate != nil }, set: { if !$0 { disconnectCandidate = nil } }),
      presenting: disconnectCandidate
    ) { account in
      Button("Disconnect", role: .destructive) {
        Task {
          if await copilotStore.disconnect(githubUserId: account.githubUserId) {
            ADEHaptics.success()
            toast = ADEToastMessage(text: "Disconnected @\(account.login)")
            onChanged()
          }
        }
      }
      Button("Cancel", role: .cancel) {}
    } message: { account in
      Text(account.isReusedGithubApp
        ? "Copilot stops using @\(account.login) on your computers and \(Brand.cloudName). Your \(Brand.name) for GitHub repo and PR connection stays active."
        : "Copilot stops using @\(account.login) on your computers and \(Brand.cloudName).")
    }
  }

  private func accountRow(_ account: CopilotGithubAccountSummary, choices: SettingsAgentConnections) -> some View {
    let on = isOn(account)
    let name = streamerMode ? "@••••" : "@\(account.login)"
    // A disabled, removed or replaced key still owns the saved default.
    let isDefault = defaultsReady && choices.apiDefault == nil && defaultAccountId == account.githubUserId
    // "All computers" never reaches a computer that is kept separate, so the switch can't turn this on.
    let separateOff = !on && !onCloud && account.whereScope.needsExplicitName(for: machineKey, in: machineOptions)
    let detail = separateOff
      ? "Off here. You keep \(machineName) separate."
      : account.needsReauth ? "Reconnect to use it in new chats"
      : !on ? "Off for new chats. Active chats keep running."
      : account.isReusedGithubApp ? "Connected to \(Brand.name)" : "Signed in with GitHub"

    return VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 12) {
        VStack(alignment: .leading, spacing: 3) {
          Text(name)
            .font(.system(size: 15))
            .foregroundStyle(on ? ADEColor.textPrimary : ADEColor.textSecondary)
            // Two long names can differ only at the end, so a name wraps before it is cut.
            .lineLimit(2)
            .truncationMode(.middle)
            .fixedSize(horizontal: false, vertical: true)
          ProviderAccountDetailLine(text: detail) {
            if account.needsReauth {
              ADEKitTag(text: "Sign-in expired", tone: .warn)
            } else if isDefault {
              ADEKitTag(text: usable.count > 1 ? "Default" : "New chats", tone: .accent)
            }
          }
        }
        .layoutPriority(1)
        Spacer(minLength: 8)
        Toggle("Use \(name) for new chats on \(machineName)", isOn: Binding(
          get: { isOn(account) },
          set: { next in
            guard let targetKey else { return }
            Task {
              if await copilotStore.toggleTargetEnabled(
                account: account,
                targetKey: targetKey,
                enabled: next,
                knownMachineKeys: machineOptions.map(\.key)
              ) {
                onChanged()
              }
            }
          }
        ))
        .labelsHidden()
        .tint(ADEColor.accent)
        .disabled(copilotStore.busy || writer.saving || targetKey == nil || separateOff)
      }
      HStack(spacing: 14) {
        if account.needsReauth {
          Button("Reconnect") { connect(ephemeral: false) }
            .buttonStyle(ADEKitButtonStyle())
            .disabled(!copilotStore.copilotAppConfigured)
        } else if on, !isDefault, usable.count > 1 || choices.apiDefault != nil {
          Button("Set default") { setDefault(account, choices: choices) }
            .buttonStyle(ADEKitButtonStyle())
            .disabled(!canSetDefault(choices))
        }
        Button { disconnectCandidate = account } label: {
          Text("Disconnect")
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(ADEColor.textSecondary)
            .frame(minHeight: 30)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
      }
      .disabled(copilotStore.busy || writer.saving)
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 11)
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private func setDefault(_ account: CopilotGithubAccountSummary, choices: SettingsAgentConnections) {
    let owner = AccountService.shared.identity?.userId
    Task {
      guard canSetDefault(choices), owner == AccountService.shared.identity?.userId,
            connections.savedDefault == choices.savedDefault else { return }
      writer.error = nil
      let saved: Bool
      if onCloud {
        saved = await copilotStore.setCloudDefault(githubUserId: account.githubUserId)
      } else if let host {
        saved = await copilotStore.setMachineDefault(githubUserId: account.githubUserId, using: host)
      } else {
        saved = false
      }
      guard saved, owner == AccountService.shared.identity?.userId else { return }
      // Save GitHub first. A failed account change must leave the key in
      // place. Never clear a newer default, even on the same provider tab.
      let confirmed = onCloud ? copilotStore.defaultCloudGithubUserId : copilotStore.machineDefaultGithubUserId
      guard confirmed == account.githubUserId, defaultAccountId == confirmed, connections.savedDefault == choices.savedDefault else {
        writer.error = "Couldn’t confirm the default for new chats. Check it again."
        return
      }
      if choices.apiDefault != nil {
        await writer.clearSharedDefault(choices, using: syncService)
        guard writer.error == nil else { return }
      }
      ADEHaptics.success()
      onChanged()
    }
  }

  /// Only for a token that is saved or can't be read: "Add account" adds one.
  @ViewBuilder
  private func copilotTokenSection(host: ProviderAccountsHost) -> some View {
    let dismissId = machineKey ?? machineName
    let error = apiKeys.keyReadError(for: .copilot)
    let shown = tokenSummary.flatMap {
      $0.availableHere || !apiKeys.isMutedDismissed(provider: .copilot, targetId: dismissId) ? $0 : nil
    }
    if error != nil || shown != nil {
      ADESettingsSection("Copilot token", symbol: "key.fill", tint: .amber) {
        if let error {
          ProviderKeyReadNotice(store: apiKeys, provider: .copilot, host: host, message: error)
        }
        if let shown { savedTokenRow(shown, dismissId: dismissId, host: host) }
      }
    }
  }

  private func savedTokenRow(_ summary: AccountProviderKeySummary, dismissId: String, host: ProviderAccountsHost) -> some View {
    ADESettingsRows {
      if summary.availableHere {
        let whereLabel = summary.whereScope.providerKeyWhereSummary(machines: machineOptions)
        AccountProviderApiKeyCard(
          summary: summary,
          whereLabel: whereLabel,
          activeBadge: nil,
          statusNote: summary.useWhenSignedOut ? "Used when no GitHub account is on." : "Off for new chats.",
          canSelect: false,
          busy: apiKeys.busy,
          canManage: true,
          showsManualOnly: false,
          onTestConnection: host.supportsProviderAccountsAction("ai.testProviderApiKey") ? {
            Task {
              if let result = await apiKeys.testProviderApiKey(provider: .copilot, using: host) {
                toast = ADEToastMessage(text: result.displayMessage)
              }
            }
          } : nil,
          onManage: { keySheetMode = .manage(summary) }
        )
      } else {
        let whereLabel = summary.whereScope.providerKeyWhereSummary(machines: machineOptions)
        AccountProviderApiKeyMutedCard(
          summary: summary,
          whereLabel: whereLabel,
          placeName: machineName,
          busy: apiKeys.busy,
          canUseHere: machineKey != nil,
          onUseHere: {
            guard let machineKey else { return }
            Task {
              let nextWhere = summary.whereScope.addingMachine(machineKey)
              if await apiKeys.setWhere(provider: .copilot, whereScope: nextWhere, using: host) != nil {
                ADEHaptics.success()
                toast = ADEToastMessage(text: "Copilot token enabled here")
                onChanged()
              }
            }
          },
          onManage: { keySheetMode = .manage(summary) },
          onDismiss: {
            apiKeys.dismissMuted(provider: .copilot, targetId: dismissId)
          }
        )
      }
    }
  }
}

/// A way to add a GitHub Copilot account.
private enum CopilotAddWay {
  case reuse, github, token
}

/// "Add account" for GitHub Copilot: every way in, in one place (desktop
/// `AddCopilotAccountDialog`). It only reports the choice; the section starts it
/// once this sheet is gone.
private struct CopilotAddAccountSheet: View {
  let reusableLogin: String?
  let signInBlocked: String?
  let tokenSaved: Bool
  let tokenBlocked: String?
  let onPick: (CopilotAddWay) -> Void

  @SavedSetting(StreamerMode.key) private var streamerMode = false
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    NavigationStack {
      ScrollView {
        ADESettingsRows {
          if let reusableLogin {
            row(
              .reuse,
              title: "Use connected GitHub (\(streamerMode ? "@••••" : "@\(reusableLogin)"))",
              hint: "Already connected to \(Brand.name). No new sign-in.",
              symbol: "checkmark.circle.fill",
              tint: .green
            )
          }
          row(
            .github,
            title: "Sign in with GitHub",
            tag: reusableLogin == nil && signInBlocked == nil ? "Recommended" : nil,
            hint: "Uses your Copilot plan on all computers and \(Brand.cloudName).",
            symbol: "person.crop.circle.badge.plus",
            tint: .accent,
            blocked: signInBlocked
          )
          row(
            .token,
            title: "Use a fine-grained token",
            tag: tokenSaved ? "Saved" : nil,
            hint: tokenSaved
              ? "Manage, test or replace your Copilot token."
              : "Needs only the Copilot Requests permission.",
            symbol: "key.fill",
            tint: .amber,
            blocked: tokenBlocked
          )
        }
        .padding(.horizontal, 16)
        .padding(.top, 12)
        .padding(.bottom, 32)
      }
      .background(ADEColor.pageBackground.ignoresSafeArea())
      .navigationTitle("Add account")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Cancel") { dismiss() }
        }
      }
    }
    .presentationDetents([.medium, .large])
  }

  /// A way that can't work now stays, dimmed, with its reason.
  private func row(
    _ way: CopilotAddWay,
    title: String,
    tag: String? = nil,
    hint: String,
    symbol: String,
    tint: ADESettingsTint,
    blocked: String? = nil
  ) -> some View {
    Button { if blocked == nil { onPick(way) } } label: {
      HStack(spacing: 12) {
        ADESettingsIconTile(symbol: symbol, tint: blocked == nil ? tint : .slate, size: 32)
          .opacity(blocked == nil ? 1 : 0.5)
        VStack(alignment: .leading, spacing: 3) {
          ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) { heading(title, tag: tag) }
            VStack(alignment: .leading, spacing: 4) { heading(title, tag: tag) }
          }
          .opacity(blocked == nil ? 1 : 0.5)
          Text(blocked ?? hint)
            .font(.system(size: 12.5))
            .foregroundStyle(ADEColor.textSecondary)
            .multilineTextAlignment(.leading)
            .fixedSize(horizontal: false, vertical: true)
        }
        .layoutPriority(1)
        Spacer(minLength: 8)
        if blocked == nil {
          Image(systemName: "chevron.right")
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(ADEColor.textMuted)
            .accessibilityHidden(true)
        }
      }
      .padding(.horizontal, ADEKit.inset)
      .padding(.vertical, 12)
      .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
      .contentShape(Rectangle())
    }
    .buttonStyle(ADEKitRowButtonStyle(dimsWhenDisabled: false))
    .disabled(blocked != nil)
  }

  @ViewBuilder
  private func heading(_ title: String, tag: String?) -> some View {
    Text(title)
      .font(.system(size: 15, weight: .medium))
      .foregroundStyle(ADEColor.textPrimary)
      .multilineTextAlignment(.leading)
    if let tag { ADEKitTag(text: tag, tone: .ok) }
  }
}
