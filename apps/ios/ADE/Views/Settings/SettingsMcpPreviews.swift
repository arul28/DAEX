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
#endif
