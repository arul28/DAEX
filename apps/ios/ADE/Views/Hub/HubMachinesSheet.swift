import SwiftUI

/// The Hub entry point into the ONE unified Machines UI: the same production
/// `MachinesListView` and `SettingsMachinePage` used from Settings, with no
/// separate Settings Machines link.
struct HubMachinesSheet: View {
  let syncService: SyncService

  @StateObject private var controller = SettingsMachineController()
  @EnvironmentObject private var fleet: MachineFleet
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var account = AccountService.shared
  @ObservedObject private var hidden = HiddenMachineStore.shared
  @Environment(\.dismiss) private var dismiss
  @Environment(\.duoLayout) private var duo
  @State private var pairingRoute: SettingsPairSheetRoute?
  @State private var signInPresented = false
  @State private var selection: MachinesListSelection?

  private var discoveredHostCount: Int {
    syncPublishes.service.discoveredHosts.count
  }

  var body: some View {
    let service = syncPublishes.service
    let machines = settingsMachines(syncService: service, account: account, fleet: fleet, hidden: hidden)

    Group {
      if duo.isWide {
        DuoLocalFoldReader { fold, size, landscape in
          if landscape && !fold.isStacked {
            wideColumns(machines: machines, fold: fold, size: size)
          } else if fold.isStacked {
            laptopStacked(machines: machines)
          } else {
            compactStack
          }
        }
      } else {
        compactStack
      }
    }
    .machineViewerHost()
    .settingsPairingSheets(syncService: syncService, route: $pairingRoute)
    .sheet(isPresented: $signInPresented) {
      AccountSignInView(onConnect: { machine in
        Task { @MainActor in
          guard let authorization = AccountService.shared.currentPairingAuthorization else { return }
          _ = await syncService.pairWithAccountMachine(machine, authorization: authorization)
        }
      })
    }
    .cloudLaneActionsHost()
    .adeToast($controller.toast)
    .settingsMachineLimitDialog(controller)
    .presentationDetents([.large])
    .onAppear {
      controller.bind(syncService: syncService, fleet: fleet)
      MachineUpdateStore.shared.bind(syncService: syncService, fleet: fleet)
      ensureSelection(in: machines)
    }
    .onChange(of: machines.map(\.id)) { _, _ in
      ensureSelection(in: machines)
    }
  }

  private var compactStack: some View {
    NavigationStack {
      MachinesListView(
        syncService: syncService,
        controller: controller,
        updateOrigin: "hub.machines",
        onAdd: { pairingRoute = .discover },
        onSignIn: { signInPresented = true }
      )
      .navigationTitle("Machines")
      .navigationBarTitleDisplayMode(.large)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(role: .close) { dismiss() }
            .accessibilityLabel("Close")
        }
        ToolbarItem(placement: .topBarTrailing) {
          addMenu
        }
      }
    }
    .hubHeaderStaysOnTop()
  }

  private func wideColumns(machines: [SettingsMachine], fold: DuoFold, size: CGSize) -> some View {
    HStack(spacing: 0) {
      NavigationStack {
        MachinesListView(
          syncService: syncService,
          controller: controller,
          updateOrigin: "hub.machines",
          selection: $selection,
          onAdd: { pairingRoute = .discover },
          onSignIn: { signInPresented = true }
        )
        .duoLeadingColumnContent()
        .navigationTitle("Machines")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
          if !duo.hasEdgeBar {
            ToolbarItem(placement: .topBarTrailing) {
              addMenu
            }
          }
        }
      }
      .environment(\.settingsClose, nil)
      .frame(width: listColumnWidth(fold: fold, size: size))

      DuoSeam(axis: .vertical, foldRect: fold.frame)
        .ignoresSafeArea(.container, edges: .vertical)

      detailColumn(machines: machines, edgeBarAdd: duo.hasEdgeBar)
    }
  }

  private func laptopStacked(machines: [SettingsMachine]) -> some View {
    DuoTwoPages {
      NavigationStack {
        MachinesListView(
          syncService: syncService,
          controller: controller,
          updateOrigin: "hub.machines",
          selection: $selection,
          onAdd: { pairingRoute = .discover },
          onSignIn: { signInPresented = true }
        )
        .navigationTitle("Machines")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
          ToolbarItem(placement: .cancellationAction) {
            Button(role: .close) { dismiss() }
              .accessibilityLabel("Close")
          }
          ToolbarItem(placement: .topBarTrailing) {
            addMenu
          }
        }
      }
    } second: {
      detailColumn(machines: machines, edgeBarAdd: false, showsClose: false)
    }
  }

  private func detailColumn(machines: [SettingsMachine], edgeBarAdd: Bool, showsClose: Bool = true) -> some View {
    NavigationStack {
      Group {
        switch selection {
        case .machine(let id):
          SettingsMachinePage(syncService: syncService, controller: controller, machineId: id) {
            guard selection == .machine(id) else { return }
            ensureSelection(in: machines.filter { $0.id != id })
          }
            .id(id)
        case .cloud:
          CloudSettingsPage(syncService: syncService)
        case nil:
          DuoHomeWidgetEmptyState(
            symbol: "desktopcomputer",
            title: machines.isEmpty ? "No computers yet" : "Pick a computer",
            message: machines.isEmpty
              ? "Add a computer to view screens and manage connections."
              : "Select a computer on the left to view its screens and settings.",
            tint: ADEColor.accent
          )
          .adeAtmosphericBackground(.ambient)
          .settingsPageClose()
        }
      }
      .toolbar {
        if edgeBarAdd {
          ToolbarItem(placement: .topBarTrailing) {
            addMenu
          }
        }
      }
    }
    .environment(\.settingsClose, showsClose ? { dismiss() } : nil)
  }

  private var addMenu: some View {
    SettingsMachineAddMenu(discoveredHostCount: discoveredHostCount) { route in
      pairingRoute = route
    }
  }

  private func listColumnWidth(fold: DuoFold, size: CGSize) -> CGFloat {
    if case .sideBySide(let rect) = fold {
      return max(0, min(rect.minX, size.width))
    }
    return min(340, size.width * 0.38)
  }

  private func ensureSelection(in machines: [SettingsMachine]) {
    if case .machine(let id) = selection, machines.contains(where: { $0.id == id }) {
      return
    }
    if case .cloud = selection, account.showsSignedIn {
      return
    }
    if let firstLive = machines.first(where: \.isLive) ?? machines.first {
      selection = .machine(firstLive.id)
    } else if account.showsSignedIn, syncService.cloudSettingsOffered {
      selection = .cloud
    } else {
      selection = nil
    }
  }
}

#if DEBUG
/// `-adePreviewScreen hub-machine-picker`: renders the ACTUAL unified production
/// `MachinesListContent` and `SettingsMachinePageContent` + `MachineScreensSection`
/// with sample data including a blocked Windows Remote Desktop state.
struct HubMachinePickerPreview: View {
  @State private var showing = true
  @State private var query = ""

  var body: some View {
    ZStack {
      Color.clear
      if !showing { Button("Machines") { showing = true } }
    }
    .adeAtmosphericBackground(.ambient)
    .sheet(isPresented: $showing) {
      NavigationStack {
        ScrollView {
          MachinesListContent(
            machines: Self.fleet,
            query: $query,
            onAdd: {},
            row: { machine in
              SettingsMachineListRow(machine: machine, horizontalInset: 16) {
                SettingsMachinePageContent(
                  machine: machine,
                  actions: SettingsMachinePageActions(rename: {}, removeFromAccount: {}, forgetOnAccount: {})
                ) {
                  if machine.isLive {
                    MachineScreensSection(
                      machine: machine,
                      service: SyncMenuSafePublisher.shared.service,
                      previewScenario: .defaultFor(machine)
                    )
                  }
                }
                .navigationTitle(machine.title)
                .navigationBarTitleDisplayMode(.large)
              }
            },
            cloudRow: {
              ADEFlatSectionHeader(ADECloudMachine.name)
                .padding(.horizontal, 16)
                .padding(.top, 22)
                .padding(.bottom, 4)
              MachinesCloudFlatRow(summary: Self.cloudSample, showsChevron: true)
            }
          )
        }
        .adeAtmosphericBackground(.ambient)
        .navigationTitle("Machines")
        .navigationBarTitleDisplayMode(.large)
        .toolbar {
          ToolbarItem(placement: .cancellationAction) {
            Button(role: .close) { showing = false }
              .accessibilityLabel("Close")
          }
          ToolbarItem(placement: .topBarTrailing) {
            SettingsMachineAddMenu(discoveredHostCount: 2) { _ in }
          }
        }
      }
      .machineViewerHost()
      .presentationDetents([.large])
    }
  }

  static let cloudSample = MachinesCloudSummary(
    computerCount: 2,
    awakeCount: 1,
    creditsText: "416 credits",
    canOpenPage: true
  )

  static let fleet: [SettingsMachine] = [
    SettingsMachine(
      id: "mbp", name: "MacBook", symbol: "laptopcomputer", machineKey: "machine:mbp",
      account: nil, link: .primary(live: true, connecting: false), online: true, isAsleep: false,
      lastSeenAt: nil, hiddenIdentity: "mbp", detail: "Local network · 55% battery",
      projects: [
        RemoteRosterProject(projectId: "daex", displayName: Brand.name, booted: true, runningCount: 2, attentionCount: 0, lanes: [], chats: [])
      ],
      appVersion: "1.4.2-beta.1", computerName: "MacBook", install: "\(Brand.name) Beta", platformHint: "darwin"
    ),
    SettingsMachine(
      id: "studio", name: "Mac Studio", symbol: "desktopcomputer", machineKey: "machine:studio",
      account: nil, link: .connected(.live, gaveUp: false), online: true, isAsleep: false,
      lastSeenAt: nil, hiddenIdentity: "studio", detail: "Local network · plugged in",
      projects: [], appVersion: "1.4.2", computerName: "Mac Studio", install: Brand.name, platformHint: "darwin"
    ),
    SettingsMachine(
      id: "windows", name: "windows", symbol: "desktopcomputer", machineKey: "machine:windows",
      account: nil, link: .connected(.live, gaveUp: false), online: true, isAsleep: false,
      lastSeenAt: nil, hiddenIdentity: "windows", detail: "Local network · plugged in",
      projects: [], appVersion: "1.4.2-beta.1", computerName: "windows", install: "\(Brand.name) Beta", platformHint: "win32"
    ),
    SettingsMachine(
      id: "linux", name: "Linux box", symbol: "desktopcomputer", machineKey: "machine:linux",
      account: nil, link: .available, online: true, isAsleep: false,
      lastSeenAt: nil, hiddenIdentity: "linux", detail: "Local network",
      projects: [], computerName: "Linux box", install: Brand.name, platformHint: "linux"
    ),
    SettingsMachine(
      id: "vm", name: "Managed’s Virtual Machine", symbol: "desktopcomputer", machineKey: nil,
      account: nil, link: .available, online: false, isAsleep: false,
      lastSeenAt: Date().addingTimeInterval(-2 * 86400), hiddenIdentity: "vm", detail: nil,
      projects: [], computerName: "Managed’s Virtual Machine", install: Brand.name, platformHint: "darwin"
    ),
  ]
}
#endif
