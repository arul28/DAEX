import SwiftUI

// MARK: - Add / Edit / Add another account MCP server sheet

struct SettingsMcpAddEditSheet: View {
  enum Mode {
    case create
    case addAccount(basedOn: McpRegistryServerItem)
    case edit(McpRegistryServerItem)

    var isNew: Bool {
      switch self {
      case .create, .addAccount: return true
      case .edit: return false
      }
    }

    var baseAccount: McpRegistryServerItem? {
      if case .addAccount(let server) = self { return server }
      return nil
    }

    var editingServer: McpRegistryServerItem? {
      if case .edit(let server) = self { return server }
      return nil
    }
  }

  struct SecretFieldRow: Identifiable {
    let id = UUID()
    var name: String
    var value: String
    /// The field name whose value the vault holds. A renamed row needs its own value.
    var savedName: String?
    var alreadySaved: Bool {
      savedName != nil && name.trimmingCharacters(in: .whitespacesAndNewlines) == savedName
    }
  }

  @State private var mode: Mode
  let machines: [IntegrationMachineOption]
  let knownProjects: [AccountProject]
  @ObservedObject var store: McpRegistryStore
  @Environment(\.dismiss) private var dismiss

  @State private var name: String
  @State private var nameEditedManually: Bool
  @State private var accountLabel: String
  @State private var transport: McpTransport
  @State private var url: String
  @State private var command: String
  @State private var argsText: String
  @State private var whereScope: IntegrationWhereScope
  @State private var whereScopeValid = true
  @State private var projectsScope: IntegrationProjectsScope
  @State private var secretRows: [SecretFieldRow]
  @State private var otherTransportRows: [SecretFieldRow] = []
  @State private var confirmDestination = false
  @State private var errorMessage: String?
  /// Counts refused saves, so the same reason twice still scrolls into view.
  @State private var errorAttempt = 0
  private static let errorAnchor = "mcp-form-error"

  @State private var confirmAccounts = false
  @State private var reviewedProject: McpProjectSnapshot?
  @State private var otherAccounts: [McpRegistryServerItem] = []

  private var soleProject: AccountProject? {
    guard projectsScope.projectsMode == .only, projectsScope.projects.count == 1,
          let key = projectsScope.projects.first else { return nil }
    return knownProjects.first { $0.mcpAccessRow != nil && $0.mcpScopeKeys.contains(key) }
  }

  private let suggestedLabelPlaceholder: String
  private let autoNameBase: String?

  @MainActor
  init(
    mode: Mode,
    machines: [IntegrationMachineOption],
    knownProjects: [AccountProject],
    store: McpRegistryStore,
    initialWhere: IntegrationWhereScope? = nil
  ) {
    _mode = State(initialValue: mode)
    self.machines = machines
    self.knownProjects = knownProjects
    self.store = store

    switch mode {
    case .create:
      _name = State(initialValue: "")
      _nameEditedManually = State(initialValue: true)
      _accountLabel = State(initialValue: "")
      _transport = State(initialValue: .http)
      _url = State(initialValue: "")
      _command = State(initialValue: "")
      _argsText = State(initialValue: "")
      _whereScope = State(initialValue: initialWhere ?? .everywhere)
      _projectsScope = State(initialValue: .all)
      _secretRows = State(initialValue: [])
      self.suggestedLabelPlaceholder = "Work, Personal"
      self.autoNameBase = nil

    case .addAccount(let base):
      let siblings = store.siblingServers(for: base)
      let existingLabels = Set(siblings.map { $0.accountDisplayLabel.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() })
      let placeholder = ["Personal", "Work", "Secondary"].first { !existingLabels.contains($0.lowercased()) }
        ?? "Account \(siblings.count + 1)"
      let stem = base.matchedCatalogue.flatMap { $0.isNative ? nil : $0.id } ?? base.groupId ?? base.name
      let generatedName = McpRegistryServerItem.nextUniqueName(
        baseName: stem,
        label: nil,
        existingNames: store.servers.map(\.name)
      )
      _name = State(initialValue: generatedName)
      _nameEditedManually = State(initialValue: false)
      _accountLabel = State(initialValue: "")
      _transport = State(initialValue: base.transport)
      _url = State(initialValue: base.url ?? "")
      _command = State(initialValue: base.command ?? "")
      _argsText = State(initialValue: base.args.joined(separator: "\n"))
      _whereScope = State(initialValue: initialWhere ?? .everywhere)
      _projectsScope = State(initialValue: .all)
      let existingNames = base.transport == .stdio ? base.envNames : base.headerNames
      _secretRows = State(initialValue: existingNames.map {
        SecretFieldRow(name: $0, value: "")
      })
      self.suggestedLabelPlaceholder = placeholder
      self.autoNameBase = stem

    case .edit(let server):
      _name = State(initialValue: server.name)
      _nameEditedManually = State(initialValue: true)
      _accountLabel = State(initialValue: server.label ?? "")
      _transport = State(initialValue: server.transport)
      _url = State(initialValue: server.url ?? "")
      _command = State(initialValue: server.command ?? "")
      _argsText = State(initialValue: server.args.joined(separator: "\n"))
      _whereScope = State(initialValue: server.effectiveWhere)
      _projectsScope = State(initialValue: server.effectiveProjects)
      let existingNames = server.transport == .stdio ? server.envNames : server.headerNames
      _secretRows = State(initialValue: existingNames.map { fieldName in
        let key = McpRegistryServerItem.vaultSecretKey(
          server: server.vaultSlot, field: server.transport == .stdio ? .env : .header, name: fieldName
        )
        return SecretFieldRow(name: fieldName, value: "", savedName: store.vaultKeys.contains(key) ? fieldName : nil)
      })
      self.suggestedLabelPlaceholder = "Work, Personal"
      self.autoNameBase = nil
    }
  }

  private var secretField: McpSecretField {
    transport == .stdio ? .env : .header
  }

  @ViewBuilder
  private var transportFields: some View {
    VStack(alignment: .leading, spacing: 8) {
      Text("Transport")
        .font(.system(size: 12.5, weight: .medium))
        .foregroundStyle(ADEColor.textSecondary)
      Picker("Transport", selection: $transport) {
        ForEach(McpTransport.allCases) { kind in
          Text(kind.label).tag(kind)
        }
      }
      .pickerStyle(.segmented)
      .onChange(of: transport) { old, next in
        if (old == .stdio) != (next == .stdio) {
          let oldRows = secretRows
          secretRows = otherTransportRows
          otherTransportRows = oldRows
        }
      }
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 11)

    if transport == .stdio {
      VStack(alignment: .leading, spacing: 6) {
        Text("Command")
          .font(.system(size: 12.5, weight: .medium))
          .foregroundStyle(ADEColor.textSecondary)
        TextField("e.g. npx, uvx, node", text: $command)
          .accessibilityLabel("Command")
          .font(.adeMono(14))
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled(true)
      }
      .padding(.horizontal, ADEKit.inset)
      .padding(.vertical, 11)

      VStack(alignment: .leading, spacing: 6) {
        Text("Arguments (one per line)")
          .font(.system(size: 12.5, weight: .medium))
          .foregroundStyle(ADEColor.textSecondary)
        TextField("-y\n@upstash/context7-mcp@latest", text: $argsText, axis: .vertical)
          .accessibilityLabel("Arguments, one per line")
          .font(.adeMono(13.5))
          .lineLimit(2...5)
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled(true)
      }
      .padding(.horizontal, ADEKit.inset)
      .padding(.vertical, 11)
    } else {
      VStack(alignment: .leading, spacing: 6) {
        Text("Server URL")
          .font(.system(size: 12.5, weight: .medium))
          .foregroundStyle(ADEColor.textSecondary)
        TextField(
          "",
          text: $url,
          prompt: Text(verbatim: "https://mcp.example.com/mcp").foregroundStyle(ADEColor.textMuted)
        )
        .accessibilityLabel("Server URL")
        .font(.adeMono(14))
        .foregroundStyle(ADEColor.textPrimary)
        .keyboardType(.URL)
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled(true)
        if let host = URL(string: url.trimmingCharacters(in: .whitespacesAndNewlines))?.host?.lowercased(),
           ApiConnectionValidation.isLoopbackHost(host) || host.hasSuffix(".localhost")
             || host == "0.0.0.0" || host.range(of: #"^127(\.[0-9]{1,3}){3}$"#, options: .regularExpression) != nil {
          Text("Each computer connects to itself at this address. Select only computers running this server.")
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
        }
      }
      .padding(.horizontal, ADEKit.inset)
      .padding(.vertical, 11)
    }
  }

  private var navigationTitleText: String {
    switch mode {
    case .create: return "Add MCP server"
    case .addAccount(let base): return "Add \(base.serviceDisplayName) account"
    case .edit(let server): return "Edit \(server.displayName)"
    }
  }

  private var showsDesktopSignInNote: Bool {
    guard mode.isNew, transport != .stdio else { return false }
    if let base = mode.baseAccount, base.matchedCatalogue?.auth == .oauth {
      return true
    }
    return secretRows.isEmpty
  }

  private var projectsSummaryHint: String {
    switch projectsScope.projectsMode {
    case .all: return "All current and future projects."
    case .except: return "Current and future projects except excluded ones."
    case .only: return "Only selected projects. Future projects won't get it."
    }
  }

  private var canSave: Bool {
    guard !store.saving, whereScopeValid,
          !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          !(transport == .stdio ? command : url).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    else { return false }
    if whereScope.whereMode == .only && whereScope.realMachineKeys.isEmpty { return false }
    if projectsScope.projectsMode == .only && projectsScope.projects.isEmpty && !projectsScope.allowsPersonalChats { return false }
    if mode.baseAccount != nil && accountLabel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return false }
    return true
  }

  var body: some View {
    NavigationStack {
      ScrollViewReader { proxy in
      ScrollView {
        VStack(alignment: .leading, spacing: ADEKit.sectionGap) {
          if let errorMessage {
            ADESettingsNotice(message: errorMessage, tone: .crit)
              .id(Self.errorAnchor)
          }

          if let base = mode.baseAccount {
            ADESettingsNotice(
              message: base.matchedCatalogue?.auth == .oauth
                ? "Name this account and choose where to use it. After saving, sign in to \(base.serviceDisplayName) on a computer in \(Brand.name) › Settings › Integrations."
                : "This account uses the same server as \(base.accountDisplayLabel). It has its own credentials and access settings.",
              tone: .neutral
            )
          }

          ADESettingsSection(mode.baseAccount == nil ? "Server" : "Account", symbol: "puzzlepiece.extension", tint: .violet) {
            ADESettingsRows {
              VStack(alignment: .leading, spacing: 6) {
                Text(mode.baseAccount == nil ? "Account label (optional)" : "Account label")
                  .font(.system(size: 12.5, weight: .medium))
                  .foregroundStyle(ADEColor.textSecondary)
                TextField(suggestedLabelPlaceholder, text: $accountLabel)
                  .accessibilityLabel(mode.baseAccount == nil ? "Account label, optional" : "Account label")
                  .font(.system(size: 15))
                  .autocorrectionDisabled(true)
                  .onChange(of: accountLabel) { _, nextLabel in
                    if let baseStem = autoNameBase, !nameEditedManually {
                      name = McpRegistryServerItem.nextUniqueName(
                        baseName: baseStem,
                        label: nextLabel,
                        existingNames: store.servers.map(\.name)
                      )
                    }
                  }
              }
              .padding(.horizontal, ADEKit.inset)
              .padding(.vertical, 11)

              VStack(alignment: .leading, spacing: 6) {
                Text(mode.baseAccount == nil ? "Server ID" : "Tool name")
                  .font(.system(size: 12.5, weight: .medium))
                  .foregroundStyle(ADEColor.textSecondary)
                TextField("e.g. sentry, higgsfield, context7", text: $name)
                  .accessibilityLabel(mode.baseAccount == nil ? "Server ID" : "Tool name")
                  .font(.adeMono(14))
                  .textInputAutocapitalization(.never)
                  .autocorrectionDisabled(true)
                  .disabled(!mode.isNew)
                  .foregroundStyle(mode.isNew ? ADEColor.textPrimary : ADEColor.textSecondary)
                  .onChange(of: name) { _, _ in
                    if mode.isNew && autoNameBase != nil {
                      // Once edited by hand away from the generated slug, keep the user's choice.
                      let generated = McpRegistryServerItem.nextUniqueName(
                        baseName: autoNameBase!,
                        label: accountLabel,
                        existingNames: store.servers.map(\.name)
                      )
                      if name != generated {
                        nameEditedManually = true
                      }
                    }
                  }
                Text(mode.isNew
                  ? "Agents use this name for the tools. It can’t be changed later."
                  : "Server ID can't be changed after setup.")
                  .font(.system(size: 12))
                  .foregroundStyle(ADEColor.textMuted)
              }
              .padding(.horizontal, ADEKit.inset)
              .padding(.vertical, 11)

              if mode.baseAccount == nil {
                transportFields
              }
            }
          }

          if mode.isNew {
            ADESettingsSection("Where it runs", symbol: "desktopcomputer", tint: .accent) {
              SettingsMcpComputersGrid(
                machines: machines,
                scope: whereScope,
                showsVaultSecurityHint: true,
                commitStyle: .immediate,
                onValidityChange: { whereScopeValid = $0 }
              ) { next in
                whereScope = next
              }

              ADESettingsRows {
                ADESettingsLink(
                  title: "Projects",
                  hint: projectsSummaryHint,
                  symbol: "folder",
                  value: projectsScope.summary(knownProjects: knownProjects, includePersonalChats: false),
                  tint: .blue
                ) {
                  SettingsMcpProjectsPickerPage(
                    title: "Projects",
                    knownProjects: knownProjects,
                    scope: projectsScope,
                    hidePersonalChats: true
                  ) { next in
                    projectsScope = next
                  }
                }
              }
            }
          }

          if showsDesktopSignInNote && mode.baseAccount?.matchedCatalogue?.auth != .oauth {
            ADESettingsNotice(
              message: "If this server needs browser sign-in, finish in \(Brand.name) on a computer under Settings › Integrations. You can also add an API key header below.",
              tone: .neutral
            )
          }

          // Optional Headers / Environment variables (sealed straight into vault with `whereScope`)
          ADESettingsSection(
            transport == .stdio ? "Environment variables" : "Headers (optional)",
            hint: "Values are stored in your encrypted vault and sent only to the computers you choose.",
            symbol: "key.fill",
            tint: .amber,
            trailing: {
              Button {
                secretRows.append(SecretFieldRow(name: "", value: ""))
              } label: {
                Label("Add", systemImage: "plus")
                  .font(.system(size: 13, weight: .semibold))
                  .foregroundStyle(ADEColor.accent)
              }
              .buttonStyle(.plain)
            }
          ) {
            if secretRows.isEmpty {
              ADESettingsRows {
                ADESettingsRow(
                  transport == .stdio ? "No environment variables" : "No custom headers",
                  hint: transport == .stdio
                    ? "Tap Add to include an API key or token."
                    : "Leave empty for browser OAuth or public servers, or tap Add for an API key header."
                )
              }
            } else {
              ADESettingsRows {
                ForEach($secretRows) { $row in
                  VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 8) {
                      TextField(
                        transport == .stdio ? "API_KEY" : "Authorization",
                        text: $row.name
                      )
                      .accessibilityLabel(transport == .stdio ? "Variable name" : "Header name")
                      .font(.adeMono(13.5))
                      .textInputAutocapitalization(.never)
                      .autocorrectionDisabled(true)
                      Button {
                        secretRows.removeAll { $0.id == row.id }
                      } label: {
                        Image(systemName: "minus.circle.fill")
                          .foregroundStyle(ADEColor.textMuted)
                          .frame(width: 44, height: 44)
                          .contentShape(Rectangle())
                      }
                      .buttonStyle(.plain)
                      .accessibilityLabel("Remove \(row.name.isEmpty ? "field" : row.name)")
                    }
                    SecureField(
                      row.alreadySaved ? "Saved — enter to replace" : "Secret value",
                      text: $row.value
                    )
                    .accessibilityLabel("Value of \(row.name.isEmpty ? "this field" : row.name)")
                    .accessibilityHint(row.alreadySaved ? "Saved. Leave empty to keep the saved value." : "")
                    .font(.adeMono(13.5))
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled(true)
                  }
                  .padding(.horizontal, ADEKit.inset)
                  .padding(.vertical, 10)
                }
              }
            }
          }
        }
        .frame(maxWidth: ADESettingsPageLayout.readingWidth, alignment: .leading)
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 16)
        .padding(.top, 12)
        .padding(.bottom, 32)
      }
      // The form is long: a refused save must not leave its reason off screen.
      .onChange(of: errorAttempt) { _, _ in
        guard let errorMessage else { return }
        withAnimation { proxy.scrollTo(Self.errorAnchor, anchor: .top) }
        UIAccessibility.post(notification: .announcement, argument: errorMessage)
      }
      }
      .background(ADEColor.pageBackground.ignoresSafeArea())
      .interactiveDismissDisabled(store.saving)
      .alert("Use saved credentials here?", isPresented: $confirmDestination) {
        Button("Use saved values") { Task { await submit(allowSavedValues: true) } }
        Button("Cancel", role: .cancel) {}
      } message: {
        Text(transport == .stdio
          ? "The new command will receive your saved environment variables. Remove or replace any values it shouldn’t receive."
          : "The new URL will receive your saved headers. Remove or replace any values it shouldn’t receive.")
      }
      .alert("Add another account?", isPresented: $confirmAccounts) {
        if let project = soleProject {
          Button("Use only this account in \(project.shownName)") {
            Task { await submit(confirmed: true) }
          }
          Button("Keep the current accounts too") {
            Task { await submit(confirmed: true, keepOthers: true) }
          }
        } else {
          Button("Share the additional account") {
            Task { await submit(confirmed: true) }
          }
        }
        Button("Cancel", role: .cancel) {}
      } message: {
        let labels = otherAccounts.map(\.accountDisplayLabel).joined(separator: ", ")
        if soleProject != nil {
          Text("Existing accounts include \(labels). Choose which accounts this project can use.")
        } else {
          Text("Projects could use this account alongside \(labels). Existing project restrictions still apply. To replace an account, choose a single project.")
        }
      }
      .navigationTitle(navigationTitleText)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Cancel") { dismiss() }
            .disabled(store.saving)
        }
        ToolbarItem(placement: .confirmationAction) {
          Button(store.saving ? "Saving…" : "Save") {
            Task { await submit() }
          }
          .disabled(!canSave)
        }
      }
    }
  }

  private func submit(confirmed: Bool = false, keepOthers: Bool = false, allowSavedValues: Bool = false) async {
    errorMessage = nil
    await validateAndSave(confirmed: confirmed, keepOthers: keepOthers, allowSavedValues: allowSavedValues)
    if errorMessage != nil { errorAttempt += 1 }
  }

  private func validateAndSave(confirmed: Bool, keepOthers: Bool, allowSavedValues: Bool) async {
    let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedLabel = accountLabel.trimmingCharacters(in: .whitespacesAndNewlines)
    // Same rule as desktop: names that differ only by case read as one server.
    if mode.isNew, let taken = store.servers.first(where: { $0.name.caseInsensitiveCompare(trimmedName) == .orderedSame }) {
      errorMessage = "You already have a server named \(taken.name)."
      return
    }
    guard trimmedLabel.utf16.count <= 80 else {
      errorMessage = "Use a shorter account label (up to 80 characters)."
      return
    }
    if secretRows.contains(where: { $0.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !$0.value.isEmpty }) {
      errorMessage = "Enter a name for each value."
      return
    }
    let cleanFieldNames = secretRows
      .map { $0.name.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
    for fieldName in cleanFieldNames where !McpRegistryServerItem.isValidFieldName(fieldName) {
      errorMessage = "Invalid \(secretField.label.lowercased()) name: \(fieldName)."
      return
    }
    let uniqueNames = secretField == .header ? cleanFieldNames.map { $0.lowercased() } : cleanFieldNames
    if Set(uniqueNames).count != cleanFieldNames.count {
      errorMessage = "Two \(secretField.label.lowercased())s have the same name."
      return
    }
    if whereScope.whereMode == .only && whereScope.realMachineKeys.isEmpty {
      errorMessage = "Select at least one computer."
      return
    }
    if projectsScope.projectsMode == .only && projectsScope.projects.isEmpty && !projectsScope.allowsPersonalChats {
      errorMessage = "Select at least one project."
      return
    }

    let drafts: [McpSecretDraft] = secretRows.compactMap { row in
      let key = row.name.trimmingCharacters(in: .whitespacesAndNewlines)
      let val = row.value.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !key.isEmpty, !val.isEmpty else { return nil }
      return McpSecretDraft(field: secretField, name: key, value: val)
    }

    let parsedArgs = argsText
      .split(whereSeparator: \.isNewline)
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }

    let connectionId: String?
    let projectAccountId: String?
    let pendingSince: Double?
    let groupId: String?
    let catalogueId: String?
    let enabled: Bool

    switch mode {
    case .create:
      connectionId = UUID().uuidString.lowercased()
      projectAccountId = nil
      pendingSince = nil
      groupId = nil
      catalogueId = nil
      enabled = true
    case .addAccount(let base):
      connectionId = UUID().uuidString.lowercased()
      projectAccountId = nil
      pendingSince = nil
      if let match = base.matchedCatalogue, !match.isNative {
        catalogueId = base.catalogueId ?? match.id
        groupId = base.groupId
      } else {
        catalogueId = base.catalogueId
        groupId = base.groupId ?? base.name
      }
      enabled = true
    case .edit(let existing):
      connectionId = existing.connectionId
      projectAccountId = existing.projectAccountId
      pendingSince = existing.pendingSince
      groupId = existing.groupId
      catalogueId = existing.catalogueId
      enabled = existing.enabled
    }

    let storedWhere: IntegrationWhereScope? = whereScope.isEverywhere ? nil : whereScope
    let storedProjects: IntegrationProjectsScope? = projectsScope.isOmissibleDefault ? nil : projectsScope

    var item = McpRegistryServerItem(
      name: trimmedName,
      connectionId: connectionId,
      projectAccountId: projectAccountId,
      pendingSince: pendingSince,
      groupId: groupId,
      label: trimmedLabel.isEmpty ? nil : String(trimmedLabel.prefix(80)),
      catalogueId: catalogueId,
      transport: transport,
      command: transport == .stdio ? command.trimmingCharacters(in: .whitespacesAndNewlines) : nil,
      args: transport == .stdio ? parsedArgs : [],
      url: transport == .stdio ? nil : url.trimmingCharacters(in: .whitespacesAndNewlines),
      envNames: transport == .stdio ? cleanFieldNames : [],
      headerNames: transport == .stdio ? [] : cleanFieldNames,
      enabled: enabled,
      whereScope: storedWhere,
      projects: storedProjects
    )

    if let original = mode.editingServer {
      if let error = item.destinationEditError(from: original, supplying: Set(drafts.map(\.name))) {
        errorMessage = error
        return
      }
      if !allowSavedValues, drafts.isEmpty, !item.hasSameDestination(as: original) {
        let saved = Set(item.transport == .stdio ? original.envNames : original.headerNames)
        if !saved.isDisjoint(with: cleanFieldNames) {
          confirmDestination = true
          return
        }
      }
    }

    if mode.isNew {
      item = item.groupedWith(store.visibleServers)
      let siblings = store.siblingServers(for: item)
      if !confirmed {
        reviewedProject = soleProject.map { store.settings.project($0) }
      }
      if !siblings.isEmpty {
        guard !trimmedLabel.isEmpty else {
          errorMessage = "Give this account a label to tell it apart."
          return
        }
        if drafts.count != cleanFieldNames.count {
          errorMessage = "Enter new values for this account or remove the unused fields."
          return
        }
        if !confirmed {
          otherAccounts = siblings
          confirmAccounts = true
          return
        }
      }
    }

    if confirmed && otherAccounts != store.siblingServers(for: item) {
      errorMessage = "The other accounts changed. Review them before saving."
      return
    }
    if let err = await store.saveServer(
      item, secrets: drafts, editing: mode.editingServer,
      replacingIn: mode.isNew ? soleProject : nil, keepOthers: keepOthers,
      confirmedAccounts: confirmed ? otherAccounts : nil, reviewedProject: reviewedProject
    ) {
      errorMessage = err
    } else {
      dismiss()
    }
  }
}
