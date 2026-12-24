import SwiftUI

#if DEBUG
/// `-adePreviewScreen settings-machines`: the unified Machines list (flat rows,
/// live count, Beta trailing tag, Available, Asleep or offline + Older, DAEX Cloud),
/// rendered with the ACTUAL production `MachinesListContent`, `SettingsMachinePageContent`,
/// and `MachineScreensSection` views.
///
/// `settings-machine-page` opens the MacBook's unified per-computer page. `settings-machine-page-failing` opens the Studio install whose last
/// connect failed. `settings-machine-updates`, `settings-machine-update-page`,
/// `settings-machine-updates-canary`, and `settings-machine-updates-canary-stopped`
/// exercise the update flows. Only explicit blocked previews simulate unavailable screens.
struct SettingsMachinesPreviewHost: View {
  var showsPage = false
  var showsFailingPage = false
  var showsBlockedWindowsPage = false
  var showsSharingOffPage = false
  var showsMacPermissionPage = false
  var showsUpdates = false
  /// The fixture canary's verdict; nil holds it until Cancel.
  var canaryVerdict: MachineCanaryVerdict? = .healthy
  @State private var query = ""
  @State private var confirmRemove = false
  /// `-adePreviewOpenWipe` (with `settings-machine-page`): the offline
  /// Windows computer's page with the "Sign out and wipe" ask open.
  private static let opensWipe = ProcessInfo.processInfo.arguments.contains("-adePreviewOpenWipe")
  @State private var confirmWipe = SettingsMachinesPreviewHost.opensWipe
  @State private var removed = false

  static let updateOrigin = "settings.machines.fixture"

  static let cloudSample = MachinesCloudSummary(
    computerCount: 2,
    awakeCount: 1,
    creditsText: "416 credits",
    canOpenPage: true
  )

  /// One build behind on each track: Stable 1.2.126 → 1.2.127 and Beta
  /// 1.2.128-beta.1 → 1.2.128-beta.2.
  static var updateMachines: [SettingsMachine] {
    machines.map { machine in
      var machine = machine
      if machine.id == "studio" { machine.appVersion = "1.2.126" }
      if machine.id == "mbp" { machine.appVersion = "1.2.128-beta.1" }
      return machine
    }
  }

  static let updateFixture = MachineUpdateStore.Fixture(
    latestStable: "1.2.127",
    latestBeta: "1.2.128-beta.2",
    impacts: [
      "machine:studio": MachineUpdateImpact(
        checked: true,
        chats: [
          .init(id: "c1", title: "Refactor the sync relay", projectName: "ADE", resumable: true, awaitingUser: false),
          .init(id: "c2", title: "Pick a name for the release", projectName: "ADE", resumable: true, awaitingUser: true),
        ],
        cliSessions: 0,
        terminals: 1,
        continueAfterRestart: true,
        cliSessionsReopen: false
      ),
      "machine:mbp": MachineUpdateImpact(checked: true, chats: [], cliSessions: 0, terminals: 0, continueAfterRestart: true, cliSessionsReopen: false),
    ]
  )

  /// The Studio install whose last connect failed (the relay reached it, ADE
  /// on it did not answer).
  static let failingId = "studio-beta"
  static let failingError = SettingsMachineError.connect(
    syncRelayHostDidNotAnswerMessage(machineName: "Arul’s Mac Studio")
  )

  private static let screenLanes = ["Checkout", "Mobile navigation", "Workspace search"].map {
    RemoteRosterLane(id: "sample-\($0)", name: $0)
  }

  static let machines: [SettingsMachine] = [
    SettingsMachine(
      id: "studio", name: "Arul’s Mac Studio · \(Brand.name)", symbol: "desktopcomputer", machineKey: "machine:studio",
      account: nil, link: .primary(live: true, connecting: false), online: true, isAsleep: false, lastSeenAt: nil,
      hiddenIdentity: "studio", detail: "Local network · plugged in",
      projects: [
        RemoteRosterProject(projectId: "ade", displayName: Brand.name, booted: true, runningCount: 2, attentionCount: 0, lanes: screenLanes, chats: []),
      ],
      appVersion: "1.2.127",
      computerName: "Arul’s Mac Studio", install: Brand.name, platformHint: "darwin"
    ),
    SettingsMachine(
      id: "mbp", name: "MacBook Pro (97) · \(Brand.name)", symbol: "laptopcomputer", machineKey: "machine:mbp",
      account: nil, link: .connected(.live, gaveUp: false), online: true, isAsleep: false, lastSeenAt: nil,
      hiddenIdentity: "mbp", detail: "Local network · 11% battery",
      projects: [
        RemoteRosterProject(projectId: "ade", displayName: Brand.name, booted: true, runningCount: 1, attentionCount: 0, lanes: screenLanes, chats: []),
        RemoteRosterProject(projectId: "versic", displayName: "Versic", booted: true, runningCount: 0, attentionCount: 0, lanes: [], chats: []),
      ],
      appVersion: "1.2.128-beta.3",
      computerName: "MacBook Pro (97)", install: Brand.name, platformHint: "darwin"
    ),
    SettingsMachine(
      id: "windows-live", name: "windows · \(Brand.name) Beta", symbol: "desktopcomputer", machineKey: "machine:windows-live",
      account: nil, link: .connected(.live, gaveUp: false), online: true, isAsleep: false, lastSeenAt: nil,
      hiddenIdentity: "windows-live", detail: "Local network · plugged in",
      projects: [
        RemoteRosterProject(projectId: "ade-win", displayName: Brand.name, booted: true, runningCount: 0, attentionCount: 0, lanes: screenLanes, chats: []),
      ],
      appVersion: "1.2.128-beta.3",
      computerName: "windows", install: "\(Brand.name) Beta", platformHint: "win32"
    ),
    SettingsMachine(
      id: "alpha", name: "arul · \(Brand.name) Alpha", symbol: "desktopcomputer", machineKey: "machine:alpha",
      account: nil, link: .connected(.offline(message: nil), gaveUp: true), online: false, isAsleep: false,
      lastSeenAt: Date().addingTimeInterval(-6 * 3600), hiddenIdentity: "alpha", detail: nil, projects: [],
      computerName: "arul", install: "\(Brand.name) Alpha", platformHint: "linux"
    ),
    SettingsMachine(
      id: "studio-dev", name: "Arul’s Mac Studio · ~/.ade-dev-first-run", symbol: "desktopcomputer",
      machineKey: "machine:studio-dev", account: nil, link: .available, online: true, isAsleep: false,
      lastSeenAt: nil, hiddenIdentity: "studio-dev", detail: "Local network · plugged in", projects: [],
      computerName: "Arul’s Mac Studio", install: "~/.ade-dev-first-run", platformHint: "darwin"
    ),
    SettingsMachine(
      id: failingId, name: "Arul’s Mac Studio · \(Brand.name) Beta", symbol: "desktopcomputer", machineKey: nil,
      account: nil, link: .available, online: true, isAsleep: false, lastSeenAt: nil,
      hiddenIdentity: "studio-beta", detail: "ADE relay · plugged in", projects: [],
      appVersion: "1.2.128-beta.3",
      computerName: "Arul’s Mac Studio", install: "\(Brand.name) Beta", platformHint: "darwin"
    ),
    SettingsMachine(
      id: "studio-tabs", name: "Arul’s Mac Studio (dev tabs) · ~/.ade-dev-tabs-worktree", symbol: "desktopcomputer",
      machineKey: nil, account: nil, link: .available, online: false, isAsleep: false,
      lastSeenAt: Date().addingTimeInterval(-28 * 60), hiddenIdentity: "studio-tabs", detail: nil, projects: [],
      computerName: "Arul’s Mac Studio (dev tabs)", install: "~/.ade-dev-tabs-worktree", platformHint: "darwin"
    ),
    SettingsMachine(
      id: "macpoop", name: "Macpoop · \(Brand.name) Alpha", symbol: "laptopcomputer", machineKey: nil,
      account: nil, link: .available, online: true, isAsleep: false, lastSeenAt: nil,
      hiddenIdentity: "macpoop", detail: "82% battery", projects: [],
      computerName: "Macpoop", install: "\(Brand.name) Alpha"
    ),
    SettingsMachine(
      id: "windows", name: "Studio PC · \(Brand.name)", symbol: "desktopcomputer", machineKey: nil,
      account: nil, link: .available, online: false, isAsleep: true,
      lastSeenAt: Date().addingTimeInterval(-19 * 3600), hiddenIdentity: "windows", detail: nil, projects: [],
      computerName: "Studio PC", install: Brand.name, platformHint: "win32"
    ),
    // Not seen for 12 days: folds under "Older · 1" in Asleep or offline.
    SettingsMachine(
      id: "old-air", name: "Old MacBook Air · \(Brand.name)", symbol: "laptopcomputer", machineKey: nil,
      account: nil, link: .available, online: false, isAsleep: false,
      lastSeenAt: Date().addingTimeInterval(-12 * 24 * 3600), hiddenIdentity: "old-air", detail: nil, projects: [],
      computerName: "Old MacBook Air", install: Brand.name
    ),
  ]

  @ViewBuilder
  private func detailPage(for machine: SettingsMachine) -> some View {
    SettingsMachinePageContent(
      machine: machine,
      error: machine.id == Self.failingId ? Self.failingError : nil,
      updateOrigin: showsUpdates ? Self.updateOrigin : nil,
      actions: SettingsMachinePageActions(
        rename: {},
        removeFromAccount: { confirmRemove = true },
        wipeFromAccount: { confirmWipe = true },
        forgetOnAccount: {}
      )
    ) {
      if machine.isLive {
        MachineScreensSection(
          machine: machine,
          service: SyncMenuSafePublisher.shared.service,
          returnToListOnClose: !showsPage && !showsBlockedWindowsPage && !showsSharingOffPage && !showsMacPermissionPage,
          previewScenario: showsMacPermissionPage ? .macPermissionsMissing : showsSharingOffPage ? .macSharingOff : (showsBlockedWindowsPage ? .windowsRemoteDesktopBlocked : .defaultFor(machine))
        )
      }
    }
    .navigationTitle(machine.title)
    .navigationBarTitleDisplayMode(.large)
    .sheet(isPresented: $confirmWipe) { SettingsMachineWipeSheet(machine: machine) {} }
  }

  private func row(_ machine: SettingsMachine) -> some View {
    SettingsMachineListRow(
      machine: machine,
      error: machine.id == Self.failingId ? Self.failingError : nil,
      updateOrigin: showsUpdates ? Self.updateOrigin : nil,
      horizontalInset: 16
    ) {
      detailPage(for: machine)
    }
  }

  var body: some View {
    NavigationStack {
      content
    }
    .machineUpdateConfirmation(origin: Self.updateOrigin)
    .onAppear {
      if showsUpdates {
        var fixture = Self.updateFixture
        fixture.canaryVerdict = canaryVerdict
        MachineUpdateStore.shared.useFixture(fixture)
      }
    }
  }

  @ViewBuilder
  private var content: some View {
    let machines = showsUpdates ? Self.updateMachines : Self.machines
    if showsSharingOffPage || showsMacPermissionPage, let studio = machines.first(where: { $0.id == "studio" }) {
      detailPage(for: studio)
    } else if showsBlockedWindowsPage, let windows = machines.first(where: { $0.id == "windows-live" }) {
      detailPage(for: windows)
    } else if showsFailingPage, let failing = Self.machines.first(where: { $0.id == Self.failingId }) {
      SettingsMachinePageContent(
        machine: failing,
        error: Self.failingError,
        actions: SettingsMachinePageActions(rename: {}, removeFromAccount: {}, forgetOnAccount: {})
      )
      .navigationTitle(failing.title)
      .navigationBarTitleDisplayMode(.large)
    } else if showsPage, Self.opensWipe, let offline = machines.first(where: { $0.id == "windows" }) {
      detailPage(for: offline)
    } else if showsPage {
      let machine = showsUpdates ? machines[0] : machines[1]
      if removed {
        ADEEmptyStateView(symbol: "desktopcomputer", title: "Computer gone", message: "This computer is no longer on your list.")
          .navigationTitle("")
          .navigationBarTitleDisplayMode(.inline)
      } else {
        detailPage(for: machine)
          .alert(
            AccountMachineActionCopy.removeConfirmTitle(machine.spokenName),
            isPresented: $confirmRemove
          ) {
            Button(AccountMachineActionCopy.removeConfirmLabel, role: .destructive) {
              removed = true
            }
            Button("Cancel", role: .cancel) {}
          } message: {
            Text(AccountMachineActionCopy.removeConfirmBody)
          }
      }
    } else {
      ScrollView {
        MachinesListContent(
          machines: machines,
          query: $query,
          updateOrigin: showsUpdates ? Self.updateOrigin : nil,
          needsAttention: { $0.id == Self.failingId },
          onAdd: {},
          row: row,
          cloudRow: {
            ADEFlatSectionHeader(ADECloudMachine.name)
              .padding(.horizontal, 16)
              .padding(.top, 22)
              .padding(.bottom, 4)
            MachinesCloudFlatRow(summary: Self.cloudSample, showsChevron: true)
          }
        )
        .frame(maxWidth: ADESettingsPageLayout.readingWidth, alignment: .leading)
        .frame(maxWidth: .infinity)
      }
      .adeAtmosphericBackground(.ambient)
      .navigationTitle(SettingsRoute.machines.title)
      .navigationBarTitleDisplayMode(.large)
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) {
          SettingsMachineAddMenu(discoveredHostCount: 2) { _ in }
        }
      }
    }
  }
}

#Preview("Machines · light") {
  SettingsMachinesPreviewHost()
    .environment(\.colorScheme, .light)
}

#Preview("Machines · dark") {
  SettingsMachinesPreviewHost()
    .preferredColorScheme(.dark)
}

#Preview("Machines · large text") {
  SettingsMachinesPreviewHost()
    .environment(\.dynamicTypeSize, .accessibility2)
}

#Preview("Machine page · Mac") {
  SettingsMachinesPreviewHost(showsPage: true)
}

#Preview("Machine page · Windows blocked") {
  SettingsMachinesPreviewHost(showsBlockedWindowsPage: true)
}

/// `-adePreviewScreen work-load-notice`: the Work list's "Couldn't load your
/// chats" notice above cached rows, collapsed and with its details open.
struct WorkLoadNoticePreviewHost: View {
  private let notice = SyncDomainStatus(
    phase: .failed,
    lastError: "Request list_sessions timed out after 15s (relay 4501: host sync listener unavailable)"
  ).inlineHydrationFailureNotice(for: .work)

  var body: some View {
    NavigationStack {
      List {
        if let notice {
          ADEFlatInlineNotice(notice: notice, retry: {})
            .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16))
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
        }
        ForEach(["share test chat", "Multi-machine project lifecycle", "Cloud coordinator", "Linux Desktop App Plan"], id: \.self) { title in
          VStack(alignment: .leading, spacing: 4) {
            Text(title)
              .font(.headline)
              .foregroundStyle(ADEColor.textPrimary)
            Text("Cached chat row")
              .font(.subheadline.italic())
              .foregroundStyle(ADEColor.textSecondary)
          }
          .padding(.vertical, 8)
          .listRowBackground(Color.clear)
        }
      }
      .listStyle(.plain)
      .scrollContentBackground(.hidden)
      .background(ADEColor.pageBackground.ignoresSafeArea())
      .navigationTitle("Work")
    }
  }
}
#endif
