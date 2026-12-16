import SwiftUI

/// The Hub is a computer switcher. Projects and lane tools stay in Work.
struct HubMachinesSheet: View {
  let syncService: SyncService
  let onOpenMachineSettings: () -> Void

  @StateObject private var controller = SettingsMachineController()
  @EnvironmentObject private var fleet: MachineFleet
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var account = AccountService.shared
  @ObservedObject private var hidden = HiddenMachineStore.shared
  @Environment(\.dismiss) private var dismiss
  @State private var pairing = false
  @State private var desktop: SettingsMachine?
  @State private var managed: SettingsMachine?

  var body: some View {
    let service = syncPublishes.service
    let machines = settingsMachines(syncService: service, account: account, fleet: fleet, hidden: hidden)
    NavigationStack {
      HubMachinePicker(
        machines: machines, busy: controller.busyMachineIds, errors: controller.errors,
        onClose: { dismiss() }, onAdd: { pairing = true }, onManage: onOpenMachineSettings,
        onSelect: { machine in
          if machine.isLive {
            if let key = machine.machineKey, MachineDesktopHost(key: key).supported(service) {
              desktop = machine
            } else {
              // Older computers still have their connection and project actions.
              managed = machine
            }
          } else if machine.offersRetry {
            controller.retry(machine)
          } else if !machine.isConnectedSet && machine.canConnect {
            controller.connect(machine)
          } else {
            onOpenMachineSettings()
          }
        }
      )
    }
    .sheet(isPresented: $pairing) {
      ConnectionSettingsView(syncService: syncService, pairingOnly: true)
    }
    .sheet(item: $managed) { machine in
      NavigationStack {
        SettingsMachinePage(syncService: syncService, controller: controller, machineId: machine.id)
          .toolbar { ToolbarItem(placement: .cancellationAction) { Button(role: .close) { managed = nil } } }
      }
    }
    .fullScreenCover(item: $desktop) { machine in
      MachineDesktopScreen(machine: machine, service: syncService)
    }
    .adeToast($controller.toast)
    .settingsMachineLimitDialog(controller)
    .presentationDetents([.large])
    .onAppear { controller.bind(syncService: syncService, fleet: fleet) }
    .task { await account.loadMachines() }
    .onChange(of: machines.filter(\.isLive).map(\.id)) { _, live in
      controller.retireErrors(liveMachineIds: live)
    }
  }
}

struct HubMachinePicker: View {
  let machines: [SettingsMachine]
  var busy: Set<String> = []
  var errors: [String: SettingsMachineError] = [:]
  let onClose: () -> Void
  let onAdd: () -> Void
  let onManage: () -> Void
  let onSelect: (SettingsMachine) -> Void
  @State private var query = ""
  @Environment(\.dynamicTypeSize) private var typeSize
  @ScaledMetric(relativeTo: .body) private var iconSize: CGFloat = 38

  var body: some View {
    let results = machines.filter {
      query.isEmpty || $0.name.localizedStandardContains(query)
    }
    let duplicates = Set(Dictionary(grouping: machines, by: { $0.title.lowercased() })
      .filter { $0.value.count > 1 }.keys)
    ScrollView {
      LazyVStack(alignment: .leading, spacing: 0) {
        if machines.count > 8 || !query.isEmpty {
          TextField("Find a computer", text: $query)
            .textFieldStyle(.roundedBorder)
            .autocorrectionDisabled()
            .padding(.bottom, 12)
        }
        if machines.isEmpty {
          ContentUnavailableView {
            Label("No computers yet", systemImage: "desktopcomputer")
          } actions: {
            Button("Add a computer", action: onAdd)
          }
        } else if results.isEmpty {
          ContentUnavailableView.search(text: query)
        } else {
          group("Connected", results.filter(\.isLive), duplicates, connected: true)
          group("Available", results.filter { !$0.isLive && reachable($0) }, duplicates)
          group("Asleep or offline", results.filter { !$0.isLive && !reachable($0) }, duplicates)
        }
      }
      .padding(.horizontal, 16)
      .padding(.bottom, 28)
    }
    .adeAtmosphericBackground(.ambient)
    .navigationTitle("Machines")
    .navigationBarTitleDisplayMode(.large)
    .toolbar {
      ToolbarItem(placement: .cancellationAction) {
        Button(role: .close, action: onClose).accessibilityLabel("Close")
      }
      ToolbarItemGroup(placement: .topBarTrailing) {
        Button("Add a computer", systemImage: "plus", action: onAdd)
        Button("Manage computers", systemImage: "slider.horizontal.3", action: onManage)
      }
    }
  }

  private func reachable(_ machine: SettingsMachine) -> Bool {
    machine.isWaking || machine.updating != nil || (machine.online && !machine.isAsleep)
      || machine.screenState(busy: busy.contains(machine.id)) == .connecting
  }

  @ViewBuilder
  private func group(_ title: String, _ items: [SettingsMachine], _ duplicates: Set<String>, connected: Bool = false) -> some View {
    if !items.isEmpty {
      HStack(spacing: 7) {
        if connected { Circle().fill(.green).frame(width: 7, height: 7).accessibilityHidden(true) }
        Text(title).font(.subheadline.weight(.medium)).foregroundStyle(ADEColor.textSecondary)
      }
      .accessibilityAddTraits(.isHeader)
      .padding(.top, 20)
      .padding(.bottom, 4)
      ForEach(items) { machine in
        if machine.id != items.first?.id { Divider().padding(.leading, min(iconSize, 54) + 12) }
        row(machine, duplicate: duplicates.contains(machine.title.lowercased()))
      }
    }
  }

  private func row(_ machine: SettingsMachine, duplicate: Bool) -> some View {
    let failure = errors[machine.id]
    let waiting = machine.screenState(busy: busy.contains(machine.id)) == .connecting || machine.updating != nil
    let action = machine.isLive ? "Open desktop" : machine.offersRetry ? "Retry" :
      !machine.isConnectedSet && machine.canConnect ? (machine.isAsleep ? "Wake" : "Connect") : "Manage"
    return Button { onSelect(machine) } label: {
      HStack(spacing: 12) {
        SettingsMachineAvatar(machine: machine, size: min(iconSize, 54), dimmed: !machine.isLive && !reachable(machine))
        VStack(alignment: .leading, spacing: 3) {
          Text(machine.title).font(.body.weight(.medium)).foregroundStyle(.primary)
          if duplicate {
            Text(machine.installTag ?? (machine.runsBeta ? "Beta" : "Stable"))
              .font(.subheadline).foregroundStyle(ADEColor.textSecondary)
          }
          if let failure {
            Text(failure.summary).foregroundStyle(ADEColor.dangerText).font(.subheadline)
          } else if !machine.isLive && (waiting || !reachable(machine) || machine.isConnectedSet) {
            Text(machine.subtitle).font(.subheadline).foregroundStyle(ADEColor.textSecondary)
          }
          if typeSize.isAccessibilitySize && !waiting && !machine.isLive {
            Text(action).font(.subheadline).foregroundStyle(ADEColor.accentText)
          }
        }
        .fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 0)
        if waiting {
          ProgressView()
        } else if machine.isLive || action == "Manage" || !reachable(machine) {
          Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(ADEColor.textMuted)
        } else if !typeSize.isAccessibilitySize {
          Text(action).font(.subheadline.weight(.medium)).foregroundStyle(ADEColor.accentText).fixedSize()
        }
      }
      .padding(.vertical, 10)
      .frame(maxWidth: .infinity, minHeight: 66, alignment: .leading)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityHint(Text(action))
    .disabled(waiting)
  }
}

#if DEBUG
struct HubMachinePickerPreview: View {
  @State private var screen: SettingsMachine?
  @State private var showing = true
  var body: some View {
    ZStack {
      Color.clear
      if !showing { Button("Machines") { showing = true } }
    }
    .adeAtmosphericBackground(.ambient)
      .sheet(isPresented: $showing) {
        NavigationStack {
          HubMachinePicker(
            machines: Self.fleet, onClose: { showing = false }, onAdd: {}, onManage: {}
          ) { machine in
            guard machine.isLive else { return }
            screen = machine
          }
        }
        .fullScreenCover(item: $screen) { machine in
          MachineDesktopScreen(machine: machine, service: SyncMenuSafePublisher.shared.service, preview: true)
        }
      }
  }

  static let fleet: [SettingsMachine] = [
    ("MacBook", "darwin"), ("Mac Studio", "darwin"), ("windows", "win32"), ("Linux server", "linux"), ("Managed’s Virtual Machine", "darwin")
  ].enumerated().map { index, item in
    let online = index < 4
    return SettingsMachine(
      id: item.0, name: item.0, symbol: index == 0 ? "laptopcomputer" : "desktopcomputer",
      machineKey: "machine:\(index)", account: nil,
      link: online ? .connected(.live, gaveUp: false) : .available, online: online,
      isAsleep: false, lastSeenAt: online ? nil : Date().addingTimeInterval(-86400),
      hiddenIdentity: item.0, detail: nil, projects: [], computerName: item.0,
      install: "\(Brand.name) Beta", platformHint: item.1
    )
  }
}
#endif
