import Combine
import SwiftUI
import UIKit

private struct MachineDesktopPlayerSetup: Decodable {
  let installed: Bool
  let needsUser: Bool?
  let command, message: String?
  let browserMissing: Bool?
}

/// Full-screen remote desktop player for a paired computer's display.
///
/// Chrome sits cleanly in a dedicated compact bar above the stage (or at the
/// top of the control half on a folded Duo so the top/left picture half is
/// completely unobstructed). Never floats pills over the picture or deck.
struct MachineDesktopPlayer: View {
  let target: MachineDesktopTarget
  let name: String
  let desktop: MachineDisplaySession
  @State private var display: MachineDisplaySession.Display
  let fileLimits: MachineDesktopFileLimits?
  let service: SyncService
  let close: () -> Void
  #if DEBUG
  let preview: MachineDesktopPlayerPreview?
  @StateObject private var previewSession: MacDesktopLiveSession
  @State private var previewControlling: Bool
  @State private var previewInputMode: MacDesktopInputMode
  @State private var previewClosePrompt: MachineDesktopUnsavedWorkPrompt?
  @State private var previewNotice: String?
  #endif

  @StateObject private var lease: MacDesktopControlHolder
  @StateObject private var controller: MachineDesktopPlayerController
  @StateObject private var fileSend = MachineDesktopFileSend()
  @Environment(\.scenePhase) private var phase
  @Environment(\.duoLayout) private var deviceLayout
  @Environment(\.desktopWindowGeometry) private var geometry
  private var duo: DuoLayout { MacDesktopChromeLayout.machineLayout(in: deviceLayout, size: geometry.size) }
  @EnvironmentObject private var fleet: MachineFleet
  @SavedSetting(MachineDesktopInputPreference.storageKey) private var inputModeRaw = ""

  @State private var playing = false
  @State private var controlAvailable = false
  @State private var locked = false
  @State private var refreshTarget: Task<Void, Never>?
  @State private var offerBrowser = false
  @State private var installing = false
  @State private var install: Task<Void, Never>?
  /// What a person runs at the computer when the install cannot finish alone.
  @State private var manual: (message: String, command: String)?
  @State private var failure: String?
  @State private var busy = false
  @State private var railKeyboardOn = false
  @State private var railShortcutsOpen = false
  @State private var laptopCombinedPad = false

  init(
    target: MachineDesktopTarget,
    name: String,
    desktop: MachineDisplaySession,
    display: MachineDisplaySession.Display,
    fileLimits: MachineDesktopFileLimits?,
    service: SyncService,
    close: @escaping () -> Void
  ) {
    self.target = target
    self.name = name
    self.desktop = desktop
    _display = State(initialValue: display)
    self.fileLimits = fileLimits
    self.service = service
    self.close = close
    let routingKey = workRemoteLaneId(machineKey: target.host.key, laneId: target.id)
    _lease = StateObject(wrappedValue: MacDesktopControlHolder(machineDesktop: target, physicalShare: desktop.kind == "physical"))
    _controller = StateObject(wrappedValue: MachineDesktopPlayerController(
      target: target, desktop: desktop, name: name, routingKey: routingKey, service: service
    ))
    #if DEBUG
    self.preview = nil
    _previewSession = StateObject(wrappedValue: MacDesktopLiveSession(
      laneId: routingKey,
      subscriptionId: "unused",
      viewerLabel: nil,
      hostName: name,
      botScreen: .init(botId: "unused", machineKey: "unused", width: display.width, height: display.height)
    ))
    _previewControlling = State(initialValue: false)
    _previewInputMode = State(initialValue: MachineDesktopInputPreference.defaultMode)
    #endif
  }

  #if DEBUG
  init(
    preview: MachineDesktopPlayerPreview,
    service: SyncService,
    close: @escaping () -> Void
  ) {
    let target = MachineDesktopTarget(host: .init(key: "preview-\(preview.desktop.sessionId)"), id: preview.desktop.sessionId)
    let display = preview.display
    let routingKey = workRemoteLaneId(machineKey: target.host.key, laneId: target.id)
    self.target = target
    self.name = preview.computerName
    self.desktop = preview.desktop
    _display = State(initialValue: display)
    self.fileLimits = preview.sampleFileLimits
    self.service = service
    self.close = close
    self.preview = preview
    _lease = StateObject(wrappedValue: MacDesktopControlHolder(machineDesktop: target))
    _controller = StateObject(wrappedValue: MachineDesktopPlayerController(
      target: target, desktop: preview.desktop, name: preview.computerName,
      routingKey: routingKey, service: service
    ))
    _previewSession = StateObject(wrappedValue: MacDesktopLiveSession(
      laneId: routingKey,
      subscriptionId: "preview-\(preview.desktop.sessionId)",
      viewerLabel: nil,
      hostName: preview.computerName,
      botScreen: .init(botId: "preview", machineKey: "preview", width: display.width, height: display.height)
    ))
    _previewControlling = State(initialValue: preview.controlling)
    _previewInputMode = State(initialValue: preview.initialInputMode ?? MachineDesktopInputPreference.defaultMode)
  }
  #endif

  private var isPreview: Bool {
    #if DEBUG
    preview != nil
    #else
    false
    #endif
  }

  /// Used only to observe connectivity in the shared gesture surface. No
  /// transport call uses a lane id for a machine session.
  private var routingKey: String { controller.routingKey }
  private var isTemporaryDisplay: Bool { desktop.kind == "private" }
  /// Only controller close/stop RPCs block dismissal; long host actions like
  /// a Linux browser install must never trap the person inside the viewer.
  private var closeBusy: Bool { !isPreview && controller.isBusy }
  private var actionBusy: Bool { !isPreview && (busy || controller.isBusy) }

  private var activeSession: MacDesktopLiveSession {
    #if DEBUG
    if isPreview { return previewSession }
    #endif
    return controller.session
  }

  private var isPlaying: Bool {
    #if DEBUG
    if isPreview { return true }
    #endif
    return playing
  }

  private var isLocked: Bool {
    #if DEBUG
    if let preview { return preview.locked }
    #endif
    return locked
  }

  private var isControlling: Bool {
    #if DEBUG
    if isPreview { return previewControlling }
    #endif
    return lease.controlling
  }

  private var canControl: Bool {
    #if DEBUG
    if let preview { return preview.canControl && !preview.locked }
    #endif
    return isTemporaryDisplay || controlAvailable
  }

  private var hostFamily: MacDesktopHostFamily {
    switch desktop.platform {
    case "win32": return .windows
    case "linux": return .linux
    default: return .mac
    }
  }

  private var displayTitle: String {
    let trimmed = desktop.label.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty || trimmed.caseInsensitiveCompare("private desktop") == .orderedSame {
      return isTemporaryDisplay ? "Virtual display" : "Display"
    }
    return trimmed
  }

  private var inputMode: Binding<MacDesktopInputMode> {
    #if DEBUG
    if isPreview {
      return Binding(
        get: { previewInputMode },
        set: { previewInputMode = $0 }
      )
    }
    #endif
    return Binding(
      get: { MachineDesktopInputPreference.resolvedMode(storedRawValue: inputModeRaw) },
      set: { inputModeRaw = $0.rawValue }
    )
  }

  private var activeClosePrompt: MachineDesktopUnsavedWorkPrompt? {
    #if DEBUG
    if isPreview { return previewClosePrompt }
    #endif
    return controller.closePrompt
  }

  private var chromeInControlHalf: Bool { duo.fold.frame != nil }

  private var activeLaptopMode: MacDesktopLaptopMode {
    MacDesktopLaptopModeLogic.activeMode(
      keyboardOn: railKeyboardOn,
      inputMode: inputMode.wrappedValue,
      combinedPad: laptopCombinedPad
    )
  }

  private func selectLaptopMode(_ mode: MacDesktopLaptopMode) {
    MacDesktopLaptopModeLogic.apply(
      mode,
      inputMode: inputMode,
      keyboardOn: $railKeyboardOn,
      combinedPad: $laptopCombinedPad
    )
  }

  var body: some View {
    ZStack {
      Color.black.ignoresSafeArea()
      GeometryReader { root in
        let safe = root.safeAreaInsets
        let totalSize = CGSize(
          width: root.size.width + safe.leading + safe.trailing,
          height: root.size.height + safe.top + safe.bottom
        )
        let rightRail = MacDesktopChromeLayout.usesVerticalRightRail(size: totalSize, safe: safe, duo: duo)
        let isLaptop = duo.fold.isStacked
        HStack(spacing: 0) {
          VStack(spacing: 0) {
            if !rightRail && !chromeInControlHalf {
              chromeBar(inControlHalf: false, safe: safe)
            }
            if rightRail || !chromeInControlHalf {
              statusBanner
            }
            stage(safe: safe, rightRail: rightRail)
              .frame(maxWidth: .infinity, maxHeight: .infinity)
          }
          if rightRail {
            verticalActionRail(safe: safe, totalSize: totalSize)
              .frame(width: safe.trailing)
          }
        }
        .background {
          if !isPreview, desktop.kind == "physical", desktop.target?.type == "display" {
            MachineDisplaySizing(
              session: controller.session, target: target, service: service, lease: lease,
              active: phase == .active && !isLocked,
              windows: desktop.platform == "win32",
              refresh: { refreshGeometry(controller.session, resize: false) },
              notice: { lease.notice = $0 }
            )
          }
        }
        .ignoresSafeArea(
          isLaptop ? .all : .container,
          edges: .all
        )
      }
      .ignoresSafeArea(.keyboard, edges: .bottom)
    }
    .preferredColorScheme(.dark)
    .statusBarHidden(true)
    .persistentSystemOverlays(duo.fold.isStacked || isControlling ? .hidden : .automatic)
    .onAppear {
      guard !isPreview else { return }
      controller.attach(lease: lease, fleet: fleet, scenePhase: phase) {
        install?.cancel()
        resetLocalViewerState()
        close()
      }
    }
    .onChange(of: phase) { _, next in
      guard !isPreview else { return }
      controller.scenePhaseChanged(next)
    }
    .onChange(of: controller.isStreamActive) { _, active in
      guard !isPreview else { return }
      if !active { resetLocalViewerState() }
    }
    .dropsHeldPicture(using: service) {
      guard !isPreview else { return }
      controller.session.dropHeldPicture()
    }
    .task(id: !isPreview && playing && controller.isStreamActive && desktop.kind == "physical") {
      guard !isPreview && playing && controller.isStreamActive && desktop.kind == "physical" else { return }
      if refreshTarget == nil { refreshGeometry(controller.session, resize: false) }
      while !Task.isCancelled {
        do { try await Task.sleep(for: .seconds(3)) } catch { return }
        guard refreshTarget == nil else { continue }
        refreshGeometry(controller.session, resize: false)
      }
    }
    .onDisappear {
      guard !isPreview else { return }
      install?.cancel()
      resetLocalViewerState()
      controller.teardown()
    }
    .onChange(of: failure) { _, error in
      if error != nil { fileSend.dismissStatus() }
    }
    .onChange(of: lease.controlling) { _, controlling in
      guard !isPreview else { return }
      if !controlling {
        controller.session.requestedFit = nil
        if fileSend.controlEnded() { lease.notice = nil }
        else { fileSend.dismissStatus() }
      }
    }
    .machineDesktopFileSend(fileSend, computer: name, route: { fileRoute })
    .alert(
      activeClosePrompt?.title ?? "",
      isPresented: Binding(
        get: { activeClosePrompt != nil },
        set: { if !$0 { dismissClosePrompt() } }
      ),
      presenting: activeClosePrompt
    ) { prompt in
      Button(prompt.endActionTitle, role: .destructive) { confirmEndDisplay() }
      if let keepRunning = prompt.keepRunningActionTitle {
        Button(keepRunning) { confirmKeepRunning() }
      }
      Button("Cancel", role: .cancel) { dismissClosePrompt() }
    } message: { Text($0.message) }
    .alert("Install a browser on \(name)?", isPresented: $offerBrowser) {
      Button("Install browser") { installBrowser() }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text("\(name) has no browser. \(Brand.name) installs one, and any other package a desktop needs, then opens it here.")
    }
    .alert("Finish at \(name)", isPresented: Binding { manual != nil } set: { if !$0 { manual = nil } },
           presenting: manual) { manual in
      Button("Copy command") { UIPasteboard.general.string = manual.command }
      Button("OK", role: .cancel) {}
    } message: { Text($0.message) }
  }

  // MARK: - Stage

  private func stage(safe: EdgeInsets, rightRail: Bool) -> some View {
    ZStack(alignment: .bottom) {
      takeoverStage(safe: safe, rightRail: rightRail)
        .environment(\.duoLayout, duo)
        .overlay {
          if !isPreview {
            MacDesktopViewerStatusOverlay(session: controller.session, hostError: nil) {
              Task { await controller.reconnect() }
            }
          }
        }
        .onReceive(controller.session.$soundError.compactMap { $0 }) { error in
          failure = error
          controller.session.soundError = nil
        }
        .onReceive(controller.session.$phase.removeDuplicates()) { newPhase in
          guard !isPreview else { return }
          // A missing frame does not end the display or its control lease.
          switch newPhase {
          case .live: playing = true
          case .connecting, .waitingForKeyframe, .ended(reason: "stopped", message: _):
            // The controller verifies "stopped" with the host. An encoder
            // pause can resume under the same display and control lease.
            playing = false
          case .idle, .ended, .failed:
            playing = false
            if lease.controlling || lease.busy { release() }
          }
        }
        .background {
          if !isPreview, desktop.kind == "physical" {
            MachinePictureGeometry(session: controller.session) { refreshGeometry(controller.session) }
          }
        }
    }
  }

  private func takeoverStage(safe: EdgeInsets, rightRail: Bool) -> some View {
    let stageInsets: EdgeInsets = {
      if duo.fold.isStacked { return EdgeInsets() }
      if rightRail {
        // Vertical right rail already owns the trailing safe gutter; only clear
        // top safe area when non-Duo/portrait needs it (Duo cover/inner run flush).
        return EdgeInsets(top: 0, leading: safe.leading, bottom: 0, trailing: 0)
      }
      return EdgeInsets(top: 0, leading: safe.leading, bottom: 0, trailing: safe.trailing)
    }()
    #if DEBUG
    return MacDesktopTakeoverStage(
      laneId: routingKey,
      display: .init(name: name, width: display.width, height: display.height,
                     mode: "virtual", origin: .init(x: 0, y: 0)),
      session: activeSession,
      lease: lease,
      family: hostFamily,
      inputMode: inputMode,
      cornerRadius: 0,
      insets: stageInsets,
      trailingDeckSafeInset: 0,
      externalKeyboardOn: $railKeyboardOn,
      externalShortcutsOpen: $railShortcutsOpen,
      externalLaptopCombinedPad: $laptopCombinedPad,
      laptopHeaderHandlesModes: duo.fold.isStacked,
      showsControlHalfWhenWatching: chromeInControlHalf,
      onTap: {},
      previewControlling: isPreview ? previewControlling : nil,
      previewHeading: "\(name) · \(displayTitle)",
      controlHalfHeader: {
        if duo.fold.isStacked {
          VStack(spacing: 0) {
            laptopControlStrip
            statusBanner
          }
        } else if !rightRail {
          VStack(spacing: 0) {
            chromeBar(inControlHalf: true, safe: safe)
            statusBanner
          }
        }
      },
      watchingControlHalf: { watchingHalfPanel }
    )
    #else
    return MacDesktopTakeoverStage(
      laneId: routingKey,
      display: .init(name: name, width: display.width, height: display.height,
                     mode: "virtual", origin: .init(x: 0, y: 0)),
      session: activeSession,
      lease: lease,
      family: hostFamily,
      inputMode: inputMode,
      cornerRadius: 0,
      insets: stageInsets,
      trailingDeckSafeInset: 0,
      externalKeyboardOn: $railKeyboardOn,
      externalShortcutsOpen: $railShortcutsOpen,
      externalLaptopCombinedPad: $laptopCombinedPad,
      laptopHeaderHandlesModes: duo.fold.isStacked,
      showsControlHalfWhenWatching: chromeInControlHalf,
      onTap: {},
      controlHalfHeader: {
        if duo.fold.isStacked {
          VStack(spacing: 0) {
            laptopControlStrip
            statusBanner
          }
        } else if !rightRail {
          VStack(spacing: 0) {
            chromeBar(inControlHalf: true, safe: safe)
            statusBanner
          }
        }
      },
      watchingControlHalf: { watchingHalfPanel }
    )
    #endif
  }

  // MARK: - Chrome delegation

  private var chromeModel: MachineDesktopPlayerChromeModel {
    let isBook = !duo.fold.isStacked && duo.fold.frame != nil
    return MachineDesktopPlayerChromeModel(
      name: name,
      displayTitle: displayTitle,
      isTemporaryDisplay: isTemporaryDisplay,
      isPlaying: isPlaying,
      canControl: canControl,
      isControlling: isControlling,
      isControlBusy: lease.busy,
      isLocked: isLocked,
      closeBusy: closeBusy,
      actionBusy: actionBusy,
      sendingFile: fileSend.isSending,
      canSendFile: canSendFile,
      isBookFold: isBook,
      laptopMode: activeLaptopMode,
      onClose: { handleClose() },
      onTakeControl: { takeControl() },
      onStopControl: { stopControl() },
      onOpenShortcuts: { railShortcutsOpen = true },
      onSelectLaptopMode: { selectLaptopMode($0) },
      onSendFile: { triggerFileSend() },
      onOpenApp: { handleOpenApp($0) },
      soundSession: isLocked || !isPlaying ? nil : activeSession
    )
  }

  private func verticalActionRail(safe: EdgeInsets, totalSize: CGSize) -> some View {
    let topPad = MacDesktopChromeLayout.railClockClearance(size: totalSize, safe: safe, duo: duo)
    return MachineDesktopVerticalRail(
      model: chromeModel,
      topPad: topPad,
      availableHeight: max(0, totalSize.height - topPad - safe.bottom)
    )
  }

  private var laptopControlStrip: some View {
    MachineDesktopLaptopStrip(model: chromeModel)
  }

  private func chromeBar(inControlHalf: Bool, safe: EdgeInsets) -> some View {
    MachineDesktopHorizontalBar(
      model: chromeModel,
      topPad: inControlHalf || duo.hasFold ? 0 : safe.top,
      leadingPad: inControlHalf ? 10 : max(10, safe.leading),
      trailingPad: max(10, safe.trailing)
    )
  }

  // MARK: - Watching half (folded Duo while watching)

  private var watchingHalfPanel: some View {
    MacDesktopWatchingHalfPanel(
      title: isLocked ? "\(name) is locked" : isPlaying ? "Watching \(displayTitle)" : displayTitle,
      subtitle: isLocked
        ? "Unlock \(name) to control it from this device."
        : isPlaying ? "Take control to use touch, trackpad, and keyboard." : "Waiting for the picture…",
      primaryTitle: (canControl && isPlaying) ? (lease.busy ? "Taking control…" : "Take control") : nil,
      primaryDisabled: lease.busy || actionBusy,
      onPrimary: (canControl && isPlaying) ? { takeControl() } : nil
    )
  }

  // MARK: - Status banner (below chrome bar, never covers controls)

  @ViewBuilder
  private var statusBanner: some View {
    if let status = fileSend.status {
      MachineDesktopFileStatus(
        status: status,
        onCancel: { fileSend.cancel() },
        onDismiss: { fileSend.dismissStatus() }
      )
      .frame(maxWidth: .infinity)
      .padding(.vertical, 6)
      .background(Color(red: 0.055, green: 0.058, blue: 0.068))
    } else if let message = bannerMessage {
      Button { clearBannerMessage() } label: {
        HStack(spacing: 8) {
          Text(message)
            .font(.footnote)
            .foregroundStyle(.white.opacity(0.92))
            .lineLimit(2)
            .multilineTextAlignment(.leading)
          Spacer(minLength: 8)
          Image(systemName: "xmark")
            .font(.caption2.weight(.bold))
            .foregroundStyle(.white.opacity(0.55))
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(Color.white.opacity(0.10), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
      }
      .buttonStyle(.plain)
      .background(Color(red: 0.055, green: 0.058, blue: 0.068))
    } else if installing {
      HStack(spacing: 8) {
        ProgressView().controlSize(.small).tint(.white)
        Text("Installing a browser on \(name)…")
          .font(.footnote)
          .foregroundStyle(.white.opacity(0.88))
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(.horizontal, 14)
      .padding(.vertical, 8)
      .background(Color(red: 0.055, green: 0.058, blue: 0.068))
    }
  }

  private var bannerMessage: String? {
    #if DEBUG
    if let previewNotice { return previewNotice }
    #endif
    return failure ?? lease.errorText ?? lease.notice
  }

  private func clearBannerMessage() {
    #if DEBUG
    previewNotice = nil
    #endif
    failure = nil
    lease.errorText = nil
    lease.notice = nil
  }

  // MARK: - Actions

  private func takeControl() {
    #if DEBUG
    if isPreview {
      previewControlling = true
      return
    }
    #endif
    guard playing, canControl, controller.isStreamActive else { return }
    Task { await lease.take(laneId: routingKey, using: service) }
  }

  private func stopControl() {
    #if DEBUG
    if isPreview {
      previewControlling = false
      return
    }
    #endif
    release()
  }

  private func handleClose() {
    #if DEBUG
    if let preview {
      let decision = MachineDesktopClosePolicy.decide(
        isPrivate: isTemporaryDisplay,
        intent: .explicitClose,
        hostConnected: true,
        windows: preview.openWindows
      )
      switch decision {
      case .leaveViewerOnly:
        close()
      case .confirmUnsavedWork(let prompt):
        previewClosePrompt = prompt
      }
      return
    }
    #endif
    controller.requestClose {
      install?.cancel()
      resetLocalViewerState()
      close()
    }
  }

  private func confirmEndDisplay() {
    #if DEBUG
    if isPreview {
      previewClosePrompt = nil
      close()
      return
    }
    #endif
    controller.confirmEndDisplay(
      onClosed: { install?.cancel(); resetLocalViewerState(); close() },
      onFailure: { failure = $0 }
    )
  }

  private func confirmKeepRunning() {
    #if DEBUG
    if isPreview {
      previewClosePrompt = nil
      close()
      return
    }
    #endif
    controller.confirmKeepRunning {
      install?.cancel()
      resetLocalViewerState()
      close()
    }
  }

  private func dismissClosePrompt() {
    #if DEBUG
    if isPreview {
      previewClosePrompt = nil
      return
    }
    #endif
    controller.dismissClosePrompt()
  }

  private var canSendFile: Bool {
    #if DEBUG
    if let preview {
      return isTemporaryDisplay && preview.sampleFileLimits != nil && previewControlling
    }
    #endif
    return fileRoute != nil
  }

  private func triggerFileSend() {
    #if DEBUG
    if isPreview {
      previewNotice = "File send is simulated in preview mode."
      return
    }
    #endif
    if fileRoute != nil { fileSend.pick() }
  }

  private func handleOpenApp(_ app: String) {
    #if DEBUG
    if isPreview {
      previewNotice = "Opened \(app.capitalized) on \(name) (preview)."
      return
    }
    #endif
    perform("open", targetName: app)
  }

  /// Where a file may go now: a temporary display this phone controls, on a
  /// computer that takes files. Control that ended and came back is a new route.
  private var fileRoute: MachineDesktopFileRoute? {
    guard !isPreview, let fileLimits, isTemporaryDisplay,
          controller.isStreamActive, playing, lease.controlling else { return nil }
    let takenAt = lease.takenAt
    return .init(
      limits: fileLimits, controllerId: lease.token,
      call: { [target, service] in try await target.call($0, $1, using: service) },
      stillAllowed: { [lease] in lease.controlling && lease.takenAt == takenAt }
    )
  }

  /// The Linux launcher accepts these aliases directly. macOS resolves
  /// bundle identifiers and Windows uses executable names.
  private func appTarget(_ name: String) -> String {
    switch desktop.platform {
    case "darwin":
      return ["browser": "com.apple.Safari", "terminal": "com.apple.Terminal", "files": "com.apple.finder"][name] ?? name
    case "win32":
      return ["browser": "msedge.exe", "terminal": "cmd.exe", "files": "explorer.exe"][name] ?? name
    default: return name
    }
  }

  private func perform(_ action: String, targetName: String? = nil) {
    guard !actionBusy else { return }
    busy = true
    Task {
      defer { busy = false }
      do {
        _ = try await target.call(action, targetName.map { ["target": appTarget($0)] } ?? [:], using: service)
      } catch {
        let message = error.localizedDescription
        // A Linux server often has no browser. Ask the computer, which only
        // reports here, and offer the install it would run.
        if targetName == "browser", desktop.platform == "linux",
           let raw = try? await target.host.call("setup", ["allowPrompt": false], using: service),
           let report = try? service.decode(raw, as: MachineDesktopPlayerSetup.self),
           report.browserMissing == true, report.command != nil {
          offerBrowser = true
        } else {
          failure = message
        }
      }
    }
  }

  /// Runs after the person agreed in the dialog, then opens the browser.
  private func installBrowser() {
    guard !actionBusy else { return }
    busy = true
    installing = true
    failure = nil
    install = Task {
      defer { busy = false; installing = false }
      do {
        let raw = try await target.host.call("setup", ["allowPrompt": true], using: service)
        // Keep the install result while Close checks for windows or waits for
        // confirmation. Every actual exit cancels this task. Cancel resumes it.
        if controller.isBusy || controller.closePrompt != nil {
          for await _ in controller.$isBusy.combineLatest(controller.$closePrompt).values {
            if !controller.isBusy && controller.closePrompt == nil { break }
          }
        }
        try Task.checkCancellation()
        let result = try service.decode(raw, as: MachineDesktopPlayerSetup.self)
        guard result.installed else {
          let message = result.message ?? "The browser install didn’t finish on \(name)."
          if result.needsUser == true, let command = result.command { manual = (message, command) } else { failure = message }
          return
        }
        _ = try await target.call("open", ["target": appTarget("browser")], using: service)
      } catch {
        if !Task.isCancelled { failure = error.localizedDescription }
      }
    }
  }

  /// Encoded pixels need not be points. Suspend input until we have the
  /// host's current local coordinate space after a display or window resize.
  private func refreshGeometry(_ current: MacDesktopLiveSession, resize: Bool = true) {
    refreshTarget?.cancel()
    if resize {
      controlAvailable = false
      current.remappingInput = true
    }
    refreshTarget = Task {
      defer { if !Task.isCancelled { refreshTarget = nil } }
      do {
        while !Task.isCancelled, current === controller.session {
          let raw = try await target.call("status", using: service)
          guard !Task.isCancelled, current === controller.session else { return }
          let info = try service.decode(raw, as: MachineDisplaySession.self)
          guard info.id == target.id, let size = info.display else { return }
          let changed = display.width != size.width || display.height != size.height
          locked = info.locked == true
          controlAvailable = info.viewOnly == false && !locked
          let points = CGSize(width: size.width, height: size.height)
          let requested = current.requestedFit == points
          // The first new frame can arrive before the host commits the new
          // bounds, or vice versa. Never send clicks in the old coordinates.
          if controlAvailable, lease.controlling, current.displayChanges.isChanging { return }
          if controlAvailable, let fit = current.requestedFit, lease.controlling {
            let scaledShare = desktop.platform == "win32" && current.displayMode == "shared"
              && current.pictureMatchesAspect(of: fit)
            if !requested || (!current.hasPictureSize(fit) && !scaledShare) {
              // A new picture triggers its own check. If the host still reports
              // the old bounds, retry briefly instead of waiting for the 3s poll.
              if current.fitDeadline > ProcessInfo.processInfo.systemUptime {
                try await Task.sleep(for: .milliseconds(250))
                continue
              }
              current.requestedFit = nil
              release()
              failure = "The display changed size. Take control again once the picture matches."
            }
          }
          if ((changed && !requested) || !controlAvailable) && (lease.controlling || lease.busy) { release() }
          if changed { display = size }
          if requested { current.requestedFit = nil }
          current.remappingInput = false
          return
        }
      } catch {
        if resize, !Task.isCancelled {
          if lease.controlling || lease.busy { release() }
          failure = error.localizedDescription
        }
      }
    }
  }

  private func release() { lease.release(laneId: routingKey, using: service) }

  private func resetLocalViewerState() {
    refreshTarget?.cancel()
    refreshTarget = nil
    locked = false
    playing = false
    controlAvailable = false
    fileSend.controlEnded()
  }
}

/// Coalesce width and height from the same configuration. Rebuilding a
/// Combine subscription during a fold must not look like another resize.
private struct MachinePictureGeometry: View {
  @ObservedObject var session: MacDesktopLiveSession
  let changed: () -> Void

  var body: some View {
    let size = CGSize(width: session.pictureWidth ?? 0, height: session.pictureHeight ?? 0)
    Color.clear.onChange(of: size, initial: true) { _, next in
      if next.width > 0, next.height > 0 { changed() }
    }
  }
}

/// Observe the viewport independently of the video dimensions. A new video
/// configuration must never trigger another display change by itself.
private struct MachineDisplaySizing: View {
  @ObservedObject var session: MacDesktopLiveSession
  let target: MachineDesktopTarget
  let service: SyncService
  @ObservedObject var lease: MacDesktopControlHolder
  let active: Bool
  let windows: Bool
  let refresh: () -> Void
  let notice: (String) -> Void

  private struct Request: Equatable {
    let subscription: String
    let virtual: Bool
    let width, height: Int
  }

  private var request: Request? {
    guard active, lease.controlling, let id = session.displaySubscription, session.displayMode != nil,
          session.displayViewport.width > 0, session.displayViewport.height > 0 else { return nil }
    let size = MachineDesktopRoom(size: session.displayViewport, fold: nil).screenFit
    return Request(subscription: id, virtual: session.wantsVirtualDisplay, width: size.width, height: size.height)
  }

  var body: some View {
    let next = request
    Color.clear
      .onChange(of: session.displaySubscription, initial: true) { _, id in
        guard id != nil, session.wantsVirtualDisplay else { return }
        if session.displayMode == nil {
          notice(windows ? "Virtual Display isn’t available on this PC. Sharing the screen instead."
                         : "This Mac can’t confirm Virtual Display. Sharing its screen.")
        } else if session.displayMode == "shared" && !lease.controlling {
          notice("Sharing the screen. Take control to try Virtual Display.")
        }
      }
      .task(id: next) {
        guard let next else { return }
        // Coalesce the intermediate frames of a rotation. A later change
        // waits for the host even when SwiftUI cancels the previous task.
        do { try await Task.sleep(for: .milliseconds(160)) } catch { return }
        await session.displayChanges.perform {
          guard request == next else { return }
          await apply(next)
        }
      }
  }

  @MainActor
  private func apply(_ next: Request) async {
    let fit = CGSize(width: next.width, height: next.height)
    if next.virtual {
      if session.displayMode == "virtual" && session.hasPictureSize(fit)
          && session.requestedFit == nil { return }
      if session.requestedFit == fit && session.fitDeadline > ProcessInfo.processInfo.systemUptime { return }
    } else if session.displayMode == "shared" && (windows || session.requestedFit == nil) {
      return
    }
    var args: [String: Any] = [
      "subscriptionId": next.subscription, "controllerId": lease.token,
      "displayMode": next.virtual ? "virtual" : "shared"
    ]
    if next.virtual { args["fit"] = ["width": next.width, "height": next.height] }
    session.requestedFit = next.virtual ? fit : nil
    session.remappingInput = true
    do {
      let raw = try await target.call("streamSubscribe", args, using: service)
      guard session.displaySubscription == next.subscription else { return }
      let reply = try service.decode(raw, as: MacDesktopStreamSubscribeResult.self)
      session.displayMode = reply.displayMode
      session.fitDeadline = ProcessInfo.processInfo.systemUptime + 6
      // Wait for the actual Windows desktop bounds after switching modes.
      // An ultrawide screen may be encoded at half its desktop resolution.
      if windows, let width = reply.width, let height = reply.height, width > 0, height > 0 {
        session.requestedFit = CGSize(width: width, height: height)
      }
      if next.virtual && reply.displayMode != "virtual" {
        if !windows || reply.displayMode != "shared" { session.requestedFit = nil }
        if request == next {
          session.wantsVirtualDisplay = false
          notice("Virtual Display is unavailable on this monitor. Sharing the screen instead.")
        }
      }
    } catch {
      guard session.displaySubscription == next.subscription else { return }
      session.requestedFit = nil
      if request == next {
        session.wantsVirtualDisplay = session.displayMode == "virtual"
        notice("Couldn’t change the display. Check the connection and try again.")
      }
    }
    refresh()
  }
}
