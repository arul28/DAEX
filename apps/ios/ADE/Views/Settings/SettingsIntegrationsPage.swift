import AuthenticationServices
import OSLog
import SwiftUI
import UniformTypeIdentifiers

private let settingsIntegrationsLog = Logger(subsystem: "com.ade.ios", category: "SettingsIntegrations")

/// Settings › Integrations: account-wide connected apps (Composio — works even
/// with no computer awake), the open project's Linear and Jira (from the
/// account server while no computer answers), and what the connected machine is
/// connected to: GitHub, App Store Connect, and Webhooks.
struct SettingsIntegrationsPage: View {
  let syncService: SyncService
  @Environment(\.openURL) private var openURL
  @Environment(\.scenePhase) private var scenePhase
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var accountGitHub = GitHubAccountConnection.shared
  @ObservedObject private var accountProjects = AccountProjectStore.shared
  @ObservedObject private var cloudStore = AccountCloudStore.shared
  @StateObject private var composioStore: ComposioAppsStore
  private let providedMcpStore: McpRegistryStore?
  @State private var localRequestedAnchor: String?
  /// Fixture answers for `-adePreviewScreen settings-integrations-offline`
  /// (DEBUG): the account server's Linear and Jira, with no computer.
  private let previewConnections: (linear: LinearConnectionStatus, jira: SettingsJiraStatus)?

  init(
    syncService: SyncService,
    composioStore: ComposioAppsStore? = nil,
    mcpStore: McpRegistryStore? = nil,
    initialAnchor: String? = nil,
    previewConnections: (linear: LinearConnectionStatus, jira: SettingsJiraStatus)? = nil
  ) {
    self.syncService = syncService
    self.previewConnections = previewConnections
    _composioStore = StateObject(wrappedValue: composioStore ?? Self.accountStore("settings-connected-apps") { ComposioAppsStore() })
    providedMcpStore = mcpStore
    _localRequestedAnchor = State(initialValue: initialAnchor)
    let scope = syncService.settingsScope
    let known = Self.known(scope)
    _loadedScope = State(initialValue: scope)
    _github = State(initialValue: known.github)
    _githubRepo = State(initialValue: known.githubRepo)
    _githubAccountCredentials = State(initialValue: known.githubAccountCredentials)
    _githubAuthSource = State(initialValue: known.githubAuthSource)
    _repoDiagnostics = State(initialValue: known.repoDiagnostics)
    _jira = State(initialValue: previewConnections.map { IntegrationSummary(jira: $0.jira) } ?? known.jira)
    _linearChecked = State(initialValue: previewConnections != nil || known.linearChecked || syncService.linearConnected)
  }

  /// The account's connected apps and MCP servers, kept while the app runs:
  /// the page opens on the rows it had and reads them again under them. A
  /// sign-out drops them with the rest of `ScreenMemory`.
  private static func accountStore<Store: AnyObject>(_ name: String, _ make: () -> Store) -> Store {
    guard let userId = AccountService.shared.identity?.userId else { return make() }
    let scope = "account:\(userId)"
    if let kept = ScreenMemory.shared.value(name, scope: scope, as: Store.self) { return kept }
    let store = make()
    ScreenMemory.shared.store(store, name, scope: scope)
    return store
  }

  /// What the computer's cards last said, per computer and project.
  private struct Known {
    var github: IntegrationSummary = .checking
    var githubRepo: String?
    var githubAccountCredentials: SettingsGitHubAccountCredentials?
    var githubAuthSource: String?
    var repoDiagnostics: GitHubDirectRepositoriesDiagnosis?
    var jira: IntegrationSummary = .checking
    var linearChecked = false
  }

  private static func known(_ scope: String) -> Known {
    ScreenMemory.shared.value("settings-integrations", scope: scope) ?? Known()
  }

  /// Another computer or project came in front: its own cards, not the last one's.
  private func showKnown(_ scope: String) {
    let known = Self.known(scope)
    loadedScope = scope
    github = known.github
    githubRepo = known.githubRepo
    githubAccountCredentials = known.githubAccountCredentials
    githubAuthSource = known.githubAuthSource
    jira = known.jira
    jiraStatus = nil
    linearChecked = known.linearChecked || syncService.linearConnected
  }

  private func remember() {
    guard loadedScope == syncService.settingsScope else { return }
    ScreenMemory.shared.store(
      Known(
        github: github,
        githubRepo: githubRepo,
        githubAccountCredentials: githubAccountCredentials,
        githubAuthSource: githubAuthSource,
        repoDiagnostics: repoDiagnostics,
        jira: jira,
        linearChecked: linearChecked
      ),
      "settings-integrations",
      scope: loadedScope
    )
  }

  /// The `settingsScope` the computer's cards belong to.
  @State private var loadedScope: String

  @State private var github: IntegrationSummary = .checking
  @State private var githubRepo: String?
  @State private var githubAccountCredentials: SettingsGitHubAccountCredentials?
  @State private var githubAuthSource: String?
  @State private var githubSharingBusy = false
  @State private var githubSharingError: String?
  @State private var repoDiagnostics: GitHubDirectRepositoriesDiagnosis?
  @State private var repoDiagnosticsError: GitHubDirectError?
  @State private var repoDiagnosticsLoading = false
  @State private var repoDiagnosticsRequestSeq = 0
  @State private var openedGitHubSettingsLink = false
  @State private var confirmGitHubDisconnect = false
  @State private var githubDisconnecting = false
  @State private var githubRevokeURL: URL?
  @State private var jira: IntegrationSummary = .checking
  /// The last answer itself, for the Jira page to open on.
  @State private var jiraStatus: SettingsJiraStatus?
  /// Linear's own status lives on `SyncService` (the Work pane reads it too),
  /// so a connect or disconnect on the pushed screen shows here on return.
  @State private var linearChecked = false
  @State private var appSearchQuery = ""
  @State private var appFilter: ConnectAppsFilter = .popular
  /// Latched once connected so a brief WebSocket drop (e.g. while Linear OAuth
  /// or GitHub App sign-in runs in the browser) never unmounts the sections
  /// that own `@StateObject LinearOAuthRunner` and `ASWebAuthenticationSession`.
  @State private var keepMachineSectionsMounted = false

  /// For drawing: a link that only dials again after a return to the app keeps
  /// the page, and the sign-ins running in it, as they were.
  private var connected: Bool { syncService.presentedLink.showsLive }
  /// The cards are read when the computer answers, and again for another one.
  private var readKey: String? {
    syncService.connectionState == .connected ? syncService.settingsScope : nil
  }
  /// Linear and Jira belong to the project, so they are read with no computer too.
  private var connectionsReadKey: String? {
    guard previewConnections == nil else { return nil }
    return readsThroughAccount ? "account|\(syncService.settingsScope)" : readKey
  }
  private var machine: String { syncService.machineDisplayName }
  private var hasProject: Bool { syncService.activeProjectId != nil }
  /// The open project has a Linear and a Jira status that somebody can read.
  private var hasConnections: Bool { hasProject || readsThroughAccount }
  /// No computer answers for the open project: the account server says what the
  /// project is connected to. Changing it still needs a computer.
  private var readsThroughAccount: Bool {
    previewConnections != nil || (!syncService.computerCanChangeConnections && syncService.linearReadsThroughAccount)
  }

  private var availableAnchors: Set<String> {
    connected || readsThroughAccount
      ? ["mcp", "github", "linear", "jira", "appstore"] : ["mcp", "github", "appstore"]
  }

  private var activeScrollAnchor: String? {
    if let requested = syncService.settingsRequestedAnchor, availableAnchors.contains(requested) {
      return requested
    }
    if let local = localRequestedAnchor, availableAnchors.contains(local) {
      return local
    }
    return nil
  }

  var body: some View {
    ADESettingsPage(
      route: .integrations,
      scrollToId: activeScrollAnchor,
      onScrolled: {
        if let requested = syncService.settingsRequestedAnchor, availableAnchors.contains(requested) {
          syncService.settingsRequestedAnchor = nil
        }
        if let local = localRequestedAnchor, availableAnchors.contains(local) {
          localRequestedAnchor = nil
        }
      }
    ) {
      githubSection.id("github")
      AccountMcpServersSection(syncService: syncService, store: providedMcpStore).id("mcp")
      composioAppsSection
      SettingsAppStoreConnectCard(syncService: syncService)
        // Tear down team status, pending confirmations and key material together.
        .id(connected ? syncService.activeHostProfile?.machineIdentity ?? syncService.machineDisplayName : "offline")
        .id("appstore")
      let showsMachineSections = connected || (keepMachineSectionsMounted && syncService.hasPairedHost)
      if !showsMachineSections && !readsThroughAccount {
        ADESettingsNotice(message: SettingsPageCopy.connectMachine)
      } else {
        if readsThroughAccount {
          ADESettingsNotice(
            message: "Linear and Jira belong to this project, on all your computers. To change them, open it on a computer that is online.",
            tone: .neutral
          )
        } else if !connected {
          ADESettingsNotice(message: "Reconnecting to \(machine)…", tone: .neutral)
        } else if !hasConnections {
          // Said once here; the project cards below then show only a
          // quiet status row, not the same warning three times.
          ADESettingsNotice(message: "Linear and Jira follow the open project. Open a project to see them.", tone: .neutral)
        }
        linearSection.id("linear")
        jiraSection.id("jira")
        if showsMachineSections { webhooksSection }
      }
    }
    .onAppear {
      if connected { keepMachineSectionsMounted = true }
    }
    .onChange(of: connected) { _, live in
      if live { keepMachineSectionsMounted = true }
    }
    .onChange(of: syncService.hasPairedHost) { _, paired in
      if !paired { keepMachineSectionsMounted = false }
    }
    .onChange(of: scenePhase) { _, phase in
      guard phase == .active, openedGitHubSettingsLink else { return }
      openedGitHubSettingsLink = false
      GitHubDirectClient.invalidateDiagnosesIfInitialized()
      Task {
        await accountGitHub.refreshStatus(force: true)
        if connected { await loadGitHub() }
        await loadRepoDiagnostics(force: true)
      }
    }
    .onChange(of: accountGitHub.installationsRevision) { _, _ in
      openedGitHubSettingsLink = false
      GitHubDirectClient.invalidateDiagnosesIfInitialized()
      Task {
        if connected { await loadGitHub() }
        await loadRepoDiagnostics(force: true)
      }
    }
    .alert("Disconnect GitHub from \(Brand.name)?", isPresented: $confirmGitHubDisconnect) {
      Button("Disconnect", role: .destructive) {
        Task {
          githubDisconnecting = true
          githubRevokeURL = await accountGitHub.disconnect()
          githubDisconnecting = false
          if connected { await loadGitHub() }
        }
      }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text("Your devices and computers stop using this GitHub sign-in. Computers with their own GitHub CLI sign-in or token keep using it.")
    }
    // One read per card, side by side: a slow GitHub check never holds up Jira.
    .task { await composioStore.load(sync: false) }
    .onChange(of: syncService.settingsScope) { _, scope in showKnown(scope) }
    .task(id: readKey) { if readKey != nil { await loadGitHub() } }
    .task { await accountGitHub.refreshStatus() }
    .task(id: repoDiagnosticsTaskKey) { await loadRepoDiagnostics(force: false) }
    .task(id: connectionsReadKey) { if connectionsReadKey != nil { await loadLinear() } }
    .task(id: connectionsReadKey) { if connectionsReadKey != nil { await loadJira() } }
  }

  // MARK: - Connected apps (account-wide, works with no computer awake)

  private var searchNeedle: String {
    appSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  }

  @ViewBuilder
  private var emptyApps: some View {
    if !searchNeedle.isEmpty {
      ADEEmptyStateView(symbol: "magnifyingglass", title: "No apps match.", message: "Try another app name or keyword.") {
        Button("Clear search") { appSearchQuery = "" }
          .buttonStyle(ADEKitButtonStyle())
      }
    } else {
      ADEEmptyStateView(
        symbol: "square.grid.2x2",
        title: appFilter == .connected ? "No apps connected yet." : "No apps in this category.",
        message: "Choose an app to connect it to your \(Brand.name) account."
      ) {
        Button("Browse apps") { appFilter = .all }
          .buttonStyle(ADEKitButtonStyle())
      }
    }
  }

  private func shownApps(connectedApps: [ComposioCuratedAppEntry]) -> [ComposioCuratedAppEntry] {
    let needle = searchNeedle
    if !needle.isEmpty {
      // The live catalogue holds about a thousand apps: a search shows the best few.
      return Array(composioStore.allDisplayApps.lazy.filter {
        $0.name.lowercased().contains(needle) || $0.description.lowercased().contains(needle) || $0.slug.contains(needle)
      }.prefix(40))
    }
    switch appFilter {
    case .popular: return ComposioCuratedAppEntry.curated.filter { $0.popular }
    case .apple: return []
    case .all: return ComposioCuratedAppEntry.curated
    case .connected: return connectedApps
    case .category(let category): return ComposioCuratedAppEntry.curated.filter { $0.category == category }
    }
  }

  private var showAppStoreConnect: Bool {
    if !searchNeedle.isEmpty {
      return "apple apps app store connect appstore asc testflight signing".contains(searchNeedle)
    }
    return appFilter == .popular || appFilter == .all || appFilter == .apple
  }

  private var composioAppsSection: some View {
    let connectedApps = composioStore.connectedApps
    let apps = shownApps(connectedApps: connectedApps)
    return ADESettingsSection(
      "Connect apps",
      hint: "Apps your chats, scouts and devices can use.",
      symbol: "square.grid.2x2",
      tint: .orange,
      trailing: { connectedAppsButton(connectedApps) }
    ) {
      SettingsConnectionSearchField(placeholder: "Search apps", text: $appSearchQuery, clearLabel: "Clear search")
      if searchNeedle.isEmpty {
        ConnectAppsFilterBar(filter: $appFilter)
      }
      if let error = composioStore.errorMessage {
        SettingsReadErrorCard(title: "Couldn't refresh connected apps", message: error) {
          Task { await composioStore.load(sync: true) }
        }
      }
      if showAppStoreConnect {
        Button { localRequestedAnchor = "appstore" } label: {
          SettingsIconRow(
            title: "App Store Connect",
            hint: connected ? "TestFlight, releases and signing" : "Connect your computer to continue",
            symbol: "applelogo",
            tint: .blue
          ) { ADESettingsChevron() }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .adeKitCard(padding: nil)
      }
      if !apps.isEmpty {
        SettingsLazyRows(items: apps, id: \.id) { app in
          ConnectAppRow(app: app, connectedCount: composioStore.activeCount(for: app.slug)) {
            SettingsComposioAppDetailPage(app: app, store: composioStore)
          }
        }
      } else if !showAppStoreConnect {
        if composioStore.loading {
          ADELoadingStateView(title: "Loading apps…").adeKitCard(padding: nil)
        } else if composioStore.errorMessage == nil {
          emptyApps
        }
      }
    }
  }

  /// The connected apps' own icons, overlapping, and how many there are.
  @ViewBuilder
  private func connectedAppsButton(_ apps: [ComposioCuratedAppEntry]) -> some View {
    if apps.isEmpty {
      if composioStore.loading { ADELoadingIndicator(compact: true) }
    } else {
      Button {
        appSearchQuery = ""
        appFilter = appFilter == .connected ? .popular : .connected
      } label: {
        let count = Text("\(apps.count) connected")
          .font(.subheadline.weight(.medium))
          .foregroundStyle(ADEColor.successText)
        ViewThatFits(in: .horizontal) {
          HStack(spacing: 8) {
            ADEBrandTileStack(brands: apps.prefix(4).map(\.brand), size: 24, ring: ADEColor.pageBackground)
            count
            ADESettingsChevron()
          }
          HStack(spacing: 6) {
            count
            ADESettingsChevron()
          }
        }
        .frame(minHeight: 44)
        .contentShape(Rectangle())
      }
      .buttonStyle(ADEPressableCardStyle())
      .accessibilityAddTraits(appFilter == .connected ? [.isSelected] : [])
    }
  }

  // MARK: - GitHub

  private var githubCardStatus: IntegrationSummary? {
    let machineSummary = (connected && hasProject) ? projectStatus(github, readBy: "github.getStatus") : nil
    switch accountGitHub.state {
    case .connected(let login):
      return IntegrationSummary(label: "Connected as @\(login)", tone: .ok)
    case .needsReauth:
      return IntegrationSummary(label: "Reconnect needed", tone: .warn)
    case .notConnected:
      if machineSummary?.tone == .ok {
        return IntegrationSummary(label: "Connected on computer", tone: .neutral)
      }
      return IntegrationSummary(label: "App not connected", tone: .neutral)
    case .unavailable:
      if machineSummary?.tone == .ok {
        return IntegrationSummary(label: "Connected on computer", tone: .neutral)
      }
      return IntegrationSummary(label: "Couldn't check GitHub", tone: .warn)
    case .unknown:
      if let machineSummary, machineSummary.tone != .ok { return machineSummary }
      return .checking
    case .signedOut, .unsupported:
      return machineSummary
    }
  }

  private var githubSection: some View {
    SettingsIntegrationCard(
      name: "GitHub",
      tagline: "Open, review and merge pull requests, follow checks, and work on issues.",
      status: githubCardStatus
    ) {
      ADEBrandTile(brand: .github, size: 36)
    } rows: {
      if connected { updateNotice(readBy: "github.getStatus") }
      if connected, hasProject, github == .couldNotCheck, syncService.supportsRemoteAction("github.getStatus") {
        SettingsInlineNotice(message: "Couldn't check GitHub on \(machine).", actionTitle: "Retry", action: {
          github = .checking
          Task { await loadGitHub() }
        })
      }
      if connected, hasProject, let githubRepo {
        SettingsIconRow("Repository", hint: githubRepo, symbol: "folder", hintFont: .adeMono(13))
          .accessibilityElement(children: .combine)
      }
      switch accountGitHub.state {
      case .connected(let login):
        SettingsIconRow(
          title: "\(Brand.name) for GitHub",
          hint: "Connected as @\(login) on your \(Brand.name) account. \(Brand.cloudName) computers use it automatically.",
          symbol: "checkmark.circle",
          tint: .green
        ) {
          HStack(spacing: 8) {
            Button(accountGitHub.connecting ? "Switching…" : "Switch") {
              Task {
                await accountGitHub.switchAccount()
                if connected { await loadGitHub() }
                await loadRepoDiagnostics(force: true)
              }
            }
            .buttonStyle(ADEKitButtonStyle())
            .disabled(accountGitHub.connecting || githubDisconnecting)
            Button(githubDisconnecting ? "Disconnecting…" : "Disconnect") {
              confirmGitHubDisconnect = true
            }
            .buttonStyle(ADEKitButtonStyle())
            .disabled(githubDisconnecting || accountGitHub.connecting)
          }
        }
        if let cloudAccount = cloudStore.account,
           cloudAccount.hasSwitchableGitHubHold,
           let holdLine = cloudFreeGithubHoldLine(cloudAccount) {
          ADESettingsNotice(
            message: holdLine,
            tone: .warn,
            actionTitle: accountGitHub.connecting ? "Switching…" : "Switch GitHub account",
            action: {
              Task {
                await accountGitHub.switchAccount()
                if connected { await loadGitHub() }
                await loadRepoDiagnostics(force: true)
              }
            }
          )
          .padding(.horizontal, ADEKit.inset)
          .padding(.vertical, 8)
        }
        if accountGitHub.cloudLaunchReadyAfterConnect,
           let cloudAccount = cloudStore.account,
           cloudFreeGithubHoldLine(cloudAccount) == nil {
          ADESettingsNotice(
            message: "GitHub connected — your free cloud computer is ready.",
            tone: .ok,
            actionTitle: "Start free cloud computer",
            action: { accountGitHub.requestHubCloudLaunch() },
            dismiss: { accountGitHub.dismissCloudLaunchReady() }
          )
          .padding(.horizontal, ADEKit.inset)
          .padding(.vertical, 8)
        }
      case .notConnected, .needsReauth:
        // The account's GitHub sign-in serves every cloud computer and phone directly.
        SettingsIconRow(
          title: accountGitHub.state == .notConnected ? "Connect GitHub" : "Reconnect GitHub",
          hint: "Connect it to your \(Brand.name) account. \(Brand.cloudName) computers and this phone use it automatically.",
          symbol: "link",
          tint: .slate
        ) {
          Button(accountGitHub.connecting ? "Connecting…" : (accountGitHub.state == .notConnected ? "Connect" : "Reconnect")) {
            githubRevokeURL = nil
            Task {
              await accountGitHub.connect()
              if connected { await loadGitHub() }
              await loadRepoDiagnostics(force: true)
            }
          }
          .buttonStyle(ADEKitButtonStyle(prominent: true, brand: ADEColor.accentDeep))
          .disabled(accountGitHub.connecting)
        }
        GitHubSignInInsteadButton {
          if connected { await loadGitHub() }
          await loadRepoDiagnostics(force: true)
        }
        .padding(.horizontal, ADEKit.inset)
      case .unavailable:
        SettingsInlineNotice(message: "Couldn't check your GitHub account.", actionTitle: "Retry", action: {
          Task { await accountGitHub.refreshStatus(force: true) }
        })
      default:
        if connected, hasProject, github == .notConnected {
          SettingsIconRow("Connect on your computer", hint: "Settings › Integrations › GitHub", symbol: "desktopcomputer")
        }
      }
      if let githubRevokeURL, accountGitHub.state == .notConnected {
        SettingsInlineNotice(
          message: "GitHub is disconnected from \(Brand.name). To also remove \(Brand.name)'s access on GitHub, revoke it there.",
          tone: .neutral,
          actionTitle: "Revoke on GitHub",
          action: { openURL(githubRevokeURL) },
          dismiss: { self.githubRevokeURL = nil }
        )
      }
      if let problem = accountGitHub.problem {
        SettingsInlineNotice(message: problem, tone: .crit)
      }
      githubSharingRows
      githubRepoDiagnosticsRows
    }
  }

  private var githubDiagnosticRepos: [GitHubDirectRepoRef] {
    var seen: Set<String> = []
    var out: [GitHubDirectRepoRef] = []
    func push(owner: String, name: String) {
      let cleanOwner = owner.trimmingCharacters(in: .whitespacesAndNewlines)
      let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !cleanOwner.isEmpty, !cleanName.isEmpty,
            let ref = GitHubDirectRepoRef(owner: cleanOwner, name: cleanName) else { return }
      if seen.insert(ref.key).inserted { out.append(ref) }
    }
    if let githubRepo {
      let parts = githubRepo.split(separator: "/", maxSplits: 1)
      if parts.count == 2 { push(owner: String(parts[0]), name: String(parts[1])) }
    }
    let rest = accountProjects.liveProjects
      .filter { $0.host.lowercased() == "github.com" }
      .sorted { "\($0.owner)/\($0.name)".localizedCaseInsensitiveCompare("\($1.owner)/\($1.name)") == .orderedAscending }
    for project in rest {
      push(owner: project.owner, name: project.name)
    }
    return out
  }

  private var isAccountGitHubConnected: Bool {
    if case .connected = accountGitHub.state { return true }
    return false
  }

  private var repoDiagnosticsTaskKey: String {
    guard isAccountGitHubConnected else { return "off" }
    return githubDiagnosticRepos.map(\.key).joined(separator: ",")
  }

  @ViewBuilder
  private var githubSharingRows: some View {
    if connected, let creds = githubAccountCredentials, creds.isCloudComputer != true {
      let canToggle = syncService.supportsRemoteAction("github.setAccountCredentialOnComputer")
      if creds.ghFromAccount == true || (creds.ghOffHere == true && creds.ghAvailableInAccount == true) {
        let isOff = creds.ghFromAccount != true && creds.ghOffHere == true
        let supportsField = creds.ghOffHere != nil && canToggle
        SettingsIconRow(
          title: "Account GitHub CLI on \(machine)",
          hint: isOff
            ? "\(Brand.name) doesn't use your account's GitHub CLI sign-in on \(machine)."
            : (supportsField
              ? "Shared with \(machine) through your \(Brand.name) account."
              : "Shared with \(machine) through your \(Brand.name) account. Update \(Brand.name) there to change this."),
          symbol: "terminal",
          tint: isOff ? .slate : .green
        ) {
          if supportsField {
            Button(isOff ? "Use here" : "Turn off") {
              Task { await toggleAccountGitHubCredential(kind: "gh", enabled: isOff) }
            }
            .buttonStyle(ADEKitButtonStyle(prominent: isOff, brand: ADEColor.accentDeep))
            .disabled(githubSharingBusy)
          }
        }
      }
      if creds.patFromAccount == true || (creds.patOffHere == true && creds.patAvailableInAccount == true) {
        let isOff = creds.patFromAccount != true && creds.patOffHere == true
        let supportsField = creds.patOffHere != nil && canToggle
        SettingsIconRow(
          title: "Account token on \(machine)",
          hint: isOff
            ? "\(Brand.name) doesn't use your account's token on \(machine)."
            : (supportsField
              ? "Shared with \(machine) through your \(Brand.name) account."
              : "Shared with \(machine) through your \(Brand.name) account. Update \(Brand.name) there to change this."),
          symbol: "key",
          tint: isOff ? .slate : .green
        ) {
          if supportsField {
            Button(isOff ? "Use here" : "Turn off") {
              Task { await toggleAccountGitHubCredential(kind: "pat", enabled: isOff) }
            }
            .buttonStyle(ADEKitButtonStyle(prominent: isOff, brand: ADEColor.accentDeep))
            .disabled(githubSharingBusy)
          }
        }
      }
      if let githubSharingError {
        SettingsInlineNotice(message: githubSharingError)
      }
    }
  }

  @ViewBuilder
  private var githubRepoDiagnosticsRows: some View {
    if isAccountGitHubConnected {
      if let error = repoDiagnosticsError {
        let detail: String = {
          if error.kind == .rateLimited {
            if let retryAt = error.retryAt {
              return "GitHub's rate limit paused the check. Try again after \(retryAt.formatted(date: .omitted, time: .shortened))."
            }
            return "GitHub's rate limit paused the check. Try again in a few minutes."
          }
          if error.kind == .signInExpired {
            return "Your GitHub App connection ended. Reconnect GitHub above, then try again."
          }
          return "GitHub didn't answer right now. Try again in a moment."
        }()
        SettingsIconRow(
          title: "Couldn't check repository permissions",
          hint: detail,
          symbol: "exclamationmark.triangle",
          tint: .amber
        ) {
          Button(repoDiagnosticsLoading ? "Checking…" : "Retry") {
            Task { await loadRepoDiagnostics(force: true) }
          }
          .buttonStyle(ADEKitButtonStyle(prominent: false))
          .disabled(repoDiagnosticsLoading)
        }
      } else if let diagnosis = repoDiagnostics, !diagnosis.issues.isEmpty || diagnosis.incomplete {
        SettingsIconRow(
          title: "Repository permissions",
          hint: diagnosis.issues.count == 1
            ? "1 \(Brand.name) repository needs a GitHub permission change."
            : diagnosis.issues.count > 1
              ? "\(diagnosis.issues.count) \(Brand.name) repositories need a GitHub permission change."
              : "Some repositories couldn't be verified because GitHub returned more items than one check reads.",
          symbol: "exclamationmark.shield",
          tint: .amber
        ) {
          Button(repoDiagnosticsLoading ? "Checking…" : "Check again") {
            Task { await loadRepoDiagnostics(force: true) }
          }
          .buttonStyle(ADEKitButtonStyle(prominent: false))
          .disabled(repoDiagnosticsLoading)
        }
        ForEach(diagnosis.issues) { issue in
          SettingsIconRow(
            title: issue.fullName,
            hint: repoIssueHint(issue),
            symbol: "exclamationmark.shield",
            tint: .amber
          ) {
            if let url = URL(string: issue.fixUrl) {
              Button(repoIssueActionLabel(issue.cause)) {
                openedGitHubSettingsLink = true
                GitHubDirectClient.invalidateDiagnosesIfInitialized()
                openURL(url)
              }
              .buttonStyle(ADEKitButtonStyle(prominent: false))
            }
          }
        }
        if diagnosis.incomplete {
          SettingsIconRow(
            title: "Some repositories couldn't be checked",
            hint: "GitHub returned more installations or selected repositories than one check reads.",
            symbol: "info.circle",
            tint: .slate
          ) {
            if let url = URL(string: githubInstallationsSettingsURLString) {
              Button("GitHub") {
                openedGitHubSettingsLink = true
                GitHubDirectClient.invalidateDiagnosesIfInitialized()
                openURL(url)
              }
              .buttonStyle(ADEKitButtonStyle(prominent: false))
            }
          }
        }
      }
    }
  }

  private func repoIssueActionLabel(_ cause: GitHubAppRepoPermissionCause) -> String {
    switch cause {
    case .appNotInstalled: return "Install"
    case .repoNotSelected: return "Select"
    case .installationSuspended: return "Review"
    case .orgApprovalPending: return "Approve"
    case .missingPermissions: return "Update"
    }
  }

  private func repoIssueHint(_ issue: GitHubAppRepoPermissionIssue) -> String {
    let base: String
    switch issue.cause {
    case .appNotInstalled:
      base = "The \(Brand.name) GitHub App isn't installed on \(issue.owner)."
    case .repoNotSelected:
      base = "Not in the repositories selected for \(Brand.name) for GitHub on \(issue.owner)."
    case .installationSuspended:
      base = "The \(Brand.name) GitHub App installation on \(issue.owner) is suspended."
    case .orgApprovalPending:
      let names = formatRepoPermissionNames(issue.missingPermissions)
      base = "An org admin on \(issue.owner) hasn't approved the App's permissions (\(names))."
    case .missingPermissions:
      let names = formatRepoPermissionNames(issue.missingPermissions)
      base = "Read-only on \(issue.owner) — missing write access (\(names))."
    }
    if connected, let source = githubAuthSource {
      if source == "gh" || source == "account_gh" {
        return "\(base) Your GitHub CLI sign-in may still cover this repository."
      }
      if source == "pat" || source == "environment" {
        return "\(base) Your personal access token may still cover this repository."
      }
    }
    return base
  }

  private func formatRepoPermissionNames(_ missing: [String]) -> String {
    let labels: [String: String] = [
      "contents": "Contents",
      "pull_requests": "Pull requests",
      "issues": "Issues",
      "metadata": "Metadata",
    ]
    let filtered = missing.filter { $0 != "metadata" }.map { labels[$0] ?? $0 }
    let list = filtered.isEmpty ? missing.map { labels[$0] ?? $0 } : filtered
    if list.isEmpty { return "write permissions" }
    if list.count == 1 { return list[0] }
    if list.count == 2 { return "\(list[0]) and \(list[1])" }
    return list.dropLast().joined(separator: ", ") + ", and " + list.last!
  }

  // MARK: - Linear

  private var linearStatus: LinearConnectionStatus? { previewConnections?.linear ?? syncService.linearConnectionStatus }

  private var linear: IntegrationSummary {
    guard linearChecked else { return .checking }
    if linearStatus?.checkFailed == true { return .couldNotCheck }
    guard let status = linearStatus, status.connected else { return .notConnected }
    let workspace = [status.organizationName, status.organizationUrlKey]
      .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
      .first { !$0.isEmpty }
    return IntegrationSummary(label: workspace.map { "Connected to \($0)" } ?? "Connected", tone: .ok)
  }

  /// The phone can sign in to Linear (OAuth or an API key) or sign it out.
  private var canManageLinear: Bool {
    syncService.supportsRemoteAction("cto.startLinearMobileOAuth")
      || syncService.supportsViewerRemoteAction("cto.setLinearToken")
      || (linearStatus?.connected == true && syncService.supportsViewerRemoteAction("cto.clearLinearToken"))
  }

  private var linearSection: some View {
    SettingsIntegrationCard(
      name: "Linear",
      tagline: "Start lanes from Linear issues, link them to PRs, and let your team assign work to \(Brand.name).",
      status: projectStatus(linear, readBy: "cto.getLinearConnectionStatus")
    ) {
      ADEBrandTile(brand: .linear, size: 36)
    } rows: {
      updateNotice(readBy: "cto.getLinearConnectionStatus")
      if hasConnections, linear == .couldNotCheck {
        SettingsInlineNotice(message: linearStatus?.message ?? "Couldn't check Linear.", actionTitle: "Retry", action: {
          linearChecked = false
          Task { await loadLinear() }
        })
      } else if readsThroughAccount, linearChecked, linearStatus?.connected == true, let message = linearStatus?.message {
        // The sign-in needs a computer: the account server's own sentence.
        SettingsInlineNotice(message: message)
      }
      if hasProject, linearChecked {
        if canManageLinear {
          let title = linear == .notConnected ? "Connect Linear" : "Manage Linear"
          ADESettingsPageLink(title: title) {
            SettingsLinearConnectionPage(syncService: syncService)
          } label: { _, _ in
            SettingsIconRow(title: title, symbol: "link", tint: .violet) { ADESettingsChevron() }
          }
        } else if linear == .notConnected {
          SettingsIconRow("Connect on your computer", hint: "Settings › Integrations › Linear", symbol: "desktopcomputer")
        }
      }
    }
  }

  // MARK: - Jira

  private var jiraSection: some View {
    SettingsIntegrationCard(
      name: "Jira",
      tagline: "Bring a Jira Cloud site's issues into \(Brand.name) and tie them to this project.",
      status: projectStatus(jira, readBy: "jira.getConnectionStatus")
    ) {
      ADEBrandTile(brand: .jira, size: 36)
    } rows: {
      updateNotice(readBy: "jira.getConnectionStatus")
      if hasConnections, jira == .couldNotCheck, readsThroughAccount || syncService.supportsRemoteAction("jira.getConnectionStatus") {
        SettingsInlineNotice(message: "Couldn't check Jira.", actionTitle: "Retry", action: {
          jira = .checking
          Task { await loadJira() }
        })
      }
      if hasProject, jira != .checking {
        if syncService.supportsViewerRemoteAction("jira.connect") {
          let title = jira == .notConnected ? "Connect Jira" : "Manage Jira"
          ADESettingsPageLink(title: title) {
            SettingsJiraConnectionPage(status: jiraStatus, onStatus: showJira)
          } label: { _, _ in
            SettingsIconRow(title: title, symbol: "link", tint: .blue) { ADESettingsChevron() }
          }
        } else if jira == .notConnected {
          SettingsIconRow("Connect on your computer", hint: "Settings › Integrations › Jira", symbol: "desktopcomputer")
        }
      }
    }
  }

  // MARK: - Webhooks

  private var webhooksSection: some View {
    SettingsIntegrationCard(
      name: "Webhooks",
      tagline: "Requests that reach your automations.",
      status: nil
    ) {
      ADESettingsIconTile(symbol: "point.3.connected.trianglepath.dotted", tint: .pink, size: 36)
    } rows: {
      ADESettingsPageLink(title: "Manage webhooks") {
        SettingsWebhooksPage(syncService: syncService)
      } label: { _, _ in
        SettingsIconRow(title: "Manage webhooks", symbol: "slider.horizontal.3", tint: .pink) { ADESettingsChevron() }
      }
    }
  }

  // MARK: - Status

  /// A card whose status the machine reads in the open project: nil while
  /// the machine is too old to say (the card shows `updateNotice` instead),
  /// "No project open" when there is none (the page says why once, above).
  private func projectStatus(_ summary: IntegrationSummary, readBy action: String) -> IntegrationSummary? {
    guard readsThroughAccount || syncService.supportsRemoteAction(action) else { return nil }
    return hasConnections ? summary : IntegrationSummary(label: "No project open", tone: .neutral)
  }

  /// "Update ADE" on a card whose status the machine is too old to read. A
  /// row of that card, not a notice card drawn inside it.
  @ViewBuilder
  private func updateNotice(readBy action: String) -> some View {
    if !readsThroughAccount, !syncService.supportsRemoteAction(action) {
      SettingsInlineNotice(message: SettingsPageCopy.updateADE(on: machine))
    }
  }

  // MARK: - Loading

  private func loadGitHub() async {
    guard hasProject, syncService.supportsRemoteAction("github.getStatus") else { return }
    let scope = syncService.settingsScope
    do {
      let status = try await syncService.fetchGitHubSettingsStatus()
      guard syncService.settingsScope == scope else { return }
      show(status)
    } catch {
      settingsIntegrationsLog.warning("GitHub status read failed: \(error.localizedDescription, privacy: .public)")
      guard syncService.settingsScope == scope else { return }
      // The last answer stays; only a card that never had one says so.
      if github == .checking { github = .couldNotCheck }
    }
  }

  private func show(_ status: SettingsGitHubStatus) {
    github = IntegrationSummary(github: status)
    githubRepo = status.repo.map { "\($0.owner)/\($0.name)" }
    githubAccountCredentials = status.accountCredentials
    githubAuthSource = status.writeAuthSource ?? status.authSource
    remember()
  }

  private func toggleAccountGitHubCredential(kind: String, enabled: Bool) async {
    githubSharingBusy = true
    githubSharingError = nil
    defer { githubSharingBusy = false }
    do {
      show(try await syncService.setGitHubAccountCredentialOnComputer(kind: kind, enabled: enabled))
    } catch {
      settingsIntegrationsLog.warning("GitHub sharing toggle failed: \(error.localizedDescription, privacy: .public)")
      githubSharingError = "Couldn't update that on \(machine). Update \(Brand.name) there or try again."
    }
  }

  private func loadRepoDiagnostics(force: Bool) async {
    repoDiagnosticsRequestSeq &+= 1
    let seq = repoDiagnosticsRequestSeq
    guard isAccountGitHubConnected else {
      repoDiagnosticsLoading = false
      repoDiagnostics = nil
      repoDiagnosticsError = nil
      return
    }
    let repos = githubDiagnosticRepos
    guard !repos.isEmpty else {
      #if DEBUG
      if GitHubDirectClient.existingShared?.repoDiagnosticsPreview != nil {
        repoDiagnosticsLoading = true
        let result = await GitHubDirectClient.shared.diagnoseRepositories([], force: force)
        guard repoDiagnosticsRequestSeq == seq else { return }
        repoDiagnosticsLoading = false
        switch result {
        case .success(let diagnosis):
          repoDiagnostics = diagnosis
          repoDiagnosticsError = nil
        case .failure(let error):
          repoDiagnostics = nil
          repoDiagnosticsError = error
        }
        return
      }
      #endif
      repoDiagnosticsLoading = false
      repoDiagnostics = nil
      repoDiagnosticsError = nil
      return
    }
    repoDiagnosticsLoading = true
    let result = await GitHubDirectClient.shared.diagnoseRepositories(repos, force: force)
    guard repoDiagnosticsRequestSeq == seq else { return }
    repoDiagnosticsLoading = false
    switch result {
    case .success(let diagnosis):
      repoDiagnostics = diagnosis
      repoDiagnosticsError = nil
      remember()
    case .failure(let error):
      repoDiagnostics = nil
      repoDiagnosticsError = error
    }
  }

  private func loadLinear() async {
    guard hasConnections, readsThroughAccount || syncService.supportsRemoteAction("cto.getLinearConnectionStatus") else { return }
    await syncService.refreshLinearConnection()
    linearChecked = true
    remember()
  }

  private func loadJira() async {
    guard hasConnections, readsThroughAccount || syncService.supportsRemoteAction("jira.getConnectionStatus") else { return }
    let scope = syncService.settingsScope
    do {
      let status = try await syncService.jiraStatusOfOpenProject()
      guard syncService.settingsScope == scope else { return }
      showJira(status)
    } catch {
      settingsIntegrationsLog.warning("Jira status read failed: \(error.localizedDescription, privacy: .public)")
      guard syncService.settingsScope == scope else { return }
      if jira == .checking { jira = .couldNotCheck }
    }
  }

  private func showJira(_ status: SettingsJiraStatus) {
    jiraStatus = status
    jira = IntegrationSummary(jira: status)
    remember()
  }
}

/// What the Connect apps list shows.
private enum ConnectAppsFilter: Hashable {
  case popular, all, connected, apple
  case category(ComposioAppCategory)

  /// `connected` has its own button, beside the title.
  static let tabs: [ConnectAppsFilter] = [.popular, .apple, .all] + ComposioAppCategory.allCases.map { .category($0) }

  var label: String {
    switch self {
    case .popular: return "Popular"
    case .apple: return "Apple apps"
    case .all: return "All"
    case .connected: return "Connected"
    case .category(let category): return category.label
    }
  }
}

/// The categories as one row of pills that scrolls to the screen's edges.
private struct ConnectAppsFilterBar: View {
  @Binding var filter: ConnectAppsFilter

  var body: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 8) {
        ForEach(ConnectAppsFilter.tabs, id: \.self) { tab in
          let selected = filter == tab
          Button { filter = tab } label: {
            Text(tab.label)
              .font(.subheadline.weight(selected ? .semibold : .regular))
              .foregroundStyle(selected ? ADEColor.pageBackground : ADEColor.textPrimary)
              .padding(.horizontal, 14)
              .frame(minHeight: 34)
              .background(selected ? ADEColor.textPrimary : ADEKit.track, in: Capsule(style: .continuous))
              .frame(minHeight: 44)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityAddTraits(selected ? [.isSelected] : [])
        }
      }
    }
    .padding(.vertical, -5)
  }
}

// MARK: - App rows and integration cards

/// One app: its icon, what agents do with it, and whether it is connected.
private struct ConnectAppRow<Destination: View>: View {
  let app: ComposioCuratedAppEntry
  let connectedCount: Int
  @ViewBuilder var destination: () -> Destination

  var body: some View {
    ADESettingsPageLink(title: app.name, destination: destination) { _, _ in
      HStack(spacing: 12) {
        ADEBrandTile(brand: app.brand, size: 36)
        VStack(alignment: .leading, spacing: 2) {
          Text(app.name)
            .font(.system(size: 16, weight: .medium))
            .foregroundStyle(ADEColor.textPrimary)
          Text(app.description)
            .font(.system(size: 13))
            .foregroundStyle(ADEColor.textSecondary)
            .multilineTextAlignment(.leading)
            .lineLimit(2)
        }
        .layoutPriority(1)
        Spacer(minLength: 8)
        if connectedCount > 0 {
          SettingsConnectionPill(text: connectedCount > 1 ? "\(connectedCount) accounts" : "Connected", tone: .ok)
            .layoutPriority(2)
        } else {
          ADESettingsChevron()
        }
      }
      .padding(.horizontal, ADEKit.inset)
      .padding(.vertical, 11)
      .frame(maxWidth: .infinity, alignment: .leading)
    }
  }
}

/// One integration as one card (desktop `IntegrationsHome` rows): its logo
/// tile, name, status and what it is for, then the card's own rows.
struct SettingsIntegrationCard<Mark: View, Rows: View>: View {
  let name: String
  let tagline: String
  let status: IntegrationSummary?
  @ViewBuilder var mark: () -> Mark
  @ViewBuilder var rows: () -> Rows

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(alignment: .top, spacing: 12) {
        mark()
        VStack(alignment: .leading, spacing: 4) {
          Text(name)
            .font(.system(size: 17, weight: .semibold))
            .foregroundStyle(ADEColor.textPrimary)
          if let status {
            if status == .checking {
              HStack(spacing: 6) {
                ADESkeletonView(width: 36, height: 10)
                Text(status.label)
                  .font(.caption.weight(.medium))
                  .foregroundStyle(ADEColor.textSecondary)
              }
              .frame(minHeight: 22)
            } else {
              SettingsConnectionPill(text: status.label, tone: status.tone)
            }
          }
          Text(tagline)
            .font(.system(size: 13))
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        Spacer(minLength: 0)
      }
      .padding(ADEKit.inset)
      .accessibilityElement(children: .combine)
      Group(subviews: rows()) { subviews in
        ForEach(subviews) { subview in
          ADESettingsHairline()
          subview
        }
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .adeKitCard(padding: nil)
  }
}

/// One integration's status line, in the desktop's words.
struct IntegrationSummary: Equatable {
  var label: String
  var tone: ADEKitTone

  static let checking = IntegrationSummary(label: "Checking…", tone: .neutral)
  static let notConnected = IntegrationSummary(label: "Not connected", tone: .neutral)
  static let needsAttention = IntegrationSummary(label: "Needs attention", tone: .warn)
  static let couldNotCheck = IntegrationSummary(label: "Couldn't check", tone: .warn)

  /// "Connected as arul28", or why not.
  init(github status: SettingsGitHubStatus) {
    if status.connected == true {
      let login = status.userLogin?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      self.init(label: login.isEmpty ? "Connected" : "Connected as \(login)", tone: .ok)
    } else {
      self = status.needsAttention ? .needsAttention : .notConnected
    }
  }

  /// Team name / "2 teams" / "Key 9A8B7C6D5E", "Off" (its row names the computer), or not connected (mirrors desktop `appStoreConnectSummary`).
  init(appStore status: SettingsAppStoreConnectStatus) {
    if status.connected {
      let teamCount = status.teams?.count ?? 0
      if teamCount > 1 {
        self.init(label: "\(teamCount) teams", tone: .ok)
      } else if let name = status.teamName?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
        self.init(label: name, tone: .ok)
      } else {
        self.init(label: status.keyId.map { "Key \($0)" } ?? "Connected", tone: .ok)
      }
    } else if status.offHere == true {
      self.init(label: "Off", tone: .neutral)
    } else {
      self = .notConnected
    }
  }

  /// "Connected to acme.atlassian.net", or why not.
  init(jira status: SettingsJiraStatus) {
    if status.error != nil {
      self = .needsAttention
    } else if status.connected {
      self.init(label: status.siteHost.map { "Connected to \($0)" } ?? "Connected", tone: .ok)
    } else {
      self = .notConnected
    }
  }

  init(label: String, tone: ADEKitTone) {
    self.label = label
    self.tone = tone
  }
}

/// The Linear pane's connect screen, pushed from Settings with a store of its own.
private struct SettingsLinearConnectionPage: View {
  @StateObject private var store: LinearPaneStore

  init(syncService: SyncService) {
    _store = StateObject(wrappedValue: LinearPaneStore(sync: syncService))
  }

  var body: some View {
    LinearConnectionScreen(store: store)
  }
}

// MARK: - Composio account-wide apps (works with no computer awake)

enum ComposioAppCategory: String, CaseIterable {
  case communication, productivity, dev, google, microsoft, social, design, crm, finance

  var label: String {
    switch self {
    case .communication: return "Communication"
    case .productivity: return "Productivity"
    case .dev: return "Developer tools"
    case .google: return "Google"
    case .microsoft: return "Microsoft"
    case .social: return "Social"
    case .design: return "Design & files"
    case .crm: return "CRM & marketing"
    case .finance: return "Finance"
    }
  }
}

/// An app the account can connect. The curated ones match the desktop's
/// `COMPOSIO_CURATED_APPS`, and each has its icon in the asset catalog
/// (`ComposioLogo_<slug>`).
struct ComposioCuratedAppEntry: Identifiable, Equatable {
  let slug: String
  let name: String
  let description: String
  /// Nil for an app from the live catalogue.
  var category: ComposioAppCategory?
  var popular = false
  var note: String?
  var id: String { slug }

  var brand: ADEBrand { .connectedApp(slug: slug, name: name) }

  static let curated: [ComposioCuratedAppEntry] = [
    .init(slug: "gmail", name: "Gmail", description: "Read, search, draft, and send emails.", category: .google, popular: true),
    .init(slug: "googlecalendar", name: "Google Calendar", description: "Check your schedule and create events.", category: .google, popular: true),
    .init(slug: "googledrive", name: "Google Drive", description: "Search, organize, and share files.", category: .google, popular: true),
    .init(slug: "googledocs", name: "Google Docs", description: "Read, create, and edit documents.", category: .google),
    .init(slug: "googlesheets", name: "Google Sheets", description: "Read and update spreadsheets.", category: .google),
    .init(slug: "googleslides", name: "Google Slides", description: "Read and build slide decks.", category: .google),
    .init(slug: "googlemeet", name: "Google Meet", description: "Create and manage video meetings.", category: .google),
    .init(slug: "googletasks", name: "Google Tasks", description: "View and manage your task lists.", category: .google),
    .init(slug: "googlephotos", name: "Google Photos", description: "Search and manage photos and albums.", category: .google),
    .init(slug: "google_analytics", name: "Google Analytics", description: "Query traffic and conversion reports.", category: .google),
    .init(slug: "google_search_console", name: "Search Console", description: "Check search rankings and indexing.", category: .google),
    .init(slug: "google_maps", name: "Google Maps", description: "Look up places, routes, and directions.", category: .google),
    .init(slug: "notebook_lm", name: "NotebookLM", description: "Work with notebooks and sources.", category: .google),
    .init(slug: "outlook", name: "Outlook", description: "Read and send mail, check your calendar.", category: .microsoft, popular: true),
    .init(slug: "microsoft_teams", name: "Microsoft Teams", description: "Read channels, reply, and set meetings.", category: .microsoft, popular: true),
    .init(slug: "one_drive", name: "OneDrive", description: "Browse, read, and upload cloud files.", category: .microsoft),
    .init(slug: "share_point", name: "SharePoint", description: "Search team sites and documents.", category: .microsoft),
    .init(slug: "excel", name: "Microsoft Excel", description: "Read and update Excel workbooks.", category: .microsoft),
    .init(slug: "microsoft_word", name: "Microsoft Word", description: "Read and create Word documents.", category: .microsoft),
    .init(slug: "microsoft_powerpoint", name: "PowerPoint", description: "Read and edit PowerPoint decks.", category: .microsoft),
    .init(slug: "onenote", name: "OneNote", description: "Search and create notes.", category: .microsoft),
    .init(slug: "microsoft_todo", name: "Microsoft To Do", description: "Check and manage your To Do tasks.", category: .microsoft),
    .init(slug: "slack", name: "Slack", description: "Search channels and post messages.", category: .communication, popular: true),
    .init(slug: "discord", name: "Discord", description: "Read channels and send messages.", category: .communication, popular: true),
    .init(slug: "zoom", name: "Zoom", description: "Schedule meetings and find recordings.", category: .communication, popular: true),
    .init(slug: "whatsapp", name: "WhatsApp", description: "Send WhatsApp Business messages.", category: .communication, note: "Requires a WhatsApp Business account."),
    .init(slug: "fathom", name: "Fathom", description: "Pull meeting notes and transcripts.", category: .communication),
    .init(slug: "instagram", name: "Instagram", description: "Publish posts and reply to comments.", category: .social, popular: true, note: "Meta's API requires an Instagram Business or Creator account."),
    .init(slug: "linkedin", name: "LinkedIn", description: "Publish posts and manage your page.", category: .social, popular: true),
    .init(slug: "youtube", name: "YouTube", description: "Browse channels and manage videos.", category: .social, popular: true),
    .init(slug: "reddit", name: "Reddit", description: "Read threads and post replies.", category: .social),
    .init(slug: "facebook", name: "Facebook", description: "Manage pages, posts, and comments.", category: .social),
    .init(slug: "pinterest", name: "Pinterest", description: "Create and organize boards and pins.", category: .social),
    .init(slug: "twitch", name: "Twitch", description: "Manage streams, clips, and channel info.", category: .social),
    .init(slug: "eventbrite", name: "Eventbrite", description: "Manage events and attendees.", category: .social),
    .init(slug: "asana", name: "Asana", description: "Track projects and tasks.", category: .productivity, popular: true),
    .init(slug: "calendly", name: "Calendly", description: "Check availability and bookings.", category: .productivity),
    .init(slug: "basecamp", name: "Basecamp", description: "Read projects, to-dos, and messages.", category: .productivity),
    .init(slug: "wrike", name: "Wrike", description: "Manage folders, projects, and tasks.", category: .productivity),
    .init(slug: "ticktick", name: "TickTick", description: "View and create tasks and reminders.", category: .productivity),
    .init(slug: "typeform", name: "Typeform", description: "Inspect forms and read responses.", category: .productivity),
    .init(slug: "productboard", name: "Productboard", description: "Review features, notes, and roadmaps.", category: .productivity),
    .init(slug: "dub", name: "Dub", description: "Create and track short links.", category: .productivity),
    .init(slug: "figma", name: "Figma", description: "Inspect files, comments, and components.", category: .design, popular: true),
    .init(slug: "canva", name: "Canva", description: "Browse designs, folders, and export assets.", category: .design),
    .init(slug: "dropbox", name: "Dropbox", description: "Search, read, and organize files.", category: .design),
    .init(slug: "box", name: "Box", description: "Browse folders, files, and shared links.", category: .design),
    .init(slug: "zeplin", name: "Zeplin", description: "Inspect design specs and comments.", category: .design),
    .init(slug: "hubspot", name: "HubSpot", description: "Manage contacts, deals, and tickets.", category: .crm, popular: true),
    .init(slug: "salesforce", name: "Salesforce", description: "Query leads, accounts, and reports.", category: .crm),
    .init(slug: "zendesk", name: "Zendesk", description: "Search support tickets and draft replies.", category: .crm),
    .init(slug: "mailchimp", name: "Mailchimp", description: "Manage audiences and campaigns.", category: .crm),
    .init(slug: "kit", name: "Kit", description: "Manage subscribers and broadcasts.", category: .crm),
    .init(slug: "metaads", name: "Meta Ads", description: "Check ad campaigns and spend.", category: .crm),
    .init(slug: "googleads", name: "Google Ads", description: "Query ad campaigns and metrics.", category: .crm),
    .init(slug: "greenhouse", name: "Greenhouse", description: "Review candidates and hiring stages.", category: .crm),
    .init(slug: "quickbooks", name: "QuickBooks", description: "Check invoices and bookkeeping.", category: .finance),
    .init(slug: "ynab", name: "YNAB", description: "Check budgets and transactions.", category: .finance),
    .init(slug: "splitwise", name: "Splitwise", description: "View shared expenses and balances.", category: .finance),
    .init(slug: "gumroad", name: "Gumroad", description: "Check products and sales.", category: .finance),
    .init(slug: "harvest", name: "Harvest", description: "Log time and check invoices.", category: .finance),
    .init(slug: "wakatime", name: "WakaTime", description: "View coding activity and stats.", category: .finance),
    .init(slug: "pagerduty", name: "PagerDuty", description: "Check incidents and on-call schedules.", category: .dev),
    .init(slug: "bitbucket", name: "Bitbucket", description: "Browse repositories and pull requests.", category: .dev),
    .init(slug: "crowdin", name: "Crowdin", description: "Manage translation projects.", category: .dev),
  ]
}

struct ComposioTierPolicyDTO: Codable, Equatable {
  var read: String
  var write: String
  var delete: String
}

struct ComposioWhereScopeDTO: Codable, Equatable {
  var mode: String
  var machines: [String]
}

struct ComposioProjectsScopeDTO: Codable, Equatable {
  var mode: String
  var projects: [String]
  var personalChats: Bool?
}

struct ComposioConnectionItem: Codable, Identifiable, Equatable {
  let id: String
  let toolkitSlug: String
  var label: String
  let accountHint: String?
  let status: String
  var whereScope: ComposioWhereScopeDTO?
  var projects: ComposioProjectsScopeDTO?
  var permissions: ComposioTierPolicyDTO
  var allowedActions: [String]

  var isActive: Bool { status == "active" || status == "initializing" }

  enum CodingKeys: String, CodingKey {
    case id, toolkitSlug, label, accountHint, status, projects, permissions, allowedActions
    case whereScope = "where"
  }
}

private struct ComposioConnectionsListResponse: Decodable {
  let configured: Bool?
  let connections: [ComposioConnectionItem]
}

private struct ComposioConnectStartResponse: Decodable {
  let redirectUrl: String
}

private struct ComposioCatalogItemDTO: Decodable {
  let slug: String
  let name: String
  let description: String?
}

private struct ComposioCatalogResponse: Decodable {
  let items: [ComposioCatalogItemDTO]
}

@MainActor
final class ComposioAppsStore: ObservableObject {
  @Published private(set) var connections: [ComposioConnectionItem] = []
  @Published private(set) var catalogItems: [ComposioCuratedAppEntry] = []
  @Published private(set) var loading = false
  @Published private(set) var connecting = false
  @Published private(set) var configured = true
  @Published private(set) var errorMessage: String?

  private var webSession: ASWebAuthenticationSession?
  private let anchor = ComposioWebAuthAnchor()
  /// How many loads run now. The spinner stops when the last one ends.
  private var loadDepth = 0

  var allDisplayApps: [ComposioCuratedAppEntry] { displayApps(includingCatalog: true) }

  private func displayApps(includingCatalog: Bool) -> [ComposioCuratedAppEntry] {
    var seen = Set<String>()
    var list: [ComposioCuratedAppEntry] = []
    for app in ComposioCuratedAppEntry.curated {
      if seen.insert(app.slug).inserted { list.append(app) }
    }
    for conn in connections where seen.insert(conn.toolkitSlug).inserted {
      let displayName = catalogItems.first { $0.slug == conn.toolkitSlug }?.name
        ?? conn.toolkitSlug.replacingOccurrences(of: "_", with: " ").capitalized
      list.append(ComposioCuratedAppEntry(
        slug: conn.toolkitSlug,
        name: displayName,
        description: "Connected to your \(Brand.name) account."
      ))
    }
    guard includingCatalog else { return list }
    for item in catalogItems where seen.insert(item.slug).inserted {
      list.append(item)
    }
    return list
  }

  /// The apps with a working account, in the list's order.
  var connectedApps: [ComposioCuratedAppEntry] {
    // Only the curated apps and connection records can be connected. Keep
    // the catalogue's thousand other entries out of the header's layout.
    let active = Set(connections.lazy.filter(\.isActive).map(\.toolkitSlug))
    guard !active.isEmpty else { return [] }
    return displayApps(includingCatalog: false).filter { active.contains($0.slug) }
  }

  func activeCount(for slug: String) -> Int {
    connections.lazy.filter { $0.toolkitSlug == slug && $0.isActive }.count
  }

  func accounts(for slug: String) -> [ComposioConnectionItem] {
    connections.filter { $0.toolkitSlug == slug }
  }

  private var isFixture = false

  #if DEBUG
  static func previewFixture() -> ComposioAppsStore {
    let store = ComposioAppsStore()
    store.isFixture = true
    store.configured = true
    store.connections = [
      ComposioConnectionItem(
        id: "ca_preview_gmail_work",
        toolkitSlug: "gmail",
        label: "Work",
        accountHint: "alex@acme.dev",
        status: "active",
        whereScope: ComposioWhereScopeDTO(mode: "everywhere", machines: []),
        permissions: ComposioTierPolicyDTO(read: "auto", write: "ask", delete: "ask"),
        allowedActions: ["GMAIL_CREATE_EMAIL_DRAFT"]
      ),
      ComposioConnectionItem(
        id: "ca_preview_slack",
        toolkitSlug: "slack",
        label: "Acme HQ",
        accountHint: "acme.slack.com",
        status: "active",
        whereScope: ComposioWhereScopeDTO(mode: "only", machines: ["__ade_cloud__"]),
        permissions: ComposioTierPolicyDTO(read: "auto", write: "ask", delete: "off"),
        allowedActions: []
      ),
    ]
    return store
  }
  #endif

  func load(sync: Bool) async {
    if isFixture { return }
    loadDepth += 1
    loading = true
    errorMessage = nil
    defer {
      loadDepth = max(0, loadDepth - 1)
      loading = loadDepth > 0
    }
    guard let (data, status) = await send("GET", path: sync ? "composio/connections?sync=1" : "composio/connections") else {
      return
    }
    guard (200..<300).contains(status) else {
      settingsIntegrationsLog.error("composio list failed status=\(status)")
      errorMessage = "Couldn't load connected apps (HTTP \(status))."
      return
    }
    do {
      let decoded = try JSONDecoder().decode(ComposioConnectionsListResponse.self, from: data)
      configured = decoded.configured ?? true
      connections = decoded.connections
    } catch {
      settingsIntegrationsLog.error("composio list decode failed: \(error.localizedDescription, privacy: .public)")
      errorMessage = "Couldn't read connected apps."
    }
    if catalogItems.isEmpty, let (catData, catStatus) = await send("GET", path: "composio/catalog"), (200..<300).contains(catStatus) {
      if let decoded = try? JSONDecoder().decode(ComposioCatalogResponse.self, from: catData) {
        catalogItems = decoded.items.map {
          ComposioCuratedAppEntry(
            slug: $0.slug,
            name: $0.name,
            description: $0.description ?? "Connect \($0.name)."
          )
        }
      }
    }
  }

  func connect(app: ComposioCuratedAppEntry, label: String?) async {
    connecting = true
    errorMessage = nil
    defer { connecting = false }
    var body: [String: Any] = [
      "toolkitSlug": app.slug,
      "appName": app.name,
      "returnUrl": "ade://composio/connected",
    ]
    if let trimmed = label?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty {
      body["label"] = trimmed
    }
    guard let (data, status) = await send("POST", path: "composio/connections/connect", body: body) else {
      return
    }
    guard (200..<300).contains(status),
          let decoded = try? JSONDecoder().decode(ComposioConnectStartResponse.self, from: data),
          let url = URL(string: decoded.redirectUrl) else {
      errorMessage = "Couldn't start \(app.name) sign-in."
      return
    }
    await presentWebSheet(url: url)
    await load(sync: true)
  }

  private func encodedConnectionPath(_ connectionId: String) -> String {
    let encoded = connectionId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? connectionId
    return "composio/connections/\(encoded)"
  }

  func updateConnection(
    connectionId: String,
    label: String? = nil,
    whereScope: ComposioWhereScopeDTO? = nil,
    projects: ComposioProjectsScopeDTO? = nil,
    permissions: ComposioTierPolicyDTO? = nil,
    allowedActions: [String]? = nil
  ) async {
    // The row shows the new value at once; a save that fails puts the old one back.
    var previous: ComposioConnectionItem?
    if let index = connections.firstIndex(where: { $0.id == connectionId }) {
      previous = connections[index]
      if let label { connections[index].label = label }
      if let whereScope { connections[index].whereScope = whereScope }
      if let projects { connections[index].projects = projects }
      if let permissions { connections[index].permissions = permissions }
      if let allowedActions { connections[index].allowedActions = allowedActions }
    }
    if isFixture { return }
    var body: [String: Any] = [:]
    if let label { body["label"] = label }
    if let whereScope {
      body["where"] = ["mode": whereScope.mode, "machines": whereScope.machines]
    }
    if let projects {
      body["projects"] = [
        "mode": projects.mode,
        "projects": projects.projects,
        "personalChats": projects.personalChats ?? (projects.mode != "only"),
      ]
    }
    if let permissions {
      body["permissions"] = [
        "read": permissions.read,
        "write": permissions.write,
        "delete": permissions.delete,
      ]
    }
    if let allowedActions { body["allowedActions"] = allowedActions }
    guard let (_, status) = await send("PATCH", path: encodedConnectionPath(connectionId), body: body) else {
      // The request never reached the server, so put the old values back here.
      let failure = errorMessage
      restore(previous, label: label, whereScope: whereScope, projects: projects, permissions: permissions, allowedActions: allowedActions)
      errorMessage = failure ?? "Couldn't save connection settings."
      return
    }
    guard (200..<300).contains(status) else {
      restore(previous, label: label, whereScope: whereScope, projects: projects, permissions: permissions, allowedActions: allowedActions)
      errorMessage = "Couldn't save connection settings."
      return
    }
    await load(sync: false)
  }

  /// Puts back only the fields this save touched (and only if no newer edit
  /// superseded them), so a parallel save on another field is not lost.
  private func restore(
    _ previous: ComposioConnectionItem?,
    label: String?,
    whereScope: ComposioWhereScopeDTO?,
    projects: ComposioProjectsScopeDTO?,
    permissions: ComposioTierPolicyDTO?,
    allowedActions: [String]?
  ) {
    guard let previous, let index = connections.firstIndex(where: { $0.id == previous.id }) else { return }
    if let label, connections[index].label == label { connections[index].label = previous.label }
    if let whereScope, connections[index].whereScope == whereScope { connections[index].whereScope = previous.whereScope }
    if let projects, connections[index].projects == projects { connections[index].projects = previous.projects }
    if let permissions, connections[index].permissions == permissions { connections[index].permissions = previous.permissions }
    if let allowedActions, connections[index].allowedActions == allowedActions { connections[index].allowedActions = previous.allowedActions }
  }

  func disconnect(connectionId: String) async {
    guard let (_, status) = await send("DELETE", path: encodedConnectionPath(connectionId)) else { return }
    if (200..<300).contains(status) {
      connections.removeAll { $0.id == connectionId }
    } else {
      errorMessage = "Couldn't disconnect account."
    }
  }

  func send(_ method: String, path: String, body: [String: Any]? = nil) async -> (Data, Int)? {
    guard let baseURL = AccountConfig.directoryBaseURL else {
      configured = false
      return nil
    }
    let account = AccountService.shared
    guard let session = await account.pairingSession() else {
      errorMessage = "Sign in to your \(Brand.name) account to manage connected apps."
      return nil
    }
    let fullString = baseURL.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + "/" + path
    guard let url = URL(string: fullString) else { return nil }
    var request = URLRequest(url: url)
    request.httpMethod = method
    request.setValue("Bearer \(session.token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    request.timeoutInterval = 15
    request.cachePolicy = .reloadIgnoringLocalCacheData
    if let body, let encoded = try? JSONSerialization.data(withJSONObject: body) {
      request.httpBody = encoded
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }
    do {
      let (data, response) = try await URLSession.adeAccount.data(for: request)
      guard let http = response as? HTTPURLResponse else {
        errorMessage = "Couldn't reach the \(Brand.name) account server."
        return nil
      }
      return (data, http.statusCode)
    } catch {
      settingsIntegrationsLog.error("composio request failed path=\(path, privacy: .public): \(error.localizedDescription, privacy: .public)")
      errorMessage = "Couldn't reach the \(Brand.name) account server."
      return nil
    }
  }

  private func presentWebSheet(url: URL) async {
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      var resumed = false
      let finish: () -> Void = {
        guard !resumed else { return }
        resumed = true
        continuation.resume()
      }
      let session = ASWebAuthenticationSession(url: url, callbackURLScheme: "ade") { _, _ in
        Task { @MainActor in finish() }
      }
      session.prefersEphemeralWebBrowserSession = false
      session.presentationContextProvider = anchor
      webSession = session
      if !session.start() {
        webSession = nil
        finish()
      }
    }
  }
}

private final class ComposioWebAuthAnchor: NSObject, ASWebAuthenticationPresentationContextProviding {
  func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
    MainActor.assumeIsolated { adeWebAuthPresentationAnchor() }
  }
}

/// One app: its icon and what it is for, the button that signs in, then each
/// connected account with its own rules.
private struct SettingsComposioAppDetailPage: View {
  let app: ComposioCuratedAppEntry
  @ObservedObject var store: ComposioAppsStore

  private var accounts: [ComposioConnectionItem] { store.accounts(for: app.slug) }

  var body: some View {
    ADESettingsPage(title: app.name) {
      VStack(alignment: .leading, spacing: 18) {
        HStack(spacing: 12) {
          ADEBrandTile(brand: app.brand, size: 36)
          VStack(alignment: .leading, spacing: 3) {
            Text(app.description)
              .font(.system(size: 16))
              .foregroundStyle(ADEColor.textPrimary)
            if let note = app.note {
              Text(note)
                .font(.system(size: 13))
                .foregroundStyle(ADEColor.textSecondary)
            }
          }
          .fixedSize(horizontal: false, vertical: true)
          Spacer(minLength: 0)
        }
        Button(connectTitle) {
          Task { await store.connect(app: app, label: nil) }
        }
        .buttonStyle(ADEKitButtonStyle(prominent: accounts.isEmpty, wide: true, brand: ADEColor.accentDeep))
        .disabled(store.connecting || !store.configured)
      }
      // On a surface of its own, like every other block on the page: it used
      // to float on the page background above two carded sections.
      .adeKitCard()

      if let error = store.errorMessage {
        SettingsReadErrorCard(title: "Couldn't update \(app.name)", message: error, retryTitle: "Refresh accounts") {
          Task { await store.load(sync: true) }
        }
      }

      if accounts.isEmpty, store.loading {
        ADELoadingStateView(title: "Checking accounts…").adeKitCard(padding: nil)
      } else if accounts.isEmpty {
        ADESettingsSection("What agents can do", symbol: "hand.raised", tint: .amber) {
          ADESettingsRows {
            ADESettingsValueRow(title: "Read", value: "Run automatically")
            ADESettingsValueRow(title: "Write & send", value: "Ask first")
            ADESettingsValueRow(title: "Delete", value: "Ask first")
          }
        }
      } else {
        ForEach(accounts) { account in
          SettingsComposioAccountCard(app: app, account: account, store: store)
        }
      }

      Text("Sign-in runs through Composio. Disconnect removes the account here and asks \(app.name) to revoke access.")
        .font(.system(size: 12.5))
        .foregroundStyle(ADEColor.textMuted)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.horizontal, 4)
        .padding(.top, -14)
    }
    .task { await store.load(sync: false) }
  }

  private var connectTitle: String {
    if store.connecting { return "Connecting…" }
    return accounts.isEmpty ? "Connect \(app.name)" : "Add another account"
  }
}

/// One connected account as one card: who it is, where it works, and what
/// agents may do with it.
private struct SettingsComposioAccountCard: View {
  let app: ComposioCuratedAppEntry
  let account: ComposioConnectionItem
  @ObservedObject var store: ComposioAppsStore
  @EnvironmentObject private var syncService: SyncService
  @ObservedObject private var accountService = AccountService.shared
  @ObservedObject private var accountProjects = AccountProjectStore.shared
  @State private var renaming = false
  @State private var draftName = ""
  @State private var confirmsDisconnect = false

  private static let readOptions = [("auto", "Run automatically"), ("off", "Off")]
  private static let actionOptions = [("ask", "Ask first"), ("auto", "Run automatically"), ("off", "Off")]

  private var title: String {
    if !account.label.isEmpty { return account.label }
    return account.accountHint ?? app.name
  }

  private var status: (text: String, tone: ADEKitTone) {
    switch account.status {
    case "active": return ("Connected", .ok)
    case "initializing": return ("Waiting for sign-in…", .warn)
    case "expired": return ("Sign-in expired", .warn)
    case "revoked": return ("Disconnected", .warn)
    default: return ("Needs attention", .warn)
    }
  }

  /// The account's own address. Its status shows here when it needs a look.
  private var subtitle: String {
    if account.status == "active", let hint = account.accountHint, hint != title { return hint }
    return status.text
  }

  var body: some View {
    ADESettingsRows {
      header
      whereRow
      projectsRow
      tierRow("Read", \.read, Self.readOptions)
      tierRow("Write & send", \.write, Self.actionOptions)
      tierRow("Delete", \.delete, Self.actionOptions)
      ForEach(account.allowedActions, id: \.self) { slug in
        allowedRow(slug)
      }
      ADESettingsActionRow(title: "Disconnect account", destructive: true) { confirmsDisconnect = true }
        .alert("Disconnect \(title)?", isPresented: $confirmsDisconnect) {
          Button("Disconnect", role: .destructive) {
            Task { await store.disconnect(connectionId: account.id) }
          }
          Button("Cancel", role: .cancel) {}
        } message: {
          Text("Agents lose access to this \(app.name) account.")
        }
    }
    .alert("Rename account", isPresented: $renaming) {
      TextField(account.accountHint ?? app.name, text: $draftName)
      Button("Cancel", role: .cancel) {}
      Button("Save") {
        let name = draftName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard name != account.label else { return }
        Task { await store.updateConnection(connectionId: account.id, label: name) }
      }
    }
  }

  private var header: some View {
    HStack(spacing: 12) {
      HStack(spacing: 12) {
        ADESettingsIconTile(symbol: "person.crop.circle", tint: status.tone == .ok ? .green : .amber, size: 36)
        VStack(alignment: .leading, spacing: 4) {
          Text(title)
            .font(.system(size: 17, weight: .semibold))
            .foregroundStyle(ADEColor.textPrimary)
          if subtitle != status.text {
            Text(subtitle)
              .font(.footnote)
              .foregroundStyle(ADEColor.textSecondary)
              .truncationMode(.middle)
          }
          SettingsConnectionPill(text: status.text, tone: status.tone)
            .accessibilityHidden(true)
        }
        .lineLimit(1)
      }
      .accessibilityElement(children: .combine)
      .accessibilityValue(status.text)
      Spacer(minLength: 8)
      Button("Rename") {
        draftName = account.label
        renaming = true
      }
      .font(.system(size: 14))
      .foregroundStyle(ADEColor.textSecondary)
      .frame(minWidth: 44, minHeight: 44, alignment: .trailing)
      .contentShape(Rectangle())
      .buttonStyle(.plain)
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 8)
  }

  private func allowedRow(_ slug: String) -> some View {
    let action = Self.actionName(slug, toolkit: account.toolkitSlug)
    return ADESettingsRow(title: action, hint: "Always allowed") {
      Button {
        let next = account.allowedActions.filter { $0 != slug }
        Task { await store.updateConnection(connectionId: account.id, allowedActions: next) }
      } label: {
        Image(systemName: "minus.circle")
          .font(.system(size: 18))
          .foregroundStyle(ADEColor.textMuted)
          .frame(width: 44, height: 44, alignment: .trailing)
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .padding(.vertical, -8)
      .accessibilityLabel("Stop always allowing \(action)")
    }
  }

  private func tierRow(_ title: String, _ key: WritableKeyPath<ComposioTierPolicyDTO, String>, _ options: [(String, String)]) -> some View {
    let current = account.permissions[keyPath: key]
    return menuRow(title, value: options.first { $0.0 == current }?.1 ?? current, options: options, selected: current) { next in
      var updated = account.permissions
      updated[keyPath: key] = next
      Task { await store.updateConnection(connectionId: account.id, permissions: updated) }
    }
  }

  private func menuRow(
    _ title: String,
    value: String,
    options: [(String, String)],
    selected: String?,
    onPick: @escaping (String) -> Void
  ) -> some View {
    ADESettingsRow(title: title) {
      ADEMenu {
        Picker(title, selection: Binding(get: { selected ?? "" }, set: onPick)) {
          ForEach(options, id: \.0) { Text($0.1).tag($0.0) }
        }
        .pickerStyle(.inline)
        .labelsHidden()
      } label: {
        ADESettingsMenuLabel(text: value)
          .frame(minHeight: 44)
          .contentShape(Rectangle())
      }
      .padding(.vertical, -8)
      .accessibilityLabel("\(title), \(value)")
    }
  }

  // MARK: - Computers & Projects

  private var machineOptions: [IntegrationMachineOption] {
    integrationMachineOptions(account: accountService, syncService: syncService)
  }

  private var currentWhereScope: IntegrationWhereScope {
    guard let dto = account.whereScope else { return .everywhere }
    return IntegrationWhereScope(mode: dto.mode, machines: dto.machines)
  }

  private var currentProjectsScope: IntegrationProjectsScope {
    guard let dto = account.projects else { return .all }
    return IntegrationProjectsScope(mode: dto.mode, projects: dto.projects, personalChats: dto.personalChats)
  }

  private var whereRow: some View {
    ADESettingsLink(
      title: "Computers",
      value: currentWhereScope.summary(machines: machineOptions)
    ) {
      SettingsComputersPickerPage(
        title: "Computers",
        machines: machineOptions,
        scope: currentWhereScope,
        showsVaultSecurityHint: false
      ) { next in
        save(whereScope: ComposioWhereScopeDTO(mode: next.mode, machines: next.machines))
      }
    }
  }

  private var projectsRow: some View {
    ADESettingsLink(
      title: "Projects",
      value: currentProjectsScope.summary(knownProjects: accountProjects.liveProjects)
    ) {
      SettingsMcpProjectsPickerPage(
        title: "Projects",
        knownProjects: accountProjects.liveProjects,
        scope: currentProjectsScope
      ) { next in
        save(projects: ComposioProjectsScopeDTO(mode: next.mode, projects: next.projects, personalChats: next.allowsPersonalChats))
      }
    }
  }

  private func save(whereScope: ComposioWhereScopeDTO) {
    Task { await store.updateConnection(connectionId: account.id, whereScope: whereScope) }
  }

  private func save(projects: ComposioProjectsScopeDTO) {
    Task { await store.updateConnection(connectionId: account.id, projects: projects) }
  }

  /// "GMAIL_CREATE_EMAIL_DRAFT" as "Create email draft" (desktop `humanizeComposioToolSlug`).
  private static func actionName(_ slug: String, toolkit: String) -> String {
    let prefix = toolkit.uppercased().filter { $0.isLetter || $0.isNumber } + "_"
    let upper = slug.uppercased()
    let rest = upper.hasPrefix(prefix)
      ? String(upper.dropFirst(prefix.count))
      : upper.firstIndex(of: "_").map { String(upper[upper.index(after: $0)...]) } ?? upper
    let words = rest.replacingOccurrences(of: "_", with: " ").lowercased()
    return words.prefix(1).uppercased() + words.dropFirst()
  }
}

#if DEBUG
struct SettingsIntegrationsPreviewHost: View {
  @EnvironmentObject private var syncService: SyncService
  @StateObject private var store = ComposioAppsStore.previewFixture()

  var body: some View {
    NavigationStack {
      SettingsIntegrationsPage(syncService: syncService, composioStore: store)
    }
  }
}
#endif

/// Settings › Integrations › App Store Connect: the account's key, as the
/// connected computer sees it. Account-wide, so it needs no open project. The
/// phone can verify, connect or rotate (a `.p8` from Files) and disconnect;
/// choosing computers is on a computer.
struct SettingsAppStoreConnectCard: View {
  let syncService: SyncService
  /// A fixture status for `-adePreviewScreen settings-appstore` (DEBUG); nil reads the computer.
  var previewStatus: SettingsAppStoreConnectStatus?
  /// The fixture's apps and their state, for the same preview.
  var previewApps: [(SettingsAppStoreConnectApps.App, SettingsAppStoreConnectAppStatus)] = []

  @State private var appStore: IntegrationSummary = .checking
  @State private var appStoreStatus: SettingsAppStoreConnectStatus?
  @State private var appStoreBusy = false
  @State private var appStoreMessage: String?
  @State private var confirmAppStoreDisconnect = false
  @State private var appStoreFormOpen = false
  @State private var appStorePem = ""
  @State private var appStoreFileName: String?
  @State private var appStoreKeyId = ""
  @State private var appStoreIssuerId = ""
  @State private var appStoreImporting = false
  /// The team's apps (the computer asks Apple), each filled in as its state arrives.
  @State private var apps: AppsLoad = .idle
  @State private var appStatuses: [String: SettingsAppStoreConnectAppStatus] = [:]
  /// Each app's status read finished (with an answer or not).
  @State private var appsAsked: Set<String> = []
  @Environment(\.openURL) private var openURL

  init(
    syncService: SyncService,
    previewStatus: SettingsAppStoreConnectStatus? = nil,
    previewApps: [(SettingsAppStoreConnectApps.App, SettingsAppStoreConnectAppStatus)] = []
  ) {
    self.syncService = syncService
    self.previewStatus = previewStatus
    self.previewApps = previewApps
    scope = syncService.settingsScope
    guard previewStatus == nil,
          let known: Known = ScreenMemory.shared.value("settings-app-store-connect", scope: scope)
    else { return }
    _appStoreStatus = State(initialValue: known.status)
    _appStore = State(initialValue: IntegrationSummary(appStore: known.status))
    _apps = State(initialValue: known.apps)
    _appStatuses = State(initialValue: known.appStatuses)
    _appsAsked = State(initialValue: Set(known.appStatuses.keys))
  }

  /// What the card last showed, per computer and project. Never the key form.
  private struct Known {
    var status: SettingsAppStoreConnectStatus
    var apps: AppsLoad
    var appStatuses: [String: SettingsAppStoreConnectAppStatus]
  }

  /// The computer and project this card is about.
  private let scope: String

  private func remember() {
    guard previewStatus == nil, let status = appStoreStatus, syncService.settingsScope == scope else { return }
    ScreenMemory.shared.store(
      Known(status: status, apps: apps, appStatuses: appStatuses),
      "settings-app-store-connect",
      scope: scope
    )
  }

  private var machine: String { syncService.machineDisplayName }
  /// For drawing; the reads wait for the real link.
  private var connected: Bool { previewStatus != nil || syncService.presentedLink.showsLive }
  private var canRead: Bool { previewStatus != nil || syncService.connectionState == .connected }
  private var supported: Bool { previewStatus != nil || syncService.supportsRemoteAction("appStoreConnect.getStatus") }
  private var disconnectTitle: String { (appStoreStatus?.teams?.count ?? 0) > 1 ? "Disconnect all teams" : "Disconnect" }

  private func projectTeam(_ status: SettingsAppStoreConnectStatus) -> SettingsAppStoreConnectStatus.Team? {
    guard let project = syncService.activeProject, let teams = status.teams else { return nil }
    let repo = project.repoScopeKey ?? AccountProjectIdentity(folder: project)?.repoKey
    var keys = [repo].compactMap { $0 }
    if let repo, let account = AccountProjectStore.shared.liveProjects.first(where: { $0.repoKey == repo || $0.aliases.contains(repo) }) {
      keys += [account.repoKey] + account.aliases
    }
    func normalize(_ key: String) -> String {
      key.lowercased().replacingOccurrences(of: "\\", with: "/").trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    }
    if let root = syncService.activeProjectRootPath { keys.append("local:\(root)") }
    for key in keys {
      if let teamId = status.projectTeams?.first(where: { normalize($0.key) == normalize(key) })?.value {
        return teams.first { $0.id == teamId }
      }
    }
    // Older hosts can omit the repository identity. A different project
    // binding may exist, so never claim the default as a confirmed match.
    return repo == nil ? nil : teams.first(where: \.isDefault)
  }

  var body: some View {
    SettingsIntegrationCard(
      name: "App Store Connect",
      tagline: "TestFlight, App Store releases, and signing.",
      status: connected && supported ? appStore : nil
    ) {
      ADESettingsIconTile(symbol: "applelogo", tint: .blue, size: 36)
    } rows: {
      if !connected {
        SettingsInlineNotice(message: "Connect your computer to continue")
      } else if !supported {
        SettingsInlineNotice(message: SettingsPageCopy.updateADE(on: machine))
      } else if appStore == .couldNotCheck {
        SettingsInlineNotice(message: "Couldn't check App Store Connect on \(machine).", actionTitle: "Retry", action: {
          appStore = .checking
          Task {
            await loadAppStore()
            if appStoreStatus?.connected == true { await loadApps() }
          }
        })
      } else if let status = appStoreStatus, status.connected {
        let primaryTitle = trimmedNonEmpty(status.teamName)
          ?? trimmedNonEmpty(status.keyName)
          ?? "Key \(status.keyId ?? "")"
        let teams = status.teams ?? []
        if teams.count > 1 {
          if let project = syncService.activeProject {
            let hint = projectTeam(status).map { "Uses \($0.teamName ?? $0.keyName ?? $0.keyId)" }
              ?? "Check the project’s team on your computer."
            SettingsIconRow(project.displayName, hint: hint, symbol: "folder", tint: .blue)
          }
          ForEach(teams) { team in
            let title = trimmedNonEmpty(team.teamName)
              ?? trimmedNonEmpty(team.keyName)
              ?? "Key \(team.keyId)"
            if team.isDefault {
              SettingsIconRow(
                title: "\(title) · Account default",
                hint: appStoreKeyHint(status),
                symbol: "key",
                tint: .green
              ) {
                Button(appStoreBusy ? "Verifying…" : "Verify") {
                  Task { await verifyAppStore() }
                }
                .buttonStyle(ADEKitButtonStyle(prominent: false, adaptive: true))
                .disabled(appStoreBusy)
              }
            } else {
              SettingsIconRow(
                title,
                hint: "Key ID \(team.keyId)",
                symbol: "person.2",
                tint: .blue
              )
            }
          }
        } else {
          SettingsIconRow(
            title: primaryTitle,
            hint: appStoreKeyHint(status),
            symbol: "key",
            tint: .green
          ) {
            Button(appStoreBusy ? "Verifying…" : "Verify") {
              Task { await verifyAppStore() }
            }
            .buttonStyle(ADEKitButtonStyle(prominent: false, adaptive: true))
            .disabled(appStoreBusy)
          }
        }
        appRows
        if status.storage == "account" {
          SettingsIconRow(
            "Computers", hint: status.where == nil ? "All computers" : "Selected computers · edit on your computer",
            symbol: "desktopcomputer"
          )
        }
        SettingsIconRow(title: "Rotate key", hint: "Replace with a new .p8 file.", symbol: "arrow.triangle.2.circlepath", tint: .slate) {
          Button("Rotate") { appStoreFormOpen = true }
            .buttonStyle(ADEKitButtonStyle(prominent: false, adaptive: true))
            .disabled(appStoreBusy || appStoreFormOpen)
        }
        SettingsIconRow(title: "Account access", hint: "Removes access from every computer.", symbol: "xmark.circle", tint: .slate) {
          Button(disconnectTitle, role: .destructive) { confirmAppStoreDisconnect = true }
            .buttonStyle(ADEKitButtonStyle(prominent: false, adaptive: true))
            .disabled(appStoreBusy)
        }
      } else if appStoreStatus?.offHere == true {
        SettingsIconRow(
          "Off on \(machine)", hint: "Turn it on in Settings › Integrations › App Store Connect on your computer.",
          symbol: "desktopcomputer"
        )
      } else if appStoreStatus != nil, !appStoreFormOpen {
        SettingsIconRow(
          title: "Connect with .p8 key",
          hint: "Sign in with Apple ID on your computer, or add a .p8 key here.",
          symbol: "key",
          tint: .blue
        ) {
          Button("Connect") { appStoreFormOpen = true }
            .buttonStyle(ADEKitButtonStyle(prominent: true, brand: ADEColor.accentDeep, adaptive: true))
        }
      }
      if appStoreFormOpen {
        appStoreKeyForm
      }
      if let appStoreMessage {
        SettingsInlineNotice(message: appStoreMessage)
      }
    }
    .alert("\(disconnectTitle) from App Store Connect?", isPresented: $confirmAppStoreDisconnect) {
      Button(disconnectTitle, role: .destructive) { Task { await disconnectAppStore() } }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text("Every computer and cloud build will lose access.")
    }
    .onChange(of: connected) { _, connected in
      if !connected { resetAppStoreForm() }
    }
    .task(id: canRead) {
      guard canRead else { return }
      if let previewStatus {
        applyAppStore(previewStatus)
        apps = .loaded(previewApps.map(\.0), team: (id: nil, name: previewStatus.teamName))
        appStatuses = Dictionary(uniqueKeysWithValues: previewApps.map { ($0.0.id, $0.1) })
        appsAsked = Set(previewApps.map(\.0.id))
      } else {
        await loadAppStore()
        if appStoreStatus?.connected == true { await loadApps() }
      }
    }
  }

  /// The team's apps on the connected computer: nothing asked yet, asking, failed, or the list.
  enum AppsLoad: Equatable {
    case idle, loading, failed
    case loaded([SettingsAppStoreConnectApps.App], team: (id: String?, name: String?))

    static func == (lhs: AppsLoad, rhs: AppsLoad) -> Bool {
      switch (lhs, rhs) {
      case (.idle, .idle), (.loading, .loading), (.failed, .failed): return true
      case let (.loaded(a, ta), .loaded(b, tb)): return a == b && ta.id == tb.id && ta.name == tb.name
      default: return false
      }
    }
  }

  /// One row per app in the team: where it stands with Apple, and Apple's next step when there is one.
  @ViewBuilder private var appRows: some View {
    if previewStatus != nil || syncService.supportsRemoteAction("appStoreConnect.listApps") {
      switch apps {
      case .idle:
        EmptyView()
      case .loading:
        SettingsIconRow("Your apps", hint: "Asking Apple…", symbol: "square.grid.2x2", tint: .blue)
      case .failed:
        SettingsInlineNotice(message: "Couldn't load your apps from Apple.", actionTitle: "Retry", action: {
          Task { await loadApps() }
        })
      case .loaded(let list, _) where list.isEmpty:
        SettingsIconRow("No apps in this team yet", hint: "Create one in App Store Connect, or ask an agent to set up your app.", symbol: "square.grid.2x2", tint: .slate)
      case .loaded(let list, let team):
        HStack {
          Text(team.name.map { "Apps in \($0)" } ?? "Your apps")
            .font(.footnote.weight(.semibold))
            .foregroundStyle(ADEColor.textSecondary)
          Spacer()
          // Asks Apple again, for a row that couldn't check or an old answer.
          Button("Refresh") { Task { await loadApps() } }
            .font(.footnote.weight(.semibold))
            .disabled(previewStatus != nil || appsAsked.count < list.count)
        }
        .padding(.horizontal, ADEKit.inset)
        .padding(.top, 12)
        .padding(.bottom, 2)
        ForEach(list) { app in
          SettingsIconRow(app.name, hint: appHint(app.id), symbol: "app.badge", tint: appTint(appStatuses[app.id]))
        }
      }
    }
  }

  private func appHint(_ appId: String) -> String {
    guard let status = appStatuses[appId] else { return appsAsked.contains(appId) ? "Couldn't check this app." : "Checking…" }
    let store = Self.appStoreWords(status.appStore?.state)
    var line = "\(store) · TestFlight: \(Self.testflightWords(status.testflight?.state))"
    // Apple's next step, unless it only says the state again ("Waiting for App Review.").
    if status.health != "green", let next = trimmedNonEmpty(status.nextAction),
       !next.lowercased().hasPrefix(store.lowercased()) {
      line += "\nNext: \(next)"
    }
    return line
  }

  private func appTint(_ status: SettingsAppStoreConnectAppStatus?) -> ADESettingsTint {
    switch status?.health {
    case "green": return .green
    case "yellow": return .amber
    case "red": return .red
    default: return .slate
    }
  }

  /// `SOME_STATE` → "Some state", for a state these lists don't name yet.
  private static func sentence(_ raw: String) -> String {
    let words = raw.replacingOccurrences(of: "_", with: " ").lowercased()
    return words.prefix(1).uppercased() + words.dropFirst()
  }

  /// Apple's App Store version states, in the words the desktop page uses
  /// (`appStoreStateLabel` in AppStoreConnectHome.tsx).
  static func appStoreWords(_ state: String?) -> String {
    switch state {
    case "READY_FOR_DISTRIBUTION", "READY_FOR_SALE": return "Live on the App Store"
    case "PENDING_APPLE_RELEASE", "PROCESSING_FOR_DISTRIBUTION": return "Approved, going live"
    case "PENDING_DEVELOPER_RELEASE": return "Approved, waiting for you to release"
    case "PREPARE_FOR_SUBMISSION": return "Getting ready to submit"
    case "READY_FOR_REVIEW": return "Ready to submit for review"
    case "WAITING_FOR_REVIEW": return "Waiting for App Review"
    case "IN_REVIEW": return "In App Review"
    case "REJECTED", "METADATA_REJECTED", "INVALID_BINARY": return "Rejected by App Review"
    case "DEVELOPER_REJECTED": return "Pulled from review"
    case "WAITING_FOR_EXPORT_COMPLIANCE": return "Needs export compliance"
    case "REPLACED_WITH_NEW_VERSION": return "Replaced by a newer version"
    case "REMOVED_FROM_SALE", "DEVELOPER_REMOVED_FROM_SALE": return "Removed from sale"
    case nil: return "No version yet"
    case let other?: return sentence(other)
    }
  }

  /// TestFlight states, in the desktop page's words (`testflightStateLabel`).
  static func testflightWords(_ state: String?) -> String {
    switch state {
    case "IN_BETA_TESTING": return "Testing"
    case "READY_FOR_BETA_TESTING", "READY_FOR_BETA_SUBMISSION": return "Ready to test"
    case "BETA_APPROVED": return "Approved for testing"
    case "WAITING_FOR_BETA_REVIEW": return "Waiting for beta review"
    case "IN_BETA_REVIEW": return "In beta review"
    case "BETA_REJECTED": return "Rejected in beta review"
    case "EXPIRED": return "Expired"
    case "MISSING_EXPORT_COMPLIANCE": return "Needs export compliance"
    case "PROCESSING": return "Processing"
    case "PROCESSING_EXCEPTION": return "Processing failed"
    case nil: return "Not in TestFlight"
    case let other?: return sentence(other)
    }
  }

  private func loadApps() async {
    guard previewStatus == nil, syncService.supportsRemoteAction("appStoreConnect.listApps") else { return }
    // A refresh keeps the list on screen; only a first load shows "Asking Apple…".
    let hadList: Bool
    if case .loaded = apps { hadList = true } else { hadList = false }
    if !hadList { apps = .loading }
    appsAsked = []
    let result: SettingsAppStoreConnectApps
    do {
      result = try await syncService.fetchAppStoreConnectApps()
    } catch {
      guard !Task.isCancelled else { return }
      if !hadList { apps = .failed }
      // The list stays; its rows keep their last answers and Refresh works again.
      if case .loaded(let list, _) = apps { appsAsked = Set(list.map(\.id)) }
      settingsIntegrationsLog.warning("App Store Connect apps read failed: \(error.localizedDescription, privacy: .public)")
      return
    }
    guard !Task.isCancelled else { return }
    apps = .loaded(result.apps, team: (id: result.teamId, name: trimmedNonEmpty(result.teamName)))
    // Every status read asks for the team the list came from, even if the
    // default team changes meanwhile.
    let teamId = result.teamId
    let sync = syncService
    // Four at a time (the computer runs three Apple reads at once), so no row
    // waits out its whole timeout in the queue; each fills in as it lands.
    var queue = result.apps.map(\.id)[...]
    await withTaskGroup(of: (String, SettingsAppStoreConnectAppStatus?).self) { group in
      func askNext() {
        guard let appId = queue.popFirst() else { return }
        group.addTask { @MainActor in
          do {
            return (appId, try await sync.fetchAppStoreConnectAppStatus(appId: appId, teamId: teamId))
          } catch {
            settingsIntegrationsLog.warning("App Store Connect app status read failed: \(error.localizedDescription, privacy: .public)")
            return (appId, nil)
          }
        }
      }
      for _ in 0..<4 { askNext() }
      for await (appId, status) in group {
        appsAsked.insert(appId)
        if let status { appStatuses[appId] = status }
        askNext()
      }
    }
    remember()
  }

  /// The brain writes `toISOString()`, which always has milliseconds.
  private static let verifiedAtFormatter: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter
  }()

  /// The key form: the `.p8` file from Files, its Key ID (filled from an
  /// `AuthKey_<KEYID>.p8` name) and the Issuer ID. The computer checks it with Apple.
  private var appStoreKeyForm: some View {
    VStack(alignment: .leading, spacing: 10) {
      SettingsConnectionPill(text: "API key", tone: .accent)
      Text("Choose a team .p8 key with the Admin role.")
        .font(.footnote)
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
      VStack(alignment: .leading, spacing: 8) {
        Button(appStoreFileName ?? "Choose .p8 file") { appStoreImporting = true }
          .buttonStyle(ADEKitButtonStyle(adaptive: true))
        Button("Get a key") {
          if let url = URL(string: "https://appstoreconnect.apple.com/access/integrations/api") { openURL(url) }
        }
        .buttonStyle(ADEKitButtonStyle(adaptive: true))
      }
      VStack(alignment: .leading, spacing: 4) {
        Text("Key ID")
          .font(.subheadline.weight(.medium))
          .foregroundStyle(ADEColor.textSecondary)
        TextField("9A8B7C6D5E", text: $appStoreKeyId)
          .textInputAutocapitalization(.characters)
          .autocorrectionDisabled()
          .font(.system(.body, design: .monospaced))
          .padding(.horizontal, 10)
          .frame(minHeight: 44)
          .background(ADEColor.recessedBackground, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
      }
      VStack(alignment: .leading, spacing: 4) {
        Text("Issuer ID")
          .font(.subheadline.weight(.medium))
          .foregroundStyle(ADEColor.textSecondary)
        TextField("69a6de7f-…-5b8c7c11a4d1", text: $appStoreIssuerId)
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled()
          .font(.system(.body, design: .monospaced))
          .padding(.horizontal, 10)
          .frame(minHeight: 44)
          .background(ADEColor.recessedBackground, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
      }
      VStack(alignment: .leading, spacing: 8) {
        Button(appStoreBusy ? "Verifying…" : "Verify & connect") {
          Task { await connectAppStore() }
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true, brand: ADEColor.accentDeep, adaptive: true))
        .disabled(appStoreBusy || appStorePem.isEmpty || appStoreKeyId.isEmpty || appStoreIssuerId.isEmpty)
        Button("Cancel") { resetAppStoreForm() }
          .buttonStyle(ADEKitButtonStyle(adaptive: true))
          .disabled(appStoreBusy)
      }
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 10)
    .fileImporter(isPresented: $appStoreImporting, allowedContentTypes: [.data, .plainText], allowsMultipleSelection: false) { result in
      importAppStoreKey(result)
    }
  }

  private func importAppStoreKey(_ result: Result<[URL], Error>) {
    do {
      guard let url = try result.get().first else { return }
      guard url.startAccessingSecurityScopedResource() else {
        appStoreMessage = "\(Brand.name) could not open that file. Choose it again."
        return
      }
      defer { url.stopAccessingSecurityScopedResource() }
      // A .p8 is about 260 bytes; anything large is not one.
      let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
      guard size <= 8 * 1024 else {
        appStoreMessage = "\(url.lastPathComponent) is too large to be a key file. Pick the AuthKey_….p8 file."
        return
      }
      appStorePem = try String(contentsOf: url, encoding: .utf8)
      appStoreFileName = url.lastPathComponent
      appStoreMessage = nil
      let name = url.deletingPathExtension().lastPathComponent
      if name.hasPrefix("AuthKey_"), appStoreKeyId.isEmpty {
        appStoreKeyId = String(name.dropFirst("AuthKey_".count)).uppercased()
      }
    } catch {
      appStoreMessage = "\(Brand.name) could not read that file. Pick the AuthKey_….p8 file you downloaded."
    }
  }

  private func resetAppStoreForm() {
    appStoreFormOpen = false
    appStorePem = ""
    appStoreFileName = nil
    appStoreKeyId = ""
    appStoreIssuerId = ""
  }

  private func connectAppStore() async {
    appStoreBusy = true
    appStoreMessage = nil
    defer { appStoreBusy = false }
    do {
      let keyName = appStoreFileName.map { ($0 as NSString).deletingPathExtension }
      applyAppStore(try await syncService.connectAppStoreConnect(
        keyId: appStoreKeyId.trimmingCharacters(in: .whitespacesAndNewlines),
        issuerId: appStoreIssuerId.trimmingCharacters(in: .whitespacesAndNewlines),
        privateKeyPem: appStorePem,
        keyName: keyName
      ))
      resetAppStoreForm()
      appStoreMessage = "Apple accepted the key."
      await loadApps()
    } catch {
      appStoreMessage = error.localizedDescription
    }
  }

  private func trimmedNonEmpty(_ value: String?) -> String? {
    guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else { return nil }
    return trimmed
  }

  private func appStoreKeyHint(_ status: SettingsAppStoreConnectStatus) -> String {
    var parts: [String] = []
    if let keyId = status.keyId { parts.append("Key ID \(keyId)") }
    if status.storage == "device" { parts.append("on \(machine) only") }
    if let verified = status.verifiedAt.flatMap({ Self.verifiedAtFormatter.date(from: $0) }) {
      parts.append("checked \(verified.formatted(.relative(presentation: .named)))")
    }
    return parts.joined(separator: " · ")
  }

  private func applyAppStore(_ status: SettingsAppStoreConnectStatus) {
    appStoreStatus = status
    appStore = IntegrationSummary(appStore: status)
    remember()
  }

  private func loadAppStore() async {
    guard previewStatus == nil, supported else { return }
    do {
      let status = try await syncService.fetchAppStoreConnectStatus()
      guard !Task.isCancelled else { return }
      applyAppStore(status)
    } catch {
      guard !Task.isCancelled else { return }
      settingsIntegrationsLog.warning("App Store Connect status read failed: \(error.localizedDescription, privacy: .public)")
      // The last answer stays; only a card that never had one says so.
      if appStoreStatus == nil { appStore = .couldNotCheck }
    }
  }

  private func verifyAppStore() async {
    appStoreBusy = true
    appStoreMessage = nil
    defer { appStoreBusy = false }
    do {
      applyAppStore(try await syncService.verifyAppStoreConnect())
      appStoreMessage = "Apple accepted the key."
      await loadApps()
    } catch {
      appStoreMessage = error.localizedDescription
    }
  }

  private func disconnectAppStore() async {
    appStoreBusy = true
    appStoreMessage = nil
    defer { appStoreBusy = false }
    do {
      applyAppStore(try await syncService.disconnectAppStoreConnect())
    } catch {
      appStoreMessage = "Couldn't disconnect on \(machine). Try again."
    }
  }
}
