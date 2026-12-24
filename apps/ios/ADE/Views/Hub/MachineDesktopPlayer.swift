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
  let onStopped: () -> Void
  let close: () -> Void
  #if DEBUG
  let preview: MachineDesktopPlayerPreview?
  @StateObject private var previewSession: MacDesktopLiveSession
  @State private var previewControlling: Bool
  @State private var previewInputMode: MacDesktopInputMode
  @State private var previewClosePrompt: MachineDesktopUnsavedWorkPrompt?
  @State private var previewCloseIntent: MachineDesktopExitIntent?
  @State private var previewNotice: String?
  #endif

  @StateObject private var lease: MacDesktopControlHolder
  @StateObject private var controller: MachineDesktopPlayerController
  @StateObject private var fileSend = MachineDesktopFileSend()
  @Environment(\.scenePhase) private var phase
  @Environment(\.duoLayout) private var duo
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
  @State private var railDeckHidden = false
  @State private var railShortcutsOpen = false

  init(
    target: MachineDesktopTarget,
    name: String,
    desktop: MachineDisplaySession,
    display: MachineDisplaySession.Display,
    fileLimits: MachineDesktopFileLimits?,
    service: SyncService,
    onStopped: @escaping () -> Void,
    close: @escaping () -> Void
  ) {
    self.target = target
    self.name = name
    self.desktop = desktop
    _display = State(initialValue: display)
    self.fileLimits = fileLimits
    self.service = service
    self.onStopped = onStopped
    self.close = close
    let routingKey = workRemoteLaneId(machineKey: target.host.key, laneId: target.id)
    _lease = StateObject(wrappedValue: MacDesktopControlHolder(machineDesktop: target))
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
    onStopped: @escaping () -> Void,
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
    self.onStopped = onStopped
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

  /// True on iPhone Duo surfaces with a dedicated right safe gutter (inner
  /// flat/book landscape, cover upright, cover landscape). False on laptop fold
  /// and non-Duo iPhones/iPads.
  private func usesVerticalRightRail(size: CGSize, safe: EdgeInsets) -> Bool {
    guard !duo.fold.isStacked, safe.trailing >= 44 else { return false }
    return duo.hasFold || size.height >= size.width || safe.leading < 20
  }

  /// Vertical clearance inside the right rail so buttons never touch the
  /// Duo's clock or Wi-Fi ring.
  private func railClockClearance(size: CGSize, safe: EdgeInsets) -> CGFloat {
    if size.height < 480 && size.width > size.height {
      return max(6, safe.top)
    }
    if !duo.hasFold && size.height > size.width {
      return min(182, (size.height * 0.275).rounded())
    }
    return min(132, max(116, (size.height * 0.18).rounded()))
  }

  var body: some View {
    GeometryReader { root in
      let safe = root.safeAreaInsets
      let totalSize = CGSize(
        width: root.size.width + safe.leading + safe.trailing,
        height: root.size.height + safe.top + safe.bottom
      )
      let rightRail = usesVerticalRightRail(size: totalSize, safe: safe)
      ZStack {
        Color.black.ignoresSafeArea()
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
        // The Duo rail already keeps the controls out of the system bar.
        // Extend the pad to the bottom edge, still respecting the keyboard.
        .ignoresSafeArea(.container, edges: rightRail || duo.fold.isStacked ? .all : [.top, .leading, .trailing])
      }
    }
    .preferredColorScheme(.dark)
    .statusBarHidden(duo.fold.isStacked)
    .persistentSystemOverlays(duo.fold.isStacked ? .hidden : .automatic)
    .onAppear {
      guard !isPreview else { return }
      controller.attach(lease: lease, fleet: fleet, scenePhase: phase) {
        install?.cancel()
        resetLocalViewerState()
        onStopped()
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
        .overlay {
          if !isPreview {
            MacDesktopViewerStatusOverlay(session: controller.session, hostError: nil) {
              Task { await controller.reconnect() }
            }
          }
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
        .onReceive(controller.session.$pictureWidth.combineLatest(controller.session.$pictureHeight)
          .removeDuplicates { $0.0 == $1.0 && $0.1 == $1.1 }) { width, height in
            guard !isPreview, desktop.kind == "physical", width != nil, height != nil else { return }
            refreshGeometry(controller.session)
        }

      if !rightRail && !chromeInControlHalf && !isControlling && isPlaying && canControl {
        Button { takeControl() } label: {
          HStack(spacing: 6) {
            Image(systemName: "hand.point.up.left.fill")
              .font(.system(size: 13, weight: .semibold))
            Text(lease.busy ? "Taking control…" : "Take control")
              .font(.caption.weight(.semibold))
          }
          .foregroundStyle(.white)
          .padding(.horizontal, 16)
          .frame(height: 36)
          .background(ADEColor.accent.opacity(0.92), in: Capsule())
        }
        .buttonStyle(.plain)
        .disabled(lease.busy || actionBusy)
        .padding(.bottom, 12)
        .accessibilityIdentifier("MachineDesktopPlayer.BottomTakeControl")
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
      hidesTouchDock: rightRail,
      railHandlesChrome: rightRail,
      externalKeyboardOn: $railKeyboardOn,
      externalDeckHidden: $railDeckHidden,
      externalShortcutsOpen: $railShortcutsOpen,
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
      hidesTouchDock: rightRail,
      railHandlesChrome: rightRail,
      externalKeyboardOn: $railKeyboardOn,
      externalDeckHidden: $railDeckHidden,
      externalShortcutsOpen: $railShortcutsOpen,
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
    let isTouch = inputMode.wrappedValue == .touch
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
      isTouchMode: isTouch,
      isBookFold: isBook,
      keyboardOn: railKeyboardOn,
      deckHidden: railDeckHidden,
      onClose: { handleClose() },
      onSwitchDisplay: { handleSwitchDisplay() },
      onTakeControl: { takeControl() },
      onStopControl: { stopControl() },
      onToggleInputMode: {
        withAnimation(.spring(response: 0.28, dampingFraction: 0.88)) {
          inputMode.wrappedValue = isTouch ? .trackpad : .touch
          if isTouch { railDeckHidden = false }
        }
      },
      onToggleKeyboard: { railKeyboardOn.toggle() },
      onOpenShortcuts: { railShortcutsOpen = true },
      onToggleDeckHidden: {
        if !railDeckHidden { railKeyboardOn = false }
        withAnimation(.spring(response: 0.30, dampingFraction: 0.88)) { railDeckHidden.toggle() }
      },
      onSendFile: { triggerFileSend() },
      onOpenApp: { handleOpenApp($0) },
      onStopFromMenu: { handleStopFromMenu() }
    )
  }

  private func verticalActionRail(safe: EdgeInsets, totalSize: CGSize) -> some View {
    let topPad = railClockClearance(size: totalSize, safe: safe)
    return MachineDesktopVerticalRail(
      model: chromeModel,
      topPad: topPad,
      availableHeight: max(0, totalSize.height - topPad - safe.bottom),
      isLandscape: totalSize.width > totalSize.height
    )
  }

  private var laptopControlStrip: some View {
    MachineDesktopLaptopStrip(model: chromeModel)
  }

  private func chromeBar(inControlHalf: Bool, safe: EdgeInsets) -> some View {
    MachineDesktopHorizontalBar(
      model: chromeModel,
      topPad: duo.fold.isStacked ? 0 : safe.top,
      leadingPad: inControlHalf ? 10 : max(10, safe.leading),
      trailingPad: max(10, safe.trailing)
    )
  }

  // MARK: - Watching half (folded Duo while watching)

  private var watchingHalfPanel: some View {
    VStack(spacing: 14) {
      Spacer(minLength: 0)
      VStack(spacing: 4) {
        Text(isLocked ? "\(name) is locked" : isPlaying ? "Watching \(displayTitle)" : displayTitle)
          .font(.headline)
          .foregroundStyle(.white)
        Text(isLocked
             ? "Unlock \(name) to control it from this device."
             : isPlaying ? "Take control to use touch, trackpad, and keyboard." : "Waiting for the picture…")
          .font(.subheadline)
          .foregroundStyle(.white.opacity(0.62))
          .multilineTextAlignment(.center)
      }
      .padding(.horizontal, 24)

      HStack(spacing: 10) {
        if canControl && isPlaying {
          Button { takeControl() } label: {
            Label(lease.busy ? "Taking control…" : "Take control", systemImage: "hand.point.up.left.fill")
              .font(.subheadline.weight(.semibold))
              .foregroundStyle(.white)
              .padding(.horizontal, 18)
              .frame(height: 44)
              .background(ADEColor.accent, in: Capsule())
          }
          .buttonStyle(.plain)
          .disabled(lease.busy || actionBusy)
        }
        Button { handleSwitchDisplay() } label: {
          Label("Switch display", systemImage: "rectangle.on.rectangle")
            .font(.subheadline.weight(.medium))
            .foregroundStyle(.white.opacity(0.9))
            .padding(.horizontal, 16)
            .frame(height: 44)
            .background(Color.white.opacity(0.10), in: Capsule())
        }
        .buttonStyle(.plain)
        .disabled(closeBusy)
      }
      Spacer(minLength: 0)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(Color(red: 0.075, green: 0.078, blue: 0.086))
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
        previewCloseIntent = .explicitClose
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

  private func handleSwitchDisplay() {
    #if DEBUG
    if isPreview {
      onStopped()
      return
    }
    #endif
    controller.switchDisplay {
      install?.cancel()
      resetLocalViewerState()
      onStopped()
    }
  }

  private func handleStopFromMenu() {
    #if DEBUG
    if let preview {
      if case .confirmUnsavedWork(let prompt) = MachineDesktopClosePolicy.decide(
        isPrivate: isTemporaryDisplay,
        intent: .stopDisplay,
        hostConnected: true,
        windows: preview.openWindows
      ) {
        previewCloseIntent = .stopDisplay
        previewClosePrompt = prompt
      }
      return
    }
    #endif
    controller.requestStopFromMenu()
  }

  private func confirmEndDisplay() {
    #if DEBUG
    if isPreview {
      let intent = previewCloseIntent ?? .stopDisplay
      previewClosePrompt = nil
      previewCloseIntent = nil
      if intent == .explicitClose { close() } else { onStopped() }
      return
    }
    #endif
    controller.confirmEndDisplay(
      onClosed: { install?.cancel(); resetLocalViewerState(); close() },
      onStopped: { install?.cancel(); resetLocalViewerState(); onStopped() },
      onFailure: { failure = $0 }
    )
  }

  private func confirmKeepRunning() {
    #if DEBUG
    if isPreview {
      previewClosePrompt = nil
      previewCloseIntent = nil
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
      previewCloseIntent = nil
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
      if lease.controlling || lease.busy { release() }
    }
    refreshTarget = Task {
      defer { if !Task.isCancelled { refreshTarget = nil } }
      do {
        let raw = try await target.call("status", using: service)
        guard !Task.isCancelled, current === controller.session else { return }
        let info = try service.decode(raw, as: MachineDisplaySession.self)
        guard info.id == target.id, let size = info.display else { return }
        let changed = display.width != size.width || display.height != size.height
        locked = info.locked == true
        controlAvailable = info.viewOnly == false && !locked
        if (changed || !controlAvailable) && (lease.controlling || lease.busy) { release() }
        if changed { display = size }
      } catch {
        if resize, !Task.isCancelled { failure = error.localizedDescription }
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
