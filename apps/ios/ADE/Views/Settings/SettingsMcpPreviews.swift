import SwiftUI

#if DEBUG
/// Fixture hosts for inspecting the new mobile MCP UI/UX in the iOS Simulator:
/// - `-adePreviewScreen settings-integrations-mcp`: Settings › Integrations with MCP servers
/// - `-adePreviewScreen settings-integrations-offline`: the same with no computer; the account answers for Linear and Jira
/// - `-adePreviewScreen settings-jira-connect` / `settings-jira-connected` / `settings-jira-broken`: the Jira page
/// - `-adePreviewScreen settings-linear-unchecked`: the Linear page when nobody answered
/// - `-adePreviewScreen settings-mcp-detail`: Unified MCP detail page (`sentry`, scoped to Mac Studio + DAEX Cloud)
/// - `-adePreviewScreen settings-mcp-project`: Choose accounts and preview project access on a computer or Cloud
/// - `-adePreviewScreen settings-mcp-add`: Add MCP server sheet (defaults to all current and future computers including DAEX Cloud)
struct SettingsMcpPreviewHost: View {
  enum Kind {
    case integrations
    case integrationsOffline
    case jira(SettingsJiraStatus)
    case linear(LinearConnectionStatus)
    case detail
    case projectDetail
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
    case .integrationsOffline:
      NavigationStack {
        SettingsIntegrationsPage(
          syncService: syncService,
          composioStore: composioStore,
          mcpStore: mcpStore,
          initialAnchor: "linear",
          previewConnections: (
            linear: LinearConnectionStatus(connected: true, organizationName: "Acme"),
            jira: SettingsJiraStatus(connected: false)
          )
        )
      }
    case .jira(let status):
      NavigationStack {
        SettingsJiraConnectionPage(status: status, isPreview: true)
      }
    case .linear(let status):
      NavigationStack {
        LinearConnectionScreen(store: LinearPaneStore(sync: syncService), previewStatus: status)
      }
    case .projectDetail:
      NavigationStack {
        SettingsProjectDetailPage(projectId: "proj_ade", syncService: syncService, mcpStore: mcpStore)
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
        store: mcpStore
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
              keyName: "DAEX",
              teamName: "Acme Studio LLC",
              verifiedAt: "2026-12-11T06:30:00.000Z",
              storage: "account",
              offHere: false,
              where: nil,
              teams: [
                .init(
                  id: "69a6de7f-1234-47e3-e053-5b8c7c11a4d1",
                  teamName: "Acme Studio LLC",
                  keyId: "9A8B7C6D5E",
                  issuerId: "69a6de7f-1234-47e3-e053-5b8c7c11a4d1",
                  keyName: "DAEX",
                  verifiedAt: "2026-12-11T06:30:00.000Z",
                  isDefault: true
                ),
                .init(
                  id: "44b2ae10-9876-41a2-b109-123456789abc",
                  teamName: "Personal Team",
                  keyId: "2F4G6H8J0K",
                  issuerId: "44b2ae10-9876-41a2-b109-123456789abc",
                  keyName: "DAEX",
                  verifiedAt: "2026-12-11T05:45:00.000Z",
                  isDefault: false
                ),
              ],
              appsCount: 4
            )
            : SettingsAppStoreConnectStatus(connected: false, offHere: false),
          previewApps: connected ? [
            (.init(id: "6700000001", name: "Acme Shop", bundleId: "com.acme.shop"),
             .init(appId: "6700000001", health: "green", nextAction: "No action needed.",
                   appStore: .init(version: "2.3.1", state: "READY_FOR_DISTRIBUTION"),
                   testflight: .init(state: "IN_BETA_TESTING"),
                   latestBuild: .init(version: "2.4.0", buildNumber: "412", processingState: "VALID", expired: false))),
            (.init(id: "6700000002", name: "Trailhead", bundleId: "com.acme.trailhead"),
             .init(appId: "6700000002", health: "yellow", nextAction: "Waiting for App Review.",
                   appStore: .init(version: "1.2.0", state: "WAITING_FOR_REVIEW"),
                   testflight: .init(state: "IN_BETA_TESTING"),
                   latestBuild: .init(version: "1.2.0", buildNumber: "88", processingState: "VALID", expired: false))),
            (.init(id: "6700000004", name: "Pocket Notes", bundleId: "com.acme.pocketnotes"),
             .init(appId: "6700000004", health: "red", nextAction: "Fix the rejected version and submit again.",
                   appStore: .init(version: "1.0", state: "REJECTED"),
                   testflight: .init(state: "EXPIRED"),
                   latestBuild: .init(version: "0.9.0", buildNumber: "23", processingState: "VALID", expired: true))),
          ] : []
        )
      }
    }
  }
}
#endif
