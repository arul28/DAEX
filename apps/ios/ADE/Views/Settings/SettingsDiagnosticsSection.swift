import SwiftUI

func settingsVersionLabel(marketingVersion: String, build: String) -> String {
  "v\(marketingVersion) (\(build))"
}

struct SettingsDiagnosticsSection: View {
  enum Content: Equatable {
    case all
    case connection
    case about
  }

  let snapshot: SettingsDiagnosticsSnapshot
  var content: Content = .all
  @EnvironmentObject private var appUpdateAdvisor: AppUpdateAdvisor

  var body: some View {
    if content != .about {
      ADESettingsSection("Connection", symbol: "network", tint: .blue) {
        if snapshot.connectionRoute == nil, snapshot.connectionPerformance == nil {
          ADESettingsRows {
            ADESettingsRow("Not connected", hint: "Connect to a machine to see its route.", symbol: "desktopcomputer")
          }
        } else {
          ADESettingsRows {
            if let route = snapshot.connectionRoute {
              ADESettingsValueRow(title: "Route", value: route, mono: true)
            }
            if let performance = snapshot.connectionPerformance {
              ADESettingsValueRow(title: "Last connection", value: performance, mono: true)
            }
          }
        }
      }
    }

    if content != .connection {
      ADESettingsSection("This device", symbol: "iphone", tint: .slate) {
        ADESettingsRows {
          ADESettingsValueRow(title: "\(Brand.name)", value: Self.appVersionString, mono: true)
          SettingsAppUpdateRow(advisor: appUpdateAdvisor)
          if let identity = snapshot.pairedMachineIdentity {
            ADESettingsValueRow(title: "Paired machine", value: identity, mono: true)
          }
          if let lastSync = snapshot.lastSyncDescription {
            ADESettingsValueRow(title: "Last sync", value: lastSync)
          }
          if let deviceId = snapshot.deviceIdentity {
            ADESettingsValueRow(title: "Device id", value: deviceId, mono: true)
          }
          // Why the Hub's header sits beside the clock or on a row of its
          // own, as this phone reports its status bar (`hubStatusBandReading`).
          if let hubHeader = HubLayoutDiagnostics.shared.hubHeader {
            ADESettingsRow("Hub header", hint: hubHeader, symbol: "rectangle.topthird.inset.filled")
          }
          // Performance logs from a diagnostics launch, to AirDrop to the
          // Mac when the phone has no cable data link.
          let logFiles = ScrollDiagnostics.logFileURLs
          if !logFiles.isEmpty {
            ShareLink(items: logFiles) {
              ADESettingsRow(title: "Share diagnostics log", symbol: "square.and.arrow.up", titleColor: ADEColor.accent) {
                EmptyView()
              }
            }
            .buttonStyle(ADEKitRowButtonStyle())
          }
        }
      }
    }
  }

  private static var appVersionString: String {
    let info = Bundle.main.infoDictionary
    let shortVersion = info?["CFBundleShortVersionString"] as? String ?? "–"
    let build = info?["CFBundleVersion"] as? String ?? "–"
    return settingsVersionLabel(marketingVersion: shortVersion, build: build)
  }
}

struct SettingsAppUpdateRow: View {
  @ObservedObject var advisor: AppUpdateAdvisor

  private var status: String {
    if advisor.isChecking { return "Checking…" }
    if let version = advisor.availableVersion { return "\(Brand.name) \(version) available" }
    return advisor.hasChecked ? "Up to date" : "Not checked yet"
  }

  var body: some View {
    ADESettingsRow(title: "App updates", hint: status) {
      Button("Check") {
        Task { await advisor.checkForUpdates(force: true) }
      }
      .buttonStyle(ADEKitButtonStyle(prominent: advisor.availableVersion != nil))
      .disabled(advisor.isChecking)
      .accessibilityLabel("Check for updates")
    }
    .accessibilityElement(children: .contain)
  }
}

// MARK: - Advanced › Live host diagnostics

struct SettingsHostDiagnosticsSection: View {
  let syncService: SyncService
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  /// What the computer reported last (`ScreenMemory`), so the rows open in
  /// place.
  private struct Known {
    var budget: SettingsGitHubBudget?
    var searchIndex: SettingsSearchIndexStatus?
    var proxyStatus: SettingsProxyStatus?
  }

  @State private var known: Known?
  @State private var loadedScope: String

  init(syncService: SyncService) {
    self.syncService = syncService
    let scope = syncService.settingsScope
    _loadedScope = State(initialValue: scope)
    _known = State(initialValue: ScreenMemory.shared.value("settings-diagnostics", scope: scope))
  }

  private var budget: SettingsGitHubBudget? { known?.budget }
  private var searchIndex: SettingsSearchIndexStatus? { known?.searchIndex }
  private var proxyStatus: SettingsProxyStatus? { known?.proxyStatus }
  private var loaded: Bool { known != nil }
  private var connected: Bool { syncService.connectionState == .connected }

  var body: some View {
    if syncService.presentedLink.showsLive {
      ADESettingsSection("Host diagnostics", symbol: "waveform.path.ecg", tint: .violet) {
        ADESettingsRows {
          if let budget {
            ADESettingsValueRow(
              title: "GitHub API budget",
              value: budgetLabel(budget)
            )
          }
          if let searchIndex {
            ADESettingsValueRow(
              title: "Search index",
              value: searchLabel(searchIndex)
            )
          }
          if let proxyStatus {
            ADESettingsValueRow(
              title: "Subscription proxy",
              value: proxyLabel(proxyStatus)
            )
          }
          if !loaded {
            ADESettingsLoadingRow(title: "Checking \(syncService.machineDisplayName)…")
          } else if budget == nil && searchIndex == nil && proxyStatus == nil {
            ADESettingsRow("No diagnostics reported", hint: "\(syncService.machineDisplayName) did not report extra runtime diagnostics.")
          }
        }
      }
      .task(id: "\(connected):\(syncService.activeProjectId ?? "-")") {
        guard connected else { return }
        await loadDiagnostics()
      }
    }
  }

  private func loadDiagnostics() async {
    let scope = syncService.settingsScope
    if loadedScope != scope {
      known = ScreenMemory.shared.value("settings-diagnostics", scope: scope)
      loadedScope = scope
    }
    let hasProject = syncService.activeProjectId != nil
    async let b: SettingsGitHubBudget? = (hasProject && syncService.supportsRemoteAction("github.getRequestBudget"))
      ? (try? await syncService.fetchGitHubRequestBudget()) : nil
    async let s: SettingsSearchIndexStatus? = (hasProject && syncService.supportsRemoteAction("search.indexStatus"))
      ? (try? await syncService.fetchSearchIndexStatus()) : nil
    async let p: SettingsProxyStatus? = syncService.supportsRemoteAction("proxy.status")
      ? (try? await syncService.fetchProxyStatus()) : nil
    let (nextBudget, nextIndex, nextProxy) = await (b, s, p)
    guard !Task.isCancelled, scope == syncService.settingsScope else { return }
    // A part that did not answer keeps its last value.
    let next = Known(
      budget: nextBudget ?? known?.budget,
      searchIndex: nextIndex ?? known?.searchIndex,
      proxyStatus: nextProxy ?? known?.proxyStatus
    )
    known = next
    ScreenMemory.shared.store(next, "settings-diagnostics", scope: scope)
  }

  private func budgetLabel(_ b: SettingsGitHubBudget) -> String {
    if let failure = b.failureKind, !failure.isEmpty {
      return failure.replacingOccurrences(of: "_", with: " ").capitalized
    }
    if b.pausedUntil != nil { return "Cooling down" }
    return "Healthy"
  }

  private func searchLabel(_ s: SettingsSearchIndexStatus) -> String {
    let docs = s.docCount ?? 0
    if s.ready != true { return "Indexing" }
    if let pending = s.pendingSources, pending > 0 {
      return "\(docs) docs · \(pending) queued"
    }
    return "\(docs) docs · Ready"
  }

  private func proxyLabel(_ p: SettingsProxyStatus) -> String {
    if p.running == true {
      if let port = p.port { return "Running (:\(port))" }
      return "Running"
    }
    return p.installed == true ? "Stopped" : "Not installed"
  }
}
