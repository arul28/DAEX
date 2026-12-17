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
        locked: false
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
        locked: false
      ),
      display: display,
      controlling: controlling,
      initialInputMode: inputMode
    )
  }
}

/// Dedicated preview provider for `MachineDesktopPlayer` fixtures.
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
      return AnyView(MachineDesktopPlayerPreviewHost(initial: .macBuiltIn(controlling: true, inputMode: nil)))
    case "duo-machine-desktop-trackpad":
      return AnyView(MachineDesktopPlayerPreviewHost(initial: .macBuiltIn(controlling: true, inputMode: .trackpad)))
    case "duo-machine-desktop-watching":
      return AnyView(MachineDesktopPlayerPreviewHost(initial: .macBuiltIn(controlling: false, inputMode: nil)))
    case "duo-machine-desktop-virtual":
      return AnyView(MachineDesktopPlayerPreviewHost(initial: .macVirtual(controlling: true, inputMode: .trackpad)))
    case "duo-machine-desktop-windows":
      return AnyView(MachineDesktopPlayerPreviewHost(initial: .windowsDisplay(controlling: true, inputMode: .trackpad)))
    default:
      return nil
    }
  }
}

/// Hosts the real `MachineDesktopPlayer` with sample data and local callbacks
/// for Switch Display (`onStopped`) and Close (`close`). No real actions or
/// network transport run here.
private struct MachineDesktopPlayerPreviewHost: View {
  @EnvironmentObject private var syncService: SyncService
  @State private var active: MachineDesktopPlayerPreview?
  @State private var lastExitReason: String?

  init(initial: MachineDesktopPlayerPreview) {
    _active = State(initialValue: initial)
  }

  var body: some View {
    Group {
      if let active {
        MachineDesktopPlayer(
          preview: active,
          service: syncService,
          onStopped: {
            lastExitReason = "Returned to display chooser via onStopped"
            self.active = nil
          },
          close: {
            lastExitReason = "Closed player"
            self.active = nil
          }
        )
        .id(active.id)
      } else {
        chooserStandIn
      }
    }
    .preferredColorScheme(.dark)
  }

  private var chooserStandIn: some View {
    VStack(spacing: 16) {
      Image(systemName: "rectangle.on.rectangle")
        .font(.system(size: 32, weight: .medium))
        .foregroundStyle(ADEColor.accent)
      Text(lastExitReason ?? "Choose a sample display")
        .font(.headline)
        .foregroundStyle(.white)
        .multilineTextAlignment(.center)
      VStack(spacing: 10) {
        sampleButton("MacBook Pro · Built-in Display (Touch)") {
          active = .macBuiltIn(controlling: true, inputMode: nil)
        }
        sampleButton("MacBook Pro · Built-in Display (Trackpad)") {
          active = .macBuiltIn(controlling: true, inputMode: .trackpad)
        }
        sampleButton("Mac Studio · Virtual Display") {
          active = .macVirtual(controlling: true, inputMode: .trackpad)
        }
        sampleButton("Windows PC · Main Display") {
          active = .windowsDisplay(controlling: true, inputMode: .trackpad)
        }
      }
      .frame(maxWidth: 340)
    }
    .padding(24)
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(Color.black.ignoresSafeArea())
  }

  private func sampleButton(_ title: String, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Text(title)
        .font(.subheadline.weight(.medium))
        .foregroundStyle(.white)
        .frame(maxWidth: .infinity)
        .frame(height: 44)
        .background(Color.white.opacity(0.10), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }
    .buttonStyle(.plain)
  }
}
#endif
