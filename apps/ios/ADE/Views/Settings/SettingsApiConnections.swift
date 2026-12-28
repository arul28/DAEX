import SwiftUI

/// The page behind Providers' "API keys" tile: every saved connection, with
/// add and edit. It needs no connected computer.
struct SettingsApiKeysPage: View {
  let syncService: SyncService
  @ObservedObject private var account = AccountService.shared
  @State private var toast: ADEToastMessage?

  var body: some View {
    ADESettingsPage(title: SettingsApiKeysTile.title) {
      SettingsApiConnectionsCard(syncService: syncService, context: .providers, onToast: { toast = $0 })
        .id(account.identity?.userId)
    }
    .adeToast($toast)
  }
}

/// Shared by the API keys page and OpenCode. All edits go through
/// the account service, including when no computer is connected.
struct SettingsApiConnectionsCard: View {
  enum Context {
    case providers
    case openCode
  }

  enum EditorSheetState: Identifiable {
    case create
    case edit(ApiConnectionItem)

    var id: String {
      switch self {
      case .create: return "create"
      case .edit(let item): return item.id
      }
    }

    var existing: ApiConnectionItem? {
      if case .edit(let item) = self { return item }
      return nil
    }
  }

  let syncService: SyncService
  var context: Context = .providers
  var onToast: ((ADEToastMessage) -> Void)? = nil

  @ObservedObject private var store = ApiConnectionsStore.shared
  @ObservedObject private var account = AccountService.shared

  @State private var editorState: EditorSheetState?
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

  private var hint: String {
    switch context {
    case .providers:
      return "Use your own key with OpenAI-compatible APIs, Anthropic, Gemini and more."
    case .openCode:
      return "OpenCode uses the same keys and models you add in Providers."
    }
  }

  var body: some View {
    ADESettingsSection("API connections", hint: hint, trailing: {
      if signedIn && store.hasLoaded && !store.unsupported {
        refreshButton
      }
    }) {
      if !signedIn {
        ADESettingsNotice(message: "Sign in to manage your API connections.", tone: .neutral)
      } else if store.unsupported {
        ADESettingsNotice(message: "This server doesn’t support API connections yet.", tone: .neutral)
      } else {
        ADESettingsRows {
          ADESettingsActionRow(title: "Connect API provider", symbol: "plus.circle.fill") {
            actionError = nil
            editorState = .create
          }
          if store.loading && !store.hasLoaded {
            ADESettingsLoadingRow(title: "Loading API connections…")
          }
          let machines = machineOptions
          ForEach(store.connections) { connection in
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
                Label("Manage", systemImage: "slider.horizontal.3")
              }
              Button(role: .destructive) {
                pendingDelete = connection
              } label: {
                Label("Delete connection", systemImage: "trash")
              }
            }
          }
        }
      }
      if let error = store.loadError, !store.unsupported {
        ADESettingsNotice(message: error, tone: .warn, actionTitle: "Retry",
                          action: { Task { await store.load(using: syncService, force: true) } })
      }
      if let actionError {
        ADESettingsNotice(message: actionError, tone: .crit, dismiss: { self.actionError = nil })
      }
    }
    .task(id: account.identity?.userId) {
      guard account.identity != nil else { return }
      await store.load(using: syncService)
    }
    .sheet(item: $editorState) { state in
      SettingsApiConnectionEditorSheet(
        existing: state.existing,
        syncService: syncService,
        machines: machineOptions,
        onSaved: { saved, isNew in
          ADEHaptics.success()
          onToast?(ADEToastMessage(text: isNew ? "Connected \(saved.name)" : "Saved \(saved.name)"))
        },
        onDeleted: { removed in
          ADEHaptics.success()
          onToast?(ADEToastMessage(text: "Removed \(removed.name)"))
        }
      )
      .presentationDetents([.large])
    }
    .alert(
      pendingDelete.map { "Delete “\($0.name)”?" } ?? "Delete connection?",
      isPresented: Binding(
        get: { pendingDelete != nil },
        set: { if !$0 { pendingDelete = nil } }
      ),
      presenting: pendingDelete
    ) { target in
      Button("Delete", role: .destructive) {
        Task { await confirmQuickDelete(target) }
      }
      Button("Cancel", role: .cancel) {}
    } message: { _ in
      Text("This removes the connection and its encrypted credentials from your \(Brand.name) account.")
    }
  }

  private var refreshButton: some View {
    Button {
      actionError = nil
      Task { await store.load(using: syncService, force: true) }
    } label: {
      if store.loading {
        ProgressView().controlSize(.mini)
      } else {
        Image(systemName: "arrow.clockwise")
          .font(.system(size: 12, weight: .semibold))
      }
    }
    .buttonStyle(ADEKitButtonStyle())
    .disabled(store.loading)
    .accessibilityLabel("Refresh API connections")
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

// MARK: - API connection rows
private struct SettingsApiFormatBadge: View {
  let formatId: String
  var baseUrl: String = ""
  var size: CGFloat = 36

  private var mark: String? {
    switch URL(string: baseUrl)?.host?.lowercased() {
    case "generativelanguage.googleapis.com": return "ProviderGemini"
    case "api.anthropic.com": return "ProviderAnthropic"
    case "api.openai.com": return "ProviderOpenAI"
    case "api.deepseek.com": return "ProviderDeepSeek"
    case "api.x.ai": return "ProviderXAI"
    default: return nil
    }
  }

  private var format: ApiConnectionFormat? {
    ApiConnectionFormat(rawValue: formatId)
  }

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: size * 0.28, style: .continuous)
    let color = format.map { settingsProviderHexColor($0.accentHex) } ?? ADEColor.accent
    let symbol = format?.symbol ?? "powerplug.fill"
    ZStack {
      shape
        .fill(color.opacity(0.13))
      shape
        .strokeBorder(color.opacity(0.26), lineWidth: 0.75)
      if let mark {
        Image(mark)
          .renderingMode(mark == "ProviderGemini" || mark == "ProviderDeepSeek" ? .original : .template)
          .resizable().scaledToFit()
          .frame(width: size * 0.64, height: size * 0.64)
          .foregroundStyle(ADEColor.textPrimary)
      } else {
        Image(systemName: symbol)
          .font(.system(size: size * 0.44, weight: .semibold))
          .foregroundStyle(color)
      }
    }
    .frame(width: size, height: size)
    .accessibilityHidden(true)
  }
}

private struct SettingsApiConnectionRow: View {
  let connection: ApiConnectionItem
  let machines: [IntegrationMachineOption]
  var deleting = false

  private var modelCountText: String {
    let count = connection.models.count
    return count == 1 ? "1 model" : "\(count) models"
  }

  private var whereSummary: String {
    let scope = connection.whereScope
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
            .font(.system(size: 15, weight: .medium))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
            .privacySensitive()
          if connection.testedModel != nil {
            Image(systemName: "checkmark.circle.fill")
              .foregroundStyle(ADEColor.success)
              .font(.system(size: 13))
          }
        }
        Text("\(connection.formatShortLabel) · \(modelCountText)")
          .font(.system(size: 13))
          .foregroundStyle(ADEColor.textSecondary)
        Text(whereSummary)
          .font(.system(size: 12))
          .foregroundStyle(ADEColor.textMuted)
          .lineLimit(2)
          .privacySensitive()
      }
      .frame(maxWidth: .infinity, alignment: .leading)

      if deleting {
        ProgressView().controlSize(.small)
      } else {
        ADESettingsChevron()
      }
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 12)
    .frame(maxWidth: .infinity, minHeight: 60, alignment: .leading)
    .contentShape(Rectangle())
    .accessibilityElement(children: .combine)
    .accessibilityLabel(accessibilityDescription)
  }

  private var accessibilityDescription: String {
    let parts = [
      connection.name,
      connection.testedModel != nil ? "Tested" : "Untested",
      connection.formatShortLabel,
      modelCountText,
      whereSummary,
    ]
    return parts.joined(separator: ", ")
  }
}

// MARK: - Create / Edit API connection sheet

struct SettingsApiConnectionEditorSheet: View {
  private enum Step: Int {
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

  @State private var step: Step = .connection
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
  @State private var whereTouchedByUser: Bool

  @State private var models: [String]
  @State private var nicknames: SettingsApiModelNicknames
  @State private var discoveredModels: [String] = []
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

  init(
    existing: ApiConnectionItem?,
    syncService: SyncService,
    machines: [IntegrationMachineOption],
    onSaved: @escaping (ApiConnectionItem, _ isNew: Bool) -> Void,
    onDeleted: @escaping (ApiConnectionItem) -> Void
  ) {
    self.existing = existing
    self.syncService = syncService
    self.machines = machines
    self.onSaved = onSaved
    self.onDeleted = onDeleted

    _name = State(initialValue: existing?.name ?? "")
    _formatId = State(initialValue: existing?.format ?? ApiConnectionFormat.chat.rawValue)
    _baseUrl = State(initialValue: existing?.baseUrl ?? "")
    _headers = State(initialValue: (existing?.headerNames ?? []).map { EditableHeaderRow(name: $0, value: "") })
    _headersExpanded = State(initialValue: !(existing?.headerNames.isEmpty ?? true))
    _whereScope = State(initialValue: existing?.whereScope
      ?? IntegrationWhereScope(whereMode: .only, machines: [IntegrationWhereScope.cloudKey]))
    _whereTouchedByUser = State(initialValue: existing != nil)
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
    existing?.keyTail != nil && !endpointChanged
  }

  private var isWaiting: Bool {
    busy != nil
  }


  private var existingHeaderNamesLower: Set<String> {
    Set((existing?.headerNames ?? []).map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() })
  }

  private var canSaveStep2: Bool {
    !isWaiting
      && !models.isEmpty
      && manualModelInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  private var navigationTitleText: String {
    if step == .models {
      return "Choose models"
    }
    return existing == nil ? "Connect API provider" : "Edit API connection"
  }

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 20) {
          if let errorMessage {
            ADESettingsNotice(
              message: errorMessage,
              tone: .crit,
              dismiss: { self.errorMessage = nil }
            )
          }

          if step == .connection {
            step1Content
          } else {
            step2Content
          }
        }
        .frame(maxWidth: ADESettingsPageLayout.readingWidth, alignment: .leading)
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 16)
        .padding(.top, 12)
        .padding(.bottom, 36)
      }
      .id(step)
      .onChange(of: leavingConnection) { _, leaving in
        guard leaving else { return }
        withAnimation(.snappy(duration: 0.22)) { step = .models }
      }
      .scrollDismissesKeyboard(.interactively)
      .background(ADEColor.pageBackground.ignoresSafeArea())
      .navigationTitle(navigationTitleText)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          if step == .models {
            Button("Back") {
              cancelInFlightIfNotSaving()
              leavingConnection = false
              step = .connection
              errorMessage = nil
            }
            .disabled(busy == .save || busy == .delete)
          } else {
            Button("Cancel") { dismiss() }
              .disabled(busy == .save || busy == .delete)
          }
        }
        ToolbarItem(placement: .confirmationAction) {
          if step == .connection {
            Button("Next") { proceedToModels() }
              .disabled(isWaiting)
          } else {
            Button(busy == .save ? "Saving…" : "Save") {
              runSave()
            }
            .disabled(!canSaveStep2)
          }
        }
      }
    }
    .interactiveDismissDisabled(busy == .save || busy == .delete)
    .onDisappear {
      activeTask?.cancel()
      activeTask = nil
    }
    .alert(
      existing.map { "Delete “\($0.name)”?" } ?? "Delete connection?",
      isPresented: $confirmDelete
    ) {
      Button("Delete", role: .destructive) { runDelete() }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text("This removes the connection and its encrypted credentials from your \(Brand.name) account.")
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

  @ViewBuilder
  private var step1Content: some View {
    ADESettingsSection("Connection") {
      ADESettingsRows {
        VStack(alignment: .leading, spacing: 6) {
          Text("Connection name")
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(ADEColor.textSecondary)
          TextField("e.g. My gateway", text: $name)
            .font(.system(size: 15))
            .foregroundStyle(ADEColor.textPrimary)
            .autocorrectionDisabled(true)
            .onChange(of: name) { _, _ in
              errorMessage = nil
            }
        }
        .padding(.horizontal, ADEKit.inset)
        .padding(.vertical, 11)

        HStack(alignment: .center, spacing: 12) {
          Text("API format")
            .font(.system(size: 15))
            .foregroundStyle(ADEColor.textPrimary)
          Spacer(minLength: 8)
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
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(ADEColor.textSecondary)
          TextField(
            "",
            text: $baseUrl,
            prompt: Text(verbatim: selectedFormat?.exampleBaseUrl ?? "https://api.example.com/v1")
              .foregroundStyle(ADEColor.textMuted)
          )
          .font(.adeMono(14))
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
      }
    }

    ADESettingsSection("Authentication", hint: endpointChanged
      ? "Enter your key again for the new endpoint."
      : "Your key is encrypted in your account vault.") {
      ADESettingsRows {
        VStack(alignment: .leading, spacing: 6) {
          Text(parsedAddress?.isLoopback == true && selectedFormat != .responses ? "API key (optional)" : "API key")
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(ADEColor.textSecondary)
          SecureField(
            "",
            text: credentialField($key),
            prompt: Text(keyPlaceholder).foregroundStyle(ADEColor.textMuted)
          )
          .font(.adeMono(14))
          .foregroundStyle(ADEColor.textPrimary)
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled(true)
          .onChange(of: key) { _, _ in
            discoveredModels = []
            testedModel = nil
            errorMessage = nil
          }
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
                .font(.system(size: 14, weight: .medium))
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
                .font(.system(size: 12))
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
              headersExpanded = true
              discoveredModels = []
              testedModel = nil
              errorMessage = nil
            } label: {
              Label("Add header", systemImage: "plus")
            }
            .buttonStyle(ADEKitButtonStyle())
            .disabled(isWaiting || headers.count >= ApiConnectionValidation.maxHeadersCount)
          }
        }
        .padding(.horizontal, ADEKit.inset)
        .padding(.vertical, 11)
      }
    }

    ADESettingsSection(
      "Computers with access",
      hint: whereScope.allowsCloud
        ? "Includes all current and future \(Brand.cloudName) computers."
        : "\(Brand.cloudName) won’t have access."
    ) {
      if parsedAddress?.isPrivate == true && whereScope.allowsCloud {
        ADESettingsNotice(
          message: "Choose the computer running your local server and exclude \(Brand.cloudName).",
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
        whereTouchedByUser = true
        whereScope = next
        errorMessage = nil
      }
    }

    if existing != nil {
      ADESettingsRows {
        ADESettingsActionRow(
          title: busy == .delete ? "Deleting connection…" : "Delete connection",
          symbol: "trash",
          destructive: true,
          disabled: isWaiting
        ) {
          confirmDelete = true
        }
      }
    }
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
          .font(.system(size: 12))
          .foregroundStyle(ADEColor.successText)
      } else {
        Label("Localhost — choose the computer running this server and exclude \(Brand.cloudName).", systemImage: "laptopcomputer")
          .font(.system(size: 12))
          .foregroundStyle(ADEColor.warningText)
      }
    } else if !trimmed.isEmpty {
      Text("Use a public HTTPS hostname and base path such as /v1. For a local server, use localhost, 127.0.0.1 or [::1].")
        .font(.system(size: 12))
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
          .font(.adeMono(13.5))
          .foregroundStyle(ADEColor.textPrimary)
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled(true)
          .padding(.horizontal, 10)
          .frame(minHeight: 36)
          .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
          .onChange(of: row.wrappedValue.name) { _, _ in
            discoveredModels = []
            testedModel = nil
            errorMessage = nil
          }

        Button {
          let targetId = row.wrappedValue.id
          headers.removeAll { $0.id == targetId }
          discoveredModels = []
          testedModel = nil
          errorMessage = nil
        } label: {
          Image(systemName: "minus.circle.fill")
            .font(.system(size: 17))
            .foregroundStyle(ADEColor.textMuted)
            .frame(width: 34, height: 34)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Remove header \(row.wrappedValue.name.isEmpty ? "" : row.wrappedValue.name)")
      }

      SecureField(
        "",
        text: credentialField(row.value),
        prompt: Text(keepSaved ? "Leave blank to keep saved value" : "Header value").foregroundStyle(ADEColor.textMuted)
      )
      .font(.adeMono(13.5))
      .foregroundStyle(ADEColor.textPrimary)
      .textInputAutocapitalization(.never)
      .autocorrectionDisabled(true)
      .padding(.horizontal, 10)
      .frame(minHeight: 36)
      .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
      .onChange(of: row.wrappedValue.value) { _, _ in
        discoveredModels = []
        testedModel = nil
        errorMessage = nil
      }
    }
  }

  // MARK: Step 2 — Models & Test

  @ViewBuilder
  private var step2Content: some View {
    let canCheck = parsedAddress?.canCheckOnServer == true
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
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
        HStack(spacing: 6) {
          if let host = parsedAddress?.host {
            Text(host)
              .font(.adeMono(12))
              .foregroundStyle(ADEColor.textSecondary)
              .lineLimit(1)
              .truncationMode(.middle)
          }
          Text("·")
            .foregroundStyle(ADEColor.textMuted)
          Text(whereScope.summary(machines: machines))
            .font(.system(size: 12))
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(1)
        }
      }
      Spacer(minLength: 0)
    }
    .padding(ADEKit.inset)
    .adeKitCard(padding: nil)

    // Discover models (public HTTPS, non-Azure)
    if !isAzure {
      if canCheck {
        ADESettingsSection(
          "Available models",
          hint: discoveredModels.isEmpty ? "Load your provider’s list or enter a model ID below." : "\(models.count) selected",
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
            .buttonStyle(ADEKitButtonStyle())
            .disabled(isWaiting)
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
                ScrollView {
                  LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(visibleDiscovered.enumerated()), id: \.element) { idx, modelId in
                      if idx > 0 { ADESettingsHairline() }
                      discoveredModelRow(modelId: modelId, isSelected: selectedSet.contains(modelId))
                    }
                  }
                }
                .frame(maxHeight: 240)
                .adeKitCard(padding: nil)

                if filteredDiscovered.count > 100 {
                  Text("Showing 100 of \(filteredDiscovered.count) models. Search to narrow the list.")
                    .font(.system(size: 12))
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

    // Manual model / deployment entry
    ADESettingsSection(
      isAzure ? "Azure deployments" : "Enter a model ID",
      hint: isAzure ? "Enter the deployment names from Azure." : nil
    ) {
      VStack(alignment: .leading, spacing: 10) {
        HStack(spacing: 8) {
          TextField(
            "",
            text: $manualModelInput,
            prompt: Text(isAzure ? "Your Azure deployment name" : "e.g. gpt-4.1, claude-sonnet-4")
              .foregroundStyle(ADEColor.textMuted)
          )
          .font(.adeMono(14))
          .foregroundStyle(ADEColor.textPrimary)
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled(true)
          .submitLabel(.done)
          .focused($manualFieldFocused)
          .disabled(isWaiting)
          .padding(.horizontal, 12)
          .frame(minHeight: 40)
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
          .buttonStyle(ADEKitButtonStyle())
          .disabled(isWaiting || manualModelInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }

        if !manualModelInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          Text("Tap Add to include your entered model ID before saving.")
            .font(.system(size: 12))
            .foregroundStyle(ADEColor.warningText)
        }

        if !extraSelected.isEmpty {
          VStack(alignment: .leading, spacing: 8) {
            Text(discoveredModels.isEmpty ? "Selected models (\(models.count))" : "Other selected models (\(extraSelected.count))")
              .font(.system(size: 12, weight: .medium))
              .foregroundStyle(ADEColor.textSecondary)

            LaneChipFlowLayout(spacing: 6, lineSpacing: 6) {
              ForEach(Array(extraSelected.prefix(extraChipsLimit)), id: \.self) { id in
                Button {
                  updateModels(models.filter { $0 != id })
                } label: {
                  HStack(spacing: 5) {
                    Text(id)
                      .font(.adeMono(12))
                      .lineLimit(1)
                      .truncationMode(.middle)
                    Image(systemName: "xmark")
                      .font(.system(size: 9.5, weight: .bold))
                  }
                  .foregroundStyle(ADEColor.accentText)
                  .padding(.horizontal, 9)
                  .padding(.vertical, 5)
                  .background(ADEColor.accent.opacity(0.14), in: Capsule(style: .continuous))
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
              .buttonStyle(ADEKitButtonStyle())
              .disabled(isWaiting)
            }
          }
        }
      }
    }

    if !models.isEmpty {
      SettingsApiModelNicknamesSection(models: models, nicknames: nicknames, disabled: isWaiting)
    }

    // Test model (public HTTPS when at least one model is selected)
    if canCheck && !models.isEmpty {
      ADESettingsSection(
        "Test connection",
        hint: "Your provider may charge for this short prompt."
      ) {
        ADESettingsRows {
          HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
              Text("Model to test")
                .font(.system(size: 12, weight: .medium))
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
            .buttonStyle(ADEKitButtonStyle())
            .disabled(isWaiting || effectiveTestModel.isEmpty)
          }
          .padding(.horizontal, ADEKit.inset)
          .padding(.vertical, 11)

          if let verified = testedModel, verified == effectiveTestModel {
            HStack(spacing: 8) {
              Image(systemName: "checkmark.circle.fill")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(ADEColor.success)
              Text("\(verified) replied")
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundStyle(ADEColor.successText)
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)
              Spacer(minLength: 0)
            }
            .padding(.horizontal, ADEKit.inset)
            .padding(.vertical, 11)
            .accessibilityElement(children: .combine)
          }
        }
      }
    }
  }

  private func discoveredModelRow(modelId: String, isSelected: Bool) -> some View {
    Button {
      ADEHaptics.light()
      if isSelected {
        updateModels(models.filter { $0 != modelId })
      } else {
        updateModels(models + [modelId])
      }
    } label: {
      HStack(spacing: 10) {
        Image(systemName: isSelected ? "checkmark.square.fill" : "square")
          .font(.system(size: 17, weight: .medium))
          .foregroundStyle(isSelected ? ADEColor.accent : ADEColor.textMuted)
        Text(modelId)
          .font(.adeMono(13))
          .foregroundStyle(ADEColor.textPrimary)
          .multilineTextAlignment(.leading)
          .frame(maxWidth: .infinity, alignment: .leading)
      }
      .padding(.horizontal, ADEKit.inset)
      .padding(.vertical, 10)
      .background(isSelected ? ADEColor.accent.opacity(0.08) : Color.clear)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(isWaiting)
    .accessibilityLabel(modelId)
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
    if existing == nil && !whereTouchedByUser {
      let targets = nextFormat.isLocalDefault ? machines.filter { !$0.isCloud } : machines.filter(\.isCloud)
      let keys = targets.count == 1 ? [targets[0].key] : []
      whereScope = IntegrationWhereScope(whereMode: .only, machines: keys)
      whereScopeValid = !keys.isEmpty
    }
  }

  private func handleBaseUrlChange(from oldValue: String, to newValue: String) {
    guard ApiConnectionValidation.normalizedBaseUrlString(oldValue)
        != ApiConnectionValidation.normalizedBaseUrlString(newValue) else { return }
    resetEndpointDetails()
  }

  private func resetEndpointDetails() {
    key = ""
    for index in headers.indices { headers[index].value = "" }
    models = []
    nicknames.values = [:]
    selectedTestModel = ""
    manualModelInput = ""
    extraChipsLimit = 16
    discoveredModels = []
    testedModel = nil
    modelSearchQuery = ""
    errorMessage = nil
  }

  private func excludeCloudFromWhereScope() {
    whereTouchedByUser = true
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
    ApiConnectionDraft(
      id: existing?.id ?? newId,
      name: name.trimmingCharacters(in: .whitespacesAndNewlines),
      format: formatId,
      baseUrl: baseUrl.trimmingCharacters(in: .whitespacesAndNewlines),
      whereScope: whereScope,
      key: key.trimmingCharacters(in: .whitespacesAndNewlines),
      headers: currentHeaderDrafts()
    )
  }

  private func proceedToModels() {
    if let validationError = ApiConnectionValidation.validateStep1(
      name: name,
      format: formatId,
      baseUrl: baseUrl,
      key: key,
      headers: currentHeaderDrafts(),
      whereScope: whereScope,
      whereScopeValid: whereScopeValid,
      existing: existing,
      endpointChanged: endpointChanged
    ) {
      errorMessage = validationError
      ADEHaptics.warning()
      return
    }
    errorMessage = nil
    leavingConnection = true
  }

  private func updateModels(_ next: [String]) {
    let normalized = ApiConnectionValidation.normalizeModelIds(next)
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
      updateModels(models + parsed.valid)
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

  private func cancelInFlightIfNotSaving() {
    if busy == .discover || busy == .test {
      activeTask?.cancel()
      activeTask = nil
      busy = nil
    }
  }

  private func runDiscoverModels() {
    guard !isWaiting else { return }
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
        let ids = try await store.discoverModels(draft: draft, using: syncService)
        guard !Task.isCancelled else { return }
        discoveredModels = ids
        modelSearchQuery = ""
        if ids.isEmpty {
          errorMessage = "No models were listed. You can enter a model ID manually below."
        } else {
          ADEHaptics.light()
        }
      } catch {
        guard !Task.isCancelled else { return }
        errorMessage = apiConnectionFailureMessage(
          error,
          fallback: "Couldn’t load models. Check the base URL and key, or enter a model ID below.",
          existingConnection: existing != nil
        )
        ADEHaptics.error()
      }
    }
  }

  private func runTestModel(_ modelId: String) {
    guard !isWaiting, !modelId.isEmpty else { return }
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
    guard canSaveStep2 else { return }
    if let validationError = ApiConnectionValidation.validateStep1(
      name: name,
      format: formatId,
      baseUrl: baseUrl,
      key: key,
      headers: currentHeaderDrafts(),
      whereScope: whereScope,
      whereScopeValid: whereScopeValid,
      existing: existing,
      endpointChanged: endpointChanged
    ) {
      errorMessage = validationError
      leavingConnection = false
      step = .connection
      ADEHaptics.warning()
      return
    }
    let draft = currentWireDraft(creatingWith: createId)
    let selectedModels = ApiConnectionValidation.normalizeModelIds(models)
    let modelNicknames = nicknames.values
    let verifiedModel = testedModel.flatMap { selectedModels.contains($0) ? $0 : nil }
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
          fallback: "Couldn’t save this connection. Your changes are still here.",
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
          fallback: "Couldn’t delete this connection. Try again.",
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

/// One optional nickname per selected model.
private struct SettingsApiModelNicknamesSection: View {
  private static let visibleLimit = 20

  let models: [String]
  let nicknames: SettingsApiModelNicknames
  let disabled: Bool

  @State private var search = ""

  var body: some View {
    let searchable = models.count > Self.visibleLimit
    let needle = searchable ? search.trimmingCharacters(in: .whitespacesAndNewlines) : ""
    let matches = needle.isEmpty ? models : models.filter { $0.localizedCaseInsensitiveContains(needle) }
    ADESettingsSection(
      "Model nicknames",
      hint: "Optional. A nickname replaces the connection name and model ID in the model picker."
    ) {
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
            .font(.system(size: 12))
            .foregroundStyle(ADEColor.textMuted)
        }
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
        .font(.adeMono(12))
        .foregroundStyle(ADEColor.textSecondary)
        .lineLimit(1)
        .truncationMode(.middle)
        .accessibilityHidden(true)
      TextField("", text: $text, prompt: Text("Add a nickname").foregroundStyle(ADEColor.textMuted))
        .font(.system(size: 15))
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
          .font(.adeMono(13))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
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
              Text(id).font(.adeMono(13)).foregroundStyle(ADEColor.textPrimary)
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
