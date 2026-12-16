import SwiftUI

/// The machines sheet as the Hub opens it.
struct HubMachinesSheetTarget: Identifiable {
  let id = UUID()
  let offersAddProject: Bool
}

/// The Hub's machines, one tap from its title: the same dashboard as
/// Settings > Machines at half height, so every action is under the thumb.
/// Adding a computer and account management stay in Settings, one tap away.
struct HubMachinesSheet: View {
  let syncService: SyncService
  /// Set when the Hub's header has no room for its own Add button.
  var onAddProject: (() -> Void)?
  let onOpenMachineSettings: () -> Void

  @StateObject private var controller = SettingsMachineController()
  @EnvironmentObject private var fleet: MachineFleet
  /// The machine list follows the connection, which only this publishes.
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    NavigationStack {
      ADESettingsPage(title: SettingsRoute.machines.title) {
        SettingsMachineSections(syncService: syncPublishes.service, controller: controller, showsManagement: false)
      }
      .safeAreaInset(edge: .bottom) {
        HStack(spacing: 10) {
          if let onAddProject {
            Button(action: onAddProject) { SettingsMachineBarLabel(title: "Add project", symbol: "plus") }
          }
          Button(action: onOpenMachineSettings) {
            SettingsMachineBarLabel(title: onAddProject == nil ? "Add or manage computers" : "Manage", symbol: "slider.horizontal.3")
          }
          .accessibilityLabel("Add or manage computers")
        }
        .buttonStyle(.plain)
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity)
      }
    }
    .environment(\.settingsClose, { dismiss() })
    .adeToast($controller.toast)
    .settingsMachineLimitDialog(controller)
    .presentationDetents([.medium, .large])
    .presentationDragIndicator(.visible)
    .onAppear {
      controller.bind(syncService: syncService, fleet: fleet)
      MachineUpdateStore.shared.bind(syncService: syncService, fleet: fleet)
    }
  }
}
