import SwiftUI

/// Settings › Integrations › MCP servers section on iOS.
/// Works directly against the account push-relay (no computer needs to be awake)
/// and opens the unified `SettingsMcpDetailPage` for every server.
struct AccountMcpServersSection: View {
  let syncService: SyncService
  let store: McpRegistryStore?
  @ObservedObject private var account = AccountService.shared

  var body: some View {
    SettingsMcpServersSection(syncService: syncService, store: store)
      .id(account.currentPairingAuthorization?.generation)
  }
}

private struct SettingsMcpServersSection: View {
  let syncService: SyncService
  @StateObject private var store: McpRegistryStore

  init(syncService: SyncService, store: McpRegistryStore?) {
    self.syncService = syncService
    _store = StateObject(wrappedValue: store ?? McpRegistryStore.sharedForCurrentAccount())
  }

  @ObservedObject private var account = AccountService.shared
  @ObservedObject private var accountProjects = AccountProjectStore.shared
  @State private var searchQuery = ""
  @State private var showingAdd = false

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

  private var visibleServers: [McpRegistryServerItem] {
    store.visibleServers
  }

  private var filteredServers: [McpRegistryServerItem] {
    let needle = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !needle.isEmpty else { return visibleServers }
    return visibleServers.filter {
      $0.displayName.lowercased().contains(needle)
        || $0.name.lowercased().contains(needle)
        || $0.serviceDisplayName.lowercased().contains(needle)
        || $0.targetSummary.lowercased().contains(needle)
        || $0.transport.label.lowercased().contains(needle)
    }
  }

  var body: some View {
    ADESettingsSection(
      "MCP servers",
      hint: "Direct MCP servers for your projects, synced across your selected computers and \(Brand.cloudName). Works even when your computers are asleep.",
      symbol: "puzzlepiece.extension",
      tint: .violet,
      trailing: {
        if store.phase == .ready && store.settings.canWrite {
          Button {
            showingAdd = true
          } label: {
            Label("Add", systemImage: "plus")
          }
          .buttonStyle(ADEKitButtonStyle())
          .accessibilityLabel("Add MCP server")
        }
      }
    ) {
      // A failed load draws its own notice below.
      if store.phase == .ready, let error = store.errorMessage {
        ADESettingsNotice(message: error, actionTitle: "Retry", action: {
          Task { await store.load() }
        })
      }

      switch store.phase {
      case .loading:
        ADESettingsRows {
          ADESettingsLoadingRow(title: "Loading MCP servers…")
        }
      case .signedOut:
        ADESettingsNotice(
          message: "Sign in to your \(Brand.name) account to view and manage MCP servers across your computers and \(Brand.cloudName).",
          tone: .neutral
        )
      case .failed(let message):
        ADESettingsNotice(message: message, actionTitle: "Retry", action: {
          Task { await store.load() }
        })
      case .ready:
        if visibleServers.isEmpty {
          emptyCard
        } else {
          if visibleServers.count > 5 {
            searchField
          }
          if filteredServers.isEmpty {
            ADESettingsRows {
              ADESettingsRow("No MCP servers match \"\(searchQuery)\".")
            }
          } else {
            ADESettingsRows {
              ForEach(filteredServers) { server in
                let whereLabel = server.effectiveWhere.summary(machines: machines)
                let projectsLabel = server.effectiveProjects.summary(knownProjects: projects, includePersonalChats: false)
                McpServerCompactRow(
                  server: server,
                  status: store.statusBadge(for: server, machines: machines),
                  scopeSummary: "\(whereLabel) · \(projectsLabel)"
                ) {
                  SettingsMcpDetailPage(
                    serverName: server.name,
                    syncService: syncService,
                    store: store
                  )
                }
              }
            }
          }
        }
      }
    }
    .task { await store.load() }
    .task {
      #if DEBUG
      if store.previewProjects != nil { return }
      #endif
      accountProjects.refreshIfStale()
    }
    .sheet(isPresented: $showingAdd) {
      SettingsMcpAddEditSheet(
        mode: .create,
        machines: machines,
        knownProjects: projects,
        store: store
      )
    }
  }

  private var emptyCard: some View {
    ADESettingsRows {
      VStack(alignment: .leading, spacing: 12) {
        Text("No MCP servers yet")
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
        Text("Add an HTTP, SSE, or Command MCP server. New connections apply to all current and future projects and computers, including \(Brand.cloudName).")
          .font(.system(size: 13))
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
        Button("Add MCP server") {
          showingAdd = true
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true))
        .disabled(!store.settings.canWrite)
      }
      .padding(ADEKit.inset)
    }
  }

  private var searchField: some View {
    HStack(spacing: 9) {
      Image(systemName: "magnifyingglass")
        .font(.system(size: 15))
        .foregroundStyle(ADEColor.textMuted)
        .accessibilityHidden(true)
      TextField("Filter MCP servers", text: $searchQuery)
        .font(.system(size: 15))
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled(true)
      if !searchQuery.isEmpty {
        Button { searchQuery = "" } label: {
          Image(systemName: "xmark.circle.fill")
            .foregroundStyle(ADEColor.textMuted)
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Clear search")
        .padding(.trailing, -14)
      }
    }
    .padding(.horizontal, 14)
    .frame(minHeight: 42)
    .background(ADEKit.track, in: Capsule(style: .continuous))
  }
}

/// Compact row for one MCP server inside Settings › Integrations.
private struct McpServerCompactRow<Destination: View>: View {
  let server: McpRegistryServerItem
  let status: (label: String, tone: ADEKitTone)
  let scopeSummary: String
  @ViewBuilder var destination: () -> Destination

  var body: some View {
    ADESettingsPageLink(title: server.displayName, destination: destination) { _, _ in
      HStack(spacing: 12) {
        ADESettingsIconTile(
          symbol: server.transport.symbol,
          tint: server.enabled ? server.transport.tint : .slate,
          size: 36
        )
        .opacity(server.enabled ? 1 : 0.55)

        VStack(alignment: .leading, spacing: 3) {
          HStack(spacing: 6) {
            Text(server.displayName)
              .font(.system(size: 15.5, weight: .semibold))
              .foregroundStyle(server.enabled ? ADEColor.textPrimary : ADEColor.textSecondary)
              .lineLimit(1)
            Text(server.transport.label)
              .font(.system(size: 10.5, weight: .medium))
              .foregroundStyle(ADEColor.textMuted)
              .padding(.horizontal, 6)
              .padding(.vertical, 1.5)
              .overlay(
                Capsule(style: .continuous)
                  .strokeBorder(ADEColor.textMuted.opacity(0.45), lineWidth: 0.5)
              )
              .fixedSize()
          }
          Text(server.targetSummary)
            .font(.adeMono(11.5))
            .foregroundStyle(ADEColor.textMuted)
            .lineLimit(1)
            .truncationMode(.tail)
          HStack(spacing: 4) {
            Image(systemName: server.effectiveWhere.allowsCloud ? "cloud" : "desktopcomputer")
              .font(.system(size: 10.5, weight: .medium))
            Text(scopeSummary)
              .font(.system(size: 12))
              .lineLimit(1)
              .truncationMode(.tail)
          }
          .foregroundStyle(ADEColor.textSecondary)
        }
        .layoutPriority(1)

        Spacer(minLength: 6)

        HStack(spacing: 6) {
          ADEKitDot(tone: status.tone)
          Text(status.label)
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(status.tone == .warn ? ADEColor.warning : ADEColor.textSecondary)
            .lineLimit(1)
          ADESettingsChevron()
        }
        .fixedSize()
        .layoutPriority(2)
      }
      .padding(.horizontal, ADEKit.inset)
      .padding(.vertical, 11)
      .frame(maxWidth: .infinity, minHeight: 58, alignment: .leading)
    }
    .accessibilityElement(children: .combine)
    .accessibilityLabel("\(server.displayName), \(server.transport.label), \(status.label), \(scopeSummary)")
  }
}

// MARK: - Settings › Projects › Project detail (Folders & copies + DAEX MCP access)

/// Per-project view pushed from Settings › Projects (`Your projects`).
/// Shows which DAEX MCP accounts can apply to this project, lets the user
/// switch the project between "All shared" and "Only selected" (`mcp.access`),
/// pick specific accounts for multi-account services, and inspect Folders & copies.
struct SettingsProjectDetailPage: View {
  let projectId: String
  let syncService: SyncService

  @ObservedObject private var projectStore = AccountProjectStore.shared
  @ObservedObject private var account = AccountService.shared
  @StateObject private var mcpStore: McpRegistryStore
  @State private var previewKey = ""
  @State private var showingLocation = false
  @State private var snapshot: McpProjectSnapshot?
  @State private var draft = McpProjectAccess.defaultAccess
  @State private var accessError: String?
  @State private var loading = false
  @State private var request = UUID()

  @MainActor
  init(projectId: String, syncService: SyncService, mcpStore: McpRegistryStore? = nil) {
    self.projectId = projectId
    self.syncService = syncService
    _mcpStore = StateObject(wrappedValue: mcpStore ?? McpRegistryStore.sharedForCurrentAccount())
  }

  private var project: AccountProject? {
    #if DEBUG
    if let projects = mcpStore.previewProjects { return projects.first { $0.id == projectId } }
    #endif
    let resolvedId = projectStore.mergedTargets[projectId] ?? projectId
    return projectStore.liveProjects.first { $0.id == resolvedId }
  }

  private var machines: [IntegrationMachineOption] {
    #if DEBUG
    if let override = mcpStore.previewMachines { return override }
    #endif
    return integrationMachineOptions(account: account, syncService: syncService)
  }

  var body: some View {
    Group {
      if !mcpStore.isCurrent {
        ADESettingsPage(title: "Project") { ADESettingsNotice(message: "Reopen this project in your current account.", tone: .neutral) }
      } else if let project {
        projectBody(project)
      } else {
        ADESettingsPage(title: "Project") {
          ADESettingsNotice(message: "This project was removed from your account.", tone: .neutral)
        }
      }
    }
    .task(id: project?.mcpReadAccessRows) {
      guard let project, mcpStore.isCurrent else { return }
      if let snapshot, draft != snapshot.access, snapshot.revisions.map(\.row) == mcpStore.settings.project(project).revisions.map(\.row) { return }
      await reload(project)
    }
    .sheet(isPresented: $showingLocation) {
      ProjectLocationScreen(projectId: project?.id ?? projectId)
    }
  }

  private func projectBody(_ project: AccountProject) -> some View {
    let copyCount = Set(project.copies.map(\.machineKey)).count
    let copySummary: String = {
      if project.storageKind == "local" {
        return hubLocalPlaceLine(project, machines: account.machines)
      }
      if copyCount == 0 { return "No computer copies yet" }
      return copyCount == 1 ? "On 1 computer" : "On \(copyCount) computers"
    }()

    return ADESettingsPage(
      title: project.shownName,
      subtitle: project.storageKind == "local" ? copySummary : project.addressLabel
    ) {
      ADESettingsSection("Location", symbol: "folder", tint: .teal) {
        ADESettingsRows {
          Button {
            showingLocation = true
          } label: {
            ADESettingsRow(
              title: "Folders & copies",
              hint: copySummary,
              symbol: "externaldrive",
              tint: .teal
            ) {
              ADESettingsChevron()
            }
            .contentShape(Rectangle())
          }
          .buttonStyle(ADEKitRowButtonStyle())
        }
      }

      ADESettingsSection(
        "\(Brand.name) MCP connections",
        hint: "Choose which accounts agents can use here. Preview checks access rules only. Sign-ins and installed commands may differ.",
        symbol: "puzzlepiece.extension", tint: .violet
      ) {
        if let accessError {
          ADESettingsNotice(message: accessError, tone: .crit, actionTitle: "Reload", action: {
            Task { await reload(project) }
          })
        }
        if loading {
          ADESettingsRows { ADESettingsLoadingRow(title: "Loading connections…") }
        } else if let snapshot {
          let groups = McpRegistryStore.serviceGroups(snapshot)
          if !mcpStore.settings.canWrite {
            ADESettingsNotice(message: McpRegistryClientError.unsupported.userMessage, tone: .neutral)
          }
          if let preview = previewMachine {
            ADESettingsRows {
              Menu {
                ForEach(machines) { machine in
                  Button { previewKey = machine.key } label: {
                    if machine.key == preview.key { Label(machine.name, systemImage: "checkmark") }
                    else { Text(machine.name) }
                  }
                }
              } label: {
                ADESettingsRow(title: "Preview on", hint: preview.name, symbol: preview.symbol, tint: .violet) {
                  Image(systemName: "chevron.up.chevron.down").font(.footnote.weight(.semibold))
                }
                .multilineTextAlignment(.leading)
                .contentShape(Rectangle())
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Preview on " + preview.name)
              }
            }
          }
          if project.mcpAccessRow != nil {
            projectRule.disabled(!mcpStore.settings.canWrite)
          } else {
            ADESettingsNotice(message: "Publish this project to choose connections.", tone: .neutral)
          }
          if groups.isEmpty {
            ADESettingsRows {
              ADESettingsRow("No MCP connections", hint: "Add a connection in Settings › Integrations.")
            }
          }
          ForEach(groups) { group in
            serviceCard(group, project: project, snapshot: snapshot)
              .disabled(project.mcpAccessRow == nil || mcpStore.saving || !mcpStore.settings.canWrite)
          }
        }
      }
    }
    .refreshable {
      guard !mcpStore.saving, draft == snapshot?.access || snapshot == nil else { return }
      await reload(project)
    }
    .safeAreaInset(edge: .bottom) {
      if let snapshot, draft != snapshot.access {
        HStack {
          Button("Cancel") {
            draft = snapshot.access
            accessError = nil
          }
          Spacer()
          Button(mcpStore.saving ? "Saving…" : "Apply changes") {
            Task {
              let change = draft
              let error = await mcpStore.saveProjectAccess(change, for: project, original: snapshot)
              guard !Task.isCancelled else { return }
              accessError = error
              if error == nil {
                await reload(project)
              }
            }
          }
          .buttonStyle(.borderedProminent)
        }
        .disabled(mcpStore.saving || loading || !mcpStore.settings.canWrite)
        .padding()
        .background(.regularMaterial)
      }
    }
  }

  private func reload(_ project: AccountProject) async {
    let token = UUID()
    request = token
    accessError = nil
    snapshot = nil
    loading = true
    defer { if request == token { loading = false } }
    do {
      let fresh = try await mcpStore.projectSettings(for: project)
      guard !Task.isCancelled, request == token else { return }
      snapshot = fresh
      draft = fresh.access
    } catch {
      guard !Task.isCancelled, request == token else { return }
      accessError = (error as? McpRegistryClientError)?.userMessage ?? "Couldn’t read project connections."
    }
  }

  private var projectRule: some View {
    ADESettingsRows {
      VStack(alignment: .leading, spacing: 10) {
        Picker("Project access", selection: $draft.mode) {
          Text("All shared").tag(McpProjectAccessMode.all)
          Text("Only selected").tag(McpProjectAccessMode.only)
        }
        .pickerStyle(.segmented)
        .disabled(mcpStore.saving)
        Text(draft.mode == .all
          ? "New shared connections apply here unless you choose accounts below."
          : "New shared connections stay off. Connections added specifically for this project still apply.")
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
      }
      .padding(ADEKit.inset)
    }
  }

  private var previewMachine: IntegrationMachineOption? {
    let options = machines
    return options.first { $0.key == previewKey } ?? options.first
  }

  private func accessSummary(
    _ server: McpRegistryServerItem, snapshot: McpProjectSnapshot, selected: Bool,
    eligible: Bool, preview: IntegrationMachineOption?
  ) -> String {
    if !eligible { return "Excluded in the connection’s settings" }
    if !server.enabled { return "Paused across your account" }
    if !selected { return "Off here" }
    guard let machine = preview else { return server.effectiveWhere.summary(machines: machines) }
    let disabled = machine.deviceId.map {
      snapshot.deviceOff[McpAccessRow(scope: "all", key: "device.\($0).mcp.off")]?.contains(server.name) == true
    } ?? false
    return !disabled && server.effectiveWhere.allowsMachine(machine)
      ? "Allowed on \(machine.name)" : "Off on \(machine.name)"
  }

  private func serviceCard(
    _ group: McpServiceGroup, project: AccountProject, snapshot: McpProjectSnapshot
  ) -> some View {
    let keys = project.mcpScopeKeys
    let explicit = draft.selections[group.serviceKey]
    let ids = explicit ?? group.servers.filter {
      snapshot.includes($0, keys: keys) && draft.allowsConnection($0, projectKeys: keys)
    }.map(\.projectSelectionId)
    let missing = ids.contains { id in !group.servers.contains { $0.projectSelectionId == id } }
    let preview = previewMachine

    let single = group.servers.count == 1 && !missing
    let rule = explicit == nil ? "Following project rule" : ids.isEmpty ? "Off for this project" : "Only selected accounts"
    return ADESettingsRows {
      if !single {
        ADESettingsRow(group.displayName, hint: rule, symbol: "puzzlepiece.extension", tint: .violet)
      }
      if missing {
        ADESettingsRow(
          "Selected account removed",
          hint: "No other account takes its place automatically.",
          symbol: "exclamationmark.triangle.fill", tint: .amber
        )
      }
      ForEach(group.servers) { server in
        let id = server.projectSelectionId
        let selected = ids.contains(id)
        let eligible = snapshot.includes(server, keys: keys)
        let hint = accessSummary(server, snapshot: snapshot, selected: selected, eligible: eligible, preview: preview)
        let label = server.accountDisplayLabel
        let name = single && group.displayName.localizedCaseInsensitiveCompare(label) != .orderedSame
          ? "\(group.displayName) · \(label)" : label
        Button {
          let next = selected ? ids.filter { $0 != id } : ids + [id]
          draft = draft.selectingAccounts(service: group.serviceKey, ids: next)
        } label: {
          ADESettingsRow(
            title: name, hint: single && explicit == nil ? "\(hint) · Project rule" : hint,
            symbol: single ? "puzzlepiece.extension" : nil, tint: .violet
          ) {
            Image(systemName: selected ? "checkmark.circle.fill" : "circle")
              .font(.system(size: 20))
              .foregroundStyle(selected ? ADEColor.accent : ADEColor.textMuted)
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(ADEKitRowButtonStyle())
        .accessibilityValue(selected ? "Selected" : "Not selected")
        .disabled(!selected && !eligible)
        HStack {
          Button(single ? "Only this account" : "Use only") {
            draft = draft.selectingAccounts(service: group.serviceKey, ids: [id])
          }
          .accessibilityLabel("Use only \(server.accountDisplayLabel)")
          .disabled(!eligible || explicit == [id])
          Spacer()
          NavigationLink("Manage") {
            SettingsMcpDetailPage(serverName: server.name, syncService: syncService, store: mcpStore)
          }
          .disabled(draft != snapshot.access)
          .accessibilityLabel("Manage \(server.accountDisplayLabel)")
        }
        .padding(.horizontal, ADEKit.inset)
        .font(.subheadline.weight(.medium))
        .frame(minHeight: 44)
      }
      if !single && !group.servers.isEmpty && explicit != [] {
        ADESettingsActionRow(title: "Turn off here") {
          draft = draft.selectingAccounts(service: group.serviceKey, ids: [])
        }
      }
      if explicit != nil {
        ADESettingsActionRow(title: "Follow project rule") {
          draft = draft.selectingAccounts(service: group.serviceKey, ids: nil)
        }
      }
    }
  }
}
