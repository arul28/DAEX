import SwiftUI

/// Settings › Integrations › MCP servers section on iOS.
/// Works directly against the account push-relay (no computer needs to be awake)
/// and opens the unified `SettingsMcpDetailPage` for every server.
struct SettingsMcpServersSection: View {
  let syncService: SyncService
  @ObservedObject var store: McpRegistryStore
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

  private var filteredServers: [McpRegistryServerItem] {
    let needle = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !needle.isEmpty else { return store.servers }
    return store.servers.filter {
      $0.displayName.lowercased().contains(needle)
        || $0.targetSummary.lowercased().contains(needle)
        || $0.transport.label.lowercased().contains(needle)
    }
  }

  var body: some View {
    ADESettingsSection(
      "MCP servers",
      hint: "Synced across your selected computers and \(Brand.cloudName). Works even when your computers are asleep.",
      symbol: "puzzlepiece.extension",
      tint: .violet,
      trailing: {
        if store.phase == .ready {
          Button {
            showingAdd = true
          } label: {
            Label("Add", systemImage: "plus")
              .font(.system(size: 13.5, weight: .semibold))
              .foregroundStyle(ADEColor.accent)
              .padding(.horizontal, 12)
              .frame(minHeight: 32)
              .background(ADEColor.accent.opacity(0.14), in: Capsule(style: .continuous))
              .frame(minHeight: 44)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityLabel("Add MCP server")
        }
      }
    ) {
      if let error = store.errorMessage {
        ADESettingsNotice(message: error, actionTitle: "Retry") {
          Task { await store.load() }
        }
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
        ADESettingsNotice(message: message, actionTitle: "Retry") {
          Task { await store.load() }
        }
      case .ready:
        if store.servers.isEmpty {
          emptyCard
        } else {
          if store.servers.count > 5 {
            searchField
          }
          if filteredServers.isEmpty {
            ADESettingsRows {
              ADESettingsRow("No MCP servers match \"\(searchQuery)\".")
            }
          } else {
            ADESettingsRows {
              ForEach(filteredServers) { server in
                McpServerCompactRow(
                  server: server,
                  status: store.statusBadge(for: server, machines: machines),
                  whereSummary: server.effectiveWhere.summary(machines: machines)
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
        Text("Add an HTTP, SSE, or Command MCP server and pick which computers and \(Brand.cloudName) receive it.")
          .font(.system(size: 13))
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
        Button("Add MCP server") {
          showingAdd = true
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true))
      }
      .padding(ADEKit.inset)
    }
  }

  private var searchField: some View {
    HStack(spacing: 9) {
      Image(systemName: "magnifyingglass")
        .font(.system(size: 15))
        .foregroundStyle(ADEColor.textMuted)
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
  let whereSummary: String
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
              .font(.system(size: 10.5, weight: .semibold))
              .foregroundStyle(ADEColor.textSecondary)
              .padding(.horizontal, 6)
              .padding(.vertical, 2)
              .background(ADEKit.track, in: Capsule(style: .continuous))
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
            Text(whereSummary)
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
    .accessibilityLabel("\(server.displayName), \(server.transport.label), \(status.label), \(whereSummary)")
  }
}
