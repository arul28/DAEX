import SwiftUI

#if DEBUG
/// Fixture hosts for inspecting the new mobile MCP UI/UX in the iOS Simulator:
/// - `-adePreviewScreen settings-integrations-mcp`: Settings › Integrations with MCP servers
/// - `-adePreviewScreen settings-mcp-detail`: Unified MCP detail page (`sentry`, scoped to Mac Studio + DAEX Cloud)
/// - `-adePreviewScreen settings-mcp-add`: Add MCP server sheet with `"Use it on"` computer tiles (DAEX Cloud unchecked)
struct SettingsMcpPreviewHost: View {
  enum Kind {
    case integrations
    case detail
    case addSheet
  }

  let kind: Kind
  @EnvironmentObject private var syncService: SyncService
  @StateObject private var composioStore = ComposioAppsStore.previewFixture()
  @StateObject private var mcpStore = McpRegistryStore.previewFixture()

  var body: some View {
    switch kind {
    case .integrations:
      NavigationStack {
        SettingsIntegrationsPage(
          syncService: syncService,
          composioStore: composioStore,
          mcpStore: mcpStore
        )
      }
    case .detail:
      NavigationStack {
        SettingsMcpDetailPage(
          serverName: "sentry",
          syncService: syncService,
          store: mcpStore
        )
      }
    case .addSheet:
      SettingsMcpAddEditSheet(
        mode: .create,
        machines: mcpStore.previewMachines ?? [],
        knownProjects: mcpStore.previewProjects ?? [],
        store: mcpStore,
        initialWhere: IntegrationWhereScope(mode: "only", machines: ["mac_studio", "macbook_pro"])
      )
    }
  }
}

/// `-adePreviewScreen settings-appstore` / `settings-appstore-off`: the App Store
/// Connect card from a fixture status, with no computer and no network.
struct SettingsAppStoreConnectPreviewHost: View {
  let connected: Bool
  @EnvironmentObject private var syncService: SyncService

  var body: some View {
    NavigationStack {
      ADESettingsPage(route: .integrations) {
        SettingsAppStoreConnectCard(
          syncService: syncService,
          previewStatus: connected
            ? SettingsAppStoreConnectStatus(
              connected: true,
              keyId: "9A8B7C6D5E",
              issuerId: "69a6de7f-1234-47e3-e053-5b8c7c11a4d1",
              keyName: "AuthKey_9A8B7C6D5E",
              verifiedAt: "2026-12-11T06:30:00.000Z",
              storage: "account",
              offHere: false,
              where: nil
            )
            : SettingsAppStoreConnectStatus(connected: false, offHere: false)
        )
      }
    }
  }
}
#endif
