import SwiftUI

/// Unified mobile detail page for any direct MCP server (custom or vendor),
/// supporting precise All / All except / Only computer and project scopes,
/// multiple accounts per service, encrypted vault credentials, and accurate
/// desktop-only browser sign-in guidance.
struct SettingsMcpDetailPage: View {
  let serverName: String
  let syncService: SyncService
  @ObservedObject var store: McpRegistryStore
  @ObservedObject private var account = AccountService.shared
  @ObservedObject private var accountProjects = AccountProjectStore.shared
  @Environment(\.dismiss) private var dismiss

  @State private var showingEdit = false
  @State private var showingAddAccount = false
  @State private var showingRename = false
  @State private var renameDraft = ""
  @State private var secretEditor: SecretTarget?
  @State private var secretDraftValue = ""
  @State private var secretError: String?
  @State private var confirmsSignOut = false
  @State private var confirmsRemove = false

  struct SecretTarget: Identifiable {
    let field: McpSecretField
    let name: String
    var id: String { "\(field.rawValue):\(name)" }
  }

  private var server: McpRegistryServerItem? {
    store.server(named: serverName)
  }

  private var machines: [IntegrationMachineOption] {
    #if DEBUG
    if let override = store.previewMachines { return override }
    #endif
    return integrationMachineOptions(account: account, syncService: syncService)
  }

  private var projects: [AccountProject] {
    #if DEBUG
    if let override = store.previewProjects { return override }
    #endif
    return accountProjects.liveProjects
  }

  var body: some View {
    Group {
      if let server {
        detailBody(server)
      } else {
        ADESettingsPage(title: serverName) {
          ADESettingsNotice(message: "\(serverName) is no longer in your account.", tone: .neutral)
        }
      }
    }
  }

  private func detailBody(_ server: McpRegistryServerItem) -> some View {
    let badge = store.statusBadge(for: server, machines: machines)
    let hasOAuth = store.hasOAuthToken(for: server)
    let needsDesktopSignIn = store.needsDesktopSignIn(for: server)
    let hasOwnAuthHeader = store.hasSavedAuthHeader(for: server)
    let includesCloud = server.effectiveWhere.allowsCloud
    let siblings = store.siblingServers(for: server)
    let otherSiblings = siblings.filter { $0.name != server.name }

    return ADESettingsPage(title: server.displayName) {
      // Hero summary card
      HStack(alignment: .center, spacing: 14) {
        ADESettingsIconTile(
          symbol: server.transport.symbol,
          tint: server.enabled ? server.transport.tint : .slate,
          size: 48
        )
        .opacity(server.enabled ? 1 : 0.55)

        VStack(alignment: .leading, spacing: 5) {
          HStack(spacing: 8) {
            ADESettingsStatus(text: badge.label, tone: badge.tone)
            Text(server.transport.label)
              .font(.system(size: 10.5, weight: .medium))
              .foregroundStyle(ADEColor.textMuted)
              .padding(.horizontal, 6)
              .padding(.vertical, 1.5)
              .overlay(
                Capsule(style: .continuous)
                  .strokeBorder(ADEColor.textMuted.opacity(0.45), lineWidth: 0.5)
              )
          }
          Text(server.rawTarget)
            .font(.adeMono(12.5))
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(2)
            .truncationMode(.middle)
            .fixedSize(horizontal: false, vertical: true)
          if server.displayName.caseInsensitiveCompare(server.name) != .orderedSame {
            Text(server.name)
              .font(.adeMono(11))
              .foregroundStyle(ADEColor.textMuted)
              .lineLimit(1)
          }
        }
        Spacer(minLength: 0)
      }
      .padding(ADEKit.inset)
      .adeKitCard(padding: nil)

      if let error = store.errorMessage {
        ADESettingsNotice(message: error, tone: .crit, dismiss: { store.errorMessage = nil })
      }

      // Master enable switch + Projects scope (personal chats hidden & preserved on round trip)
      ADESettingsSection("Availability", symbol: "slider.horizontal.3", tint: .blue) {
        ADESettingsRows {
          ADESettingsToggleRow(
            title: "Enabled",
            hint: server.enabled
              ? "Active in project chats on the computers and projects selected below."
              : "Paused on every computer and \(Brand.cloudName).",
            isOn: Binding(
              get: { server.enabled },
              set: { next in Task { await store.toggleEnabled(name: server.name, on: next) } }
            ),
            disabled: store.saving
          )
          ADESettingsLink(
            title: "Projects",
            hint: projectScopeHint(server.effectiveProjects),
            symbol: "folder",
            value: server.effectiveProjects.summary(knownProjects: projects, includePersonalChats: false),
            tint: .blue
          ) {
            SettingsMcpProjectsPickerPage(
              title: "Projects",
              knownProjects: projects,
              scope: server.effectiveProjects,
              hidePersonalChats: true,
              disabled: store.saving
            ) { next in
              Task { await store.updateProjects(name: server.name, projects: next) }
            }
          }
        }
      }

      // All / All except / Only computer picker (including DAEX Cloud + server-side vault enforcement)
      ADESettingsSection(
        "Computers",
        symbol: "desktopcomputer",
        tint: .accent,
        trailing: {
          if store.saving {
            ProgressView().controlSize(.small)
          }
        }
      ) {
        SettingsMcpComputersGrid(
          machines: machines,
          scope: server.effectiveWhere,
          disabled: store.saving,
          showsVaultSecurityHint: true,
          commitStyle: .explicitApply
        ) { next in
          Task { await store.updateWhere(name: server.name, whereScope: next) }
        }
      }

      // Multi-account management & account label
      accountsSection(server: server, otherSiblings: otherSiblings)

      // Sign-in & Credentials
      credentialsSection(
        server: server,
        hasOAuth: hasOAuth,
        needsDesktopSignIn: needsDesktopSignIn,
        hasOwnAuthHeader: hasOwnAuthHeader,
        includesCloud: includesCloud
      )

      // Connection details & actions
      ADESettingsSection("Connection", symbol: "link", tint: .slate) {
        ADESettingsRows {
          ADESettingsValueRow(title: "Server ID", value: server.name, mono: true)
          ADESettingsValueRow(title: "Transport", value: server.transport.label)
          if server.transport == .stdio {
            ADESettingsValueRow(title: "Command", value: server.command ?? "", mono: true)
            if !server.args.isEmpty {
              ADESettingsValueRow(title: "Arguments", value: server.args.joined(separator: " "), mono: true)
            }
          } else {
            ADESettingsValueRow(title: "Server URL", value: server.url ?? "", mono: true)
          }
          ADESettingsActionRow(title: "Edit connection") {
            showingEdit = true
          }
          ADESettingsActionRow(title: "Remove server", destructive: true) {
            confirmsRemove = true
          }
          .alert(
            "Remove \(server.displayName)?",
            isPresented: $confirmsRemove
          ) {
            Button("Remove", role: .destructive) {
              Task {
                if await store.removeServer(name: server.name) {
                  dismiss()
                }
              }
            }
            Button("Cancel", role: .cancel) {}
          } message: {
            Text(otherSiblings.isEmpty
              ? "Removes \(server.displayName) and deletes its saved sign-ins and keys from your account."
              : "Removes \(server.displayName) and deletes its saved sign-ins and keys. Your other \(server.serviceDisplayName) accounts stay intact.")
          }
        }
      }
    }
    .alert("Account label", isPresented: $showingRename) {
      TextField("e.g. Work, Personal", text: $renameDraft)
      Button("Cancel", role: .cancel) {}
      Button("Save") {
        Task { await store.updateLabel(name: server.name, label: renameDraft) }
      }
    } message: {
      Text("Helps tell multiple \(server.serviceDisplayName) accounts apart. Leave blank to clear.")
    }
    .sheet(isPresented: $showingEdit) {
      SettingsMcpAddEditSheet(
        mode: .edit(server),
        machines: machines,
        knownProjects: projects,
        store: store
      )
    }
    .sheet(isPresented: $showingAddAccount) {
      SettingsMcpAddEditSheet(
        mode: .addAccount(basedOn: server),
        machines: machines,
        knownProjects: projects,
        store: store
      )
    }
    .sheet(item: $secretEditor) { target in
      secretEntrySheet(server: server, target: target)
    }
  }

  private func projectScopeHint(_ scope: IntegrationProjectsScope) -> String {
    switch scope.projectsMode {
    case .all:
      return "All current and future projects. Pick per-project overrides in Settings › Your projects."
    case .except:
      return "Current and future projects except excluded ones."
    case .only:
      return "Only selected projects. Future projects won't get it."
    }
  }

  @ViewBuilder
  private func accountsSection(
    server: McpRegistryServerItem,
    otherSiblings: [McpRegistryServerItem]
  ) -> some View {
    let atServerLimit = store.servers.count >= McpRegistryLimits.maxServers
    ADESettingsSection(
      otherSiblings.isEmpty ? "Account" : "\(server.serviceDisplayName) accounts",
      hint: otherSiblings.isEmpty
        ? "Add another account if different projects need separate credentials."
        : "Choose which \(server.serviceDisplayName) account each project uses in Settings › Your projects.",
      symbol: "person.2",
      tint: .teal
    ) {
      ADESettingsRows {
        ADESettingsRow(
          title: "Account label",
          hint: server.label?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
            ? server.label
            : "None (optional, e.g. Work or Personal)"
        ) {
          Button(server.label == nil ? "Add label" : "Rename") {
            renameDraft = server.label ?? ""
            showingRename = true
          }
          .buttonStyle(ADEKitButtonStyle())
          .disabled(store.saving)
        }

        ForEach(otherSiblings) { sibling in
          let siblingBadge = store.statusBadge(for: sibling, machines: machines)
          let siblingScope = "\(sibling.effectiveWhere.summary(machines: machines)) · \(sibling.effectiveProjects.summary(knownProjects: projects, includePersonalChats: false))"
          ADESettingsPageLink(title: sibling.displayName) {
            SettingsMcpDetailPage(
              serverName: sibling.name,
              syncService: syncService,
              store: store
            )
          } label: { _, _ in
            ADESettingsRow(
              title: sibling.accountDisplayLabel,
              hint: siblingScope,
              symbol: "person.crop.circle",
              tint: sibling.enabled ? .teal : .slate
            ) {
              HStack(spacing: 6) {
                ADEKitDot(tone: siblingBadge.tone)
                Text(siblingBadge.label)
                  .font(.system(size: 12.5, weight: .medium))
                  .foregroundStyle(siblingBadge.tone == .warn ? ADEColor.warning : ADEColor.textSecondary)
                ADESettingsChevron()
              }
            }
          }
        }

        ADESettingsActionRow(
          title: "Add another \(server.serviceDisplayName) account",
          symbol: "plus.circle",
          disabled: store.saving || atServerLimit
        ) {
          showingAddAccount = true
        }
      }
    }
  }

  private func scopeDeliveryPhrase(for scope: IntegrationWhereScope) -> String {
    let includesCloud = scope.allowsCloud
    switch scope.whereMode {
    case .everywhere:
      return "all your current and future computers and \(Brand.cloudName) receive it automatically"
    case .except:
      return "your allowed computers\(includesCloud ? " and \(Brand.cloudName)" : "") receive it automatically"
    case .only:
      return "the selected computers above\(includesCloud ? " (including \(Brand.cloudName))" : "") receive it automatically"
    }
  }

  @ViewBuilder
  private func credentialsSection(
    server: McpRegistryServerItem,
    hasOAuth: Bool,
    needsDesktopSignIn: Bool,
    hasOwnAuthHeader: Bool,
    includesCloud: Bool
  ) -> some View {
    let fieldPairs: [(field: McpSecretField, name: String)] =
      server.headerNames.map { (.header, $0) } + server.envNames.map { (.env, $0) }
    let hasSection = server.transport != .stdio || !fieldPairs.isEmpty

    if hasSection {
      ADESettingsSection("Sign-in & credentials", symbol: "key.fill", tint: .amber) {
        if needsDesktopSignIn {
          ADESettingsNotice(
            message: "\(server.displayName) signs in through a browser on a computer. Open \(Brand.name) on Mac, Windows, or Linux › Settings › Integrations to sign in once — \(scopeDeliveryPhrase(for: server.effectiveWhere))."
          )
        }

        ADESettingsRows {
          if hasOAuth {
            let signedInHint: String = {
              switch server.effectiveWhere.whereMode {
              case .everywhere:
                return "Saved in your encrypted vault for all current and future computers, including \(Brand.cloudName). Re-sign in or switch accounts on a computer."
              case .except:
                return "Saved in your encrypted vault for allowed computers\(includesCloud ? " and \(Brand.cloudName)" : "") (excluded computers aren't sent it). Re-sign in on a computer."
              case .only:
                return "Saved in your encrypted vault only for the selected computers above\(includesCloud ? "" : " (\(Brand.cloudName) excluded)"). Re-sign in on a computer."
              }
            }()
            ADESettingsRow(
              "Signed in",
              hint: signedInHint,
              symbol: "checkmark.shield.fill",
              tint: .green
            )
            ADESettingsActionRow(title: "Sign out", destructive: true) {
              confirmsSignOut = true
            }
            .alert(
              "Sign out of \(server.displayName)?",
              isPresented: $confirmsSignOut
            ) {
              Button("Sign out", role: .destructive) {
                Task { await store.signOut(name: server.name) }
              }
              Button("Cancel", role: .cancel) {}
            } message: {
              Text("Agents on all computers and \(Brand.cloudName) will stop using this sign-in. Sign back in from \(Brand.name) on a computer.")
            }
          } else if server.transport != .stdio && !needsDesktopSignIn && !hasOwnAuthHeader && fieldPairs.isEmpty {
            ADESettingsRow(
              "Browser sign-in (computer only)",
              hint: "If this server requires OAuth, sign in once from \(Brand.name) on a computer. For an API key, add a header in Edit connection.",
              symbol: "desktopcomputer",
              tint: .slate
            )
          }

          ForEach(fieldPairs, id: \.name) { pair in
            let saved = store.vaultKeys.contains(
              McpRegistryServerItem.vaultSecretKey(server: server.vaultSlot, field: pair.field, name: pair.name)
            )
            ADESettingsRow(
              title: pair.name,
              hint: saved ? "\(pair.field.label) · Saved in encrypted vault" : "\(pair.field.label) · Missing value",
              symbol: saved ? "lock.fill" : "exclamationmark.triangle.fill",
              tint: saved ? .green : .amber
            ) {
              Button(saved ? "Update" : "Set value") {
                secretDraftValue = ""
                secretError = nil
                secretEditor = SecretTarget(field: pair.field, name: pair.name)
              }
              .buttonStyle(ADEKitButtonStyle(prominent: !saved))
            }
          }
        }
      }
    }
  }

  private func secretEntrySheet(server: McpRegistryServerItem, target: SecretTarget) -> some View {
    let vaultScopeHint: String = {
      switch server.effectiveWhere.whereMode {
      case .everywhere:
        return "Stored in your encrypted \(Brand.name) vault and synced to all current and future computers, including \(Brand.cloudName)."
      case .except:
        return "Stored in your encrypted \(Brand.name) vault and synced to all computers except those excluded for \(server.displayName)."
      case .only:
        return "Stored in your encrypted \(Brand.name) vault and synced only to the computers selected for \(server.displayName)."
      }
    }()
    return NavigationStack {
      ADESettingsPage(title: target.name) {
        if let secretError {
          ADESettingsNotice(message: secretError, tone: .crit)
        }
        ADESettingsSection(target.field.label, hint: vaultScopeHint) {
          ADESettingsRows {
            SecureField("Paste secret value", text: $secretDraftValue)
              .font(.adeMono(14))
              .textInputAutocapitalization(.never)
              .autocorrectionDisabled(true)
              .padding(.horizontal, ADEKit.inset)
              .padding(.vertical, 13)
          }
        }
      }
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Cancel") { secretEditor = nil }
        }
        ToolbarItem(placement: .confirmationAction) {
          Button(store.saving ? "Saving…" : "Save") {
            Task {
              let err = await store.setSecret(
                server: server.name,
                field: target.field,
                fieldName: target.name,
                value: secretDraftValue
              )
              if let err {
                secretError = err
              } else {
                secretEditor = nil
              }
            }
          }
          .disabled(store.saving || secretDraftValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
      }
    }
    .presentationDetents([.medium])
  }
}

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
    var alreadySaved: Bool = false
  }

  let mode: Mode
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

  @State private var confirmAccounts = false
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
    self.mode = mode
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
        SecretFieldRow(name: $0, value: "", alreadySaved: false)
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
      _secretRows = State(initialValue: existingNames.map {
        SecretFieldRow(name: $0, value: "", alreadySaved: true)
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
        .font(.adeMono(14))
        .foregroundStyle(ADEColor.textPrimary)
        .keyboardType(.URL)
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled(true)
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
      ScrollView {
        VStack(alignment: .leading, spacing: ADEKit.sectionGap) {
          if let errorMessage {
            ADESettingsNotice(message: errorMessage, tone: .crit)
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

          // Precise All / All except / Only pickers (default: all current & future projects and computers incl. DAEX Cloud)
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

          if showsDesktopSignInNote && mode.baseAccount?.matchedCatalogue?.auth != .oauth {
            ADESettingsNotice(
              message: "If this server needs browser sign-in, finish in \(Brand.name) on a computer under Settings › Integrations. You can also add an API key header below.",
              tone: .neutral
            )
          }

          // Optional Headers / Environment variables (sealed straight into vault with `whereScope`)
          ADESettingsSection(
            transport == .stdio ? "Environment variables" : "Headers (optional)",
            hint: "Values are sealed in your encrypted vault and only sent to the computers allowed above.",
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
                      .font(.adeMono(13.5))
                      .textInputAutocapitalization(.never)
                      .autocorrectionDisabled(true)
                      Button {
                        secretRows.removeAll { $0.id == row.id }
                      } label: {
                        Image(systemName: "minus.circle.fill")
                          .foregroundStyle(ADEColor.textMuted)
                          .frame(width: 32, height: 32)
                      }
                      .buttonStyle(.plain)
                      .accessibilityLabel("Remove \(row.name.isEmpty ? "field" : row.name)")
                    }
                    SecureField(
                      row.alreadySaved ? "Saved — enter to replace" : "Secret value",
                      text: $row.value
                    )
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
      .background(ADEColor.pageBackground.ignoresSafeArea())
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
    let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedLabel = accountLabel.trimmingCharacters(in: .whitespacesAndNewlines)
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
    let pendingSince: Double?
    let groupId: String?
    let catalogueId: String?
    let enabled: Bool

    switch mode {
    case .create:
      connectionId = UUID().uuidString.lowercased()
      pendingSince = nil
      groupId = nil
      catalogueId = nil
      enabled = true
    case .addAccount(let base):
      connectionId = UUID().uuidString.lowercased()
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

    if let original = mode.editingServer, !allowSavedValues {
      let changed = item.transport == .stdio
        ? item.command != original.command || item.args != original.args
        : item.url != original.url
      let fields = Set(item.transport == .stdio ? original.envNames : original.headerNames)
      let reentered = Set(drafts.map(\.name))
      if changed && cleanFieldNames.contains(where: { fields.contains($0) && !reentered.contains($0) }) {
        confirmDestination = true
        return
      }
    }

    if mode.isNew {
      if item.matchedCatalogue == nil, item.groupId == nil, let same = store.visibleServers.first(where: { other in
        item.transport == .stdio
          ? other.transport == .stdio && other.command == item.command && other.args == item.args
          : other.transport != .stdio && other.url == item.url
      }) {
        item.groupId = same.groupId ?? same.name
      }
      let siblings = store.siblingServers(for: item)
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

    if let err = await store.saveServer(
      item, secrets: drafts, editing: mode.editingServer,
      replacingIn: confirmed ? soleProject : nil, keepOthers: keepOthers,
      confirmedAccounts: confirmed ? otherAccounts.map(\.effectiveConnectionId) : nil
    ) {
      errorMessage = err
    } else {
      dismiss()
    }
  }
}
