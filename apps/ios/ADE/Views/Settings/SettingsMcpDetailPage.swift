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

  @State private var originalAccess: McpRegistryServerItem?
  @State private var accessDraft: McpRegistryServerItem?
  @State private var validComputers = true
  @State private var showingEdit = false
  @State private var actionTarget: McpRegistryServerItem?
  @State private var resetGrid = 0
  @State private var accessError: String?
  @State private var showingAddAccount = false
  @State private var showingRename = false
  @State private var renameDraft = ""
  @State private var secretEditor: SecretTarget?
  @State private var secretDraftValue = ""
  @State private var secretError: String?
  @State private var confirmsSignOut = false
  @State private var confirmsRemove = false

  struct SecretTarget: Identifiable {
    let original: McpRegistryServerItem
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
      if !store.isCurrent {
        ADESettingsPage(title: "Connection") { ADESettingsNotice(message: "Reopen Integrations in your current account.", tone: .neutral) }
      } else if let server {
        detailBody(server)
      } else {
        ADESettingsPage(title: serverName) {
          switch store.phase {
          case .loading:
            ADESettingsRows { ADESettingsLoadingRow(title: "Loading \(serverName)…") }
          case .failed(let message):
            ADESettingsNotice(message: message, actionTitle: "Retry", action: {
              Task { await store.load() }
            })
          case .signedOut:
            ADESettingsNotice(message: "Sign in to your \(Brand.name) account to manage this server.", tone: .neutral)
          case .ready:
            ADESettingsNotice(message: "\(serverName) is no longer in your account.", tone: .neutral)
          }
        }
      }
    }
    .task {
      #if DEBUG
      if store.previewProjects != nil { return }
      #endif
      accountProjects.refreshIfStale()
      // Project details read only the non-secret settings index.
      if store.phase != .ready && !store.saving { await store.load() }
    }
    .refreshable { if !store.saving, accessDraft == nil { await store.load() } }
  }

  private func discardAccess() {
    originalAccess = nil
    accessDraft = nil
    validComputers = true
    accessError = nil
    resetGrid += 1
  }

  private func stage(_ original: McpRegistryServerItem, _ change: (inout McpRegistryServerItem) -> Void) {
    accessError = nil
    let first = originalAccess ?? original
    var next = accessDraft ?? original
    change(&next)
    originalAccess = next == first ? nil : first
    accessDraft = next == first ? nil : next
  }

  private func applyAccess() async {
    guard let originalAccess, let accessDraft, validComputers else { return }
    if let error = await store.saveServer(accessDraft, secrets: [], editing: originalAccess) {
      if store.isCurrent { accessError = error }
    } else {
      discardAccess()
    }
  }

  private func detailBody(_ server: McpRegistryServerItem) -> some View {
    let access = accessDraft ?? server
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

      if !store.settings.canWrite {
        ADESettingsNotice(message: McpRegistryClientError.unsupported.userMessage, tone: .neutral)
      } else if let error = store.errorMessage, error != accessError {
        ADESettingsNotice(message: error, tone: .crit, dismiss: { store.errorMessage = nil })
      }

      if store.retryCredentialsFor?.vaultSlot == server.vaultSlot {
        ADESettingsActionRow(title: "Retry credential sync") {
          Task { await store.retryCredentialUpdate() }
        }
        .disabled(store.saving)
      }

      // Stage the account toggle and both scopes as one change.
      ADESettingsSection("Availability", symbol: "slider.horizontal.3", tint: .blue) {
        ADESettingsRows {
          ADESettingsToggleRow(
            title: "Enabled",
            hint: access.enabled
              ? "Active in project chats on the computers and projects selected below."
              : "Paused on every computer and \(Brand.cloudName).",
            isOn: Binding(
              get: { access.enabled },
              set: { next in stage(server) { $0.enabled = next } }
            ),
            disabled: store.saving
          )
          ADESettingsLink(
            title: "Projects",
            hint: projectScopeHint(access.effectiveProjects),
            symbol: "folder",
            value: access.effectiveProjects.summary(knownProjects: projects, includePersonalChats: false),
            tint: .blue
          ) {
            SettingsMcpProjectsPickerPage(
              title: "Projects",
              knownProjects: projects,
              scope: access.effectiveProjects,
              hidePersonalChats: true,
              disabled: store.saving
            ) { next in
              stage(server) { $0.projects = next.isOmissibleDefault ? nil : next }
            }
          }
        }
      }

      .disabled(!store.settings.canWrite)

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
          scope: access.effectiveWhere,
          disabled: store.saving,
          showsVaultSecurityHint: true,
          commitStyle: .immediate,
          onValidityChange: { validComputers = $0 }
        ) { next in
          stage(server) { $0.whereScope = next.isEverywhere ? nil : next }
        }
        .id(resetGrid)
        .disabled(!store.settings.canWrite)
      }

      projectExceptions(access)
      if accessDraft != nil || !validComputers {
        if let accessError {
          ADESettingsNotice(message: accessError, tone: .crit, actionTitle: "Reload", action: {
            discardAccess()
            Task { await store.load() }
          })
        }
        HStack {
          Button("Cancel") { discardAccess() }
          Spacer()
          Button(store.saving ? "Saving…" : "Apply changes") { Task { await applyAccess() } }
            .buttonStyle(.borderedProminent)
            .disabled(!validComputers || !store.settings.canWrite)
        }
        .disabled(store.saving)
      }

      // Multi-account management & account label
      accountsSection(server: server, otherSiblings: otherSiblings)
        .disabled(accessDraft != nil || !validComputers || store.saving)

      // Sign-in & Credentials
      credentialsSection(
        server: server,
        hasOAuth: hasOAuth,
        needsDesktopSignIn: needsDesktopSignIn,
        hasOwnAuthHeader: hasOwnAuthHeader,
        includesCloud: includesCloud
      )
      .disabled(accessDraft != nil || !validComputers || store.saving)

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
            actionTarget = server
            showingEdit = true
          }
          .disabled(accessDraft != nil || !validComputers || store.saving)
          ADESettingsActionRow(title: "Remove server", destructive: true) {
            actionTarget = server
            confirmsRemove = true
          }
          .disabled(accessDraft != nil || !validComputers || store.saving)
          .alert(
            "Remove \(server.displayName)?",
            isPresented: $confirmsRemove
          ) {
            Button("Remove", role: .destructive) {
              Task {
                if let actionTarget, await store.removeServer(actionTarget) {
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
      .disabled(!store.settings.canWrite)
    }
    .alert("Account label", isPresented: $showingRename) {
      TextField("e.g. Work, Personal", text: $renameDraft)
      Button("Cancel", role: .cancel) {}
      Button("Save") {
        if let actionTarget { Task { await store.updateLabel(original: actionTarget, label: renameDraft) } }
      }
    } message: {
      Text("Helps tell multiple \(server.serviceDisplayName) accounts apart. Leave blank to clear.")
    }
    .sheet(isPresented: $showingEdit) {
      SettingsMcpAddEditSheet(
        mode: .edit(actionTarget ?? server),
        machines: machines,
        knownProjects: projects,
        store: store
      )
    }
    .sheet(isPresented: $showingAddAccount) {
      SettingsMcpAddEditSheet(
        mode: .addAccount(basedOn: actionTarget ?? server),
        machines: machines,
        knownProjects: projects,
        store: store
      )
    }
    .sheet(item: $secretEditor) { target in
      secretEntrySheet(server: target.original, target: target)
    }
  }

  @ViewBuilder
  private func projectExceptions(_ connection: McpRegistryServerItem) -> some View {
    let excluded = projects.compactMap { project -> String? in
      let keys = project.mcpScopeKeys
      guard connection.effectiveProjects.allowsProject(keys: keys) else { return nil }
      let rules = store.settings.project(project, includeDeviceRules: false)
      return rules.off.contains(connection.name) || !rules.access.allowsConnection(connection, projectKeys: keys)
        ? project.shownName : nil
    }
    if !excluded.isEmpty {
      ADESettingsNotice(
        message: "Off in \(excluded.joined(separator: ", ")). Manage project choices in Settings › Your projects.",
        tone: .neutral
      )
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
            actionTarget = server
            showingRename = true
          }
          .buttonStyle(ADEKitButtonStyle())
          .disabled(store.saving || !store.settings.canWrite)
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
          disabled: store.saving || !store.settings.canWrite || atServerLimit
        ) {
          actionTarget = server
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
              actionTarget = server
              confirmsSignOut = true
            }
            .alert(
              "Sign out of \(server.displayName)?",
              isPresented: $confirmsSignOut
            ) {
              Button("Sign out", role: .destructive) {
                if let actionTarget { Task { await store.signOut(actionTarget) } }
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
              hint: saved ? "\(pair.field.label) · Saved in encrypted vault" : "\(pair.field.label) · Missing. Agents can’t use this server until you set it.",
              symbol: saved ? "lock.fill" : "exclamationmark.triangle.fill",
              tint: saved ? .green : .amber
            ) {
              Button(saved ? "Update" : "Set value") {
                secretDraftValue = ""
                secretError = nil
                secretEditor = SecretTarget(original: server, field: pair.field, name: pair.name)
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
              .accessibilityLabel("Value of \(target.name)")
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
            .disabled(store.saving)
        }
        ToolbarItem(placement: .confirmationAction) {
          Button(store.saving ? "Saving…" : "Save") {
            Task {
              let err = await store.setSecret(
                server: server,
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
    .interactiveDismissDisabled(store.saving)
  }
}
