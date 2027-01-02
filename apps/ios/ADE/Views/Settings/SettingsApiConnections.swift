import SwiftUI

/// The page behind Providers' "API keys" tile: every saved key, with add and
/// edit. The account's own keys need no connected computer.
struct SettingsApiKeysPage: View {
  let syncService: SyncService
  /// A live computer that can read the Claude Code, Codex and Antigravity keys.
  var keyHost: ProviderAccountsHost?
  var preset: SettingsApiProvider? = nil
  /// Opens the Add (or Manage) sheet of an agent's own key once its keys are read.
  var nativePreset: NativeApiKeyProvider? = nil
  /// The key is for a DAEX Cloud chat: its sheet is about Cloud. The Cloud chats switch stays off.
  var forCloud = false
  /// The computer or Cloud the picker was on, so Allow can add that place.
  var keyPlace: AccountProviderApiKeySheet.Place? = nil
  @ObservedObject private var account = AccountService.shared
  @State private var toast: ADEToastMessage?

  var body: some View {
    ADESettingsPage(title: SettingsApiKeysTile.title) {
      Group {
        SettingsApiConnectionsCard(syncService: syncService, preset: preset, onToast: { toast = $0 })
        if account.identity != nil {
          SettingsNativeApiKeysCard(syncService: syncService, host: keyHost, preset: nativePreset, forCloud: forCloud, keyPlace: keyPlace, onToast: { toast = $0 })
        }
      }
      .id(account.identity?.userId)
    }
    .environment(\.adaptiveSettingsText, true)
    .adeToast($toast)
  }
}

/// Every key saved to the account. All edits go through the account service,
/// including when no computer is connected.
struct SettingsApiConnectionsCard: View {
  enum EditorSheetState: Identifiable {
    case create
    case preset(SettingsApiProvider)
    case link(NativeKeySource)
    case edit(ApiConnectionItem)

    var id: String {
      switch self {
      case .create: return "create"
      case .preset(let provider): return "create:\(provider.id)"
      case .link(let source): return "link:\(source.id)"
      case .edit(let item): return item.id
      }
    }

    var existing: ApiConnectionItem? {
      if case .edit(let item) = self { return item }
      return nil
    }

    var link: NativeKeySource? {
      if case .link(let source) = self { return source }
      return nil
    }

    var provider: SettingsApiProvider? {
      if case .preset(let provider) = self { return provider }
      return nil
    }
  }

  let syncService: SyncService
  var preset: SettingsApiProvider? = nil
  var onToast: ((ADEToastMessage) -> Void)? = nil

  @ObservedObject private var store = ApiConnectionsStore.shared
  @ObservedObject private var account = AccountService.shared

  @State private var editorState: EditorSheetState?
  @State private var openedPreset = false
  @State private var keySearch = ""
  @State private var pendingDelete: ApiConnectionItem?
  @State private var deletingId: String?
  @State private var actionError: String?

  private var machineOptions: [IntegrationMachineOption] {
    #if DEBUG
    if store.previewing { return ApiConnectionPreview.machines }
    #endif
    return integrationMachineOptions(account: account, syncService: syncService)
  }

  private var signedIn: Bool {
    #if DEBUG
    if store.previewing { return true }
    #endif
    return account.identity != nil
  }

  var body: some View {
    ADESettingsSection("Your keys", trailing: {
      if signedIn && store.hasLoaded && !store.unsupported {
        refreshButton
      }
    }) {
      if !signedIn {
        ADESettingsNotice(message: "Sign in to manage your API keys.", tone: .neutral)
      } else if store.unsupported {
        ADESettingsNotice(message: "This server doesn’t support API keys yet.", tone: .neutral)
      } else {
        let available = settingsUnlinkedKeys(store)
        let query = keySearch.trimmingCharacters(in: .whitespacesAndNewlines)
        let matches = store.connections.filter { item in
          query.isEmpty || item.name.localizedCaseInsensitiveContains(query)
            || item.sourceLabel.localizedCaseInsensitiveContains(query)
            || item.displayHost?.localizedCaseInsensitiveContains(query) == true
            || item.effectiveHarnesses.contains { $0.label.localizedCaseInsensitiveContains(query) }
            || item.nativeKeyRef?.linkedKeyLabel.localizedCaseInsensitiveContains(query) == true
        }
        let linkable = available.filter { source in
          query.isEmpty || source.nativeKeyRef.providerLabel.localizedCaseInsensitiveContains(query)
            || source.nativeKeyRef.linkedKeyLabel.localizedCaseInsensitiveContains(query)
        }
        if store.connections.count + available.count > 5 || !keySearch.isEmpty {
          SettingsConnectionSearchField(placeholder: "Search keys, providers or agents", text: $keySearch,
                                        clearLabel: "Clear key search")
        }
        ADESettingsRows {
          Button {
            actionError = nil
            editorState = .create
          } label: {
            HStack(spacing: 12) {
              Image(systemName: "plus.circle.fill").frame(width: 32)
              Text("Add API key")
            }
            .font(.subheadline.weight(.medium))
            .foregroundStyle(ADEColor.accent)
            .padding(.horizontal, ADEKit.inset)
            .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
            .contentShape(Rectangle())
          }
          .buttonStyle(ADEKitRowButtonStyle())
          if store.loading && !store.hasLoaded {
            ADESettingsLoadingRow(title: "Loading your keys…")
          }
          let machines = machineOptions
          if !query.isEmpty && !store.loading && matches.isEmpty && linkable.isEmpty {
            ADESettingsRow("No matching keys", hint: "Clear the search to see all keys.")
          }
          ForEach(matches) { connection in
            Button {
              editorState = .edit(connection)
            } label: {
              SettingsApiConnectionRow(connection: connection, machines: machines, deleting: deletingId == connection.id)
            }
            .buttonStyle(ADEKitRowButtonStyle())
            .disabled(deletingId == connection.id)
            .adeContextMenu {
              Button {
                editorState = .edit(connection)
              } label: {
                Label("Edit key", systemImage: "slider.horizontal.3")
              }
              Button(role: .destructive) {
                pendingDelete = connection
              } label: {
                Label(connection.nativeKeyRef == nil ? "Delete key" : "Remove link", systemImage: "trash")
              }
            }
          }
          ForEach(linkable) { source in
            SettingsKeyLinkRow(source: source) {
              actionError = nil
              editorState = .link(source)
            }
          }
        }
      }
      if let error = store.loadError ?? store.preferencesError, !store.unsupported {
        SettingsKeyRetry(message: error, tone: .warn, action: {
          Task { await store.load(using: syncService, force: true) }
        })
      }
      if let actionError {
        ADESettingsNotice(message: actionError, tone: .crit, dismiss: { self.actionError = nil })
      }
    }
    .environment(\.adaptiveSettingsText, true)
    .task(id: account.identity?.userId) {
      keySearch = ""
      guard account.identity != nil else { return }
      await store.load(using: syncService)
    }
    .onChange(of: signedIn && store.loaded ? preset : nil, initial: true) { _, ready in
      // A refresh after dismissal must never reopen a cancelled form.
      guard let ready, !openedPreset, editorState == nil else { return }
      openedPreset = true
      editorState = .preset(ready)
    }
    .sheet(item: $editorState) { state in
      SettingsApiConnectionEditorSheet(
        existing: state.existing,
        link: state.link,
        preset: state.provider,
        syncService: syncService,
        machines: machineOptions,
        onSaved: { saved, isNew in
          ADEHaptics.success()
          onToast?(ADEToastMessage(text: isNew ? "Added \(saved.name)" : "Saved \(saved.name)"))
        },
        onDeleted: { removed in
          ADEHaptics.success()
          onToast?(ADEToastMessage(text: "Removed \(removed.name)"))
        }
      )
      .presentationDetents([.large])
    }
    .alert(
      SettingsApiKeyCopy.removeTitle(pendingDelete),
      isPresented: Binding(
        get: { pendingDelete != nil },
        set: { if !$0 { pendingDelete = nil } }
      ),
      presenting: pendingDelete
    ) { target in
      Button(target.nativeKeyRef == nil ? "Delete" : "Remove link", role: .destructive) {
        Task { await confirmQuickDelete(target) }
      }
      Button("Cancel", role: .cancel) {}
    } message: { target in
      Text(SettingsApiKeyCopy.deleteMessage(target))
    }
  }

  private var refreshButton: some View {
    Button {
      actionError = nil
      Task { await store.load(using: syncService, force: true) }
    } label: {
      Group {
        if store.loading {
          ProgressView().controlSize(.small)
        } else {
          Image(systemName: "arrow.clockwise")
            .font(.subheadline.weight(.medium))
        }
      }
      .foregroundStyle(ADEColor.accent)
      .frame(width: 44, height: 44)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(store.loading)
    .accessibilityLabel("Refresh API keys")
  }

  private func confirmQuickDelete(_ target: ApiConnectionItem) async {
    deletingId = target.id
    actionError = nil
    defer { deletingId = nil }
    do {
      try await store.delete(target, using: syncService)
      ADEHaptics.success()
      onToast?(ADEToastMessage(text: "Removed \(target.name)"))
    } catch {
      ADEHaptics.error()
      actionError = apiConnectionFailureMessage(error, fallback: "Couldn’t delete \(target.name).")
    }
  }
}

/// Keep identifiers compact in the regular list, but let the full label
/// wrap when a larger text size leaves less room beside a control.
private struct KeyRowText: ViewModifier {
  @Environment(\.dynamicTypeSize) private var textSize
  var lines: Int? = 1

  func body(content: Content) -> some View {
    content
      .lineLimit(textSize >= .xxLarge ? nil : lines)
      .multilineTextAlignment(.leading)
      .fixedSize(horizontal: false, vertical: true)
  }
}

/// The entire notice retries the read. Dismiss, when present, stays a separate target.
private struct SettingsKeyRetry: View {
  @Environment(\.dynamicTypeSize) private var textSize
  let message: String
  let tone: ADEKitTone
  let action: () -> Void
  var dismiss: (() -> Void)? = nil

  var body: some View {
    HStack(spacing: 0) {
      Button(action: action) {
        HStack(spacing: 10) {
          Image(systemName: "exclamationmark.triangle.fill")
            .foregroundStyle(tone.color)
            .accessibilityHidden(true)
          let layout = textSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 6))
            : AnyLayout(HStackLayout(spacing: 10))
          layout {
            Text(message)
              .foregroundStyle(ADEColor.textPrimary)
              .multilineTextAlignment(.leading)
              .fixedSize(horizontal: false, vertical: true)
              .frame(maxWidth: .infinity, alignment: .leading)
            Text("Retry").fontWeight(.semibold).foregroundStyle(ADEColor.accent).fixedSize()
          }
        }
        .font(.subheadline)
        .padding(.leading, ADEKit.inset)
        .padding(.trailing, dismiss == nil ? ADEKit.inset : 0)
        .padding(.vertical, 12)
        .frame(minHeight: 48)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Retry")
      .accessibilityHint(message)
      if let dismiss {
        Button(action: dismiss) {
          Image(systemName: "xmark").frame(width: 44, height: 44).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Dismiss")
      }
    }
    .background(tone.color.opacity(0.07), in: RoundedRectangle(cornerRadius: ADEKit.radius, style: .continuous))
  }
}

// MARK: - Providers of a new key

/// One tile of "Choose a provider" (desktop `CONNECTION_PROVIDERS`).
struct SettingsApiProvider: Identifiable, Equatable {
  enum Kind { case hosted, address, local }

  let id: String
  let label: String
  let hint: String
  let format: ApiConnectionFormat
  /// Empty: the person enters the address.
  let baseUrl: String
  var keyUrl: URL? = nil
  var kind: Kind = .hosted

  var detail: String {
    if id == "gemini" { return "Google AI Studio" }
    if id == Self.openCodeConsole.id { return hint }
    return kind == .hosted ? URL(string: baseUrl)?.host ?? hint : hint
  }

  private static func hosted(_ id: String, _ label: String, _ hint: String, _ format: ApiConnectionFormat, _ baseUrl: String, _ keyUrl: String) -> Self {
    Self(id: id, label: label, hint: hint, format: format, baseUrl: baseUrl, keyUrl: URL(string: keyUrl))
  }

  static let openCodeConsole = hosted(
    "opencode-console", "OpenCode Console", "Zen and Go models", .chat,
    ApiConnectionValidation.openCodeConsoleBaseURL, "https://opencode.ai/auth"
  )

  static let all: [SettingsApiProvider] = [
    hosted("openai", "OpenAI", "GPT models", .responses, "https://api.openai.com/v1", "https://platform.openai.com/api-keys"),
    hosted("anthropic", "Anthropic", "Claude models", .anthropic, "https://api.anthropic.com/v1", "https://console.anthropic.com/settings/keys"),
    hosted("openrouter", "OpenRouter", "Many makers, one key", .chat, "https://openrouter.ai/api/v1", "https://openrouter.ai/settings/keys"),
    .openCodeConsole,
    hosted("gemini", "Google Gemini", "Gemini models", .gemini, "https://generativelanguage.googleapis.com/v1beta", "https://aistudio.google.com/apikey"),
    hosted("deepseek", "DeepSeek", "DeepSeek models", .chat, "https://api.deepseek.com/v1", "https://platform.deepseek.com/api_keys"),
    hosted("xai", "xAI", "Grok models", .chat, "https://api.x.ai/v1", "https://console.x.ai"),
    hosted("mistral", "Mistral", "Mistral models", .chat, "https://api.mistral.ai/v1", "https://console.mistral.ai/api-keys"),
    hosted("groq", "Groq", "Open models", .chat, "https://api.groq.com/openai/v1", "https://console.groq.com/keys"),
    hosted("together", "Together AI", "Open models", .chat, "https://api.together.xyz/v1", "https://api.together.ai/settings/api-keys"),
    hosted("moonshotai", "Moonshot AI", "Kimi models", .chat, "https://api.moonshot.ai/v1", "https://platform.moonshot.ai/console/api-keys"),
    Self(id: "azure", label: "Azure OpenAI", hint: "Your own deployments", format: .azureResponses, baseUrl: "", kind: .address),
    Self(id: "ollama", label: "Ollama", hint: "On your computer", format: .ollama, baseUrl: "http://localhost:11434/v1", kind: .local),
    Self(id: "lmstudio", label: "LM Studio", hint: "On your computer", format: .lmstudio, baseUrl: "http://localhost:1234/v1", kind: .local),
    Self(id: "custom", label: "Custom endpoint", hint: "Any compatible API", format: .chat, baseUrl: "", kind: .address),
  ]
}

private enum SettingsApiKeyCopy {
  static func removeTitle(_ item: ApiConnectionItem?) -> String {
    guard let item else { return "Delete key?" }
    return item.nativeKeyRef == nil ? "Delete “\(item.name)”?" : "Remove link to “\(item.name)”?"
  }

  static let unverified = "Couldn’t verify this key. Tap Retry to reload it, then choose it again."

  static func deleteMessage(_ item: ApiConnectionItem?) -> String {
    if let ref = item?.nativeKeyRef { return "The other agents can't use it anymore. \(ref.ownerLabel) keeps its key." }
    return deleteMessage
  }

  private static let deleteMessage = "This deletes the key from your \(Brand.name) account and every computer. Chats that use it stop until you choose another account or key."
}

/// Who gets the key, and its last characters: "OpenRouter · ••••1a2b".
func settingsApiKeySubtitle(_ item: ApiConnectionItem, masked: Bool) -> String {
  let provider = item.sourceId.hasPrefix("custom:") ? item.displayHost ?? item.formatShortLabel : item.sourceLabel
  var parts = [item.openCodeConsole == true ? "OpenCode Console" : provider]
  if let ref = item.nativeKeyRef {
    parts.append("Uses \(ref.linkedKeyLabel)")
  } else if !masked, let tail = item.keyTail {
    let suffix = tail.drop { $0 == "•" || $0 == "." || $0 == "*" || $0.isWhitespace }
    if !suffix.isEmpty { parts.append("••••" + suffix.suffix(4)) }
  }
  return parts.joined(separator: " · ")
}

// MARK: - Links to a key another agent keeps

extension NativeKeyRef {
  /// Who keeps the key. OpenRouter keys belong to Pi.
  var ownerLabel: String { nativeHarness?.label ?? "Pi" }
  var linkedKeyLabel: String {
    credentialId == "default" ? "\(ownerLabel)’s key" : "\(ownerLabel)’s “\(credentialId)” key"
  }
  /// `SettingsApiProvider.id` of the key's provider.
  fileprivate var providerId: String { provider == "antigravity-gemini" ? "gemini" : provider }
  var providerLabel: String { SettingsApiProvider.all.first { $0.id == providerId }?.label ?? provider }
}

extension NativeKeySource {
  /// The row a link would save, to ask the shared rules which agents can use it.
  var settingsItem: ApiConnectionItem {
    ApiConnectionItem(id: id, name: "", format: nativeKeyRef.format, baseUrl: nativeKeyRef.baseUrl,
                      whereScope: whereScope, models: [], nativeKeyRef: nativeKeyRef)
  }
}

/// The key a link points at was replaced or removed. The link stays only so
/// the person can remove it.
func settingsStaleKeyLink(_ item: ApiConnectionItem) -> String? {
  guard let ref = item.nativeKeyRef, item.whereScope.whereMode == .only, item.whereScope.machines.isEmpty else { return nil }
  return "\(ref.linkedKeyLabel) changed, so this link stopped working. Remove it, then add it again."
}

/// Keys agents keep for themselves that have no link yet.
@MainActor
func settingsUnlinkedKeys(_ store: ApiConnectionsStore) -> [NativeKeySource] {
  let linked = Set(store.connections.compactMap { $0.nativeKeyRef.map { [$0.provider, $0.credentialId] } })
  return store.nativeKeys.filter { !linked.contains([$0.nativeKeyRef.provider, $0.nativeKeyRef.credentialId]) }
}

/// A key another agent keeps, with the way to let more agents use it.
struct SettingsKeyLinkRow: View {
  @Environment(\.dynamicTypeSize) private var textSize
  let source: NativeKeySource
  let action: () -> Void

  var body: some View {
    let ref = source.nativeKeyRef
    let title = ref.credentialId == "default" ? "\(ref.ownerLabel)’s \(ref.providerLabel) key" : ref.linkedKeyLabel
    HStack(spacing: 12) {
      SettingsApiFormatBadge(formatId: ref.format, baseUrl: ref.baseUrl, size: 32)
      let layout = textSize.isAccessibilitySize
        ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
        : AnyLayout(HStackLayout(spacing: 12))
      layout {
        VStack(alignment: .leading, spacing: 3) {
          Text(title)
            .font(.subheadline.weight(.medium))
            .foregroundStyle(ADEColor.textPrimary)
            .modifier(KeyRowText())
            .truncationMode(.middle)
            .privacySensitive()
          Text("Use with other agents")
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        Button("Use", action: action)
          .buttonStyle(ADEKitButtonStyle(adaptive: true))
          .fixedSize()
          .accessibilityLabel("Use \(title) with other agents")
      }
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 9)
  }
}

// MARK: - Which agents can use a key

/// Where an agent can use a key, from the shared rules (desktop `harnessFit`).
func settingsApiKeyAgentFit(_ item: ApiConnectionItem, _ agent: ConnectionHarness) -> (blocked: String?, chatOnly: Bool) {
  let chat = item.directConnectionReason(agent, mode: "chat")
  let cli = item.directConnectionReason(agent, mode: "cli")
  return (chat != nil && cli != nil ? chat : nil, chat == nil && cli != nil)
}

/// One switch per agent. Every agent stays visible; one that can't use the key
/// says why.
private struct SettingsApiKeyAgents: View {
  let item: ApiConnectionItem
  @Binding var selected: Set<ConnectionHarness>
  let disabled: Bool

  var body: some View {
    ADESettingsRows {
      ForEach(ConnectionHarness.allCases) { agent in
        let fit = settingsApiKeyAgentFit(item, agent)
        let on = selected.contains(agent)
        HStack(spacing: 12) {
          ADEBrandTile(brand: .provider(agent.rawValue), size: 32, dimmed: fit.blocked != nil)
          VStack(alignment: .leading, spacing: 2) {
            Text(agent.label)
              .font(.subheadline)
              .foregroundStyle(fit.blocked == nil ? ADEColor.textPrimary : ADEColor.textSecondary)
              .modifier(KeyRowText())
            Text(fit.blocked ?? (fit.chatOnly ? "Chat only" : "Chat + CLI"))
              .font(.footnote)
              .foregroundStyle(fit.blocked != nil && on ? ADEColor.danger : ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
          }
          .frame(maxWidth: .infinity, alignment: .leading)
          Toggle(agent.label, isOn: Binding(get: { on }, set: { next in
            if next { selected.insert(agent) } else { selected.remove(agent) }
          }))
          .labelsHidden()
          .tint(ADEColor.accent)
          // One that no longer fits (its API format changed) can still be turned off.
          .disabled(disabled || (fit.blocked != nil && !on))
        }
        .padding(.horizontal, ADEKit.inset)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, minHeight: 54, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(agent.label)
        .accessibilityHint(fit.blocked ?? "")
      }
    }
  }
}

// MARK: - The agents' own keys

/// The keys Claude Code, Codex and Antigravity use by themselves. A live
/// computer reads them, so the card says when there is none.
private struct SettingsNativeApiKeysCard: View {
  private struct Editing: Identifiable {
    let provider: NativeApiKeyProvider
    let existing: AccountProviderKeySummary?
    var id: String { "\(provider.rawValue):\(existing == nil ? "add" : "manage")" }
  }

  let syncService: SyncService
  let host: ProviderAccountsHost?
  var preset: NativeApiKeyProvider? = nil
  var forCloud = false
  var keyPlace: AccountProviderApiKeySheet.Place? = nil
  let onToast: (ADEToastMessage) -> Void
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  @StateObject private var keys = AccountProviderKeysStore()
  @State private var editing: Editing?
  @State private var openedPreset = false

  private static let builtInKeyProviders: [NativeApiKeyProvider] = [.anthropic, .openai, .antigravityGemini, .xai]

  private var hostToken: String {
    guard let host else { return "none" }
    return "\(ObjectIdentifier(host))|\(host.providerAccountsConnected)"
  }

  var body: some View {
    ADESettingsSection("Built-in agent keys", hint: "Used directly by Claude Code, Codex, Antigravity and Grok Build.") {
      if let host, !keys.unsupported {
        ForEach(Self.builtInKeyProviders) { provider in
          // A key that is there but can't be read is never offered as "Add".
          if keys.keys[provider]?.settingsIssue != nil, let problem = keys.keyReadError(for: provider) {
            ProviderKeyReadNotice(store: keys, provider: provider, host: host, message: problem)
          }
        }
        if let error = keys.errorMessage {
          SettingsKeyRetry(message: error, tone: .crit, action: {
            Task {
              await keys.load(using: host)
              openPreset()
            }
          })
        }
        ADESettingsRows {
          if keys.loading && !keys.loaded && keys.keys.isEmpty {
            ADESettingsLoadingRow(title: "Loading saved keys…")
          } else {
            ForEach(Self.builtInKeyProviders) { provider in row(provider, host: host) }
          }
        }
      } else {
        ADESettingsNotice(
          message: "Connect a computer with the latest \(Brand.name) to manage these keys.", tone: .neutral
        )
      }
    }
    .task(id: hostToken) {
      await keys.load(using: host)
      openPreset()
    }
    .sheet(item: $editing) { edit in
      if let host {
        AccountProviderApiKeySheet(
          provider: edit.provider,
          host: host,
          place: forCloud
            ? .init(name: Brand.cloudName, scopeKey: IntegrationWhereScope.cloudKey, isCloud: true)
            : (keyPlace ?? .init()),
          machineOptions: integrationMachineOptions(account: AccountService.shared, syncService: syncService),
          store: keys,
          existing: edit.existing,
          onSaved: { _ in onToast(ADEToastMessage(text: "API key saved")) },
          onRemoved: { onToast(ADEToastMessage(text: "API key removed")) }
        )
      }
    }
  }

  /// Once: closing the sheet or reading the keys again must not reopen it.
  /// A key that is there but can't be read is never offered as "Add".
  private func openPreset() {
    guard let preset, !openedPreset, editing == nil, let host, keys.loaded, !keys.unsupported,
          keys.keys[preset]?.settingsIssue == nil else { return }
    openedPreset = true
    if keys.summary(for: preset)?.keyInUse(isCloud: true) != nil {
      editing = Editing(provider: preset, existing: keys.summary(for: preset))
    } else if keys.canAddKey(preset, using: host), host.canChangeProviderAccounts {
      editing = Editing(provider: preset, existing: nil)
    }
  }

  @ViewBuilder
  private func row(_ provider: NativeApiKeyProvider, host: ProviderAccountsHost) -> some View {
    let agent = provider.defaultLabel
    if let summary = keys.summary(for: provider)?.keyInUse(isCloud: true) {
      Button { editing = Editing(provider: provider, existing: keys.summary(for: provider)) } label: {
        ADESettingsRow(
          title: summary.label,
          hint: summary.isRejected ? "\(agent) · Key rejected" : "\(agent) · \(streamerMode ? "••••" : summary.maskedTail ?? "Saved")",
          symbol: summary.isRejected ? "exclamationmark.triangle.fill" : "key.fill",
          tint: summary.isRejected ? .red : .amber,
          symbolSize: 32
        ) { ADESettingsChevron() }
      }
      .buttonStyle(ADEKitRowButtonStyle())
      .accessibilityLabel("Manage \(summary.label)")
    } else if keys.canAddKey(provider, using: host), host.canChangeProviderAccounts {
      ADESettingsRow(title: provider.keyName, hint: agent, symbol: "key", symbolSize: 32) {
        Button("Add") { editing = Editing(provider: provider, existing: nil) }
          .buttonStyle(ADEKitButtonStyle(adaptive: true))
          .accessibilityLabel("Add \(provider.keyNameWithArticle) for \(agent)")
      }
    }
  }
}

// MARK: - Connections of one agent on one computer

/// The saved API keys one agent can start new chats on, on one computer or on
/// the cloud, with the person's choices (desktop `useHarnessConnections`).
///
/// Nothing here moves a default. A default that is off or gone stops new chats
/// until the person picks another, so no chat starts on a payer nobody chose.
struct SettingsAgentConnections {
  struct Row: Identifiable {
    let item: ApiConnectionItem
    /// Why it can't run in this place. Nil: it can.
    let problem: String?
    let chatOnly: Bool
    /// One Console key pays for two OpenCode plans, each a choice of its own.
    var plan: String? = nil

    /// The switch is for the key, so both plans of one key share it.
    var connectionId: String { item.connectionId }
    var id: String { plan.map { "\(connectionId)|\($0)" } ?? connectionId }
    var name: String { plan.map { "\(item.name) · \($0 == "opencode-go" ? "Go" : "Zen pay-as-you-go")" } ?? item.name }
    var sourceLabel: String { plan.map { $0 == "opencode-go" ? "Go" : "Zen pay-as-you-go" } ?? item.sourceLabel }
    var cloudBilling: String {
      if plan == "opencode-go" { return "OpenCode bills them to your Go plan." }
      return "\(plan == "opencode" ? "OpenCode" : sourceLabel) bills them per use."
    }
    var models: [String] {
      plan.map { plan in item.models.filter { ApiConnectionValidation.openCodeConsoleModelSource($0) == plan } } ?? item.models
    }
    var selection: ConnectionSelection {
      plan.map { ConnectionSelection(source: $0, id: item.connectionId, keyVersion: item.revision) } ?? item.selection
    }

    /// The same key, and for a Console key the same plan.
    func isChoice(_ choice: ConnectionSelection?) -> Bool {
      choice?.id == connectionId && (plan == nil || choice?.source == plan)
    }
  }

  let agent: ConnectionHarness
  let target: ConnectionTarget?
  let placeName: String
  let used: [Row]
  /// Saved keys this agent is off for, with the reason one can't be turned on.
  let addable: [Row]
  /// Keys another agent keeps that this one could use through a link.
  let linkable: [NativeKeySource]
  let preferences: ConnectionPreferences
  /// The server keeps choices for this account, so the controls show.
  let offered: Bool
  /// Why nothing can change now. The controls stay, dimmed.
  let lockedReason: String?

  @MainActor
  init(agent: ConnectionHarness, machineKey: String?, placeName: String, machines: [IntegrationMachineOption]) {
    let store = ApiConnectionsStore.shared
    // Only a computer the account lists can hold choices, never a local link.
    let key = machineKey.flatMap { nonEmptyTrimmed($0) }.flatMap { key in machines.contains { $0.key == key } ? key : nil }
    let keptSeparate = machines.contains { $0.key == key && $0.keptSeparate }
    var used: [Row] = []
    var addable: [Row] = []
    for item in store.connections {
      // The agent's own key has its own row and its own billing choice.
      if let ref = item.nativeKeyRef, ref.nativeHarness == agent { continue }
      let fit = settingsApiKeyAgentFit(item, agent)
      let allowed = key.map { item.whereScope.allowsMachine($0, keptSeparate: keptSeparate) } ?? true
      if item.effectiveHarnesses.contains(agent) {
        var problem = settingsStaleKeyLink(item) ?? fit.blocked
          ?? (allowed ? nil : "This key isn't allowed on \(placeName). Change that in its settings.")
        if problem == nil, key == IntegrationWhereScope.cloudKey, ApiConnectionValidation.isRowRevision(item.revision ?? "") {
          let target = ConnectionTarget(machineKey: IntegrationWhereScope.cloudKey, harness: agent)
          if !item.models.contains(where: { item.route(for: target, model: $0, nativeKeys: store.nativeKeys) != nil }) {
            problem = "No saved model is available for \(agent.label) on \(Brand.cloudName). Check the key and its models."
          }
        }
        let plans = item.openCodeConsole != true ? [] : ["opencode", "opencode-go"].filter { plan in
          item.models.contains { ApiConnectionValidation.openCodeConsoleModelSource($0) == plan }
        }
        if plans.isEmpty {
          used.append(Row(item: item, problem: problem, chatOnly: fit.chatOnly))
        } else {
          for plan in plans { used.append(Row(item: item, problem: problem, chatOnly: fit.chatOnly, plan: plan)) }
        }
      } else {
        addable.append(Row(item: item, problem: settingsStaleKeyLink(item) ?? fit.blocked, chatOnly: fit.chatOnly))
      }
    }
    linkable = settingsUnlinkedKeys(store).filter { source in
      source.nativeKeyRef.nativeHarness != agent
        && (key.map { source.whereScope.allowsMachine($0, keptSeparate: keptSeparate) } ?? true)
        && settingsApiKeyAgentFit(source.settingsItem, agent).blocked == nil
    }
    self.agent = agent
    self.target = key.map { ConnectionTarget(machineKey: $0, harness: agent) }
    self.placeName = placeName
    self.used = used
    self.addable = addable
    preferences = store.preferences
    offered = key != nil && AccountService.shared.identity != nil && !store.unsupported
      && (store.preferencesLoaded || store.preferencesError != nil)
    lockedReason = store.changingPreference ? "Saving your choice…"
      : store.loaded ? nil : store.preferencesError ?? store.loadError ?? "Loading your choices…"
  }

  var onCloud: Bool { target?.isCloud == true }
  /// On other computers an account card takes the default back.
  var canClearKeyDefault: Bool { onCloud || agent == .copilot || agent == .opencode }

  /// "any cloud computer" or the computer's name.
  var scopeName: String { onCloud ? "any cloud computer" : placeName }

  func isOn(_ id: String) -> Bool { target.map { preferences.isEnabled($0, id: id) } ?? true }

  func preferred(_ source: String) -> ConnectionSelection? {
    target.flatMap { preferences.preferred($0, source: source) }
  }

  /// What the account has saved as the start of new chats here.
  var savedDefault: ConnectionSelection? {
    offered ? target.flatMap { preferences.preferred($0) } : nil
  }

  /// The default for new chats, only when it is a saved API key. A computer's
  /// own registry answers for its accounts and its own key.
  var apiDefault: ConnectionSelection? { savedDefault.flatMap { $0.id.hasPrefix("api:") ? $0 : nil } }

  var apiDefaultRow: Row? { apiDefault.flatMap { choice in used.first { $0.isChoice(choice) } } }

  /// The key changed after the person made it the default, so they confirm it.
  var apiDefaultStale: Bool {
    guard let saved = apiDefault, let row = apiDefaultRow else { return false }
    return !saved.matches(row.selection) || !ApiConnectionValidation.isRowRevision(row.item.revision ?? "")
  }

  var apiDefaultReady: Bool {
    guard let row = apiDefaultRow else { return false }
    return lockedReason == nil && row.problem == nil && isOn(row.connectionId) && !apiDefaultStale
  }
}

/// Saves the choices of one section, one at a time, and keeps why one failed.
@MainActor
final class SettingsConnectionWriter: ObservableObject {
  @Published private(set) var saving = false
  @Published var error: String?

  @discardableResult
  func save(_ change: ConnectionChange, using syncService: SyncService) async -> Bool {
    guard !saving else { return false }
    saving = true
    error = nil
    defer { saving = false }
    do {
      try await ApiConnectionsStore.shared.change(change, using: syncService)
      ADEHaptics.light()
      return true
    } catch {
      self.error = apiConnectionFailureMessage(error, fallback: "That change was not saved. Try again.")
      ADEHaptics.error()
      return false
    }
  }

  /// The computer's own registry has the default already, and an older app
  /// reads only that. The account's choice follows, so every picker shows the
  /// same one. A cloud computer's accounts are its own: nothing to share.
  /// False: the account kept another default, so new chats don't use this one yet.
  @discardableResult
  func shareDefault(_ selection: ConnectionSelection, _ connections: SettingsAgentConnections, using syncService: SyncService?) async -> Bool {
    guard connections.offered, !connections.onCloud, let target = connections.target, let syncService else { return true }
    if let reason = connections.lockedReason {
      error = "The default saved in your account didn't change. \(reason)"
      return false
    }
    return await save(.default(target: target, selection: selection, forNewChats: true), using: syncService)
  }

  /// Something that isn't a saved choice, such as Smart switching, now picks.
  func clearSharedDefault(_ connections: SettingsAgentConnections, using syncService: SyncService?) async {
    guard connections.offered, let target = connections.target, let saved = connections.savedDefault, let syncService else { return }
    let store = ApiConnectionsStore.shared
    guard store.loaded, store.preferences.preferred(target) == saved else {
      error = "The default changed. Check it again before clearing it."
      return
    }
    await save(.clearDefault(target: target, source: saved.source), using: syncService)
  }
}

extension View {
  /// Reads the account's keys and choices for a section that shows them.
  func settingsConnectionsLoad(_ syncService: SyncService) -> some View {
    task(id: AccountService.shared.identity?.userId) {
      guard AccountService.shared.identity != nil else { return }
      await ApiConnectionsStore.shared.load(using: syncService)
    }
  }
}

/// The line under an account or a key: whether new chats may use it, whether it
/// is the default, and its switch. Off stops new chats only: it never moves the
/// default and never touches an open chat.
struct SettingsConnectionStrip: View {
  enum Role { case none, isDefault, confirm }

  let connections: SettingsAgentConnections
  @ObservedObject var writer: SettingsConnectionWriter
  let syncService: SyncService
  let id: String
  let name: String
  var role: Role = .none
  /// The row above has the "Default" tag, so the line doesn't repeat it.
  var taggedAbove = false
  /// It can't run here at all, so there is nothing to turn on.
  var problem: String?
  /// Why it can't be the default now. The button stays and says so.
  var defaultBlocked: String?
  var busy = false
  /// Lines the strip up with the text of the row above it.
  var leading: CGFloat = ADEKit.inset + 44
  var onMakeDefault: (() -> Void)?
  var onStopUsing: (() -> Void)?
  var onRetry: (() -> Void)?
  @Environment(\.dynamicTypeSize) private var textSize
  @State private var explaining: String?

  private var on: Bool { connections.isOn(id) && problem == nil }
  private var locked: Bool { connections.lockedReason != nil || writer.saving || busy }

  private var status: (text: String, color: Color) {
    switch role {
    case .confirm: return (problem != nil ? "Default can't start" : on ? "Confirm default" : "Default is off", ADEColor.warningText)
    case .isDefault:
      if problem != nil { return ("Default can't start", ADEColor.warningText) }
      if !on { return ("Default is off", ADEColor.warningText) }
      return taggedAbove ? ("On for new chats", ADEColor.textSecondary)
        : (connections.onCloud ? "New Cloud chats" : "Default", ADEColor.accentText)
    case .none: return (on ? "On for new chats" : "Off for new chats", ADEColor.textSecondary)
    }
  }

  private var note: String? {
    if let problem { return problem }
    if role == .confirm {
      return on ? "This key changed after you made it the default. New chats wait until you confirm it."
        : "This key changed and is off. Turn it on and confirm it, or choose another default. Existing chats can continue."
    }
    if !on {
      return "New chats on \(connections.scopeName) can't use it. Chats that already use it can continue."
        + (role == .isDefault ? " New chats wait until you turn it on or choose another default." : "")
    }
    return nil
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 10) {
          statusText
          Spacer(minLength: 0)
          actions
          connectionToggle
        }
        VStack(alignment: .trailing, spacing: 6) {
          HStack(spacing: 10) {
            statusText
            Spacer(minLength: 0)
            connectionToggle
          }
          actions
        }
      }
      if let note {
        Text(note)
          .font(.caption)
          .foregroundStyle(ADEColor.textMuted)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .padding(.leading, leading)
    .padding(.trailing, ADEKit.inset)
    .padding(.bottom, 11)
    .frame(maxWidth: .infinity, alignment: .leading)
    .alert("\(name) can't be the default now", isPresented: Binding(get: { explaining != nil }, set: { if !$0 { explaining = nil } })) {
      if let onRetry { Button("Retry", action: onRetry) }
      Button(onRetry == nil ? "OK" : "Cancel", role: .cancel) {}
    } message: {
      Text(explaining ?? "")
    }
  }

  private var statusText: some View {
    Text(status.text)
      .font(.footnote.weight(.medium))
      .foregroundStyle(status.color)
      .modifier(KeyRowText())
  }

  private var actions: some View {
    let layout = textSize >= .xxLarge
      ? AnyLayout(VStackLayout(alignment: .trailing, spacing: 6))
      : AnyLayout(HStackLayout(spacing: 10))
    return layout {
      if let onStopUsing, role != .none {
        Button("Stop using", action: onStopUsing)
          .buttonStyle(ADEKitButtonStyle(adaptive: true))
          .fixedSize(horizontal: textSize < .xxLarge, vertical: true)
          .disabled(locked)
          .accessibilityLabel("Stop using \(name) for new chats")
      }
      if let onMakeDefault, role != .isDefault {
        let reason = problem ?? defaultBlocked ?? (on ? nil : "Turn it on to make it the default.")
        Button(role == .confirm ? "Confirm" : "Make default") {
          if let reason { explaining = reason } else { onMakeDefault() }
        }
        .buttonStyle(ADEKitButtonStyle(adaptive: true))
        .fixedSize(horizontal: textSize < .xxLarge, vertical: true)
        .opacity(reason == nil ? 1 : 0.5)
        .disabled(locked)
        .accessibilityLabel(role == .confirm ? "Confirm \(name) as the default for new chats" : "Make \(name) the default for new chats")
        .accessibilityHint(reason ?? "")
      }
    }
  }

  private var connectionToggle: some View {
    Toggle("\(name): on for new chats on \(connections.scopeName)", isOn: Binding(get: { on }, set: { next in
      guard let target = connections.target else { return }
      Task { await writer.save(.enabled(target: target, id: id, enabled: next), using: syncService) }
    }))
    .labelsHidden()
    .tint(ADEColor.accent)
    .disabled(locked || problem != nil)
  }
}

/// One source of the model picker and what it can start with.
struct SettingsConnectionSource: Identifiable {
  struct Option: Identifiable {
    let selection: ConnectionSelection
    let label: String
    var off = false
    var id: String { selection.id }
    /// A key is a choice only as the exact key it is now.
    var confirmed: Bool { selection.matches(selection) }
  }

  let id: String
  let label: String
  var options: [Option]
}

/// The saved API keys one agent uses, as rows with their switch for new chats,
/// and the ways to give it another key.
struct SettingsAgentKeysSection: View {
  let syncService: SyncService
  let agent: ConnectionHarness
  /// The account's key for the computer, or the cloud key. Nil while unknown.
  let machineKey: String?
  let placeName: String
  let machines: [IntegrationMachineOption]
  /// The agent's own accounts and key, alongside saved keys of the same source.
  var ownSources: [SettingsConnectionSource] = []
  /// Which of those new chats start on now, when no saved API key is the default.
  var ownDefaultId: String?
  /// Why no key can be the default now.
  var defaultBlocked: String?
  /// A saved default may be masking independent automatic Cloud billing.
  var cloudKeyMayResume = false
  /// A page with several computers draws its own menu here.
  var placeMenu: AnyView?
  var onToast: ((ADEToastMessage) -> Void)?

  @ObservedObject private var keys = ApiConnectionsStore.shared
  @StateObject private var writer = SettingsConnectionWriter()
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  @State private var editor: SettingsApiConnectionsCard.EditorSheetState?
  @State private var addingSaved = false
  @State private var linking: NativeKeySource?
  /// The key waiting for the person's yes to bill new Cloud chats.
  @State private var confirming: SettingsAgentConnections.Row?
  @State private var clearing: ConnectionSelection?
  @State private var sourcesExpanded = false

  var body: some View {
    let connections = SettingsAgentConnections(agent: agent, machineKey: machineKey, placeName: placeName, machines: machines)
    ADESettingsSection(
      "Saved API keys",
      hint: placeMenu == nil ? "Keys \(agent.label) can use on \(placeName)." : nil,
      symbol: "key",
      tint: .amber,
      trailing: { if let placeMenu { placeMenu } }
    ) {
      notices(connections)
      if AccountService.shared.identity == nil {
        ADESettingsNotice(message: "Sign in to \(Brand.name) to use saved API keys.", tone: .neutral)
      } else if !keys.unsupported {
        ADESettingsRows {
          if keys.loading && !keys.hasLoaded {
            ADESettingsLoadingRow(title: "Loading your keys…")
          }
          ForEach(connections.used) { row in keyRow(row, connections) }
          let saved = connections.addable.count + connections.linkable.count
          if saved > 0 {
            ADESettingsActionRow(title: "Use a saved key here (\(saved))", symbol: "key") { addingSaved = true }
          }
          ADESettingsActionRow(title: "Add API key", symbol: "plus.circle.fill") { editor = .create }
        }
        firstChoices(connections)
      }
    }
    .environment(\.adaptiveSettingsText, true)
    .settingsConnectionsLoad(syncService)
    .sheet(item: $editor) { state in
      SettingsApiConnectionEditorSheet(
        existing: state.existing,
        link: state.link,
        agent: agent,
        syncService: syncService,
        machines: machines,
        onSaved: { saved, isNew in
          ADEHaptics.success()
          onToast?(ADEToastMessage(text: isNew ? "Added \(saved.name)" : "Saved \(saved.name)"))
        },
        onDeleted: { onToast?(ADEToastMessage(text: "Removed \($0.name)")) }
      )
      .presentationDetents([.large])
    }
    .sheet(isPresented: $addingSaved, onDismiss: {
      // One sheet at a time: the link's form opens when this one is gone.
      if let source = linking { editor = .link(source) }
      linking = nil
    }) {
      SettingsSavedKeySheet(
        syncService: syncService, agent: agent, machineKey: machineKey, placeName: placeName, machines: machines,
        onLink: { linking = $0 },
        onAdded: { onToast?(ADEToastMessage(text: "\(agent.label) can use \($0.name)")) }
      )
    }
    .alert(
      "Use \(confirming?.name ?? "this key") for new Cloud chats?",
      isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } }),
      presenting: confirming
    ) { row in
      Button("Use for new Cloud chats") { makeDefault(row, connections, billed: true) }
      Button("Cancel", role: .cancel) {}
    } message: { row in
      Text("New \(agent.label) chats on \(Brand.cloudName) use this key, even when a subscription is signed in. \(row.cloudBilling) Existing chats, Scouts, Lead chats and automations keep their own choice.")
    }
    .alert("Clear the Cloud default?", isPresented: Binding(get: { clearing != nil }, set: { if !$0 { clearing = nil } }), presenting: clearing) { saved in
      Button("Clear default") {
        guard connections.onCloud, connections.apiDefault == saved else {
          writer.error = "The default changed. Review it again."
          return
        }
        Task { await writer.clearSharedDefault(connections, using: syncService) }
      }
      Button("Cancel", role: .cancel) {}
    } message: { _ in
      Text("If automatic billing is on for the provider’s Cloud key, new chats will use it. Clearing the default won’t turn billing on or off. Existing chats keep their choice.")
    }
  }

  @ViewBuilder
  private func notices(_ connections: SettingsAgentConnections) -> some View {
    if let error = writer.error {
      SettingsKeyRetry(message: error, tone: .crit, action: reloadKeys, dismiss: { writer.error = nil })
    } else if let error = keys.loadError ?? keys.preferencesError {
      SettingsKeyRetry(message: error, tone: .warn, action: reloadKeys)
    }
    if connections.apiDefault != nil, connections.apiDefaultRow == nil, keys.hasLoaded, keys.loadError == nil, connections.lockedReason == nil {
      ADESettingsNotice(
        message: "The key new chats were set to use isn't available anymore. New chats wait until you choose another default.",
        tone: .warn,
        actionTitle: "Clear default",
        action: { clearDefault(connections) }
      )
    }
  }

  /// Reload the choices only. A replacement key needs a fresh decision.
  private func reloadKeys() {
    writer.error = nil
    Task { await keys.load(using: syncService, force: true) }
  }

  private func keyRow(_ row: SettingsAgentConnections.Row, _ connections: SettingsAgentConnections) -> some View {
    let item = row.item
    let isDefault = row.isChoice(connections.apiDefault)
    let needsRevision = item.revision.map(ApiConnectionValidation.isRowRevision) != true
      && row.problem == nil && defaultBlocked == nil && connections.isOn(row.connectionId)
    return VStack(alignment: .leading, spacing: 0) {
      Button { editor = .edit(item) } label: {
        HStack(spacing: 12) {
          SettingsApiFormatBadge(formatId: item.format, baseUrl: item.baseUrl, size: 32)
            .opacity(row.problem == nil && connections.isOn(row.connectionId) ? 1 : 0.55)
          VStack(alignment: .leading, spacing: 2) {
            Text(row.name)
              .font(.subheadline.weight(.semibold))
              .foregroundStyle(ADEColor.textPrimary)
              .modifier(KeyRowText())
              .truncationMode(.middle)
              .privacySensitive()
            Text(settingsApiKeySubtitle(item, masked: streamerMode)
              + " · \(row.models.count == 1 ? "1 model" : "\(row.models.count) models")"
              + (item.keyTail != nil && row.plan == nil ? " · Billed per use" : "")
              + (row.chatOnly ? " · Chat only" : ""))
              .font(.footnote)
              .foregroundStyle(ADEColor.textSecondary)
              .modifier(KeyRowText())
              .truncationMode(.middle)
          }
          Spacer(minLength: 8)
          ADESettingsChevron()
        }
        .padding(.horizontal, ADEKit.inset)
        .padding(.top, 11)
        .padding(.bottom, connections.offered ? 8 : 11)
        .contentShape(Rectangle())
      }
      .buttonStyle(ADEKitRowButtonStyle())
      .accessibilityHint("Edits this key")
      if connections.offered {
        SettingsConnectionStrip(
          connections: connections,
          writer: writer,
          syncService: syncService,
          id: row.connectionId,
          name: row.name,
          role: !isDefault ? .none : connections.apiDefaultStale ? .confirm : .isDefault,
          problem: row.problem,
          defaultBlocked: needsRevision ? SettingsApiKeyCopy.unverified : defaultBlocked,
          onMakeDefault: { if connections.onCloud { confirming = row } else { makeDefault(row, connections) } },
          onStopUsing: isDefault && connections.canClearKeyDefault ? { clearDefault(connections) } : nil,
          onRetry: needsRevision ? reloadKeys : nil
        )
      } else if let problem = row.problem {
        Text(problem)
          .font(.caption)
          .foregroundStyle(ADEColor.textMuted)
          .padding(.leading, ADEKit.inset + 44)
          .padding(.trailing, ADEKit.inset)
          .padding(.bottom, 11)
      }
    }
  }

  /// A default is the person's yes to bill the key as it is now, so its
  /// revision goes with it.
  private func makeDefault(_ row: SettingsAgentConnections.Row, _ connections: SettingsAgentConnections, billed: Bool = false) {
    guard let target = connections.target, billed == connections.onCloud, connections.lockedReason == nil,
          defaultBlocked == nil, connections.isOn(row.connectionId), row.problem == nil,
          connections.used.contains(where: { $0.problem == nil && $0.selection.matches(row.selection) }) else {
      writer.error = defaultBlocked ?? "The key changed. Review it before making it the default."
      return
    }
    let selection = row.selection
    guard selection.keyVersion != nil else { return }
    Task {
      if await writer.save(.default(target: target, selection: selection, forNewChats: true), using: syncService) {
        onToast?(ADEToastMessage(text: "New \(agent.label) chats on \(placeName) use \(row.name)"))
      }
    }
  }

  private func clearDefault(_ connections: SettingsAgentConnections) {
    if connections.onCloud && cloudKeyMayResume {
      clearing = connections.apiDefault
    } else {
      Task { await writer.clearSharedDefault(connections, using: syncService) }
    }
  }

  // MARK: Picker preferences

  /// A tab can prefer a different key even when the default uses this source.
  private func otherSources(_ connections: SettingsAgentConnections) -> [SettingsConnectionSource] {
    var sources = ownSources
    for row in connections.used where row.problem == nil {
      let option = SettingsConnectionSource.Option(selection: row.selection, label: row.item.name, off: !connections.isOn(row.connectionId))
      if let index = sources.firstIndex(where: { $0.id == row.selection.source }) {
        sources[index].options.append(option)
      } else {
        sources.append(SettingsConnectionSource(id: row.selection.source, label: row.sourceLabel, options: [option]))
      }
    }
    return sources.filter { source in
      if source.options.count > 1 { return true }
      guard let saved = connections.preferred(source.id), let only = source.options.first else { return false }
      return !saved.matches(only.selection) || only.off
    }
  }

  @ViewBuilder
  private func firstChoices(_ connections: SettingsAgentConnections) -> some View {
    let sources = connections.offered ? otherSources(connections) : []
    if !sources.isEmpty {
      ADESettingsRows {
        DisclosureGroup(isExpanded: $sourcesExpanded) {
          ADESettingsDividedRows {
            ForEach(sources) { source in firstChoiceRow(source, connections) }
          }
        } label: {
          VStack(alignment: .leading, spacing: 2) {
            Text(sources.contains(where: { $0.options.contains { $0.id.hasPrefix("account:") } }) ? "Preferred account or key" : "Preferred key")
              .font(.subheadline)
              .foregroundStyle(ADEColor.textPrimary)
            Text("What each source starts with in the model picker. The default doesn't change.")
              .font(.footnote)
              .foregroundStyle(ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
          }
        }
        .disclosureGroupStyle(ADESettingsDisclosureStyle())
      }
    }
  }

  private func firstChoiceRow(_ source: SettingsConnectionSource, _ connections: SettingsAgentConnections) -> some View {
    let saved = connections.preferred(source.id)
    let picked = source.options.first { $0.id == saved?.id }
    // The key changed since. The same choice again confirms it.
    let changed = picked.map { option in saved.map { !$0.matches(option.selection) } ?? false } ?? false
    return ADESettingsRow(title: source.label, sizesControlFirst: false) {
      ADEMenu {
        ForEach(source.options) { option in
          Button {
            guard let target = connections.target else { return }
            Task {
              await writer.save(.default(target: target, selection: option.selection, forNewChats: false), using: syncService)
            }
          } label: {
            // An off connection stays in the list, so nobody has to look for it.
            let label = option.label + (option.off ? " (off)" : "")
            if option.id == picked?.id, !changed { Label(label, systemImage: "checkmark") } else { Text(label) }
          }
          .disabled(option.off || !option.confirmed)
        }
      } label: {
        ADESettingsMenuLabel(text: picked.map { $0.off ? "\($0.label) (off)" : changed ? "Confirm \($0.label)" : $0.label } ?? (saved == nil ? "Not set" : "Not available"))
      }
      .disabled(connections.lockedReason != nil || writer.saving)
      .accessibilityLabel("Preferred choice for \(source.label)")
    }
  }
}

/// `SettingsAgentKeysSection` for a page that is about every computer at once
/// (Copilot, OpenCode): a menu picks whose new chats the switches are for.
struct SettingsAgentKeysAcrossComputers: View {
  let syncService: SyncService
  let agent: ConnectionHarness
  let computers: [SettingsProviderComputer]
  let machines: [IntegrationMachineOption]
  var onToast: ((ADEToastMessage) -> Void)?
  @State private var pickedKey: String?

  private struct Place: Identifiable {
    let id: String
    let name: String
    let symbol: String
  }

  var body: some View {
    let ordered = computers.filter { $0.kind != .cloud && $0.isLive } + computers.filter { $0.kind == .offline }
      + computers.filter { $0.kind == .cloud }
    let places = ordered.compactMap { computer -> Place? in
      let key = computer.kind == .cloud ? IntegrationWhereScope.cloudKey : computer.colorKey
      return key.map { Place(id: $0, name: computer.name, symbol: computer.symbol) }
    }
    // A picked computer that went away is not swapped for another one.
    let place = pickedKey.map { key in places.first { $0.id == key } } ?? places.first
    SettingsAgentKeysSection(
      syncService: syncService,
      agent: agent,
      machineKey: place?.id,
      placeName: place?.name ?? "this computer",
      machines: machines,
      placeMenu: places.count > 1 ? AnyView(menu(places, picked: place)) : nil,
      onToast: onToast
    )
  }

  private func menu(_ places: [Place], picked: Place?) -> some View {
    ADEMenu {
      ForEach(places) { place in
        Button { pickedKey = place.id } label: {
          Label(place.name, systemImage: place.id == picked?.id ? "checkmark" : place.symbol)
        }
      }
    } label: {
      ADESettingsMenuLabel(text: picked?.name ?? "Choose a computer")
    }
    .accessibilityLabel("Computer: \(picked?.name ?? "none")")
  }
}

/// Every saved key this agent is off for. A tap turns the agent on for it. One
/// the agent can't use stays in the list, dimmed, with the reason.
private struct SettingsSavedKeySheet: View {
  let syncService: SyncService
  let agent: ConnectionHarness
  let machineKey: String?
  let placeName: String
  let machines: [IntegrationMachineOption]
  let onLink: (NativeKeySource) -> Void
  let onAdded: (ApiConnectionItem) -> Void

  @ObservedObject private var store = ApiConnectionsStore.shared
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  @Environment(\.dismiss) private var dismiss
  @State private var savingId: String?
  @State private var error: String?

  var body: some View {
    let connections = SettingsAgentConnections(agent: agent, machineKey: machineKey, placeName: placeName, machines: machines)
    let rows = connections.addable
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 16) {
          if let message = error ?? store.loadError ?? store.preferencesError {
            SettingsKeyRetry(message: message, tone: .crit, action: {
              error = nil
              Task { await store.load(using: syncService, force: true) }
            })
          }
          Text("\(agent.label) can then use the key on every computer that has it. It doesn't become the default.")
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
          ADESettingsRows {
            if rows.isEmpty && connections.linkable.isEmpty { ADESettingsRow("No other saved keys") }
            ForEach(connections.linkable) { source in
              SettingsKeyLinkRow(source: source) {
                onLink(source)
                dismiss()
              }
              .disabled(savingId != nil)
            }
            ForEach(rows) { row in
              Button { turnOn(row.item) } label: {
                HStack(spacing: 12) {
                  SettingsApiFormatBadge(formatId: row.item.format, baseUrl: row.item.baseUrl, size: 32)
                  VStack(alignment: .leading, spacing: 2) {
                    Text(row.item.name)
                      .font(.subheadline.weight(.medium))
                      .foregroundStyle(ADEColor.textPrimary)
                      .modifier(KeyRowText())
                    Text(row.problem ?? settingsApiKeySubtitle(row.item, masked: streamerMode))
                      .font(.footnote)
                      .foregroundStyle(ADEColor.textSecondary)
                      .modifier(KeyRowText(lines: row.problem == nil ? 1 : nil))
                      .truncationMode(.middle)
                      .fixedSize(horizontal: false, vertical: true)
                  }
                  Spacer(minLength: 8)
                  if savingId == row.item.id {
                    ProgressView().controlSize(.small)
                  } else if row.problem == nil {
                    Image(systemName: "plus.circle").foregroundStyle(ADEColor.accent)
                  }
                }
                .padding(.horizontal, ADEKit.inset)
                .padding(.vertical, 10)
                .frame(maxWidth: .infinity, minHeight: 54, alignment: .leading)
                .opacity(row.problem == nil ? 1 : 0.6)
                .contentShape(Rectangle())
              }
              .buttonStyle(ADEKitRowButtonStyle())
              .disabled(row.problem != nil || savingId != nil)
            }
          }
        }
        .frame(maxWidth: ADESettingsPageLayout.readingWidth, alignment: .leading)
        .frame(maxWidth: .infinity)
        .padding(16)
      }
      .background(ADEColor.pageBackground.ignoresSafeArea())
      .navigationTitle("Use a saved key")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Cancel") { dismiss() }.disabled(savingId != nil)
        }
      }
    }
    .interactiveDismissDisabled(savingId != nil)
  }

  /// Saves the same key with one more agent. Blank credentials keep the saved
  /// ones, and the revision refuses a key that changed elsewhere.
  private func turnOn(_ item: ApiConnectionItem) {
    guard savingId == nil else { return }
    guard item.revision.map(ApiConnectionValidation.isRowRevision) == true else {
      error = SettingsApiKeyCopy.unverified
      return
    }
    savingId = item.id
    error = nil
    let agents = Set(item.effectiveHarnesses).union([agent])
    let draft = ApiConnectionDraft(
      id: item.id,
      name: item.name,
      format: item.format,
      baseUrl: item.baseUrl,
      whereScope: item.whereScope,
      key: "",
      headers: item.headerNames.map { ApiConnectionHeaderDraft(name: $0, value: "") },
      harnesses: ConnectionHarness.allCases.filter(agents.contains),
      nativeKeyRef: item.nativeKeyRef,
      openCodeConsole: item.openCodeConsole
    )
    Task {
      defer { savingId = nil }
      do {
        let saved = try await store.save(
          draft: draft, models: item.models, modelNicknames: item.modelNicknames,
          testedModel: item.testedModel, revision: item.revision, using: syncService
        )
        ADEHaptics.success()
        onAdded(saved)
        dismiss()
      } catch {
        self.error = apiConnectionFailureMessage(error, fallback: "Couldn’t save this key.", existingConnection: true)
        ADEHaptics.error()
      }
    }
  }
}

// MARK: - API connection rows
private struct SettingsApiFormatBadge: View {
  let formatId: String
  var baseUrl: String = ""
  var size: CGFloat = 36

  private var brand: ADEBrand? {
    if ApiConnectionFormat(rawValue: formatId)?.isAzure == true { return .provider("azure") }
    switch URL(string: baseUrl)?.host?.lowercased() {
    case "opencode.ai": return .provider("opencode")
    case "openrouter.ai": return .provider("openrouter")
    case "api.mistral.ai": return .provider("mistral")
    case "api.groq.com": return .provider("groq")
    case "api.together.xyz": return .provider("together")
    case "generativelanguage.googleapis.com": return .provider("google")
    case "api.anthropic.com": return .provider("anthropic")
    case "api.openai.com": return .provider("openai")
    case "api.deepseek.com": return .provider("deepseek")
    case "api.x.ai": return .provider("grok")
    case "api.moonshot.ai": return .provider("kimi")
    default: return nil
    }
  }

  var body: some View {
    if let brand {
      ADEBrandTile(brand: brand, size: size)
    } else {
      let format = ApiConnectionFormat(rawValue: formatId)
      ADESettingsIconTile(symbol: format?.symbol ?? "powerplug.fill", tint: .slate, size: size)
    }
  }
}

private struct SettingsApiConnectionRow: View {
  let connection: ApiConnectionItem
  let machines: [IntegrationMachineOption]
  var deleting = false
  @SavedSetting(StreamerMode.key) private var streamerMode = false

  private var agentSummary: String {
    let agents = ConnectionHarness.allCases.filter(connection.effectiveHarnesses.contains)
    return agents.isEmpty ? "No agent uses this key yet" : agents.map(\.label).joined(separator: ", ")
  }

  private var modelCountText: String {
    let count = connection.models.count
    return count == 1 ? "1 model" : "\(count) models"
  }

  /// Only a key with a restriction names its computers: every other key is on
  /// all of them.
  private var whereSummary: String? {
    let scope = connection.whereScope
    if scope.isEverywhere || settingsStaleKeyLink(connection) != nil { return nil }
    if scope.whereMode == .only && scope.realMachineKeys.count == 2 {
      let allowed = machines.filter { scope.allowsMachine($0) }
      if allowed.count == 2 { return allowed.map(\.name).joined(separator: " + ") }
    }
    return scope.summary(machines: machines)
  }

  var body: some View {
    HStack(spacing: 12) {
      SettingsApiFormatBadge(formatId: connection.format, baseUrl: connection.baseUrl, size: 32)
      VStack(alignment: .leading, spacing: 3) {
        HStack(spacing: 6) {
          Text(connection.name)
            .font(.subheadline.weight(.medium))
            .foregroundStyle(ADEColor.textPrimary)
            .modifier(KeyRowText())
            .privacySensitive()
          if connection.testedModel != nil {
            Image(systemName: "checkmark.circle.fill")
              .foregroundStyle(ADEColor.success)
              .font(.footnote)
          }
        }
        Text("\(settingsApiKeySubtitle(connection, masked: streamerMode)) · \(modelCountText)")
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
          .modifier(KeyRowText())
          .truncationMode(.middle)
        let stale = settingsStaleKeyLink(connection)
        Text(stale ?? agentSummary)
          .font(.caption)
          .foregroundStyle(stale == nil ? ADEColor.textMuted : ADEColor.warningText)
          .modifier(KeyRowText(lines: stale == nil ? 1 : nil))
          .fixedSize(horizontal: false, vertical: true)
        if let whereSummary {
          Text(whereSummary)
            .font(.caption)
            .foregroundStyle(ADEColor.textMuted)
            .modifier(KeyRowText())
            .truncationMode(.middle)
            .privacySensitive()
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)

      if deleting {
        ProgressView().controlSize(.small)
      } else {
        ADESettingsChevron()
      }
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 11)
    .frame(maxWidth: .infinity, minHeight: 60, alignment: .leading)
    .contentShape(Rectangle())
    .accessibilityElement(children: .combine)
    .accessibilityLabel(accessibilityDescription)
  }

  private var accessibilityDescription: String {
    let parts = [
      connection.name,
      connection.testedModel != nil ? "Tested" : "Untested",
      connection.sourceLabel,
      modelCountText,
      settingsStaleKeyLink(connection) ?? agentSummary,
      whereSummary,
    ]
    return parts.compactMap { $0 }.joined(separator: ", ")
  }
}

// MARK: - Create / Edit API connection sheet

/// The catalog describes what each plan lists, never what a key can buy.
/// Keep the full registry ID even when Zen and Go list the same model.
private struct SettingsConsoleModel: Identifiable {
  let id: String
  let label: String
  let plan: String

  static func choices(_ catalog: CloudModelCatalog?, saved: [String]) -> [Self] {
    let native = catalog?.providers.first { $0.provider == "opencode" }?.models ?? []
    var seen = Set<String>()
    var rows: [Self] = []
    func add(_ id: String, name: String?) {
      guard let source = ApiConnectionValidation.openCodeConsoleModelSource(id),
            let parts = openCodeRegistryParts(id), seen.insert(id).inserted else { return }
      let title = nonEmptyTrimmed(name).flatMap { $0 == id || $0 == "\(source)/\(parts.modelId)" ? nil : $0 }
      rows.append(Self(id: id, label: title ?? parts.modelId, plan: source == "opencode-go" ? "Go plan" : "Zen"))
    }
    for model in native where model.free == nil && model.apiConnectionName == nil {
      add(model.id, name: model.displayName)
    }
    // Editing must not discard a selection if the catalog is offline or changed.
    for id in saved { add(id, name: nil) }
    return rows
  }
}

struct SettingsApiConnectionEditorSheet: View {
  private enum Step: Int {
    case provider = 0
    case connection = 1
    case models = 2
  }

  private enum BusyKind: Equatable {
    case discover
    case test
    case save
    case delete
  }

  private struct EditableHeaderRow: Identifiable, Equatable {
    let id = UUID()
    var name: String
    var value: String
  }

  let existing: ApiConnectionItem?
  let syncService: SyncService
  let machines: [IntegrationMachineOption]
  let onSaved: (ApiConnectionItem, _ isNew: Bool) -> Void
  let onDeleted: (ApiConnectionItem) -> Void

  @ObservedObject private var store = ApiConnectionsStore.shared
  @Environment(\.dismiss) private var dismiss

  @Environment(\.dynamicTypeSize) private var textSize
  @State private var step: Step
  /// The provider picked for a new key. Nil while editing.
  @State private var provider: SettingsApiProvider?
  @State private var providerSearch = ""
  /// Another agent's key, used by reference. The secret stays with that agent.
  @State private var linked: NativeKeySource?
  /// The agent whose page opened the sheet: its own key is no choice there.
  private let agent: ConnectionHarness?
  private let fixedProvider: Bool
  @State private var harnesses: Set<ConnectionHarness>
  /// The API format, address and headers of a known provider.
  @State private var detailsExpanded = false
  @State private var leavingConnection = false
  @State private var name: String
  @State private var createId = UUID().uuidString.lowercased()
  @State private var formatId: String
  @State private var baseUrl: String
  @State private var key: String = ""
  @State private var headers: [EditableHeaderRow]
  @State private var headersExpanded: Bool
  @State private var whereScope: IntegrationWhereScope
  @State private var whereScopeValid = true

  @State private var models: [String]
  @State private var nicknames: SettingsApiModelNicknames
  /// The provider's list for this exact key, address, headers and agents.
  @State private var catalog: ApiConnectionModelCatalog?
  @State private var consoleCatalog: CloudModelCatalog?
  @State private var consoleRead = 0
  @State private var consoleError: String?
  @State private var manualModelInput = ""
  @State private var modelSearchQuery = ""
  @State private var extraChipsLimit = 16
  @State private var selectedTestModel: String
  @State private var testedModel: String?

  @State private var busy: BusyKind?
  @State private var activeTask: Task<Void, Never>?
  @State private var errorMessage: String?
  @State private var confirmDelete = false

  @FocusState private var manualFieldFocused: Bool
  @FocusState private var keyFieldFocused: Bool
  @State private var missingKey = false

  init(
    existing: ApiConnectionItem?,
    /// Another agent's key to use, chosen before the sheet opened.
    link: NativeKeySource? = nil,
    preset: SettingsApiProvider? = nil,
    /// The agent whose page opened the sheet, turned on for a new key.
    agent: ConnectionHarness? = nil,
    syncService: SyncService,
    machines: [IntegrationMachineOption],
    onSaved: @escaping (ApiConnectionItem, _ isNew: Bool) -> Void,
    onDeleted: @escaping (ApiConnectionItem) -> Void
  ) {
    self.existing = existing
    self.agent = agent
    self.syncService = syncService
    self.machines = machines
    self.onSaved = onSaved
    self.onDeleted = onDeleted

    let initial = existing == nil && link == nil ? preset : nil
    fixedProvider = initial != nil
    let source = link ?? existing.flatMap { item in
      item.nativeKeyRef.map { NativeKeySource(nativeKeyRef: $0, whereScope: item.whereScope) }
    }
    let ref = link?.nativeKeyRef
    _linked = State(initialValue: source)
    _provider = State(initialValue: initial ?? ref.flatMap { ref in SettingsApiProvider.all.first { $0.id == ref.providerId } })
    let suggested = initial?.label ?? ref?.providerLabel
    _name = State(initialValue: existing?.name ?? suggested.map { Self.freshName($0) } ?? "")
    _formatId = State(initialValue: existing?.format ?? ref?.format ?? initial?.format.rawValue ?? ApiConnectionFormat.chat.rawValue)
    _baseUrl = State(initialValue: existing?.baseUrl ?? ref?.baseUrl ?? initial?.baseUrl ?? "")
    _headers = State(initialValue: (existing?.headerNames ?? []).map { EditableHeaderRow(name: $0, value: "") })
    _headersExpanded = State(initialValue: !(existing?.headerNames.isEmpty ?? true))
    _step = State(initialValue: existing == nil && link == nil && initial == nil ? .provider : .connection)
    let startAgents = initial == .openCodeConsole ? [ConnectionHarness.opencode] : agent.map { [$0] } ?? []
    _harnesses = State(initialValue: Set(existing?.effectiveHarnesses ?? startAgents.filter { $0 != ref?.nativeHarness }))
    // A new key goes everywhere. A saved restriction stays as it is.
    _whereScope = State(initialValue: source?.whereScope ?? existing?.whereScope ?? .everywhere)
    _models = State(initialValue: existing?.models ?? [])
    _nicknames = State(initialValue: SettingsApiModelNicknames(existing?.modelNicknames ?? [:]))
    _selectedTestModel = State(initialValue: existing?.testedModel ?? existing?.models.first ?? "")
    _testedModel = State(initialValue: existing?.testedModel)
  }

  private var selectedFormat: ApiConnectionFormat? {
    ApiConnectionFormat(rawValue: formatId)
  }

  private var isAzure: Bool {
    selectedFormat?.isAzure ?? formatId.hasPrefix("azure-")
  }

  private var parsedAddress: ApiConnectionValidation.ParsedAddress? {
    ApiConnectionValidation.parseBaseURL(baseUrl)
  }

  private var endpointChanged: Bool {
    guard let existing else { return false }
    return ApiConnectionValidation.normalizedBaseUrlString(baseUrl)
      != ApiConnectionValidation.normalizedBaseUrlString(existing.baseUrl)
      || formatId != existing.format
  }

  private var canKeepSavedKey: Bool {
    linked != nil || existing?.keyTail != nil && !endpointChanged
  }

  private var isWaiting: Bool {
    busy != nil
  }

  /// Every model that at least one chosen agent can use.
  private var discoveredModels: [String] { catalog?.models ?? [] }

  /// The chosen agents the provider doesn't list `modelId` for.
  private func agentsWithout(_ modelId: String) -> [ConnectionHarness] {
    guard let lists = catalog?.modelsByHarness else { return [] }
    return ConnectionHarness.allCases.filter { agent in
      guard harnesses.contains(agent), let ids = lists[agent.rawValue] else { return false }
      return !ids.contains { $0.utf8.elementsEqual(modelId.utf8) }
    }
  }

  /// A key of OpenCode's own Console. OpenCode sets its address, its agent and
  /// its model list, so only the name, the key and the picked models change.
  private var isConsole: Bool { existing == nil ? provider == .openCodeConsole : existing?.openCodeConsole == true }

  private var existingHeaderNamesLower: Set<String> {
    Set((existing?.headerNames ?? []).map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() })
  }

  private var navigationTitleText: String {
    switch step {
    case .provider: return "Add API key"
    case .models: return isConsole ? "Zen and Go models" : "Agents and models"
    case .connection:
      if existing != nil { return "Edit API key" }
      return isConsole ? "Connect OpenCode" : provider?.label ?? "Add API key"
    }
  }

  /// A local server runs on one computer, and an older key can hold a
  /// restriction. Every other key works everywhere, so it asks nothing.
  private var choosesComputers: Bool {
    linked == nil && (parsedAddress?.isLoopback == true || existing.map { !$0.whereScope.isEverywhere } == true)
  }

  /// A refresh may replace a slot. Keep the draft pinned to the original revision.
  private var offeredLinks: [NativeKeySource] {
    guard existing == nil, !isConsole, let provider else { return [] }
    return settingsUnlinkedKeys(store).filter {
      $0.nativeKeyRef.providerId == provider.id && (agent == nil || $0.nativeKeyRef.nativeHarness != agent)
    }
  }

  /// The key as it is now, for the shared compatibility rules.
  private var draftItem: ApiConnectionItem {
    ApiConnectionItem(
      id: existing?.id ?? createId,
      name: name.trimmingCharacters(in: .whitespacesAndNewlines),
      format: formatId,
      baseUrl: baseUrl.trimmingCharacters(in: .whitespacesAndNewlines),
      whereScope: whereScope,
      models: models,
      keyTail: canKeepSavedKey || nonEmptyTrimmed(key) != nil ? "••••" : nil,
      headerNames: headers.map(\.name),
      harnesses: ConnectionHarness.allCases.filter(harnesses.contains),
      nativeKeyRef: linked?.nativeKeyRef,
      openCodeConsole: isConsole ? true : nil
    )
  }

  var body: some View {
    NavigationStack {
      ScrollViewReader { reader in
        ScrollView {
          VStack(alignment: .leading, spacing: 20) {
            if let errorMessage {
              ADESettingsNotice(
                message: errorMessage,
                tone: .crit,
                dismiss: { self.errorMessage = nil }
              )
              .padding(.top, 12)
              .id("editorError")
            }

            switch step {
            case .provider: providerContent
            case .connection: step1Content
            case .models: step2Content
            }
          }
          .frame(maxWidth: ADESettingsPageLayout.readingWidth, alignment: .leading)
          .frame(maxWidth: .infinity)
          .padding(.horizontal, 16)
          .padding(.top, 12)
          .padding(.bottom, 36)
        }
        .onChange(of: errorMessage) { _, error in
          if error != nil { reader.scrollTo("editorError", anchor: .top) }
        }
      }
      .id(step)
      .onChange(of: leavingConnection) { _, leaving in
        guard leaving else { return }
        withAnimation(.snappy(duration: 0.22)) { step = .models }
      }
      // Some providers list other models for each agent.
      .onChange(of: harnesses) { _, _ in
        clearDiscovery()
        errorMessage = nil
      }
      .scrollDismissesKeyboard(.interactively)
      .background(ADEColor.pageBackground.ignoresSafeArea())
      .navigationTitle(navigationTitleText)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          if step == .models || step == .connection && existing == nil && !fixedProvider {
            Button("Back") {
              cancelInFlightIfNotSaving()
              leavingConnection = false
              missingKey = false
              step = step == .models ? .connection : .provider
              errorMessage = nil
            }
            .disabled(busy == .save || busy == .delete)
          } else {
            Button("Cancel") { dismiss() }
              .disabled(busy == .save || busy == .delete)
          }
        }
        ToolbarItem(placement: .confirmationAction) {
          switch step {
          case .provider:
            EmptyView()
          case .connection:
            Button("Next") { proceedToModels() }
              .disabled(isWaiting)
          case .models:
            Button(busy == .save ? "Saving…" : "Save") {
              runSave()
            }
            .disabled(isWaiting || (isConsole && models.isEmpty && (consoleCatalog == nil || consoleError != nil)))
          }
        }
      }
    }
    .environment(\.adaptiveSettingsText, true)
    .interactiveDismissDisabled(busy == .save || busy == .delete)
    .onDisappear {
      activeTask?.cancel()
      activeTask = nil
    }
    .alert(
      SettingsApiKeyCopy.removeTitle(existing),
      isPresented: $confirmDelete
    ) {
      Button(linked == nil ? "Delete" : "Remove link", role: .destructive) { runDelete() }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text(SettingsApiKeyCopy.deleteMessage(existing))
    }
  }

  // MARK: Step 1 — Connection details

  // iOS can interpret a populated secure field leaving the screen as a
  // successful login. Empty the control first, keeping the draft for Back.
  private func credentialField(_ value: Binding<String>) -> Binding<String> {
    Binding(
      get: { leavingConnection ? "" : value.wrappedValue },
      set: { if !leavingConnection { value.wrappedValue = $0 } }
    )
  }

  /// Who made the key. It sets the address and the API format, so most people
  /// only paste the key.
  @ViewBuilder
  private var providerContent: some View {
    let query = providerSearch.trimmingCharacters(in: .whitespacesAndNewlines)
    let choices = SettingsApiProvider.all.filter { option in
      if option == .openCodeConsole, let agent, agent != .opencode { return false }
      return query.isEmpty || [option.label, option.id, option.hint, option.detail].contains { $0.localizedCaseInsensitiveContains(query) }
    }
    ADESettingsSection("Choose a provider") {
      SettingsConnectionSearchField(placeholder: "Search providers", text: $providerSearch, clearLabel: "Clear provider search")
      ADESettingsRows {
        if choices.isEmpty {
          ADESettingsRow("No matching providers")
        }
        ForEach(choices) { option in
          Button { choose(option) } label: {
            HStack(spacing: 12) {
              SettingsApiFormatBadge(formatId: option.format.rawValue, baseUrl: option.baseUrl, size: 32)
              VStack(alignment: .leading, spacing: 2) {
                Text(option.label)
                  .font(.subheadline.weight(.medium))
                  .foregroundStyle(ADEColor.textPrimary)
                Text(option.detail)
                  .font(.footnote)
                  .foregroundStyle(ADEColor.textSecondary)
              }
              .modifier(KeyRowText())
              Spacer(minLength: 8)
              ADESettingsChevron()
            }
            .padding(.horizontal, ADEKit.inset)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, minHeight: 54, alignment: .leading)
            .accessibilityElement(children: .combine)
          }
          .buttonStyle(ADEKitRowButtonStyle())
        }
      }
    }
  }

  private func choose(_ option: SettingsApiProvider) {
    ADEHaptics.light()
    if provider != option {
      if provider == .openCodeConsole || option == .openCodeConsole {
        harnesses = option == .openCodeConsole ? [.opencode] : Set(agent.map { [$0] } ?? [])
      }
      let suggested = provider.map { name == freshName($0.label) } ?? false
      if name.isEmpty || suggested { name = option.baseUrl.isEmpty ? "" : freshName(option.label) }
      provider = option
      headers = []
      headersExpanded = false
      detailsExpanded = false
      let choices = offeredLinks
      use(choices.count == 1 ? choices.first : nil)
    }
    step = .connection
  }

  /// Between another agent's saved key and a pasted one. Nothing is linked by
  /// itself: the person still chooses the agents and saves.
  private func use(_ source: NativeKeySource?) {
    linked = source
    formatId = source?.nativeKeyRef.format ?? provider?.format.rawValue ?? formatId
    baseUrl = source?.nativeKeyRef.baseUrl ?? provider?.baseUrl ?? baseUrl
    if let source {
      headers = []
      if let own = source.nativeKeyRef.nativeHarness { harnesses.remove(own) }
    }
    resetEndpointDetails()
    whereScope = source?.whereScope ?? whereScope
  }

  private func freshName(_ label: String) -> String { Self.freshName(label) }

  /// A second key of one provider needs its own name in the model picker.
  private static func freshName(_ label: String) -> String {
    let taken = Set(ApiConnectionsStore.shared.connections.map { $0.name.lowercased() })
    guard taken.contains(label.lowercased()) else { return label }
    return (2...).lazy.map { "\(label) \($0)" }.first { !taken.contains($0.lowercased()) } ?? label
  }

  @ViewBuilder
  private var step1Content: some View {
    let choices = offeredLinks
    if existing == nil && (!choices.isEmpty || linked != nil) {
      ADESettingsRows {
        ADESettingsRow(title: "Key source") {
          Menu {
            Button("Paste a new key") { if linked != nil { use(nil) } }
            ForEach(choices) { source in
              Button {
                if linked != source { use(source) }
              } label: {
                if linked == source {
                  Label(source.nativeKeyRef.linkedKeyLabel, systemImage: "checkmark")
                } else {
                  Text(source.nativeKeyRef.linkedKeyLabel)
                }
              }
            }
          } label: {
            ADESettingsMenuLabel(text: linked.map { choices.contains($0) ? $0.nativeKeyRef.linkedKeyLabel : "Choose again" } ?? "Paste a new key")
          }
          .disabled(isWaiting)
        }
      }
    }

    ADESettingsSection("Connection", hint: linked != nil ? nil : isConsole
      ? "One Console key works for Go (subscription) and Zen (pay as you go)."
      : endpointChanged
      ? "Enter your key again for the new address."
      : "Your key is encrypted in your account vault.") {
      ADESettingsRows {
        if linked == nil {
          VStack(alignment: .leading, spacing: 6) {
            Text(parsedAddress?.isLoopback == true && selectedFormat != .responses ? "API key (optional)" : "API key")
              .font(.footnote.weight(.medium))
              .foregroundStyle(ADEColor.textSecondary)
            SecureField(
              "",
              text: credentialField($key),
              prompt: Text(keyPlaceholder).foregroundStyle(ADEColor.textMuted)
            )
            .font(.system(.footnote, design: .monospaced))
            .foregroundStyle(ADEColor.textPrimary)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled(true)
            .accessibilityLabel("API key")
            .focused($keyFieldFocused)
            .onChange(of: key) { _, _ in
              missingKey = false
              clearDiscovery()
              testedModel = nil
              errorMessage = nil
            }
            if missingKey {
              Text("Enter your API key.")
                .font(.footnote.weight(.medium))
                .foregroundStyle(ADEColor.danger)
            }
            if let provider, let link = provider.keyUrl {
              Link(destination: link) {
                Label("Get a key from \(provider.label)", systemImage: "arrow.up.right")
                  .font(.footnote.weight(.medium))
                  .padding(.top, 5)
                  .frame(minHeight: 44)
                  .contentShape(Rectangle())
              }
              .tint(ADEColor.accent)
            }
          }
          .padding(.horizontal, ADEKit.inset)
          .padding(.top, 11)
          .padding(.bottom, 11)
        }

        VStack(alignment: .leading, spacing: 6) {
          Text("Name")
            .font(.footnote.weight(.medium))
            .foregroundStyle(ADEColor.textSecondary)
          TextField("e.g. My gateway", text: $name)
            .font(.subheadline)
            .foregroundStyle(ADEColor.textPrimary)
            .autocorrectionDisabled(true)
            .accessibilityLabel("Name")
            .onChange(of: name) { _, _ in
              errorMessage = nil
            }
        }
        .padding(.horizontal, ADEKit.inset)
        .padding(.vertical, 11)
      }
    }

    if let linked {
      if let stale = existing.flatMap(settingsStaleKeyLink) {
        ADESettingsNotice(message: stale, tone: .crit)
      } else {
        ADESettingsRows {
          if existing != nil {
            ADESettingsRow("Key source", hint: linked.nativeKeyRef.linkedKeyLabel)
          }
          ADESettingsRow("Computers", hint: linked.whereScope.summary(machines: machines))
        }
      }
    } else if !isConsole && provider?.kind == .hosted {
      ADESettingsRows {
        DisclosureGroup(isExpanded: $detailsExpanded) {
          ADESettingsDividedRows { endpointRows }
        } label: {
          VStack(alignment: .leading, spacing: 2) {
            Text("Address and headers")
              .font(.subheadline)
              .foregroundStyle(ADEColor.textPrimary)
            Text(parsedAddress?.host ?? "Check the address")
              .font(.footnote)
              .foregroundStyle(parsedAddress == nil ? ADEColor.warningText : ADEColor.textSecondary)
              .modifier(KeyRowText())
              .truncationMode(.middle)
          }
        }
        .disclosureGroupStyle(ADESettingsDisclosureStyle())
      }
    } else if !isConsole {
      ADESettingsSection("Address") {
        ADESettingsRows { endpointRows }
      }
    }

    if choosesComputers {
      ADESettingsSection(
        "Computers",
        hint: parsedAddress?.isLoopback == true
          ? "Choose the computer that runs this server."
          : "This key keeps the computers you chose before."
      ) {
        if parsedAddress?.isPrivate == true && whereScope.allowsCloud {
          ADESettingsNotice(
            message: "\(Brand.cloudName) can't reach a server on your computer.",
            tone: .warn,
            actionTitle: "Exclude \(Brand.cloudName)",
            action: excludeCloudFromWhereScope
          )
        }

        SettingsMcpComputersGrid(
          machines: machines,
          scope: whereScope,
          disabled: isWaiting,
          showsVaultSecurityHint: false,
          commitStyle: .immediate,
          onValidityChange: { whereScopeValid = $0 }
        ) { next in
          whereScope = next
          errorMessage = nil
        }
      }
    } else if linked == nil {
      ADESettingsNotice(
        message: machines.contains(where: \.keptSeparate)
          ? "Works on all your computers and \(Brand.cloudName). Computers you keep separate don't get it."
          : "Works on all your computers and \(Brand.cloudName).",
        tone: .neutral
      )
    }

    if existing != nil {
      ADESettingsRows {
        ADESettingsActionRow(
          title: linked != nil ? (busy == .delete ? "Removing link…" : "Remove link") : busy == .delete ? "Deleting key…" : "Delete key",
          symbol: "trash",
          destructive: true,
          disabled: isWaiting
        ) {
          confirmDelete = true
        }
      }
    }
  }

  /// At accessibility sizes, give the text field or selected model the full row.
  private var fieldLayout: AnyLayout {
    textSize.isAccessibilitySize
      ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
      : AnyLayout(HStackLayout(spacing: 8))
  }

  /// The API format, the address and the headers, as rows of one card.
  @ViewBuilder
  private var endpointRows: some View {
    fieldLayout {
      Text("API format")
        .font(.subheadline)
        .foregroundStyle(ADEColor.textPrimary)
      if !textSize.isAccessibilitySize { Spacer(minLength: 8) }
      ADEMenu {
        ForEach(ApiConnectionFormat.allCases) { option in
          Button {
            switchFormat(to: option)
          } label: {
            if option.rawValue == formatId {
              Label(option.label, systemImage: "checkmark")
            } else {
              Text(option.label)
            }
          }
        }
      } label: {
        ADESettingsMenuLabel(text: selectedFormat == .chat ? "OpenAI-compatible" : selectedFormat?.shortLabel ?? "Change")
      }
      .accessibilityLabel("API format: \(selectedFormat?.label ?? formatId)")
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 11)

    VStack(alignment: .leading, spacing: 6) {
      Text("Base URL")
        .font(.footnote.weight(.medium))
        .foregroundStyle(ADEColor.textSecondary)
      TextField(
        "",
        text: $baseUrl,
        prompt: Text(verbatim: selectedFormat?.exampleBaseUrl ?? "https://api.example.com/v1")
          .foregroundStyle(ADEColor.textMuted)
      )
      .font(.system(.footnote, design: .monospaced))
      .foregroundStyle(ADEColor.textPrimary)
      .keyboardType(.URL)
      .textContentType(.URL)
      .textInputAutocapitalization(.never)
      .autocorrectionDisabled(true)
      .onChange(of: baseUrl) { oldValue, newValue in
        handleBaseUrlChange(from: oldValue, to: newValue)
      }

      baseUrlGuidanceLine
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 11)

    VStack(alignment: .leading, spacing: 10) {
      Button {
        withAnimation(.snappy(duration: 0.2)) {
          headersExpanded.toggle()
        }
      } label: {
        HStack(spacing: 8) {
          Text(headers.isEmpty ? "Custom headers" : "Custom headers (\(headers.count))")
            .font(.subheadline.weight(.medium))
            .foregroundStyle(ADEColor.textPrimary)
          Spacer(minLength: 8)
          Image(systemName: headersExpanded ? "chevron.up" : "chevron.down")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(ADEColor.textMuted)
        }
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)

      if headersExpanded {
        if headers.isEmpty {
          Text("Optional extra headers sent on every request (for example, organization or API version headers).")
            .font(.caption)
            .foregroundStyle(ADEColor.textMuted)
            .fixedSize(horizontal: false, vertical: true)
        } else {
          VStack(alignment: .leading, spacing: 10) {
            ForEach($headers) { $row in
              headerEditorRow($row)
            }
          }
        }

        Button {
          headers.append(EditableHeaderRow(name: "", value: ""))
          missingKey = false
          headersExpanded = true
          clearDiscovery()
          testedModel = nil
          errorMessage = nil
        } label: {
          Label("Add header", systemImage: "plus")
        }
        .buttonStyle(ADEKitButtonStyle(adaptive: true))
        .disabled(isWaiting || headers.count >= ApiConnectionValidation.maxHeadersCount)
      }
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 11)
  }

  private var keyPlaceholder: String {
    if canKeepSavedKey {
      return "Leave blank to keep the saved key"
    }
    return parsedAddress?.isLoopback == true && selectedFormat != .responses ? "Optional for localhost" : "Paste your API key"
  }

  @ViewBuilder
  private var baseUrlGuidanceLine: some View {
    let trimmed = baseUrl.trimmingCharacters(in: .whitespacesAndNewlines)
    if let address = parsedAddress {
      if address.canCheckOnServer {
        Label("You can load and test models from your phone.", systemImage: "checkmark.shield")
          .font(.caption)
          .foregroundStyle(ADEColor.successText)
      } else {
        Label("On your computer. Choose which one below.", systemImage: "laptopcomputer")
          .font(.caption)
          .foregroundStyle(ADEColor.warningText)
      }
    } else if !trimmed.isEmpty {
      Text("Use a public HTTPS hostname and base path such as /v1. For a local server, use localhost, 127.0.0.1 or [::1].")
        .font(.caption)
        .foregroundStyle(ADEColor.textMuted)
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  private func headerEditorRow(_ row: Binding<EditableHeaderRow>) -> some View {
    let lowerName = row.wrappedValue.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let keepSaved = !endpointChanged && !lowerName.isEmpty && existingHeaderNamesLower.contains(lowerName)
    return VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 8) {
        TextField("Header name", text: row.name)
          .font(.system(.footnote, design: .monospaced))
          .foregroundStyle(ADEColor.textPrimary)
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled(true)
          .padding(.horizontal, 10)
          .frame(minHeight: 44)
          .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
          .onChange(of: row.wrappedValue.name) { _, _ in
            clearDiscovery()
            testedModel = nil
            errorMessage = nil
          }

        Button {
          let targetId = row.wrappedValue.id
          headers.removeAll { $0.id == targetId }
          clearDiscovery()
          testedModel = nil
          errorMessage = nil
        } label: {
          Image(systemName: "minus.circle.fill")
            .font(.body)
            .foregroundStyle(ADEColor.textMuted)
            .frame(width: 44, height: 44)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Remove header \(row.wrappedValue.name.isEmpty ? "" : row.wrappedValue.name)")
      }

      SecureField(
        "",
        text: credentialField(row.value),
        prompt: Text(keepSaved ? "Leave blank to keep saved value" : "Header value").foregroundStyle(ADEColor.textMuted)
      )
      .font(.system(.footnote, design: .monospaced))
      .foregroundStyle(ADEColor.textPrimary)
      .textInputAutocapitalization(.never)
      .autocorrectionDisabled(true)
      .padding(.horizontal, 10)
      .frame(minHeight: 44)
      .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
      .onChange(of: row.wrappedValue.value) { _, _ in
        clearDiscovery()
        testedModel = nil
        errorMessage = nil
      }
    }
  }

  // MARK: Step 2 — Models & Test

  @ViewBuilder
  private var step2Content: some View {
    // The service lists and tests only a key it was given, never another agent's.
    let canCheck = linked == nil && !isConsole && parsedAddress?.canCheckOnServer == true
    let selectedSet = Set(models)
    let needle = modelSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let filteredDiscovered = needle.isEmpty
      ? discoveredModels
      : discoveredModels.filter { $0.lowercased().contains(needle) }
    let visibleDiscovered = Array(filteredDiscovered.prefix(100))
    let visibleSet = Set(visibleDiscovered)
    let extraSelected = models.filter { !visibleSet.contains($0) }
    let effectiveTestModel = selectedSet.contains(selectedTestModel) ? selectedTestModel : (models.first ?? "")

    // Connection summary strip
    HStack(spacing: 12) {
      SettingsApiFormatBadge(formatId: formatId, baseUrl: baseUrl, size: 36)
      VStack(alignment: .leading, spacing: 3) {
        Text(name.trimmingCharacters(in: .whitespacesAndNewlines))
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(textSize.isAccessibilitySize ? nil : 2)
          .truncationMode(.middle)
          .fixedSize(horizontal: false, vertical: true)
          .privacySensitive()
        HStack(spacing: 6) {
          if let host = parsedAddress?.host {
            Text(host)
              .font(.system(.caption, design: .monospaced))
              .foregroundStyle(ADEColor.textSecondary)
              .modifier(KeyRowText())
              .truncationMode(.middle)
          }
          if !whereScope.isEverywhere {
            Text("·")
              .foregroundStyle(ADEColor.textMuted)
            Text(whereScope.summary(machines: machines))
              .font(.caption)
              .foregroundStyle(ADEColor.textSecondary)
              .modifier(KeyRowText())
          }
        }
      }
      Spacer(minLength: 0)
    }
    .padding(ADEKit.inset)
    .adeKitCard(padding: nil)

    if !isConsole {
      ADESettingsSection(
        "Agents",
        hint: harnesses.isEmpty ? "Choose at least one agent." : nil
      ) {
        SettingsApiKeyAgents(item: draftItem, selected: $harnesses, disabled: isWaiting)
      }
    }

    // Discover models (public HTTPS, non-Azure)
    if !isAzure && linked == nil && !isConsole {
      if canCheck {
        ADESettingsSection(
          "Available models",
          hint: harnesses.isEmpty ? "Turn on an agent first."
            : discoveredModels.isEmpty ? "Load your provider’s list or enter a model ID below." : "\(models.count) selected",
          trailing: {
            Button {
              runDiscoverModels()
            } label: {
              HStack(spacing: 5) {
                if busy == .discover {
                  ProgressView().controlSize(.mini)
                }
                Text(busy == .discover ? "Loading…" : discoveredModels.isEmpty ? "Load models" : "Refresh")
              }
            }
            .buttonStyle(ADEKitButtonStyle(adaptive: true))
            .disabled(isWaiting || harnesses.isEmpty)
          }
        ) {
          if !discoveredModels.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
              if discoveredModels.count > 6 {
                SettingsConnectionSearchField(
                  placeholder: "Search \(discoveredModels.count) models",
                  text: $modelSearchQuery,
                  clearLabel: "Clear model search"
                )
              }

              if visibleDiscovered.isEmpty {
                ADESettingsRows {
                  ADESettingsRow(
                    "No matches for “\(modelSearchQuery)”",
                    hint: "Try another term or enter a model ID manually below."
                  )
                }
              } else {
                LazyVStack(alignment: .leading, spacing: 0) {
                  ForEach(Array(visibleDiscovered.enumerated()), id: \.element) { idx, modelId in
                    if idx > 0 { ADESettingsHairline() }
                    discoveredModelRow(modelId: modelId, isSelected: selectedSet.contains(modelId))
                  }
                }
                .adeKitCard(padding: nil)

                if filteredDiscovered.count > 100 {
                  Text("Showing 100 of \(filteredDiscovered.count) models. Search to narrow the list.")
                    .font(.caption)
                    .foregroundStyle(ADEColor.textMuted)
                }
              }
            }
          }
        }
      } else {
        ADESettingsNotice(
          message: "For a local server, enter the model IDs manually.",
          tone: .neutral
        )
      }
    }

    if isConsole {
      consoleModels
    } else {
      manualModels(extraSelected)
    }

    if !models.isEmpty {
      SettingsApiModelNicknamesSection(models: models, nicknames: nicknames, disabled: isWaiting)
    }

    if canCheck && !harnesses.isEmpty && !models.isEmpty {
      testSection(effectiveTestModel)
    }
  }

  private var consoleModels: some View {
    let choices = SettingsConsoleModel.choices(consoleCatalog, saved: existing?.models ?? [])
    let query = modelSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    let matches = choices.filter {
      query.isEmpty || $0.label.localizedCaseInsensitiveContains(query)
        || $0.id.localizedCaseInsensitiveContains(query) || $0.plan.localizedCaseInsensitiveContains(query)
    }
    let selected = Set(models)
    return ADESettingsSection("Models", hint: choices.isEmpty ? nil : "Zen bills by usage. Go requires a Go plan.") {
      if let consoleError {
        SettingsKeyRetry(message: consoleError, tone: .warn, action: { consoleRead += 1 })
      } else if consoleCatalog == nil {
        ADESettingsLoadingRow(title: "Loading Zen and Go models…")
      }
      if !choices.isEmpty {
        SettingsConnectionSearchField(placeholder: "Search Zen and Go", text: $modelSearchQuery, clearLabel: "Clear search")
        ADESettingsRows {
          if matches.isEmpty {
            ADESettingsRow("No matching models")
          }
          ForEach(matches) { option in
            discoveredModelRow(modelId: option.id, isSelected: selected.contains(option.id), title: "\(option.plan) · \(option.label)")
          }
        }
      }
    }
    .task(id: consoleRead) {
      consoleError = nil
      if consoleRead == 0, AccountCloudLaunchStore.shared.catalogError == nil,
         let cached = AccountCloudLaunchStore.shared.catalog {
        consoleCatalog = cached
      } else {
        consoleCatalog = nil
        #if DEBUG
        if store.previewing {
          consoleCatalog = ApiConnectionPreview.consoleCatalog
          return
        }
        #endif
        // Only read DAEX's native catalog. No request goes to the provider.
        let result = try? await syncService.cloudServerClient()?.modelCatalog()
        guard !Task.isCancelled else { return }
        consoleCatalog = result
      }
      if consoleCatalog == nil {
        consoleError = "Couldn’t load the OpenCode model list."
      } else if SettingsConsoleModel.choices(consoleCatalog, saved: []).isEmpty {
        consoleError = "No Zen or Go models are listed."
      }
    }
  }

  private var modelExample: String {
    if isAzure { return "Azure deployment name" }
    switch parsedAddress?.host {
    case "openrouter.ai": return "e.g. openai/gpt-5.2"
    case "api.openai.com": return "e.g. gpt-5.2"
    case "api.anthropic.com": return "e.g. claude-sonnet-4-5"
    default: return "Model ID from your provider"
    }
  }

  private func manualModels(_ extraSelected: [String]) -> some View {
    ADESettingsSection(
      isAzure ? "Azure deployments" : "Enter a model ID",
      hint: isAzure ? "Enter the deployment names from Azure."
        : linked.map { "Enter the IDs of the \($0.nativeKeyRef.providerLabel) models to use." }
    ) {
      VStack(alignment: .leading, spacing: 10) {
        fieldLayout {
          TextField(
            "",
            text: $manualModelInput,
            prompt: Text(modelExample)
              .foregroundStyle(ADEColor.textMuted)
          )
          .font(.system(.footnote, design: .monospaced))
          .foregroundStyle(ADEColor.textPrimary)
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled(true)
          .submitLabel(.done)
          .focused($manualFieldFocused)
          .disabled(isWaiting)
          .padding(.horizontal, 12)
          .frame(minHeight: 44)
          .background(ADEKit.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
          .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
              .strokeBorder(ADEKit.edge, lineWidth: 0.75)
          )
          .onSubmit(addManualModels)

          Button {
            addManualModels()
          } label: {
            Label("Add", systemImage: "plus")
          }
          .buttonStyle(ADEKitButtonStyle(adaptive: true))
          .disabled(isWaiting || manualModelInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }

        if !extraSelected.isEmpty {
          VStack(alignment: .leading, spacing: 8) {
            Text(discoveredModels.isEmpty ? "Selected models (\(models.count))" : "Other selected models (\(extraSelected.count))")
              .font(.caption.weight(.medium))
              .foregroundStyle(ADEColor.textSecondary)

            let chips = textSize >= .xxLarge
              ? AnyLayout(VStackLayout(alignment: .leading, spacing: 6))
              : AnyLayout(LaneChipFlowLayout(spacing: 6, lineSpacing: 6))
            chips {
              ForEach(Array(extraSelected.prefix(extraChipsLimit)), id: \.self) { id in
                Button {
                  updateModels(models.filter { $0 != id })
                } label: {
                  HStack(spacing: 5) {
                    Text(id)
                      .font(.system(.caption, design: .monospaced))
                      .modifier(KeyRowText())
                      .truncationMode(.middle)
                    Image(systemName: "xmark")
                      .font(.system(size: 9.5, weight: .bold))
                  }
                  .foregroundStyle(ADEColor.accentText)
                  .padding(.horizontal, 9)
                  .padding(.vertical, 5)
                  .background(ADEColor.accent.opacity(0.14), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                  .frame(minHeight: 44)
                  .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(isWaiting)
                .accessibilityLabel("Remove \(id)")
              }
            }

            if extraSelected.count > extraChipsLimit {
              Button("Show more (\(extraSelected.count - extraChipsLimit) remaining)") {
                extraChipsLimit += 50
              }
              .buttonStyle(ADEKitButtonStyle(adaptive: true))
              .disabled(isWaiting)
            }
          }
        }
      }
    }
  }

  private func testSection(_ effectiveTestModel: String) -> some View {
    ADESettingsSection(
      "Test key",
      hint: "Your provider may charge for this short prompt."
    ) {
      ADESettingsRows {
        fieldLayout {
          VStack(alignment: .leading, spacing: 2) {
            Text("Model to test")
              .font(.caption.weight(.medium))
              .foregroundStyle(ADEColor.textSecondary)
            SettingsApiConnectionTestModelMenu(
              models: models,
              selected: effectiveTestModel,
              disabled: isWaiting
            ) { id in
              selectedTestModel = id
              errorMessage = nil
            }
            .equatable()
          }
          .frame(maxWidth: .infinity, alignment: .leading)

          Button {
            runTestModel(effectiveTestModel)
          } label: {
            HStack(spacing: 5) {
              if busy == .test {
                ProgressView().controlSize(.mini)
              }
              Text(busy == .test ? "Testing…" : testedModel == effectiveTestModel ? "Test again" : "Test model")
            }
          }
          .buttonStyle(ADEKitButtonStyle(adaptive: true))
          .disabled(isWaiting || effectiveTestModel.isEmpty)
        }
        .padding(.horizontal, ADEKit.inset)
        .padding(.vertical, 11)

        if let verified = testedModel, verified == effectiveTestModel {
          HStack(spacing: 8) {
            Image(systemName: "checkmark.circle.fill")
              .font(.subheadline.weight(.semibold))
              .foregroundStyle(ADEColor.success)
            Text("\(verified) replied")
              .font(.footnote.weight(.semibold))
              .foregroundStyle(ADEColor.successText)
              .modifier(KeyRowText())
              .truncationMode(.middle)
            Spacer(minLength: 0)
          }
          .padding(.horizontal, ADEKit.inset)
          .padding(.vertical, 11)
          .accessibilityElement(children: .combine)
        }
      }
    }
  }

  private func discoveredModelRow(modelId: String, isSelected: Bool, title: String? = nil) -> some View {
    let without = agentsWithout(modelId)
    let note = without.isEmpty ? nil : "Not in \(without.map(\.label).joined(separator: " or "))"
    return Button {
      ADEHaptics.light()
      if isSelected {
        updateModels(models.filter { $0 != modelId })
      } else {
        updateModels(models + [modelId])
      }
    } label: {
      HStack(spacing: 10) {
        Image(systemName: isSelected ? "checkmark.square.fill" : "square")
          .font(.body.weight(.medium))
          .foregroundStyle(isSelected ? ADEColor.accent : ADEColor.textMuted)
        VStack(alignment: .leading, spacing: 2) {
          if let title {
            Text(title)
              .font(.subheadline)
              .foregroundStyle(ADEColor.textPrimary)
              .modifier(KeyRowText())
              .truncationMode(.middle)
          } else {
            SettingsApiModelLabel(id: modelId)
          }
          if let note {
            Text(note)
              .font(.caption)
              .foregroundStyle(ADEColor.textSecondary)
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
      }
      .padding(.horizontal, ADEKit.inset)
      .padding(.vertical, 10)
      .frame(minHeight: 44)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(isWaiting)
    .accessibilityLabel(note.map { "\(modelId). \($0)" } ?? title ?? modelId)
    .accessibilityValue(isSelected ? "Selected" : "Not selected")
    .accessibilityAddTraits(isSelected ? [.isSelected] : [])
  }

  // MARK: Actions & state transitions

  private func switchFormat(to nextFormat: ApiConnectionFormat) {
    let previous = selectedFormat
    guard nextFormat != previous else { return }
    let trimmedUrl = baseUrl.trimmingCharacters(in: .whitespacesAndNewlines)
    let wasDefaultUrl = trimmedUrl.isEmpty
      || previous.map { trimmedUrl == $0.exampleBaseUrl || trimmedUrl == $0.prefillBaseUrl } == true

    formatId = nextFormat.rawValue
    if wasDefaultUrl {
      baseUrl = nextFormat.prefillBaseUrl
    }
    resetEndpointDetails()
  }

  /// A key goes everywhere unless its server is on one computer. A saved
  /// restriction never changes here: only the person can widen it.
  private func followAddress() {
    guard existing.map({ $0.whereScope.isEverywhere }) != false else { return }
    if parsedAddress?.isLoopback == true {
      guard whereScope.allowsCloud else { return }
      let own = machines.filter { !$0.isCloud }
      let keys = own.count == 1 ? [own[0].key] : []
      whereScope = IntegrationWhereScope(whereMode: .only, machines: keys)
      whereScopeValid = !keys.isEmpty
    } else {
      whereScope = existing?.whereScope ?? .everywhere
      whereScopeValid = true
    }
  }

  private func handleBaseUrlChange(from oldValue: String, to newValue: String) {
    guard ApiConnectionValidation.normalizedBaseUrlString(oldValue)
        != ApiConnectionValidation.normalizedBaseUrlString(newValue) else { return }
    resetEndpointDetails()
  }

  private func resetEndpointDetails() {
    missingKey = false
    key = ""
    for index in headers.indices { headers[index].value = "" }
    models = []
    nicknames.values = [:]
    selectedTestModel = ""
    manualModelInput = ""
    extraChipsLimit = 16
    clearDiscovery()
    testedModel = nil
    modelSearchQuery = ""
    errorMessage = nil
    followAddress()
  }

  private func excludeCloudFromWhereScope() {
    switch whereScope.whereMode {
    case .everywhere:
      whereScope = IntegrationWhereScope(whereMode: .except, machines: [IntegrationWhereScope.cloudKey])
    case .except:
      if !whereScope.machines.contains(IntegrationWhereScope.cloudKey) {
        whereScope = IntegrationWhereScope(
          whereMode: .except,
          machines: whereScope.machines + [IntegrationWhereScope.cloudKey]
        )
      }
    case .only:
      let remaining = whereScope.machines.filter { $0 != IntegrationWhereScope.cloudKey }
      whereScope = IntegrationWhereScope(whereMode: .only, machines: remaining)
    }
    errorMessage = nil
  }

  private func currentHeaderDrafts() -> [ApiConnectionHeaderDraft] {
    headers.map {
      ApiConnectionHeaderDraft(
        name: $0.name.trimmingCharacters(in: .whitespacesAndNewlines),
        value: $0.value
      )
    }
  }

  private func currentWireDraft(creatingWith newId: String? = nil) -> ApiConnectionDraft {
    if isConsole {
      return ApiConnectionDraft(
        id: existing?.id ?? newId, name: name.trimmingCharacters(in: .whitespacesAndNewlines),
        format: "chat", baseUrl: ApiConnectionValidation.openCodeConsoleBaseURL, whereScope: whereScope,
        key: key.trimmingCharacters(in: .whitespacesAndNewlines), headers: [], harnesses: [.opencode], openCodeConsole: true
      )
    }
    if let linked {
      return linked.draft(
        id: existing?.id ?? newId ?? createId,
        name: name.trimmingCharacters(in: .whitespacesAndNewlines),
        harnesses: ConnectionHarness.allCases.filter(harnesses.contains)
      )
    }
    return ApiConnectionDraft(
      id: existing?.id ?? newId,
      name: name.trimmingCharacters(in: .whitespacesAndNewlines),
      format: formatId,
      baseUrl: baseUrl.trimmingCharacters(in: .whitespacesAndNewlines),
      whereScope: whereScope,
      key: key.trimmingCharacters(in: .whitespacesAndNewlines),
      headers: currentHeaderDrafts(),
      harnesses: draftHarnesses
    )
  }

  /// Nil leaves a key from before agents were chosen as it is.
  private var draftHarnesses: [ConnectionHarness]? {
    let picked = ConnectionHarness.allCases.filter(harnesses.contains)
    return existing != nil && existing?.harnesses == nil && picked == [.opencode] ? nil : picked
  }

  private var connectionProblem: String? {
    if let linked {
      if let stale = existing.flatMap(settingsStaleKeyLink) { return stale }
      if existing == nil && !offeredLinks.contains(linked) {
        return "\(linked.nativeKeyRef.linkedKeyLabel) changed or is no longer available. Choose a key again."
      }
      let name = self.name.trimmingCharacters(in: .whitespacesAndNewlines)
      if name.isEmpty { return "Give this key a name for the model picker." }
      if name.count > ApiConnectionValidation.maxNameLength || name.contains(where: \.isNewline) {
        return "Use a shorter name (up to \(ApiConnectionValidation.maxNameLength) characters)."
      }
      return nil
    }
    return ApiConnectionValidation.validateStep1(
      name: name,
      format: formatId,
      baseUrl: baseUrl,
      key: key,
      headers: currentHeaderDrafts(),
      whereScope: whereScope,
      whereScopeValid: whereScopeValid,
      existing: existing,
      endpointChanged: endpointChanged
    )
  }

  private func proceedToModels() {
    if linked == nil, !canKeepSavedKey, nonEmptyTrimmed(key) == nil,
       selectedFormat == .responses || (parsedAddress?.isLoopback == false && headers.isEmpty) {
      errorMessage = nil
      missingKey = true
      keyFieldFocused = true
      ADEHaptics.warning()
      return
    }
    if let validationError = connectionProblem {
      errorMessage = validationError
      ADEHaptics.warning()
      return
    }
    errorMessage = nil
    leavingConnection = true
  }

  private func updateModels(_ next: [String]) {
    guard next.count <= ApiConnectionValidation.maxModelsCount else {
      errorMessage = "Choose up to \(ApiConnectionValidation.maxModelsCount) models."
      return
    }
    let normalized = isConsole ? next : ApiConnectionValidation.normalizeModelIds(next)
    models = normalized
    if let verified = testedModel, !normalized.contains(verified) {
      testedModel = nil
    }
    if !normalized.contains(selectedTestModel) {
      selectedTestModel = normalized.first ?? ""
    }
    errorMessage = nil
  }

  private func addManualModels() {
    let parsed = ApiConnectionValidation.parseManualModelInput(manualModelInput)
    if !parsed.valid.isEmpty {
      let existing = Set(models)
      let next = models + parsed.valid.filter { !existing.contains($0) }
      updateModels(next)
      guard errorMessage == nil else { return }
      ADEHaptics.light()
    }
    if !parsed.invalid.isEmpty {
      errorMessage = "Skipped invalid model ID: \(parsed.invalid[0]). Model IDs can’t contain ?, #, \\, or relative path segments."
      ADEHaptics.warning()
      manualModelInput = parsed.invalid.joined(separator: ", ")
      return
    }
    manualModelInput = ""
    manualFieldFocused = false
  }

  /// A list read for another key, address, header or agent never answers for this one.
  private func clearDiscovery() {
    catalog = nil
    modelSearchQuery = ""
    if busy == .discover { cancelInFlightIfNotSaving() }
  }

  private func cancelInFlightIfNotSaving() {
    if busy == .discover || busy == .test {
      activeTask?.cancel()
      activeTask = nil
      busy = nil
    }
  }

  private func runDiscoverModels() {
    guard !isWaiting, !isConsole, linked == nil, !harnesses.isEmpty else { return }
    let draft = currentWireDraft()
    busy = .discover
    errorMessage = nil
    activeTask = Task {
      defer {
        if !Task.isCancelled {
          busy = nil
          activeTask = nil
        }
      }
      do {
        let found = try await store.discoverModelCatalog(draft: draft, using: syncService)
        guard !Task.isCancelled, draft == currentWireDraft() else { return }
        catalog = found
        modelSearchQuery = ""
        if found.models.isEmpty {
          errorMessage = found.modelsByHarness == nil
            ? "No models were listed. You can enter a model ID manually below."
            : "The provider lists no models for the agents you turned on."
        } else {
          ADEHaptics.light()
        }
      } catch {
        guard !Task.isCancelled else { return }
        // An earlier list never stands in for the one that failed.
        catalog = nil
        modelSearchQuery = ""
        errorMessage = error is CancellationError ? "This key changed while its models loaded. Load them again." : apiConnectionFailureMessage(
          error,
          fallback: "Couldn’t load models. Check the base URL and key, or enter a model ID below.",
          existingConnection: existing != nil
        )
        ADEHaptics.error()
      }
    }
  }

  private func runTestModel(_ modelId: String) {
    guard !isWaiting, !isConsole, linked == nil, !harnesses.isEmpty, !modelId.isEmpty else { return }
    let draft = currentWireDraft()
    busy = .test
    testedModel = nil
    errorMessage = nil
    activeTask = Task {
      defer {
        if !Task.isCancelled {
          busy = nil
          activeTask = nil
        }
      }
      do {
        try await store.testModel(draft: draft, model: modelId, using: syncService)
        guard !Task.isCancelled else { return }
        testedModel = modelId
        ADEHaptics.success()
      } catch {
        guard !Task.isCancelled else { return }
        errorMessage = apiConnectionFailureMessage(
          error,
          fallback: "The model didn’t reply. Check the API format, model ID, and key.",
          existingConnection: existing != nil
        )
        ADEHaptics.error()
      }
    }
  }

  private func runSave() {
    guard !isWaiting else { return }
    if !isConsole && existing == nil && harnesses.isEmpty {
      errorMessage = "Turn on at least one agent."
      ADEHaptics.warning()
      return
    }
    if !isConsole, nonEmptyTrimmed(manualModelInput) != nil {
      addManualModels()
      guard manualModelInput.isEmpty, errorMessage == nil else { return }
    }
    guard !models.isEmpty else {
      errorMessage = isConsole ? "Choose at least one Zen or Go model." : isAzure
        ? "Enter at least one deployment name." : "Choose or enter at least one model."
      ADEHaptics.warning()
      return
    }
    if let validationError = connectionProblem {
      errorMessage = validationError
      leavingConnection = false
      step = .connection
      ADEHaptics.warning()
      return
    }
    if let blocked = ConnectionHarness.allCases.first(where: { harnesses.contains($0) && settingsApiKeyAgentFit(draftItem, $0).blocked != nil }) {
      errorMessage = "\(blocked.label) can't use this key. Turn \(blocked.label) off, or change the address or API format."
      ADEHaptics.warning()
      return
    }
    let draft = currentWireDraft(creatingWith: createId)
    let selectedModels = isConsole ? models : ApiConnectionValidation.normalizeModelIds(models)
    let modelNicknames = nicknames.values
    // Nil keeps the lists saved with a key that didn't change.
    let modelsByHarness = isConsole ? nil : catalog?.modelsByHarness
    let verifiedModel = isConsole ? nil : testedModel.flatMap { selectedModels.contains($0) ? $0 : nil }
    let revision = existing == nil ? "absent" : existing?.revision
    let isNew = existing == nil
    busy = .save
    errorMessage = nil
    activeTask = Task {
      defer {
        busy = nil
        activeTask = nil
      }
      do {
        let saved = try await store.save(
          draft: draft,
          models: selectedModels,
          modelsByHarness: modelsByHarness,
          modelNicknames: modelNicknames,
          testedModel: verifiedModel,
          revision: revision,
          using: syncService
        )
        onSaved(saved, isNew)
        dismiss()
      } catch {
        errorMessage = apiConnectionFailureMessage(
          error,
          fallback: "Couldn’t save this key. Your changes are still here.",
          existingConnection: !isNew
        )
        ADEHaptics.error()
      }
    }
  }

  private func runDelete() {
    guard let existing, !isWaiting else { return }
    busy = .delete
    errorMessage = nil
    activeTask = Task {
      defer {
        busy = nil
        activeTask = nil
      }
      do {
        try await store.delete(existing, using: syncService)
        onDeleted(existing)
        dismiss()
      } catch {
        errorMessage = apiConnectionFailureMessage(
          error,
          fallback: "Couldn’t delete this key. Try again.",
          existingConnection: true
        )
        ADEHaptics.error()
      }
    }
  }
}

/// The nicknames being edited. A plain reference, so typing one redraws only
/// its own row and never the sheet with its model lists.
private final class SettingsApiModelNicknames {
  var values: [String: String]

  init(_ values: [String: String]) {
    self.values = values
  }
}

private struct SettingsApiModelLabel: View {
  let id: String

  var body: some View {
    let name = workPrettyModelNameFromId(id) ?? id
    VStack(alignment: .leading, spacing: 2) {
      Text(name).font(.subheadline.weight(.medium)).foregroundStyle(ADEColor.textPrimary)
      if name != id {
        Text(id).font(.system(.caption, design: .monospaced)).foregroundStyle(ADEColor.textSecondary)
      }
    }
    .modifier(KeyRowText())
    .truncationMode(.middle)
  }
}

/// One optional nickname per selected model.
private struct SettingsApiModelNicknamesSection: View {
  private static let visibleLimit = 20

  let models: [String]
  let nicknames: SettingsApiModelNicknames
  let disabled: Bool

  @State private var search = ""
  @State private var expanded = false

  var body: some View {
    let searchable = models.count > Self.visibleLimit
    let needle = searchable ? search.trimmingCharacters(in: .whitespacesAndNewlines) : ""
    let matches = needle.isEmpty ? models : models.filter { $0.localizedCaseInsensitiveContains(needle) }
    ADESettingsRows {
      DisclosureGroup(isExpanded: $expanded) {
        nicknameFields(matches: matches, needle: needle, searchable: searchable)
      } label: {
        Text("Model nicknames (optional)")
          .font(.subheadline)
          .foregroundStyle(ADEColor.textPrimary)
          .modifier(KeyRowText())
      }
      .disclosureGroupStyle(ADESettingsDisclosureStyle())
    }
  }

  private func nicknameFields(matches: [String], needle: String, searchable: Bool) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      if searchable {
        SettingsConnectionSearchField(
          placeholder: "Search \(models.count) selected models",
          text: $search,
          clearLabel: "Clear nickname search"
        )
      }
      ADESettingsRows {
        if matches.isEmpty {
          ADESettingsRow("No matches for “\(needle)”", hint: "Search by model ID.")
        } else {
          ForEach(Array(matches.prefix(Self.visibleLimit)), id: \.self) { id in
            SettingsApiModelNicknameRow(modelId: id, nicknames: nicknames, disabled: disabled)
          }
        }
      }
      if matches.count > Self.visibleLimit {
        Text("Showing \(Self.visibleLimit) of \(matches.count) models. Search to narrow the list.")
          .font(.caption)
          .foregroundStyle(ADEColor.textMuted)
      }
    }
  }
}

private struct SettingsApiModelNicknameRow: View {
  let modelId: String
  let nicknames: SettingsApiModelNicknames
  let disabled: Bool

  @State private var text: String

  init(modelId: String, nicknames: SettingsApiModelNicknames, disabled: Bool) {
    self.modelId = modelId
    self.nicknames = nicknames
    self.disabled = disabled
    _text = State(initialValue: nicknames.values[modelId] ?? "")
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 5) {
      Text(modelId)
        .font(.system(.caption, design: .monospaced))
        .foregroundStyle(ADEColor.textSecondary)
        .modifier(KeyRowText())
        .truncationMode(.middle)
        .accessibilityHidden(true)
      TextField("", text: $text, prompt: Text("Add a nickname").foregroundStyle(ADEColor.textMuted))
        .font(.subheadline)
        .foregroundStyle(ADEColor.textPrimary)
        .autocorrectionDisabled(true)
        .submitLabel(.done)
        .disabled(disabled)
        .accessibilityLabel("Nickname for \(modelId)")
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 11)
    .onChange(of: text) { _, next in
      let capped = ApiConnectionValidation.cappedNickname(next)
      nicknames.values[modelId] = capped
      if capped != next { text = capped }
    }
  }
}

private struct SettingsApiConnectionTestModelMenu: View, Equatable {
  @State private var choosing = false
  @State private var search = ""

  let models: [String]
  let selected: String
  let disabled: Bool
  let onSelect: (String) -> Void

  static func == (lhs: Self, rhs: Self) -> Bool {
    lhs.models == rhs.models && lhs.selected == rhs.selected && lhs.disabled == rhs.disabled
  }

  var body: some View {
    Button { choosing = true } label: {
      HStack(spacing: 6) {
        Text(selected)
          .font(.system(.footnote, design: .monospaced))
          .foregroundStyle(ADEColor.textPrimary)
          .modifier(KeyRowText())
          .truncationMode(.middle)
        Image(systemName: "chevron.up.chevron.down")
          .font(.system(size: 10, weight: .semibold))
          .foregroundStyle(ADEColor.textMuted)
      }
    }
    .disabled(disabled)
    .sheet(isPresented: $choosing, onDismiss: { search = "" }) {
      NavigationStack {
        List(search.isEmpty ? models : models.filter { $0.localizedCaseInsensitiveContains(search) }, id: \.self) { id in
          Button {
            onSelect(id)
            choosing = false
          } label: {
            HStack {
              SettingsApiModelLabel(id: id)
              Spacer()
              if id == selected { Image(systemName: "checkmark") }
            }
          }
        }
        .searchable(text: $search, prompt: "Find a model")
        .navigationTitle("Model to test")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
          ToolbarItem(placement: .cancellationAction) {
            Button("Cancel") { choosing = false }
          }
        }
      }
    }
  }
}
