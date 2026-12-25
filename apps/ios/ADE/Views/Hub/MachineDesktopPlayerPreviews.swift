import SwiftUI

#if DEBUG
/// Sample state for running the real `MachineDesktopPlayer` interactively in
/// DEBUG preview builds with zero transport, sockets, or host actions.
struct MachineDesktopPlayerPreview: Identifiable {
  let id: String
  var computerName: String
  var desktop: MachineDisplaySession
  var display: MachineDisplaySession.Display
  var controlling = true
  var locked = false
  var canControl = true
  var initialInputMode: MacDesktopInputMode? = nil
  var openWindows: [MachineDesktopWindowInfo] = [
    MachineDesktopWindowInfo(id: 1, appName: "Safari", title: "DAEX Docs"),
    MachineDesktopWindowInfo(id: 2, appName: "Terminal", title: "zsh"),
  ]
  var sampleFileLimits: MachineDesktopFileLimits? = MachineDesktopFileLimits(
    maxBytes: 25_000_000,
    folder: "\(Brand.name) Inbox"
  )

  static func macBuiltIn(controlling: Bool = true, inputMode: MacDesktopInputMode? = nil) -> Self {
    let display = MachineDisplaySession.Display(width: 1728, height: 1117)
    return Self(
      id: "mac-builtin-\(controlling ? "ctrl" : "watch")-\(inputMode?.rawValue ?? "default")",
      computerName: "MacBook Pro",
      desktop: MachineDisplaySession(
        sessionId: "preview-mac-builtin",
        kind: "physical",
        label: "Built-in Display",
        state: "running",
        platform: "darwin",
        display: display,
        viewOnly: false,
        locked: false,
        target: .init(type: "display", id: 1)
      ),
      display: display,
      controlling: controlling,
      initialInputMode: inputMode
    )
  }

  static func macVirtual(controlling: Bool = true, inputMode: MacDesktopInputMode? = .trackpad) -> Self {
    let display = MachineDisplaySession.Display(width: 1920, height: 1080)
    return Self(
      id: "mac-virtual-\(controlling ? "ctrl" : "watch")-\(inputMode?.rawValue ?? "default")",
      computerName: "Mac Studio",
      desktop: MachineDisplaySession(
        sessionId: "preview-mac-virtual",
        kind: "private",
        label: "Virtual Display",
        state: "running",
        platform: "darwin",
        display: display,
        viewOnly: false,
        locked: false
      ),
      display: display,
      controlling: controlling,
      initialInputMode: inputMode
    )
  }

  static func windowsDisplay(controlling: Bool = true, inputMode: MacDesktopInputMode? = .trackpad) -> Self {
    let display = MachineDisplaySession.Display(width: 2560, height: 1440)
    return Self(
      id: "win-main-\(controlling ? "ctrl" : "watch")-\(inputMode?.rawValue ?? "default")",
      computerName: "Windows PC",
      desktop: MachineDisplaySession(
        sessionId: "preview-win-main",
        kind: "physical",
        label: "Main Display",
        state: "running",
        platform: "win32",
        display: display,
        viewOnly: false,
        locked: false,
        target: .init(type: "display", id: 1)
      ),
      display: display,
      controlling: controlling,
      initialInputMode: inputMode
    )
  }
}

/// Dedicated preview provider for `MachineDesktopViewerSheet` / `MachineDesktopPlayer` fixtures.
///
/// Parent wires `MachineDesktopPlayerPreviews.view` into `DuoPreviewRouter`:
/// - `-adePreviewScreen duo-machine-desktop`           MacBook Pro, controlling, Touch (default)
/// - `-adePreviewScreen duo-machine-desktop-trackpad`  MacBook Pro, controlling, Trackpad
/// - `-adePreviewScreen duo-machine-desktop-watching`  MacBook Pro, watching
/// - `-adePreviewScreen duo-machine-desktop-virtual`   Mac Studio virtual display, controlling, Trackpad
/// - `-adePreviewScreen duo-machine-desktop-windows`   Windows PC, controlling, Trackpad
enum MachineDesktopPlayerPreviews {
  @MainActor
  static func view(_ name: String) -> AnyView? {
    switch name {
    case "duo-machine-desktop":
      return AnyView(MachineDesktopPlayerPreviewHost(
        machineId: "mbp",
        scenario: .macReady,
        initial: .macBuiltIn(controlling: true, inputMode: nil)
      ))
    case "duo-machine-desktop-trackpad":
      return AnyView(MachineDesktopPlayerPreviewHost(
        machineId: "mbp",
        scenario: .macReady,
        initial: .macBuiltIn(controlling: true, inputMode: .trackpad)
      ))
    case "duo-machine-desktop-watching":
      return AnyView(MachineDesktopPlayerPreviewHost(
        machineId: "mbp",
        scenario: .macReady,
        initial: .macBuiltIn(controlling: false, inputMode: nil)
      ))
    case "duo-machine-desktop-virtual":
      return AnyView(MachineDesktopPlayerPreviewHost(
        machineId: "studio",
        scenario: .macReady,
        initial: .macVirtual(controlling: true, inputMode: .trackpad)
      ))
    case "duo-machine-desktop-windows":
      return AnyView(MachineDesktopPlayerPreviewHost(
        machineId: "windows-live",
        scenario: .windowsReady,
        initial: .windowsDisplay(controlling: true, inputMode: .trackpad)
      ))
    default:
      return nil
    }
  }
}

/// Hosts the real production `MachineDesktopViewerSheet` using sample machines
/// from `SettingsMachinesPreviewHost` and `MachineScreensPreviewScenario`,
/// returning cleanly to the sample Machines list on Close (`X`). No network
/// commands or live transport run here.
private struct MachineDesktopPlayerPreviewHost: View {
  @EnvironmentObject private var syncService: SyncService
  let machine: SettingsMachine
  let scenario: MachineScreensPreviewScenario
  let initial: MachineDesktopPlayerPreview

  @State private var viewerOpen = true

  init(
    machineId: String,
    scenario: MachineScreensPreviewScenario,
    initial: MachineDesktopPlayerPreview
  ) {
    self.machine = SettingsMachinesPreviewHost.machines.first { $0.id == machineId }
      ?? SettingsMachinesPreviewHost.machines[0]
    self.scenario = scenario
    self.initial = initial
  }

  var body: some View {
    if viewerOpen {
      let sample = scenario.fixture(for: machine)
      let host = MachineDesktopHost(key: machine.machineKey ?? "preview:\(machine.id)")
      MachineDesktopViewerSheet(
        machine: machine,
        host: host,
        service: syncService,
        initialSession: initial.desktop,
        initialOptions: sample.options,
        initialTargets: sample.targets,
        room: MachineDesktopRoom(size: CGSize(width: 393, height: 852), fold: nil),
        previewScenario: scenario,
        previewControlling: initial.controlling,
        previewInputMode: initial.initialInputMode,
        onCloseToMachine: { viewerOpen = false }
      )
    } else {
      SettingsMachinesPreviewHost()
        .machineViewerHost()
    }
  }
}
#endif
