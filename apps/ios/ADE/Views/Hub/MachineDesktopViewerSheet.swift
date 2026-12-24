import SwiftUI

/// The list and detail columns change identity across folds. Keep presentation
/// on their common ancestor, independent of the row that launched the viewer.
struct MachineViewerRequest: Identifiable {
  let id = UUID()
  var returnToList: (() -> Void)? = nil
  let content: @MainActor (@escaping () -> Void) -> MachineDesktopViewerSheet
}

extension EnvironmentValues {
  @Entry var machineViewerRequest: Binding<MachineViewerRequest?>? = nil
}

private struct MachineViewerHost: ViewModifier {
  @State private var request: MachineViewerRequest?
  @State private var afterClose: (() -> Void)?

  func body(content: Content) -> some View {
    // Attach to one persistent container, never to a Group whose children
    // switch between the list, columns and stacked layout during a fold.
    ZStack { content }
      .environment(\.machineViewerRequest, $request)
      .fullScreenCover(item: $request, onDismiss: {
        afterClose?()
        afterClose = nil
      }) { item in
        item.content {
          afterClose = item.returnToList
          request = nil
        }
      }
  }
}

extension View {
  func machineViewerHost() -> some View { modifier(MachineViewerHost()) }
}

/// Closing or ending a stream dismisses the entire viewer, regardless of the current display.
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
  let previewControlling: Bool
  let previewInputMode: MacDesktopInputMode?
  #endif

  @State private var mode: Mode
  /// The session the viewer left when opening the chooser. Only offered as
  /// "Back to current stream" while the latest host capabilities confirm that
  /// exact session is still running.
  @State private var previousSession: MachineDisplaySession?
  @State private var options: MachineDisplayOptions?
  @State private var targets: MachineDisplayTargets?
  @State private var size: String?
  #if DEBUG
  /// In-memory active sessions for DEBUG previews so resume/switch work cleanly
  /// with zero network commands.
  @State private var previewSessions: [MachineDisplaySession]
  #endif
  private struct SwitchRequest {
    let source: String
    let id: Int
    let row: String
    let sessionId: String
  }

  private struct PendingOpenTarget: Equatable {
    let source: String
    let id: Int
    let row: String
  }

  @State private var pendingSwitch: SwitchRequest?
  @State private var choosingWindow = false
  @State private var remedy: MachineScreensRemedy?
  @State private var failure: String?
  @State private var loading = false
  @State private var starting: String?
  @State private var confirmSetup = false
  @State private var setup: Task<Void, Never>?
  @State private var requestingPermission: MachinePhysicalPermission?
  @State private var waitingForPermission: MachinePhysicalPermission?
  @State private var permissionWaitDeadline: Date?
  @State private var pendingOpenTarget: PendingOpenTarget?
  @State private var permissionRequestTask: Task<Void, Never>?
  @State private var permissionRecheckTask: Task<Void, Never>?
  @Environment(\.dynamicTypeSize) private var typeSize
  @Environment(\.duoLayout) private var duo
  @Environment(\.scenePhase) private var scenePhase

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
    previewControlling: Bool = false,
    previewInputMode: MacDesktopInputMode? = nil,
    onCloseToMachine: @escaping () -> Void
  ) {
    self.machine = machine
    self.host = host
    self.service = service
    self.room = room
    self.previewScenario = previewScenario
    self.previewControlling = previewControlling
    self.previewInputMode = previewInputMode
    self.onCloseToMachine = onCloseToMachine
    let mergedPreview = Self.mergedPreviewSessions(
      initial: initialSession,
      fixture: initialOptions?.sessions ?? []
    )
    _previewSessions = State(initialValue: mergedPreview)
    _mode = State(initialValue: initialSession.map(Mode.playing) ?? .chooser)
    _previousSession = State(initialValue: initialSession)
    if previewScenario != nil, let initialOptions {
      _options = State(initialValue: Self.replacingSessions(in: initialOptions, with: mergedPreview))
    } else {
      _options = State(initialValue: initialOptions)
    }
    _targets = State(initialValue: initialTargets)
  }

  private var isPreview: Bool { previewScenario != nil }

  private static func mergedPreviewSessions(
    initial: MachineDisplaySession?,
    fixture: [MachineDisplaySession]
  ) -> [MachineDisplaySession] {
    var result = fixture
    if let initial, initial.state == "running", initial.display != nil,
       !result.contains(where: { $0.sessionId == initial.sessionId }) {
      result.insert(initial, at: 0)
    }
    return result
  }

  private static func replacingSessions(
    in base: MachineDisplayOptions,
    with sessions: [MachineDisplaySession]
  ) -> MachineDisplayOptions {
    MachineDisplayOptions(
      platform: base.platform,
      sessions: sessions,
      maxSessions: base.maxSessions,
      idleTimeoutMs: base.idleTimeoutMs,
      private: base.private,
      physical: base.physical
    )
  }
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
    _previousSession = State(initialValue: initialSession)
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
    .onDisappear {
      setup?.cancel()
      cancelPermissionWork(clearPendingTarget: true)
    }
  }

  @ViewBuilder
  private func playerView(_ item: MachineDisplaySession) -> some View {
    #if DEBUG
    if isPreview, let display = item.display {
      MachineDesktopPlayer(
        preview: .init(
          id: item.id,
          computerName: machine.title,
          desktop: item,
          display: display,
          controlling: previewControlling && item.viewOnly != true,
          canControl: item.viewOnly != true,
          initialInputMode: previewInputMode
        ),
        service: service,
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
      close: onCloseToMachine
    )
    .id(item.id)
  }

  /// Confirmed running session that Back can safely return to without restarting
  /// a stopped, stale, or missing session.
  private var resumableSession: MachineDisplaySession? {
    guard !loading, let previous = previousSession, let options else { return nil }
    return options.sessions.first {
      $0.sessionId == previous.sessionId && $0.state == "running" && $0.display != nil
    }
  }

  private var isChooserActive: Bool {
    if case .chooser = mode { return true }
    return false
  }

  private func resume(_ item: MachineDisplaySession) {
    guard item.state == "running", item.display != nil else { return }
    cancelPermissionWork(clearPendingTarget: true)
    choosingWindow = false
    pendingSwitch = nil
    previousSession = item
    mode = .playing(item)
  }

  private var displaysChooser: some View {
    DuoLocalFoldReader { localFold, size, _ in
      let activeFold = localFold == .none ? duo.fold : localFold
      Group {
        if activeFold.isStacked {
          laptopChooser(fold: activeFold, size: size)
        } else {
          standardChooser(fold: activeFold, size: size)
        }
      }
    }
    .tint(ADEColor.accentText)
    .task {
      if options == nil {
        await load()
      }
    }
    .onChange(of: scenePhase) { _, phase in
      if phase == .background {
        permissionRecheckTask?.cancel()
        permissionRecheckTask = nil
        return
      }
      guard phase == .active, isChooserActive else { return }
      if let waiting = waitingForPermission {
        if let deadline = permissionWaitDeadline, Date() < deadline {
          startPermissionRecheck(permission: waiting, deadline: deadline, immediate: true)
          return
        }
        clearPermissionWait(clearPendingTarget: true)
      }
      guard options?.physical.supported == true,
            targets == nil || options?.physical.control == false || options?.physical.needsAccessibility == true else { return }
      Task { await load() }
    }
    .alert("Switch the shared screen?", isPresented: Binding(
      get: { pendingSwitch != nil },
      set: { if !$0 { pendingSwitch = nil } }
    ), presenting: pendingSwitch) { request in
      Button("Switch") {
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

  private var chooserTitle: String {
    let platform = options.map { MachineScreensCopy.normalizedPlatform($0, machine: machine) } ?? machine.platform
    return platform == .windows ? "Choose a screen" : "Displays and windows"
  }

  private func offersTemporaryDisplay(_ options: MachineDisplayOptions, on platform: SettingsMachinePlatform) -> Bool {
    guard platform != .windows,
          (!options.physical.supported && platform != .mac) || targets?.displays.isEmpty == true else { return false }
    return options.sessions.filter { $0.kind == "private" }.count < options.maxSessions
  }

  private func standardChooser(fold: DuoFold, size: CGSize) -> some View {
    NavigationStack {
      chooserContent(fold: fold, size: size)
        .adeAtmosphericBackground(.ambient)
        .refreshable { await load() }
        .navigationTitle(chooserTitle)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { chooserToolbar }
        .navigationDestination(isPresented: $choosingWindow) {
          windowList
        }
    }
  }

  /// Fold-aware laptop Duo layout: keeps status & active stream above the
  /// horizontal hinge, `DuoSeam` across the hinge itself, and all interactive
  /// display/window selection tiles cleanly below the hinge.
  private func laptopChooser(fold: DuoFold, size: CGSize) -> some View {
    let topHeight = fold.frame.map { max(140, min($0.minY, size.height - 180)) } ?? floor(size.height * 0.44)
    return VStack(spacing: 0) {
      VStack(spacing: 0) {
        HStack(spacing: 12) {
          if let current = resumableSession {
            Button { resume(current) } label: {
              Label("Back", systemImage: "chevron.left")
                .frame(minHeight: 44)
            }
            .accessibilityLabel("Back to current stream")
          }
          Spacer(minLength: 0)
          Text(chooserTitle).font(.headline)
          Spacer(minLength: 0)
          Button { Task { await load() } } label: {
            Image(systemName: "arrow.clockwise").frame(width: 44, height: 44)
          }
          .accessibilityLabel("Refresh")
          Button { onCloseToMachine() } label: {
            Image(systemName: "xmark").frame(width: 44, height: 44)
          }
          .accessibilityLabel("Close")
        }
        .buttonStyle(.borderless)
        .scenePadding(.horizontal)
        .padding(.top, 6)
        laptopTopContent.refreshable { await load() }
      }
      .adeAtmosphericBackground(.ambient)
      .frame(height: topHeight)
      .clipped()

      DuoSeam(axis: .horizontal, foldRect: fold.frame)

      VStack(spacing: 0) {
        if choosingWindow {
          Button {
            choosingWindow = false
          } label: {
            Label("Screens", systemImage: "chevron.left")
              .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
              .scenePadding(.horizontal)
          }
          windowList
        } else {
          laptopBottomContent(width: size.width)
        }
      }
      .adeAtmosphericBackground(.ambient)
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .clipped()
    }
  }

  @ToolbarContentBuilder
  private var chooserToolbar: some ToolbarContent {
    if let resumable = resumableSession {
      ToolbarItem(placement: .topBarLeading) {
        Button {
          resume(resumable)
        } label: {
          HStack(spacing: 4) {
            Image(systemName: "chevron.left")
              .fontWeight(.semibold)
            Text("Back")
          }
        }
        .accessibilityLabel("Back to current stream")
        .accessibilityHint("Returns to \(resumable.label)")
      }
    }
    ToolbarItemGroup(placement: .topBarTrailing) {
      Button("Refresh", systemImage: "arrow.clockwise") {
        Task { await load() }
      }
      Button(role: .close) { onCloseToMachine() }
        .accessibilityLabel("Close")
    }
  }

  private var laptopTopContent: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 0) {
        if let failure {
          MachineScreenFailureNotice(
            message: failure,
            retry: { Task { await load() } }
          )
          .padding(.bottom, 12)
        }
        if loading && options == nil {
          ADEFlatSectionHeader("Displays")
            .padding(.bottom, 6)
          MachineScreensSkeletonRow()
        } else if let options {
          let platform = MachineScreensCopy.normalizedPlatform(options, machine: machine)
          let sessions = options.viewerSessions(on: platform)
          if !sessions.isEmpty {
            openNowSection(sessions, platform: platform, expanded: true)
          } else {
            ADEFlatSectionHeader(machine.title)
              .padding(.bottom, 4)
            note(targets != nil
              ? (platform == .windows ? "Choose a screen below." : "Choose a display or app window below.")
              : "No active displays on \(machine.title).")
          }
          if options.physical.supported, targets != nil,
             options.physical.control == false || (platform == .mac && options.physical.needsAccessibility) {
            physicalViewOnlyHint(options, platform: platform)
              .padding(.top, 8)
          }
        }
      }
      .frame(maxWidth: 940, alignment: .leading)
      .scenePadding(.horizontal)
      .padding(.vertical, 14)
      .frame(maxWidth: .infinity, alignment: .leading)
    }
  }

  private func laptopBottomContent(width: CGFloat) -> some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 0) {
        if loading && options == nil {
          ADEFlatSectionHeader(chooserTitle)
            .padding(.bottom, 6)
          ForEach(0..<2, id: \.self) { index in
            if index > 0 { MachineChoiceDivider() }
            MachineScreensSkeletonRow()
          }
        } else if let options {
          let platform = MachineScreensCopy.normalizedPlatform(options, machine: machine)
          let sessions = options.viewerSessions(on: platform)
          if options.physical.supported {
            if targets != nil {
              ADEFlatSectionHeader(sessions.isEmpty ? "Screens" : "Other screens")
                .padding(.bottom, 10)
            }
            physicalScreens(
              options, platform: platform, width: width, fold: .none,
              compactTiles: true, showsViewOnlyHint: false
            )
          }
          if offersTemporaryDisplay(options, on: platform) {
            chooserTemporaryDisplayRow(options, platform: platform)
              .padding(.top, options.physical.supported ? 16 : 0)
          } else if !options.physical.supported && sessions.isEmpty {
            note("Update \(Brand.name) on \(machine.title) to share its screen.")
          } else if !options.physical.supported && !sessions.isEmpty {
            note("Resume your open screen above, or close it from the player to start another.")
          }
        }
      }
      .frame(maxWidth: 940, alignment: .leading)
      .scenePadding(.horizontal)
      .padding(.vertical, 16)
      .frame(maxWidth: .infinity, alignment: .leading)
    }
  }

  private func chooserContent(fold: DuoFold, size: CGSize) -> some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 0) {
        if let failure {
          MachineScreenFailureNotice(
            message: failure,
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
          let sessions = options.viewerSessions(on: platform)
          if !sessions.isEmpty {
            openNowSection(sessions, platform: platform)
          }

          if options.physical.supported {
            physicalScreens(
              options, platform: platform, width: size.width, fold: fold,
              compactTiles: false, showsViewOnlyHint: true
            )
              .padding(.top, sessions.isEmpty ? 0 : 24)
          }
          // An extra display only solves a missing screen on a headless host.
          // Sharing being off or locked must never start a different session.
          if offersTemporaryDisplay(options, on: platform) {
            chooserTemporaryDisplayRow(options, platform: platform)
              .padding(.top, 16)
          } else if !options.physical.supported && sessions.isEmpty {
            note("Update \(Brand.name) on \(machine.title) to share its screen.")
          }
        }
      }
      .frame(maxWidth: 940, alignment: .leading)
      .scenePadding(.horizontal)
      .padding(.vertical, 20)
      .frame(maxWidth: .infinity, minHeight: size.height, alignment: .top)
    }
  }

  @ViewBuilder
  private func openNowSection(
    _ sessions: [MachineDisplaySession],
    platform: SettingsMachinePlatform,
    expanded: Bool = false
  ) -> some View {
    ADEFlatSectionHeader(expanded ? machine.title : "Open now")
      .padding(.bottom, 4)
    ForEach(sessions) { item in
      if item.id != sessions.first?.id { MachineChoiceDivider() }
      Button { resume(item) } label: {
        let title = MachineScreensCopy.sessionDisplayTitle(item, platform: platform, targets: targets)
        let detail = MachineScreensCopy.sessionDetail(item, platform: platform)
        if expanded {
          DisplayTile(
            title: title,
            detail: detail.map { "Open now · \($0)" } ?? "Open now",
            isWindow: item.target?.type == "window",
            busy: false
          )
          .padding(.vertical, 6)
        } else {
          MachineChoiceLabel(
            machine: machine,
            symbol: item.kind == "physical" ? "display" : "rectangle.on.rectangle",
            title: title, detail: detail
          )
        }
      }
      .buttonStyle(.plain)
      .disabled(item.state != "running" || item.display == nil || loading)
    }
  }

  @ViewBuilder
  private func physicalScreens(
    _ options: MachineDisplayOptions,
    platform: SettingsMachinePlatform,
    width: CGFloat,
    fold: DuoFold,
    compactTiles: Bool,
    showsViewOnlyHint: Bool
  ) -> some View {
    if let targets {
      let gap = max(16, fold.isStacked ? 0 : fold.frame?.width ?? 0)
      let wide = !typeSize.isAccessibilitySize && width - gap >= 600
      let column = GridItem(.flexible(), spacing: gap, alignment: .top)
      // A running display already has a resume action in the Open now section.
      let displays = targets.displays.filter { display in
        !options.sessions.contains {
          $0.kind == "physical" && $0.state == "running" && $0.display != nil
            && $0.target?.type == "display" && $0.target?.id == display.id
        }
      }
      let count = displays.count + (targets.windows.isEmpty ? 0 : 1)
      LazyVGrid(columns: Array(repeating: column, count: wide && count > 1 ? 2 : 1), spacing: compactTiles ? 12 : 16) {
        ForEach(displays) { screen in
          Button {
            Task { await start(kind: "physical", source: "display", id: screen.id, row: "display-\(screen.id)") }
          } label: {
            DisplayTile(
              title: screen.name,
              detail: displayDetail(
                screen,
                viewOnly: options.physical.control == false || (platform == .mac && options.physical.needsAccessibility)
              ),
              isWindow: false,
              busy: starting == "display-\(screen.id)",
              compact: compactTiles
            )
          }
          .buttonStyle(ADEPressableCardStyle())
        }
        if !targets.windows.isEmpty {
          Button { choosingWindow = true } label: {
            DisplayTile(
              title: "Show one window",
              detail: "Choose from \(targets.windows.count) open \(targets.windows.count == 1 ? "window" : "windows")",
              isWindow: true,
              busy: starting == "window",
              compact: compactTiles
            )
          }
          .buttonStyle(ADEPressableCardStyle())
        }
      }
      .frame(maxWidth: wide && count > 1 ? .infinity : 460)
      .frame(maxWidth: .infinity)
      .disabled(loading)
      if count == 0 { note(targets.displays.isEmpty ? "No displays or windows are available." : "No other screens are available.") }
      if showsViewOnlyHint,
         options.physical.control == false || (platform == .mac && options.physical.needsAccessibility) {
        physicalViewOnlyHint(options, platform: platform)
          .padding(.top, 4)
      }
    } else if options.physical.supported {
      let hint = MachineScreensCopy.screenHint(options.physical, platform: platform)
      let requestable = options.physical.requestablePermission(for: .screenRecording, platform: platform)
      MachineScreenHint(
        title: hint.title,
        detail: hint.detail,
        loading: loading,
        actionTitle: requestable != nil ? MachineScreensCopy.openSettingsActionTitle : nil,
        actionBusy: requestingPermission == .screenRecording,
        actionStatus: waitingForPermission == .screenRecording
          ? MachineScreensCopy.waitingForPermissionStatus(.screenRecording) : nil,
        action: requestable.map { permission in { requestPermission(permission) } }
      ) {
        Task { await load() }
      }
    } else {
      note("This Mac doesn’t list real screens yet. Update \(Brand.name) on it.")
    }
  }

  private func physicalViewOnlyHint(
    _ options: MachineDisplayOptions,
    platform: SettingsMachinePlatform
  ) -> some View {
    let requestable = options.physical.requestablePermission(for: .accessibility, platform: platform)
    return MachineScreenHint(
      title: "View only",
      detail: MachineScreensCopy.controlHint(options.physical, platform: platform),
      loading: loading,
      actionTitle: requestable != nil ? MachineScreensCopy.openSettingsActionTitle : nil,
      actionBusy: requestingPermission == .accessibility,
      actionStatus: waitingForPermission == .accessibility
        ? MachineScreensCopy.waitingForPermissionStatus(.accessibility) : nil,
      action: requestable.map { permission in { requestPermission(permission) } }
    ) { Task { await load() } }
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
      case .windows: return state == .ready ? "Open separate desktop" : "Separate Windows desktop"
      case .linux: return state == .needsSetup ? "Set up Linux display" : state == .ready ? "Open separate desktop" : "Linux display"
      case .unknown: return "Add display"
      }
    }()

    switch state {
    case .ready:
      let readyDetail: String = {
        switch platform {
        case .mac: return "No monitor attached · closes after \(idleMins) min away"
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

        resolutionPicker(options)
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

  private func resolutionPicker(_ options: MachineDisplayOptions) -> some View {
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
    .navigationBarTitleDisplayMode(.inline)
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
    viewOnly: Bool
  ) -> String {
    var parts: [String] = []
    if screen.primary { parts.append("Main display") }
    parts.append("\(screen.width) × \(screen.height)")
    if viewOnly { parts.append("View only") }
    return parts.joined(separator: " · ")
  }

  private func load() async {
    guard !loading else { return }
    failure = nil
    loading = true
    var fetchedResult: (options: MachineDisplayOptions, targets: MachineDisplayTargets?)?
    do {
      #if DEBUG
      if let previewScenario {
        let sample = previewScenario.fixture(for: machine)
        options = Self.replacingSessions(in: sample.options, with: previewSessions)
        targets = sample.targets
        loading = false
        return
      }
      #endif
      let fetched = try await MachineDesktopOperations.fetchCapabilities(host: host, service: service)
      guard !Task.isCancelled else {
        loading = false
        return
      }
      options = fetched.options
      targets = fetched.targets
      fetchedResult = fetched
    } catch {
      loading = false
      guard !Task.isCancelled else { return }
      targets = nil
      failure = error.localizedDescription
      return
    }
    loading = false
    if let fetchedResult {
      handleCapabilitiesUpdated(fetchedResult)
    }
  }

  private func requestPermission(_ permission: MachinePhysicalPermission) {
    guard isChooserActive, requestingPermission == nil else { return }
    permissionRequestTask?.cancel()
    permissionRecheckTask?.cancel()
    permissionRecheckTask = nil
    failure = nil

    #if DEBUG
    if isPreview {
      waitingForPermission = permission
      permissionWaitDeadline = Date().addingTimeInterval(MachineDesktopOperations.permissionRecheckWindow)
      return
    }
    #endif

    requestingPermission = permission
    permissionRequestTask = Task {
      defer {
        if requestingPermission == permission { requestingPermission = nil }
      }
      do {
        let updated = try await host.requestPhysicalPermission(permission, using: service)
        guard !Task.isCancelled, isChooserActive else { return }
        if let current = options {
          options = current.replacingPhysical(updated)
        }
        let platform = options.map { MachineScreensCopy.normalizedPlatform($0, machine: machine) } ?? machine.platform
        if updated.isPermissionSatisfied(permission, platform: platform) {
          if requestingPermission == permission { requestingPermission = nil }
          clearPermissionWait(clearPendingTarget: false)
          await load()
          return
        }
        if updated.requestablePermission(for: permission, platform: platform) != nil {
          let deadline = Date().addingTimeInterval(MachineDesktopOperations.permissionRecheckWindow)
          waitingForPermission = permission
          permissionWaitDeadline = deadline
          startPermissionRecheck(permission: permission, deadline: deadline, immediate: false)
        } else {
          clearPermissionWait(clearPendingTarget: true)
        }
      } catch {
        guard !Task.isCancelled, isChooserActive else { return }
        let code = (error as NSError).userInfo["ADEErrorCode"] as? String
        let platform = options.map { MachineScreensCopy.normalizedPlatform($0, machine: machine) } ?? machine.platform
        if code == "MACHINE_DESKTOP_SETUP_REQUIRED",
           options?.physical.requestablePermission(for: permission, platform: platform) != nil {
          let deadline = permissionWaitDeadline.flatMap { $0 > Date() ? $0 : nil }
            ?? Date().addingTimeInterval(MachineDesktopOperations.permissionRecheckWindow)
          waitingForPermission = permission
          permissionWaitDeadline = deadline
          startPermissionRecheck(permission: permission, deadline: deadline, immediate: false)
          return
        }
        clearPermissionWait(clearPendingTarget: true)
        failure = error.localizedDescription
      }
    }
  }

  private func startPermissionRecheck(
    permission: MachinePhysicalPermission,
    deadline: Date,
    immediate: Bool
  ) {
    permissionRecheckTask?.cancel()
    permissionRecheckTask = Task {
      var consecutiveErrors = 0
      for attempt in 0..<MachineDesktopOperations.permissionRecheckMaxAttempts {
        if attempt > 0 || !immediate {
          do {
            try await Task.sleep(for: MachineDesktopOperations.permissionRecheckInterval)
          } catch {
            return
          }
        }
        guard !Task.isCancelled, isChooserActive, scenePhase == .active,
              waitingForPermission == permission else {
          return
        }
        guard Date() < deadline else {
          clearPermissionWait(clearPendingTarget: true)
          return
        }
        if loading || requestingPermission != nil { continue }
        if !host.connected(service) { continue }
        do {
          let fetched = try await MachineDesktopOperations.fetchCapabilities(host: host, service: service)
          guard !Task.isCancelled, isChooserActive, waitingForPermission == permission else { return }
          consecutiveErrors = 0
          options = fetched.options
          targets = fetched.targets
          failure = nil
          handleCapabilitiesUpdated(fetched)
          if waitingForPermission != permission { return }
        } catch {
          guard !Task.isCancelled else { return }
          consecutiveErrors += 1
          if consecutiveErrors >= 4 {
            clearPermissionWait(clearPendingTarget: true)
            return
          }
        }
      }
      if waitingForPermission == permission {
        clearPermissionWait(clearPendingTarget: true)
      }
    }
  }

  private func handleCapabilitiesUpdated(
    _ fetched: (options: MachineDisplayOptions, targets: MachineDisplayTargets?)
  ) {
    let platform = MachineScreensCopy.normalizedPlatform(fetched.options, machine: machine)
    if let waited = waitingForPermission {
      if fetched.options.physical.isPermissionSatisfied(waited, platform: platform) {
        clearPermissionWait(clearPendingTarget: false)
      } else if fetched.options.physical.requestablePermission(for: waited, platform: platform) == nil {
        clearPermissionWait(clearPendingTarget: true)
      }
    }
    guard let pending = pendingOpenTarget, isChooserActive else { return }
    if let deadline = permissionWaitDeadline, Date() >= deadline {
      pendingOpenTarget = nil
      permissionWaitDeadline = nil
      return
    }
    if fetched.options.physical.isPermissionSatisfied(.screenRecording, platform: platform) {
      pendingOpenTarget = nil
      permissionWaitDeadline = nil
      guard let targets = fetched.targets else { return }
      let exists = (pending.source == "display" && targets.displays.contains { $0.id == pending.id })
        || (pending.source == "window" && targets.windows.contains { $0.id == pending.id })
      if exists {
        Task {
          await start(kind: "physical", source: pending.source, id: pending.id, row: pending.row)
        }
      }
    } else if fetched.options.physical.enabled == false
      || !fetched.options.physical.supported
      || fetched.options.physical.isLocked {
      pendingOpenTarget = nil
      permissionWaitDeadline = nil
    }
  }

  private func clearPermissionWait(clearPendingTarget: Bool) {
    permissionRecheckTask?.cancel()
    permissionRecheckTask = nil
    waitingForPermission = nil
    if clearPendingTarget {
      pendingOpenTarget = nil
      permissionWaitDeadline = nil
    } else if pendingOpenTarget == nil {
      permissionWaitDeadline = nil
    }
  }

  private func cancelPermissionWork(clearPendingTarget: Bool) {
    permissionRequestTask?.cancel()
    permissionRequestTask = nil
    requestingPermission = nil
    clearPermissionWait(clearPendingTarget: clearPendingTarget)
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
    cancelPermissionWork(clearPendingTarget: true)
    if kind == "physical", let source, let id,
       let existing = options?.sessions.first(where: { $0.kind == "physical" }) {
      // Tapping the display or window that is already streaming resumes it directly.
      if existing.target?.type == source, existing.target?.id == id,
         existing.state == "running", existing.display != nil {
        resume(existing)
        return
      }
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
      let next = MachineDisplaySession(
        sessionId: "preview-\(row)-\(id.map(String.init) ?? "new")",
        kind: kind,
        label: display?.name ?? window?.appName ?? (options?.platform == "win32" ? "Windows desktop" : "Temporary display"),
        state: "running",
        platform: options?.platform ?? "darwin",
        display: .init(width: display?.width ?? 1440, height: display?.height ?? 900),
        viewOnly: kind == "physical" && options?.physical.control != true,
        locked: false,
        target: source.flatMap { src in id.map { .init(type: src, id: $0) } }
      )
      if kind == "physical" {
        previewSessions.removeAll { $0.kind == "physical" || $0.sessionId == confirmedReplacement }
        previewSessions.insert(next, at: 0)
      } else {
        previewSessions.removeAll { $0.sessionId == next.sessionId }
        previewSessions.insert(next, at: 0)
      }
      if let options {
        self.options = Self.replacingSessions(in: options, with: previewSessions)
      }
      resume(next)
      return
    }
    #endif
    loading = true
    starting = row
    failure = nil
    do {
      let item = try await MachineDesktopOperations.startSession(
        host: host, service: service, options: options, room: room,
        kind: kind, resolutionPick: size, source: source, id: id, confirmedReplacement: confirmedReplacement
      )
      loading = false
      starting = nil
      previousSession = item
      mode = .playing(item)
    } catch {
      loading = false
      starting = nil
      guard !Task.isCancelled else { return }
      let code = (error as NSError).userInfo["ADEErrorCode"] as? String
      let launchError = error.localizedDescription
      // A window may disappear after the old share ended. Don't offer
      // that session again if the replacement couldn't be opened.
      if kind == "physical" {
        options = nil
        targets = nil
        await load()
        guard !Task.isCancelled else { return }
        if code == "MACHINE_DESKTOP_SETUP_REQUIRED",
           failure == nil,
           options?.physical.blocksPhysicalViewing == true,
           options?.physical.enabled == true,
           options?.physical.supported == true {
          if let source, let id {
            pendingOpenTarget = PendingOpenTarget(source: source, id: id, row: row)
            permissionWaitDeadline = Date().addingTimeInterval(MachineDesktopOperations.permissionRecheckWindow)
          }
          return
        }
      }
      if failure == nil {
        failure = launchError
      }
    }
  }
}

private struct DisplayTile: View {
  let title: String
  let detail: String
  let isWindow: Bool
  let busy: Bool
  var compact = false
  @Environment(\.dynamicTypeSize) private var typeSize

  var body: some View {
    let tint = isWindow ? Color.teal : ADEColor.accent
    let shape = RoundedRectangle(cornerRadius: compact ? 20 : 26, style: .continuous)
    VStack(alignment: .leading, spacing: compact ? 6 : 8) {
      HStack {
        Image(systemName: isWindow ? "macwindow.on.rectangle" : "desktopcomputer")
          .font(.system(size: compact ? 34 : 48, weight: .medium))
          .foregroundStyle(tint.gradient)
        Spacer()
        if busy {
          ProgressView()
        } else {
          Image(systemName: "arrow.up.right")
            .font(compact ? .subheadline.weight(.medium) : .title3.weight(.medium))
            .foregroundStyle(ADEColor.textPrimary)
            .frame(width: compact ? 34 : 40, height: compact ? 34 : 40)
            .background(tint.opacity(0.15), in: Circle())
        }
      }
      .accessibilityHidden(true)
      .padding(.bottom, compact ? 12 : 24)
      Text(title)
        .font(compact ? .headline.bold() : .title2.bold())
        .foregroundStyle(ADEColor.textPrimary)
      Text(busy ? "Opening…" : detail)
        .font(compact ? .caption : .subheadline)
        .foregroundStyle(ADEColor.textSecondary)
    }
    .multilineTextAlignment(.leading)
    .fixedSize(horizontal: false, vertical: true)
    .padding(typeSize.isAccessibilitySize ? 16 : (compact ? 16 : 24))
    .frame(maxWidth: .infinity, minHeight: compact ? 140 : 206, alignment: .leading)
    .background {
      shape.fill(ADEColor.surfaceBackground)
      shape.fill(LinearGradient(colors: [tint.opacity(0.18), .clear], startPoint: .topLeading, endPoint: .bottomTrailing))
      shape.strokeBorder(tint.opacity(0.28))
    }
    .contentShape(shape)
  }
}
