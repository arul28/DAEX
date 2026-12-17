import SwiftUI

/// The list and detail columns change identity across folds. Keep presentation
/// on their common ancestor, independent of the row that launched the viewer.
struct MachineViewerRequest: Identifiable {
  let id = UUID()
  let content: @MainActor (@escaping () -> Void) -> MachineDesktopViewerSheet
}

extension EnvironmentValues {
  @Entry var machineViewerRequest: Binding<MachineViewerRequest?>? = nil
}

private struct MachineViewerHost: ViewModifier {
  @State private var request: MachineViewerRequest?

  func body(content: Content) -> some View {
    // Attach to one persistent container, never to a Group whose children
    // switch between the list, columns and stacked layout during a fold.
    ZStack { content }
      .environment(\.machineViewerRequest, $request)
      .fullScreenCover(item: $request) { item in
        item.content { request = nil }
      }
  }
}

extension View {
  func machineViewerHost() -> some View { modifier(MachineViewerHost()) }
}

/// Full-screen viewer + in-viewer Displays selector hosted in one cover.
/// - Close (`X`) inside the player or the Displays selector returns straight to
///   the machine page (`onCloseToMachine`).
/// - `Displays` / `Switch display` / `Stop display` inside the player calls
///   `onStopped`, switching smoothly to the Displays selector inside the same
///   cover so the person can switch real displays, pick an App window, or Add display.
struct MachineDesktopViewerSheet: View {
  private enum Mode {
    case playing(MachineDisplaySession)
    case chooser
  }

  let machine: SettingsMachine
  let host: MachineDesktopHost
  let service: SyncService
  let room: MachineDesktopRoom
  let onCloseToMachine: () -> Void
  #if DEBUG
  let previewScenario: MachineScreensPreviewScenario?
  #endif

  @State private var mode: Mode
  @State private var options: MachineDisplayOptions?
  @State private var targets: MachineDisplayTargets?
  @State private var size: String?
  private struct SwitchRequest {
    let source: String
    let id: Int
    let row: String
    let sessionId: String
  }

  @State private var pendingSwitch: SwitchRequest?
  @State private var choosingWindow = false
  @State private var remedy: MachineScreensRemedy?
  @State private var failure: String?
  @State private var loading = false
  @State private var starting: String?
  @State private var confirmSetup = false
  @State private var setup: Task<Void, Never>?
  @Environment(\.dynamicTypeSize) private var typeSize

  #if DEBUG
  init(
    machine: SettingsMachine,
    host: MachineDesktopHost,
    service: SyncService,
    initialSession: MachineDisplaySession?,
    initialOptions: MachineDisplayOptions?,
    initialTargets: MachineDisplayTargets?,
    room: MachineDesktopRoom,
    previewScenario: MachineScreensPreviewScenario? = nil,
    onCloseToMachine: @escaping () -> Void
  ) {
    self.machine = machine
    self.host = host
    self.service = service
    self.room = room
    self.previewScenario = previewScenario
    self.onCloseToMachine = onCloseToMachine
    _mode = State(initialValue: initialSession.map(Mode.playing) ?? .chooser)
    _options = State(initialValue: initialOptions)
    _targets = State(initialValue: initialTargets)
  }

  private var isPreview: Bool { previewScenario != nil }
  #else
  init(
    machine: SettingsMachine,
    host: MachineDesktopHost,
    service: SyncService,
    initialSession: MachineDisplaySession?,
    initialOptions: MachineDisplayOptions?,
    initialTargets: MachineDisplayTargets?,
    room: MachineDesktopRoom,
    onCloseToMachine: @escaping () -> Void
  ) {
    self.machine = machine
    self.host = host
    self.service = service
    self.room = room
    self.onCloseToMachine = onCloseToMachine
    _mode = State(initialValue: initialSession.map(Mode.playing) ?? .chooser)
    _options = State(initialValue: initialOptions)
    _targets = State(initialValue: initialTargets)
  }
  #endif

  var body: some View {
    Group {
      switch mode {
      case .playing(let item):
        playerView(item)
      case .chooser:
        displaysChooser
      }
    }
    .onDisappear { setup?.cancel() }
  }

  @ViewBuilder
  private func playerView(_ item: MachineDisplaySession) -> some View {
    #if DEBUG
    if isPreview, let display = item.display {
      MachineDesktopPlayer(
        preview: .init(
          id: item.id, computerName: machine.title, desktop: item, display: display,
          controlling: false, canControl: item.viewOnly != true
        ),
        service: service,
        onStopped: { openChooser() },
        close: onCloseToMachine
      )
      .id(item.id)
    } else if let display = item.display {
      livePlayer(item, display: display)
    } else {
      displaysChooser
    }
    #else
    if let display = item.display {
      livePlayer(item, display: display)
    } else {
      displaysChooser
    }
    #endif
  }

  private func livePlayer(_ item: MachineDisplaySession, display: MachineDisplaySession.Display) -> some View {
    MachineDesktopPlayer(
      target: .init(host: host, id: item.id),
      name: machine.title,
      desktop: item,
      display: display,
      fileLimits: options?.private.sendFile,
      service: service,
      onStopped: { openChooser() },
      close: onCloseToMachine
    )
    .id(item.id)
  }

  private func openChooser() {
    options = nil
    targets = nil
    mode = .chooser
    Task { await load() }
  }

  private var displaysChooser: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 0) {
          if let failure {
            ADEFlatInlineNotice(
              message: failure,
              tint: ADEColor.danger,
              retry: { Task { await load() } }
            )
            .padding(.bottom, 12)
          }
          if loading && options == nil {
            ADEFlatSectionHeader("Displays")
              .padding(.bottom, 6)
            ForEach(0..<2, id: \.self) { index in
              if index > 0 { MachineChoiceDivider() }
              MachineScreensSkeletonRow()
            }
          } else if let options {
            let platform = MachineScreensCopy.normalizedPlatform(options, machine: machine)
            if !options.sessions.isEmpty {
              ADEFlatSectionHeader("Open now")
                .padding(.bottom, 4)
              ForEach(options.sessions) { item in
                if item.id != options.sessions.first?.id { MachineChoiceDivider() }
                Button { mode = .playing(item) } label: {
                  MachineChoiceLabel(
                    machine: machine,
                    symbol: item.kind == "physical" ? "display" : "rectangle.on.rectangle",
                    title: MachineScreensCopy.sessionDisplayTitle(item, platform: platform),
                    detail: MachineScreensCopy.sessionDetail(item, platform: platform)
                  )
                }
                .buttonStyle(.plain)
                .disabled(item.state != "running" || item.display == nil || loading)
              }
            }

            chooserScreensSection(options, platform: platform)

            if platform == .mac || options.physical.supported,
               options.sessions.filter({ $0.kind == "private" }).count < options.maxSessions {
              ADEFlatSectionHeader("Extra display")
                .padding(.top, 22)
                .padding(.bottom, 4)
              chooserTemporaryDisplayRow(options, platform: platform)
            }
          }
        }
        .frame(maxWidth: 640, alignment: .leading)
        .frame(maxWidth: .infinity, alignment: .leading)
        .scenePadding(.horizontal)
        .padding(.top, 8)
        .padding(.bottom, 28)
      }
      .tint(ADEColor.accentText)
      .adeAtmosphericBackground(.ambient)
      .refreshable { await load() }
      .navigationTitle("Displays")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(role: .close) { onCloseToMachine() }
            .accessibilityLabel("Close")
        }
        ToolbarItem(placement: .topBarTrailing) {
          Button("Refresh", systemImage: "arrow.clockwise") {
            Task { await load() }
          }
        }
      }
      .navigationDestination(isPresented: $choosingWindow) {
        windowList
      }
      .alert("Switch the shared screen?", isPresented: Binding(
        get: { pendingSwitch != nil },
        set: { if !$0 { pendingSwitch = nil } }
      ), presenting: pendingSwitch) { request in
        Button("Switch screen") {
          choosingWindow = false
          Task {
            await start(kind: "physical", source: request.source, id: request.id,
                        row: request.row, confirmedReplacement: request.sessionId)
          }
        }
        Button("Cancel", role: .cancel) {}
      } message: { _ in
        Text("Everyone watching the current screen will be disconnected. Apps on the computer stay open.")
      }
      .sheet(item: $remedy) { item in
        MachineScreensRemedySheet(remedy: item) {
          remedy = nil
          Task { await load() }
        }
      }
    }
  }

  @ViewBuilder
  private func chooserScreensSection(
    _ options: MachineDisplayOptions,
    platform: SettingsMachinePlatform
  ) -> some View {
    let topPad: CGFloat = options.sessions.isEmpty ? 0 : 22
    ADEFlatSectionHeader("Screens")
      .padding(.top, topPad)
      .padding(.bottom, 4)

    if platform == .mac || options.physical.supported {
      if let targets {
        ForEach(targets.displays) { screen in
          if screen.id != targets.displays.first?.id { MachineChoiceDivider() }
          Button {
            Task { await start(kind: "physical", source: "display", id: screen.id, row: "display-\(screen.id)") }
          } label: {
            MachineChoiceLabel(
              machine: machine,
              symbol: screen.primary ? nil : "display",
              title: screen.name,
              detail: displayDetail(screen, among: targets.displays, viewOnly: options.physical.control == false),
              busy: starting == "display-\(screen.id)"
            )
          }
          .buttonStyle(.plain)
          .disabled(loading)
        }
        if !targets.windows.isEmpty {
          if !targets.displays.isEmpty { MachineChoiceDivider() }
          Button { choosingWindow = true } label: {
            MachineChoiceLabel(
              machine: machine,
              symbol: "macwindow.on.rectangle",
              title: "App window",
              detail: "\(targets.windows.count) open \(targets.windows.count == 1 ? "window" : "windows")",
              busy: starting == "window"
            )
          }
          .buttonStyle(.plain)
          .disabled(loading)
        }
        if targets.displays.isEmpty && targets.windows.isEmpty {
          note("No open displays or windows right now.")
        }
        if options.physical.control == false {
          let hintReason = options.physical.reason ?? ""
          let hintLine = hintReason.localizedCaseInsensitiveContains("accessibility")
            ? "View only — allow Accessibility on this Mac to control"
            : "View only — turn on control at this Mac to click or type"
          HStack(spacing: 8) {
            Text(hintLine)
              .font(.footnote)
              .foregroundStyle(ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 8)
            Button("How to allow") {
              remedy = MachineScreensCopy.physicalControlRemedy(machineName: machine.title, reason: hintReason)
            }
            .font(.footnote.weight(.semibold))
            .foregroundStyle(ADEColor.accentText)
            .buttonStyle(.plain)
            .frame(minHeight: 44)
          }
          .padding(.top, 4)
        }
      } else if options.physical.supported {
        let status = MachineScreensCopy.physicalStatus(options.physical, machineName: machine.title)
        MachineBlockedScreenRow(
          machine: machine,
          symbol: options.physical.reason?.localizedCaseInsensitiveContains("locked") == true ? "lock" : "display",
          title: "This Mac’s screens",
          line: status.line,
          actionLabel: status.actionLabel,
          accentAction: status.accentAction
        ) {
          remedy = status.remedy
        }
      } else {
        note("This Mac doesn’t list real screens yet. Update \(Brand.name) on it.")
      }
    } else if options.sessions.filter({ $0.kind == "private" }).count < options.maxSessions {
      chooserTemporaryDisplayRow(options, platform: platform)
    } else {
      note("Stop the open session above before starting another.")
    }
  }

  @ViewBuilder
  private func chooserTemporaryDisplayRow(
    _ options: MachineDisplayOptions,
    platform: SettingsMachinePlatform
  ) -> some View {
    let state = options.privateState
    let idleMins = MachineScreensCopy.idleMinutes(options)
    let title: String = {
      switch platform {
      case .mac: return "Add display"
      case .windows: return state == .ready ? "Open Windows desktop" : "Windows desktop"
      case .linux: return state == .needsSetup ? "Set up Linux display" : state == .ready ? "Start virtual display" : "Linux display"
      case .unknown: return "Add display"
      }
    }()

    switch state {
    case .ready:
      let readyDetail: String = {
        switch platform {
        case .mac: return "Extra monitor for your phone · closes after \(idleMins) min away"
        case .windows: return "Temporary session for your phone · closes after \(idleMins) min away"
        case .linux, .unknown: return "Temporary display for your phone · closes after \(idleMins) min away"
        }
      }()
      let layout = typeSize.isAccessibilitySize
        ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0)) : AnyLayout(HStackLayout(spacing: 8))
      layout {
        Button {
          Task { await start(kind: "private", row: "private") }
        } label: {
          MachineChoiceLabel(
            machine: machine,
            symbol: "rectangle.badge.plus",
            title: title,
            detail: readyDetail,
            busy: starting == "private",
            busyDetail: "Starting…",
            chevron: false
          )
        }
        .buttonStyle(.plain)
        .disabled(loading)

        Picker("Resolution", selection: Binding { options.preferredResolution(size) } set: { size = $0 }) {
          ForEach(options.resolutions, id: \.self) { Text($0 == "fit" ? "Fit" : $0) }
        }
        .pickerStyle(.menu)
        .adeMenuHold()
        .labelsHidden()
        .fixedSize()
        .frame(minHeight: 44)
        .disabled(loading)
      }

    case .needsSetup:
      HStack(spacing: 12) {
        MachineChoiceLabel(
          machine: machine,
          symbol: "rectangle.badge.plus",
          title: title,
          detail: "Needs desktop packages installed on this computer",
          busy: starting == "setup",
          busyDetail: "Installing… may take a few minutes",
          chevron: false
        )
        if starting != "setup" {
          Button("Set up") { confirmSetup = true }
            .buttonStyle(ADEKitButtonStyle(tone: .accent))
            .fixedSize()
            .disabled(loading)
        }
      }
      .confirmationDialog(
        "Set up a display on \(machine.title)?",
        isPresented: $confirmSetup,
        titleVisibility: .visible
      ) {
        Button("Set up") { setup = Task { await setUp() } }
        Button("Cancel", role: .cancel) {}
      } message: {
        Text("\(Brand.name) will install missing Linux display packages and a browser, then open a temporary display.")
      }

    case .blocked(let reason):
      let info = MachineScreensCopy.temporaryDisplayBlocked(
        platform: platform,
        reason: reason,
        setupRequired: options.private.setupRequired == true,
        machineName: machine.title
      )
      MachineBlockedScreenRow(
        machine: machine,
        symbol: "rectangle.badge.plus",
        title: title,
        line: info.line,
        actionLabel: info.actionLabel,
        accentAction: info.accentAction
      ) {
        remedy = info.remedy
      }
    }
  }

  private var windowList: some View {
    let windows = targets?.windows ?? []
    return ScrollView {
      LazyVStack(alignment: .leading, spacing: 0) {
        ForEach(windows) { window in
          if window.id != windows.first?.id { Divider() }
          Button {
            Task { await start(kind: "physical", source: "window", id: window.id, row: "window") }
          } label: {
            VStack(alignment: .leading, spacing: 3) {
              Text(window.appName ?? "Window")
                .font(.body.weight(.medium))
                .foregroundStyle(ADEColor.textPrimary)
              if let title = window.title, !title.isEmpty, title != window.appName {
                Text(title)
                  .font(.subheadline)
                  .foregroundStyle(ADEColor.textSecondary)
                  .lineLimit(2)
              }
            }
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .disabled(loading)
        }
      }
      .frame(maxWidth: 640, alignment: .leading)
      .frame(maxWidth: .infinity, alignment: .leading)
      .scenePadding(.horizontal)
      .padding(.bottom, 28)
    }
    .adeAtmosphericBackground(.ambient)
    .navigationTitle("App window")
    .navigationBarTitleDisplayMode(.large)
  }

  private func note(_ text: String) -> some View {
    Text(text)
      .font(.footnote)
      .foregroundStyle(ADEColor.textSecondary)
      .fixedSize(horizontal: false, vertical: true)
      .padding(.vertical, 10)
  }

  private func displayDetail(
    _ screen: MachineDisplayTargets.Display,
    among all: [MachineDisplayTargets.Display],
    viewOnly: Bool
  ) -> String? {
    var parts: [String] = []
    if screen.primary { parts.append("Main display") }
    if all.count > 1 || !screen.primary { parts.append("\(screen.width) × \(screen.height)") }
    if viewOnly { parts.append("View only") }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
  }

  private func load() async {
    guard !loading else { return }
    failure = nil
    loading = true
    defer { loading = false }
    do {
      #if DEBUG
      if let previewScenario {
        let sample = previewScenario.fixture(for: machine)
        options = sample.options
        targets = sample.targets
        return
      }
      #endif
      let fetched = try await MachineDesktopOperations.fetchCapabilities(host: host, service: service)
      guard !Task.isCancelled else { return }
      options = fetched.options
      targets = fetched.targets
    } catch {
      guard !Task.isCancelled else { return }
      targets = nil
      failure = error.localizedDescription
    }
  }

  private func setUp() async {
    #if DEBUG
    if isPreview { return await start(kind: "private", row: "private") }
    #endif
    guard !loading else { return }
    loading = true
    starting = "setup"
    failure = nil
    let outcome: MachineDesktopSetupOutcome
    do {
      defer { loading = false; starting = nil }
      outcome = try await MachineDesktopOperations.runSetup(
        host: host, service: service, machineTitle: machine.title
      )
    } catch {
      guard !Task.isCancelled else { return }
      failure = error.localizedDescription
      return
    }
    switch outcome {
    case .installed:
      break
    case .needsUser(let userRemedy):
      remedy = userRemedy
      return
    case .failed(let message):
      failure = message
      return
    }
    guard !Task.isCancelled else { return }
    await load()
    guard !Task.isCancelled, failure == nil else { return }
    guard options?.privateState == .ready else {
      failure = "Setup finished, but this computer still can’t start a display."
      return
    }
    await start(kind: "private", row: "private")
  }

  private func start(
    kind: String,
    source: String? = nil,
    id: Int? = nil,
    row: String,
    confirmedReplacement: String? = nil
  ) async {
    guard !loading else { return }
    if kind == "physical", let source, let id,
       let existing = options?.sessions.first(where: { $0.kind == "physical" }),
       existing.target?.type != source || existing.target?.id != id {
      guard confirmedReplacement == existing.sessionId else {
        pendingSwitch = SwitchRequest(source: source, id: id, row: row, sessionId: existing.sessionId)
        return
      }
    }
    choosingWindow = false
    #if DEBUG
    if isPreview {
      let display = targets?.displays.first { $0.id == id }
      let window = targets?.windows.first { $0.id == id }
      mode = .playing(MachineDisplaySession(
        sessionId: "preview-\(row)", kind: kind,
        label: display?.name ?? window?.appName ?? "Temporary display",
        state: "running", platform: options?.platform ?? "darwin",
        display: .init(width: display?.width ?? 1440, height: display?.height ?? 900),
        viewOnly: kind == "physical" && options?.physical.control != true, locked: false,
        target: source.flatMap { src in id.map { .init(type: src, id: $0) } }
      ))
      return
    }
    #endif
    loading = true
    starting = row
    failure = nil
    defer { loading = false; starting = nil }
    do {
      let item = try await MachineDesktopOperations.startSession(
        host: host, service: service, options: options, room: room,
        kind: kind, resolutionPick: size, source: source, id: id, confirmedReplacement: confirmedReplacement
      )
      mode = .playing(item)
    } catch {
      guard !Task.isCancelled else { return }
      // A window may disappear after the old share ended. Don't offer
      // that session again if the replacement couldn't be opened.
      if kind == "physical" {
        options = nil
        targets = nil
        loading = false
        await load()
      }
      failure = error.localizedDescription
    }
  }
}
