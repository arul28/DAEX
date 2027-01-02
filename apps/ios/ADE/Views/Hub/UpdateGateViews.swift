import SwiftUI
import UIKit

// The two faces of the launch update gate (`ClientUpdateGate.swift`):
// - `PhoneUpdateBlockedScreen`: this phone is below its install's minimum;
//   it covers the whole app, with one way out (the update).
// - `WorkspaceMachineUpdateGate`: the computer the phone works on is below its
//   track's minimum; it covers that machine's project tabs only, with that
//   machine's update, and the way back to the other machines.

// MARK: - This phone

struct PhoneUpdateBlockedScreen: View {
  let requirement: PhoneUpdateRequirement
  @SavedSetting("ade.colorScheme") private var colorSchemeRaw: String = ADEColorSchemeChoice.system.rawValue

  var body: some View {
    HubCenteredPage(maxWidth: 424, spacing: 20) {
      VStack(spacing: 20) {
        Image(systemName: "arrow.down.app.fill")
          .font(.system(size: 52, weight: .regular))
          .foregroundStyle(ADEColor.accent)
          .accessibilityHidden(true)
        VStack(spacing: 10) {
          Text("Update \(Brand.name) to keep working")
            .font(.title2.weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
            .multilineTextAlignment(.center)
          Text("This version of \(Brand.name) is no longer supported. Your work on your computers and in \(Brand.cloudName) is saved.")
            .font(.body)
            .foregroundStyle(ADEColor.textSecondary)
            .multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
    } actions: {
      VStack(spacing: 20) {
        HStack(spacing: 10) {
          Text(requirement.currentLabel)
            .foregroundStyle(ADEColor.textSecondary)
          Image(systemName: "arrow.right")
            .foregroundStyle(ADEColor.textMuted)
            .accessibilityHidden(true)
          Text(requirement.requiredLabel)
            .foregroundStyle(ADEColor.textPrimary)
        }
        .font(.adeMono(14))
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(ADEKit.track, in: Capsule(style: .continuous))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("You have \(requirement.currentLabel). \(Brand.name) needs \(requirement.requiredLabel).")
        Button(requirement.buttonTitle) {
          UIApplication.shared.open(requirement.updateURL)
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true, brand: ADEColor.accentDeep))
        .padding(.top, 6)
      }
    }
    .adeAtmosphericBackground(.ambient)
    .preferredColorScheme((ADEColorSchemeChoice(rawValue: colorSchemeRaw) ?? .system).preferredColorScheme)
    .accessibilityElement(children: .contain)
    .accessibilityAddTraits(.isModal)
  }
}

// MARK: - The machine the phone works on

/// What blocks a machine, and what the phone can do about it.
struct MachineVersionBlock: Equatable {
  enum Remedy: Equatable {
    /// `machine.updateAndRestart` from the phone, with its impact confirmation.
    case updateFromPhone(MachineUpdateTarget)
    /// ADE Cloud updates the computer (`POST /cloud/instances/:id/update`).
    /// Nil id: the phone hasn't read the computer's row yet.
    case cloudUpdate(instanceId: String?)
    /// Its ADE is too old to take an update from another device.
    case updateOnMachine
  }

  let machineKey: String
  let machineName: String
  let requirement: DesktopUpdateRequirement
  let remedy: Remedy
  /// The screens show it connected.
  var isLive = true
  /// What it said about its last update.
  var facts: HostUpdateFacts? = nil
}

/// The block of the workspace owner (or of `machineKey`), or nil while it may
/// keep working. A sleeping (or offline) ADE Cloud computer is never blocked:
/// reading it never wakes it, and only doing does. A desktop stays blocked
/// while its update is in flight, so the card follows the restart instead of
/// vanishing under it.
@MainActor
func workspaceMachineVersionBlock(
  sync: SyncService,
  gate: ClientUpdateGateStore,
  updates: MachineUpdateStore,
  machineKey: String? = nil
) -> MachineVersionBlock? {
  guard let key = machineKey ?? sync.workspaceMachineKey else { return nil }
  let usesProjectLink = key == sync.workspaceMachineKey
  let machine = usesProjectLink ? nil : sync.machineFleet?.machine(for: key)
  guard let version = usesProjectLink ? sync.hostAppVersionByMachineKey[key] : machine?.appVersion,
        let requirement = gate.desktopRequirement(forMachineVersion: version) else { return nil }
  let connected = usesProjectLink ? sync.presentedLink.showsLive : machine?.state == .live
  let name = machine?.name ?? sync.machineDisplayName
  let facts = usesProjectLink ? sync.hostUpdateFactsByMachineKey[key] : machine?.updateFacts
  if sync.cloudMachineFleetKeys.contains(key) {
    guard connected else { return nil }
    if let instance = sync.cloudServerInstance(fleetKey: key), !instance.isAwake { return nil }
    return MachineVersionBlock(
      machineKey: key,
      machineName: name,
      requirement: requirement,
      remedy: .cloudUpdate(instanceId: sync.cloudServerInstance(fleetKey: key)?.id)
    )
  }
  let updating = updates.updatingKeys.contains(key)
    || updates.checkingKeys.contains(key)
    || updates.attempts[key].map {
      describeMachineUpdateAttempt($0, live: connected, version: version, facts: facts, now: Date()).inFlight
    } == true
  guard connected || updating else { return nil }
  let remedy: MachineVersionBlock.Remedy = updates.canAsk(machineKey: key) || updating
    ? .updateFromPhone(MachineUpdateTarget(
      id: key,
      name: name,
      symbol: "desktopcomputer",
      version: version,
      targetVersion: requirement.targetVersion
    ))
    : .updateOnMachine
  return MachineVersionBlock(
    machineKey: key, machineName: name, requirement: requirement, remedy: remedy,
    isLive: connected, facts: facts
  )
}

/// Over the project tabs while the workspace owner must update.
struct WorkspaceMachineUpdateGate: View {
  /// Over a chat of the Hub, which lies over the tabs and their gate.
  var coversHubChat = false
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @ObservedObject private var gate = ClientUpdateGateStore.shared
  @ObservedObject private var updates = MachineUpdateStore.shared

  static let updateOrigin = "machine.versionGate"

  var body: some View {
    if let block = workspaceMachineVersionBlock(sync: syncService, gate: gate, updates: updates) {
      let origin = coversHubChat ? "\(Self.updateOrigin).hubChat" : Self.updateOrigin
      MachineVersionBlockScreen(block: block, syncService: syncService, origin: origin, leavesPage: coversHubChat)
        .machineUpdateConfirmation(origin: origin)
        .id(block.machineKey)
    }
  }
}

extension View {
  /// Covers a chat or lane page while the other computer it is on must update.
  /// The tabs' `WorkspaceMachineUpdateGate` covers the workspace owner's.
  /// The page itself observes nothing for this.
  /// `onLeave`: how Back leaves the page where nothing presents it (a column).
  func machineVersionGate(laneId: String?, onLeave: (() -> Void)? = nil) -> some View {
    machineVersionGate(machineKey: laneId.flatMap { workParseRemoteLaneId($0)?.machineKey }, onLeave: onLeave)
  }

  /// The same for a page that knows its computer.
  func machineVersionGate(machineKey: String?, onLeave: (() -> Void)? = nil) -> some View {
    overlay {
      if let machineKey {
        let syncService = SyncMenuSafePublisher.shared.service
        if let fleet = syncService.machineFleet {
          PageMachineUpdateGate(machineKey: machineKey, onLeave: onLeave, syncService: syncService, fleet: fleet)
        }
      }
    }
  }
}

private struct PageMachineUpdateGate: View {
  let machineKey: String
  let onLeave: (() -> Void)?
  let syncService: SyncService
  @ObservedObject var fleet: MachineFleet
  @ObservedObject private var gate = ClientUpdateGateStore.shared
  @ObservedObject private var updates = MachineUpdateStore.shared
  /// Its own: two pages of one computer must not both ask to confirm.
  @State private var origin = "\(WorkspaceMachineUpdateGate.updateOrigin).\(UUID().uuidString)"

  private var block: MachineVersionBlock? {
    guard machineKey != syncService.workspaceMachineKey else { return nil }
    return workspaceMachineVersionBlock(sync: syncService, gate: gate, updates: updates, machineKey: machineKey)
  }

  var body: some View {
    if let block {
      MachineVersionBlockScreen(block: block, syncService: syncService, origin: origin, leavesPage: true, onLeave: onLeave)
        .machineUpdateConfirmation(origin: origin)
        .id(block.machineKey)
    }
  }
}

struct MachineVersionBlockScreen: View {
  let block: MachineVersionBlock
  let syncService: SyncService
  /// Whose confirmation this screen asks for.
  var origin = WorkspaceMachineUpdateGate.updateOrigin
  /// Over one page, not the project: Back leaves that page.
  var leavesPage = false
  /// Leaves a page that nothing presents, such as one in a column.
  var onLeave: (() -> Void)?
  @Environment(\.dismiss) private var dismiss
  /// False in the detail column, where there is no page to leave.
  @Environment(\.isPresented) private var isPresented
  @ObservedObject private var updates = MachineUpdateStore.shared
  @State private var cloudUpdating = false
  @State private var cloudResult: (ok: Bool, message: String)?

  var body: some View {
    HubCenteredPage(maxWidth: 516, spacing: 18) {
      VStack(alignment: .leading, spacing: 14) {
        if !leavesPage || isPresented || onLeave != nil {
          Button {
            if let onLeave { onLeave() } else if leavesPage { dismiss() } else { syncService.showProjectHub() }
          } label: {
            Label(leavesPage ? "Back" : "Projects", systemImage: "chevron.left")
              .font(.subheadline.weight(.semibold))
              .frame(minHeight: 44)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .foregroundStyle(ADEColor.accentText)
        }

        Image(systemName: "arrow.triangle.2.circlepath")
          .font(.title.weight(.semibold))
          .foregroundStyle(ADEColor.accent)
          .accessibilityHidden(true)
        Text("\(block.machineName) runs an old version of \(Brand.name) (\(block.requirement.currentVersion) → \(block.requirement.targetVersion)). Update it to keep working on it. Its lanes, chats and work are saved.")
          .font(.body)
          .foregroundStyle(ADEColor.textPrimary)
          .fixedSize(horizontal: false, vertical: true)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
    } actions: {
      VStack(alignment: .leading, spacing: 12) {
        remedy
      }
      .adeKitCard()
    }
    .adeAtmosphericBackground(.ambient)
    .accessibilityElement(children: .contain)
  }

  @ViewBuilder
  private var remedy: some View {
    switch block.remedy {
    case .updateFromPhone(let target):
      desktopUpdate(target)
    case .cloudUpdate(let instanceId):
      cloudUpdate(instanceId: instanceId)
    case .updateOnMachine:
      Text("Open \(Brand.name) on \(block.machineName) and update it there.")
        .font(.subheadline)
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  @ViewBuilder
  private func desktopUpdate(_ target: MachineUpdateTarget) -> some View {
    let key = block.machineKey
    let attempt = updates.attempts[key]
    let status = attempt.map {
      describeMachineUpdateAttempt($0, live: block.isLive, version: target.version, facts: block.facts, now: updates.clock)
    }
    let sending = updates.updatingKeys.contains(key) || updates.checkingKeys.contains(key)
    if sending || status?.inFlight == true {
      MachineUpdateProgress(
        phase: sending ? .sending : .restarting,
        targetVersion: attempt?.pendingVersion ?? target.targetVersion
      )
      .padding(.vertical, 4)
      // Never held for the whole wait: forget it and Update again.
      if updates.canStopWaiting(machineKey: key, status: status) {
        Button("Stop waiting") { updates.stopWaiting(machineKey: key) }
          .font(.system(size: 13, weight: .medium))
          .accessibilityHint("Forgets this update on this phone so you can try again. An install already running on that machine goes on.")
      }
    }
    if let status, !status.inFlight {
      ADESettingsNotice(
        message: status.message,
        tone: status.ok ? .ok : .crit,
        dismiss: { updates.dismissAttempt(machineKey: key) }
      )
    }
    if let url = attempt?.manualDownloadURL {
      Button("Download the update") { UIApplication.shared.open(url) }
        .buttonStyle(ADEKitButtonStyle(wide: true))
    }
    if !sending, status?.inFlight != true {
      Button("Update & restart") { updates.request([target], origin: origin) }
        .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true, brand: ADEColor.accentDeep))
        .padding(.top, 4)
    }
  }

  @ViewBuilder
  private func cloudUpdate(instanceId: String?) -> some View {
    if let cloudResult {
      ADESettingsNotice(
        message: cloudResult.message,
        tone: cloudResult.ok ? .ok : .crit,
        dismiss: cloudResult.ok ? nil : { self.cloudResult = nil }
      )
    }
    if cloudResult?.ok != true {
      Button {
        Task { await runCloudUpdate(instanceId: instanceId) }
      } label: {
        HStack(spacing: 6) {
          if cloudUpdating { ProgressView().controlSize(.mini).tint(.white) }
          Text(cloudUpdating ? "Starting the update…" : "Update computer")
        }
      }
      .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true, brand: ADEColor.accentDeep))
      .disabled(cloudUpdating)
      .padding(.top, 4)
    }
  }

  private func runCloudUpdate(instanceId: String?) async {
    cloudUpdating = true
    defer { cloudUpdating = false }
    var id = instanceId
    if id == nil {
      // Not read yet: one read of the account's computers, then the update.
      await syncService.refreshCloudServerInstances()
      id = syncService.cloudServerInstance(fleetKey: block.machineKey)?.id
    }
    guard let id else {
      cloudResult = (false, "\(Brand.cloudName) couldn’t find this computer. Try again in a moment.")
      return
    }
    if let failure = await AccountCloudStore.shared.updateComputer(instanceId: id, using: syncService) {
      cloudResult = (false, failure)
      ADEHaptics.error()
    } else {
      cloudResult = (true, "\(block.machineName) is updating. It restarts on the new version in a few minutes; its lanes and chats come back with it.")
      ADEHaptics.success()
    }
  }
}

// MARK: - Fixture screens

#if DEBUG
/// `-adePreviewScreen update-gate-phone` (App Store) and
/// `update-gate-phone-testflight`: the real cover window over a stand-in app,
/// from a fixed requirement. Nothing is read from the server.
struct PhoneUpdateGatePreviewHost: View {
  var source: PhoneInstallSource = .appStore

  /// What `phoneUpdateRequirement` gives each install below its minimum.
  private var requirement: PhoneUpdateRequirement? {
    let minimum = ClientMinimum(
      desktop: .init(),
      ios: .init(appStoreVersion: "1.2.130", testFlightBuild: 10070, betaAppBuild: 20010),
      links: ClientMinimum.defaultLinks
    )
    let build = source == .betaApp ? "20001" : "10063"
    return phoneUpdateRequirement(source: source, marketingVersion: "1.2.129", build: build, minimum: minimum, storeVersion: "1.2.130")
  }

  var body: some View {
    VStack(spacing: 12) {
      Text("The app under the cover")
        .font(.title3.weight(.semibold))
      Text("Nothing here can be reached while the phone must update.")
        .foregroundStyle(ADEColor.textSecondary)
      TextField("A chat composer", text: .constant(""))
        .textFieldStyle(.roundedBorder)
        .padding(.horizontal, 40)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(ADEColor.surfaceBackground.ignoresSafeArea())
    .task {
      // A beat after the first frame, as a read that lands after launch does.
      try? await Task.sleep(nanoseconds: 400_000_000)
      PhoneUpdateGateWindows.shared.show(requirement)
    }
  }
}

/// `-adePreviewScreen update-gate-machine`: the Studio (Stable 1.2.126,
/// minimum 1.2.127) over its project tabs, with the real "Update & restart"
/// confirmation from fixed answers (`MachineUpdateStore.useFixture`); nothing
/// is sent. `update-gate-machine-old` is a machine too old to update from the
/// phone; `update-gate-cloud` an ADE Cloud computer.
struct MachineVersionGatePreviewHost: View {
  enum Variant { case desktop, tooOld, cloud }
  var variant: Variant = .desktop
  @State private var ready = false
  @EnvironmentObject private var syncService: SyncService

  private var block: MachineVersionBlock {
    let requirement = desktopUpdateRequirement(
      currentVersion: "1.2.126",
      minimum: ClientMinimum.Desktop(stable: "1.2.127", beta: nil),
      latestStable: "1.2.128",
      latestBeta: nil
    )!
    switch variant {
    case .desktop:
      return MachineVersionBlock(
        machineKey: "machine:studio",
        machineName: "Arul’s Mac Studio",
        requirement: requirement,
        remedy: .updateFromPhone(MachineUpdateTarget(id: "machine:studio", name: "Arul’s Mac Studio", symbol: "desktopcomputer", version: "1.2.126", targetVersion: requirement.targetVersion))
      )
    case .tooOld:
      return MachineVersionBlock(machineKey: "machine:studio", machineName: "Arul’s Mac Studio", requirement: requirement, remedy: .updateOnMachine)
    case .cloud:
      return MachineVersionBlock(machineKey: "machine:cloud", machineName: "ADE Cloud · fix-login-redirect", requirement: requirement, remedy: .cloudUpdate(instanceId: nil))
    }
  }

  var body: some View {
    ZStack {
      ADEColor.surfaceBackground.ignoresSafeArea()
      if ready {
        MachineVersionBlockScreen(block: block, syncService: syncService)
          .machineUpdateConfirmation(origin: WorkspaceMachineUpdateGate.updateOrigin)
      }
    }
    .task {
      MachineUpdateStore.shared.useFixture(MachineUpdateStore.Fixture(
        latestStable: "1.2.128",
        latestBeta: "1.2.128-beta.2",
        impacts: [
          "machine:studio": MachineUpdateImpact(
            checked: true,
            chats: [.init(id: "c1", title: "Refactor the sync relay", projectName: "ADE", resumable: true, awaitingUser: false)],
            cliSessions: 0,
            terminals: 1,
            continueAfterRestart: true,
            cliSessionsReopen: false
          ),
        ]
      ))
      ready = true
    }
  }
}
#endif
