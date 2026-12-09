import SwiftUI

/// Unified mobile detail page for any MCP server (custom or vendor),
/// matching desktop `CustomMcpAppPage` and iOS `SettingsComposioAppDetailPage`.
struct SettingsMcpDetailPage: View {
  let serverName: String
  let syncService: SyncService
  @ObservedObject var store: McpRegistryStore
  @ObservedObject private var account = AccountService.shared
  @ObservedObject private var accountProjects = AccountProjectStore.shared
  @Environment(\.dismiss) private var dismiss

  @State private var showingEdit = false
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
    let needsOAuth = store.oauthRequired(for: server) && !hasOAuth
    let includesCloud = server.effectiveWhere.allowsCloud

    return ADESettingsPage(title: server.displayName) {
      // Hero summary on its own card, matching SettingsComposioAppDetailPage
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
        }
        Spacer(minLength: 0)
      }
      .padding(ADEKit.inset)
      .adeKitCard(padding: nil)

      if let error = store.errorMessage {
        ADESettingsNotice(message: error, tone: .crit, dismiss: { store.errorMessage = nil })
      }

      // Master enable switch + Projects scope
      ADESettingsSection("Availability", symbol: "slider.horizontal.3", tint: .blue) {
        ADESettingsRows {
          ADESettingsToggleRow(
            title: "Enabled",
            hint: server.enabled
              ? "Active for the computers and projects selected below."
              : "Paused on every computer and \(Brand.cloudName).",
            isOn: Binding(
              get: { server.enabled },
              set: { next in Task { await store.toggleEnabled(name: server.name, on: next) } }
            ),
            disabled: store.saving
          )
          ADESettingsLink(
            title: "Projects",
            hint: server.effectiveProjects.mode == "only" ? "New projects don't get it." : "New projects get it.",
            symbol: "folder",
            value: server.effectiveProjects.summary(knownProjects: projects),
            tint: .blue
          ) {
            SettingsMcpProjectsPickerPage(
              title: "Projects",
              knownProjects: projects,
              scope: server.effectiveProjects
            ) { next in
              Task { await store.updateProjects(name: server.name, projects: next) }
            }
          }
        }
      }

      // Provider-style "Use it on" computer tiles (including DAEX Cloud + server-side vault enforcement)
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
          showsVaultSecurityHint: true
        ) { next in
          Task { await store.updateWhere(name: server.name, whereScope: next) }
        }
      }

      // Sign-in & Credentials
      credentialsSection(server: server, hasOAuth: hasOAuth, needsOAuth: needsOAuth, includesCloud: includesCloud)

      // Connection details & actions
      ADESettingsSection("Connection", symbol: "link", tint: .slate) {
        ADESettingsRows {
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
          .confirmationDialog(
            "Remove \(server.displayName)?",
            isPresented: $confirmsRemove,
            titleVisibility: .visible
          ) {
            Button("Remove", role: .destructive) {
              Task {
                if await store.removeServer(name: server.name) {
                  dismiss()
                }
              }
            }
          } message: {
            Text("Removes \(server.displayName) and deletes all saved sign-ins and keys from your account.")
          }
        }
      }
    }
    .sheet(isPresented: $showingEdit) {
      SettingsMcpAddEditSheet(
        mode: .edit(server),
        machines: machines,
        knownProjects: projects,
        store: store
      )
    }
    .sheet(item: $secretEditor) { target in
      secretEntrySheet(server: server, target: target)
    }
  }

  @ViewBuilder
  private func credentialsSection(
    server: McpRegistryServerItem,
    hasOAuth: Bool,
    needsOAuth: Bool,
    includesCloud: Bool
  ) -> some View {
    let fieldPairs: [(field: McpSecretField, name: String)] =
      server.headerNames.map { (.header, $0) } + server.envNames.map { (.env, $0) }
    let hasSection = server.transport != .stdio || !fieldPairs.isEmpty

    if hasSection {
      ADESettingsSection("Sign-in & credentials", symbol: "key.fill", tint: .amber) {
        if needsOAuth {
          ADESettingsNotice(
            message: "\(server.displayName) requires browser sign-in. Open Settings › Integrations on a computer to sign in once — your selected computers\(includesCloud ? " and \(Brand.cloudName)" : "") get it automatically."
          )
        }

        ADESettingsRows {
          if hasOAuth {
            ADESettingsRow(
              "Signed in",
              hint: server.effectiveWhere.isEverywhere
                ? "Shared with all computers, including \(Brand.cloudName)."
                : "Synced only to the selected computers above.",
              symbol: "checkmark.shield.fill",
              tint: .green
            )
            ADESettingsActionRow(title: "Sign out", destructive: true) {
              confirmsSignOut = true
            }
            .confirmationDialog(
              "Sign out of \(server.displayName)?",
              isPresented: $confirmsSignOut,
              titleVisibility: .visible
            ) {
              Button("Sign out", role: .destructive) {
                Task { await store.signOut(name: server.name) }
              }
            } message: {
              Text("Agents on all computers and \(Brand.cloudName) will stop using this sign-in.")
            }
          } else if server.transport != .stdio && !needsOAuth && fieldPairs.isEmpty {
            ADESettingsRow(
              "No sign-in stored",
              hint: "If this server requires OAuth, sign in once from \(Brand.name) on a computer.",
              symbol: "person.badge.key",
              tint: .slate
            )
          }

          ForEach(fieldPairs, id: \.name) { pair in
            let saved = store.vaultKeys.contains(
              McpRegistryServerItem.vaultSecretKey(server: server.name, field: pair.field, name: pair.name)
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
    NavigationStack {
      ADESettingsPage(title: target.name) {
        if let secretError {
          ADESettingsNotice(message: secretError, tone: .crit)
        }
        ADESettingsSection(
          target.field.label,
          hint: "Stored in your encrypted \(Brand.name) vault and synced only to the computers selected for \(server.displayName)."
        ) {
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

// MARK: - Add / Edit MCP server sheet (with provider-style "Use it on" computer tiles)

struct SettingsMcpAddEditSheet: View {
  enum Mode {
    case create
    case edit(McpRegistryServerItem)

    var isNew: Bool {
      if case .create = self { return true }
      return false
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
  @State private var transport: McpTransport
  @State private var url: String
  @State private var command: String
  @State private var argsText: String
  @State private var whereScope: IntegrationWhereScope
  @State private var projectsScope: IntegrationProjectsScope
  @State private var secretRows: [SecretFieldRow]
  @State private var errorMessage: String?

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
      _transport = State(initialValue: .http)
      _url = State(initialValue: "")
      _command = State(initialValue: "")
      _argsText = State(initialValue: "")
      _whereScope = State(initialValue: initialWhere ?? .everywhere)
      _projectsScope = State(initialValue: .all)
      _secretRows = State(initialValue: [])
    case .edit(let server):
      _name = State(initialValue: server.name)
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
    }
  }

  private var secretField: McpSecretField {
    transport == .stdio ? .env : .header
  }

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: ADEKit.sectionGap) {
          if let errorMessage {
            ADESettingsNotice(message: errorMessage, tone: .crit)
          }

          ADESettingsSection("Server", symbol: "puzzlepiece.extension", tint: .violet) {
            ADESettingsRows {
              VStack(alignment: .leading, spacing: 6) {
                Text("Name")
                  .font(.system(size: 12.5, weight: .medium))
                  .foregroundStyle(ADEColor.textSecondary)
                TextField("e.g. sentry, higgsfield, context7", text: $name)
                  .font(.system(size: 15))
                  .textInputAutocapitalization(.never)
                  .autocorrectionDisabled(true)
                  .disabled(!mode.isNew)
                  .foregroundStyle(mode.isNew ? ADEColor.textPrimary : ADEColor.textSecondary)
              }
              .padding(.horizontal, ADEKit.inset)
              .padding(.vertical, 11)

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
          }

          // Provider-style "Use it on" computer tiles right inside the Add/Edit flow!
          ADESettingsSection("Where it runs", symbol: "desktopcomputer", tint: .accent) {
            SettingsMcpComputersGrid(
              machines: machines,
              scope: whereScope,
              showsVaultSecurityHint: true
            ) { next in
              whereScope = next
            }

            ADESettingsRows {
              ADESettingsLink(
                title: "Projects",
                symbol: "folder",
                value: projectsScope.summary(knownProjects: knownProjects),
                tint: .blue
              ) {
                SettingsMcpProjectsPickerPage(
                  title: "Projects",
                  knownProjects: knownProjects,
                  scope: projectsScope
                ) { next in
                  projectsScope = next
                }
              }
            }
          }

          // Optional Headers / Environment variables (sealed straight into vault with `whereScope`)
          ADESettingsSection(
            transport == .stdio ? "Environment variables" : "Headers (optional)",
            hint: "Values are sealed in your encrypted vault and only sent to the computers picked above.",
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
                    : "Leave empty for OAuth or public servers, or tap Add for an API key header."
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
      .navigationTitle(mode.isNew ? "Add MCP server" : "Edit \(name)")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Cancel") { dismiss() }
        }
        ToolbarItem(placement: .confirmationAction) {
          Button(store.saving ? "Saving…" : "Save") {
            Task { await submit() }
          }
          .disabled(store.saving || whereScope.selectedCount(in: machines) == 0)
        }
      }
    }
  }

  private func submit() async {
    let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanFieldNames = secretRows
      .map { $0.name.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
    for fieldName in cleanFieldNames where !McpRegistryServerItem.isValidFieldName(fieldName) {
      errorMessage = "Invalid \(secretField.label.lowercased()) name: \(fieldName)."
      return
    }
    let drafts: [McpSecretDraft] = secretRows.compactMap { row in
      let key = row.name.trimmingCharacters(in: .whitespacesAndNewlines)
      let val = row.value.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !key.isEmpty, !val.isEmpty else { return nil }
      return McpSecretDraft(field: secretField, name: key, value: val)
    }
    let existing: McpRegistryServerItem? = {
      if case .edit(let s) = mode { return s }
      return nil
    }()
    let parsedArgs = argsText
      .split(whereSeparator: \.isNewline)
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }

    let item = McpRegistryServerItem(
      name: trimmedName,
      label: existing?.label,
      catalogueId: existing?.catalogueId,
      transport: transport,
      command: transport == .stdio ? command.trimmingCharacters(in: .whitespacesAndNewlines) : nil,
      args: transport == .stdio ? parsedArgs : [],
      url: transport == .stdio ? nil : url.trimmingCharacters(in: .whitespacesAndNewlines),
      envNames: transport == .stdio ? cleanFieldNames : [],
      headerNames: transport == .stdio ? [] : cleanFieldNames,
      enabled: existing?.enabled ?? true,
      whereScope: whereScope,
      projects: projectsScope
    )

    if let err = await store.saveServer(item, secrets: drafts, isNew: mode.isNew) {
      errorMessage = err
    } else {
      dismiss()
    }
  }
}
