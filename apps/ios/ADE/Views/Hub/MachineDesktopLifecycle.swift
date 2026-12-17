import Combine
import Foundation
import SwiftUI

/// Machine desktop remembers the person's last explicit input-mode choice in
/// its own preference key, defaulting to Touch on first control.
enum MachineDesktopInputPreference {
  static let storageKey = "ade.machineDesktop.inputMode"
  static let defaultMode: MacDesktopInputMode = .touch

  static func resolvedMode(storedRawValue: String) -> MacDesktopInputMode {
    MacDesktopInputMode(rawValue: storedRawValue) ?? defaultMode
  }
}

/// Scene states relevant to a remote machine desktop stream.
enum MachineDesktopSceneState: Equatable {
  case active
  case inactive
  case background

  init(_ phase: ScenePhase) {
    switch phase {
    case .active: self = .active
    case .inactive: self = .inactive
    case .background: self = .background
    @unknown default: self = .inactive
    }
  }
}

/// Which live socket carries commands and video for a machine desktop target.
enum MachineDesktopTransportRoute: Equatable {
  case disconnected
  case focused
  case fleet

  var isConnected: Bool { self != .disconnected }
}

/// One concrete lifecycle action emitted by `MachineDesktopStreamPolicy`.
enum MachineDesktopStreamAction: Equatable {
  case none
  /// Start or resume the single stream subscription on the current route.
  case start
  /// App entered background: release control and unsubscribe stream, while
  /// keeping the remote display running on the host.
  case pauseForBackground
  /// Underlying socket dropped: release control and clean up local stream state
  /// without tearing down the player view tree or stopping the host display.
  case handleDisconnect
  /// Live socket switched between focused and fleet connections: release
  /// control, re-register handlers on the new socket, and re-subscribe.
  case restartForRouteChange
}

/// Pure, deterministic stream lifecycle state machine for `MachineDesktopPlayer`.
///
/// Key invariants:
/// - Brief `.inactive` transitions (iPhone Duo fold/unfold, Control Center,
///   app switcher peek, system pickers/sheets) emit `.none` and preserve the
///   one live connection with zero reload.
/// - `.background` always emits `.pauseForBackground` (release control +
///   unsubscribe stream) without ending the remote display.
/// - Real disconnects emit `.handleDisconnect`; reconnects emit `.start`.
/// - Unrelated UI/pose/control changes are not inputs and never disrupt the stream.
struct MachineDesktopStreamPolicy: Equatable {
  private(set) var scene: MachineDesktopSceneState = .active
  private(set) var route: MachineDesktopTransportRoute = .disconnected
  private(set) var streamRunning = false
  private(set) var tornDown = false

  mutating func update(
    scene nextScene: MachineDesktopSceneState,
    route nextRoute: MachineDesktopTransportRoute
  ) -> MachineDesktopStreamAction {
    guard !tornDown else { return .none }
    let previousRoute = route
    scene = nextScene
    route = nextRoute

    if nextScene == .background {
      guard streamRunning else { return .none }
      streamRunning = false
      return .pauseForBackground
    }

    guard nextRoute.isConnected else {
      guard streamRunning else { return .none }
      streamRunning = false
      return .handleDisconnect
    }

    if streamRunning {
      if previousRoute.isConnected && previousRoute != nextRoute {
        return .restartForRouteChange
      }
      return .none
    }

    streamRunning = true
    return .start
  }

  /// Marks the stream as no longer running after a host-side encoder pause so a
  /// subsequent restart can re-subscribe cleanly.
  mutating func noteStreamStopped() {
    streamRunning = false
  }

  @discardableResult
  mutating func teardown() -> Bool {
    guard !tornDown else { return false }
    let wasRunning = streamRunning
    tornDown = true
    streamRunning = false
    return wasRunning
  }

  mutating func resetForAttach() {
    tornDown = false
    streamRunning = false
  }
}

/// Why the viewer is leaving or stopping a remote machine display.
enum MachineDesktopExitIntent: Equatable {
  /// Explicit Close (`×`): ends a temporary (`private`) display after
  /// protecting unsaved work; for a physical share, leaves only this viewer.
  case explicitClose
  /// Switching to the display chooser / another display: keeps the remote
  /// display running so it can be resumed.
  case switchDisplay
  /// App moved to the background: pauses stream and releases control, never
  /// ends the remote display.
  case background
  /// Explicit "Stop desktop" / "Stop sharing" from the actions menu.
  case stopDisplay
}

/// One open window reported by `machineDesktop.windows` on a private display.
struct MachineDesktopWindowInfo: Decodable, Equatable {
  let id: Int
  let appName: String?
  let title: String?
}

struct MachineDesktopUnsavedWorkPrompt: Equatable {
  let title: String
  let message: String
  let endActionTitle: String
  /// Non-nil on explicit Close of a temporary display so the person can leave
  /// the viewer without losing open work. Nil on explicit "Stop desktop" /
  /// "Stop sharing".
  let keepRunningActionTitle: String?
  let openApps: [String]
}

enum MachineDesktopCloseDecision: Equatable {
  /// Detach this viewer only; leave the host display or screen share running.
  case leaveViewerOnly
  /// End the temporary display immediately (confirmed empty — zero open windows).
  case endDisplayImmediately
  /// Confirm before ending so unsaved work is protected with clear actions.
  case confirmUnsavedWork(MachineDesktopUnsavedWorkPrompt)
}

/// Pure decision rules distinguishing explicit close of a temporary display
/// from backgrounding, switching displays, and stopping a physical share.
enum MachineDesktopClosePolicy {
  static func decide(
    isPrivate: Bool,
    intent: MachineDesktopExitIntent,
    hostConnected: Bool,
    windows: [MachineDesktopWindowInfo]?
  ) -> MachineDesktopCloseDecision {
    switch intent {
    case .background, .switchDisplay:
      return .leaveViewerOnly
    case .explicitClose:
      guard isPrivate, hostConnected else { return .leaveViewerOnly }
      if let windows, windows.isEmpty {
        return .endDisplayImmediately
      }
      let openApps = uniqueAppNames(from: windows)
      let message = unsavedWorkMessage(
        openApps: openApps,
        hasWindows: windows?.isEmpty == false,
        windowsKnown: windows != nil
      )
      return .confirmUnsavedWork(MachineDesktopUnsavedWorkPrompt(
        title: "Close temporary display?",
        message: message,
        endActionTitle: "End display",
        keepRunningActionTitle: "Keep running",
        openApps: openApps
      ))
    case .stopDisplay:
      if !isPrivate {
        return .confirmUnsavedWork(MachineDesktopUnsavedWorkPrompt(
          title: "Stop sharing for everyone?",
          message: "This ends the current share on every device. To leave just this viewer, use Close.",
          endActionTitle: "Stop sharing",
          keepRunningActionTitle: nil,
          openApps: []
        ))
      }
      let openApps = uniqueAppNames(from: windows)
      let message = unsavedWorkMessage(
        openApps: openApps,
        hasWindows: windows?.isEmpty == false,
        windowsKnown: windows != nil
      )
      return .confirmUnsavedWork(MachineDesktopUnsavedWorkPrompt(
        title: "End this temporary display?",
        message: message,
        endActionTitle: "End display",
        keepRunningActionTitle: nil,
        openApps: openApps
      ))
    }
  }

  static func uniqueAppNames(from windows: [MachineDesktopWindowInfo]?) -> [String] {
    guard let windows else { return [] }
    var seen: Set<String> = []
    var names: [String] = []
    for window in windows {
      let trimmed = window.appName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      guard !trimmed.isEmpty, seen.insert(trimmed).inserted else { continue }
      names.append(trimmed)
    }
    return names
  }

  static func unsavedWorkMessage(openApps: [String], hasWindows: Bool, windowsKnown: Bool) -> String {
    if openApps.count == 1, let only = openApps.first {
      return "\(only) will close and unsaved work may be lost."
    }
    if openApps.count > 1 {
      let listed = openApps.count > 3
        ? Array(openApps.prefix(2)) + ["\(openApps.count - 2) more apps"]
        : openApps
      let joined = "\(listed.dropLast().joined(separator: ", ")) and \(listed[listed.count - 1])"
      return "\(joined) will close and unsaved work may be lost."
    }
    if hasWindows {
      return "Open windows on this temporary display will close and unsaved work may be lost."
    }
    if windowsKnown {
      return "Apps on this temporary display may close. Save your work first."
    }
    return "Apps open on this temporary display may close and unsaved work may be lost."
  }
}

private struct MachineDesktopWindowsReply: Decodable {
  let windows: [MachineDesktopWindowInfo]
}

private struct MachineDesktopSessionStatusReply: Decodable {
  let sessionId: String
  let state: String
}

/// Owns the single `MacDesktopLiveSession` and transport lifecycle for one
/// `MachineDesktopPlayer` instance, decoupled from SwiftUI body re-evaluations
/// and `SyncMenuSafePublisher` holds.
@MainActor
final class MachineDesktopPlayerController: ObservableObject {
  let target: MachineDesktopTarget
  let isPrivate: Bool
  let name: String
  let routingKey: String
  let service: SyncService
  /// One persistent stream session for this player's lifetime so pose changes,
  /// brief `.inactive` transitions, and control toggles never rebuild the stage.
  let session: MacDesktopLiveSession

  @Published private(set) var hostConnected: Bool
  @Published private(set) var isBackgrounded = false
  @Published var closePrompt: MachineDesktopUnsavedWorkPrompt?
  @Published private(set) var closePromptIntent: MachineDesktopExitIntent?
  @Published private(set) var isBusy = false

  /// True while the player is in the foreground (active or briefly inactive)
  /// and the target machine's socket is live.
  var isStreamActive: Bool { !isBackgrounded && hostConnected }

  private var policy = MachineDesktopStreamPolicy()
  private var currentScene: MachineDesktopSceneState = .active
  private weak var lease: MacDesktopControlHolder?
  private weak var fleet: MachineFleet?
  private var onSessionEnded: (() -> Void)?
  private var cancellables: Set<AnyCancellable> = []
  private var attached = false
  private var stoppingByUser = false
  private var startTask: Task<Void, Never>?
  private var endedCheckTask: Task<Void, Never>?
  private var exitTask: Task<Void, Never>?

  init(target: MachineDesktopTarget, isPrivate: Bool, name: String, routingKey: String, service: SyncService) {
    self.target = target
    self.isPrivate = isPrivate
    self.name = name
    self.routingKey = routingKey
    self.service = service
    self.hostConnected = target.host.connected(service)
    let subscriptionId = workLiveStreamSubscriptionId(
      deviceId: service.deviceId,
      kind: "machine-desktop",
      laneId: target.id
    )
    self.session = MacDesktopLiveSession(
      laneId: routingKey,
      subscriptionId: subscriptionId,
      viewerLabel: MacDesktopLiveSession.defaultViewerLabel(),
      hostName: name,
      machineDesktop: target
    )
  }

  // MARK: - Lifecycle binding

  func attach(
    lease: MacDesktopControlHolder,
    fleet: MachineFleet,
    scenePhase: ScenePhase,
    onSessionEnded: @escaping () -> Void
  ) {
    self.lease = lease
    self.fleet = fleet
    self.onSessionEnded = onSessionEnded
    if policy.tornDown {
      policy.resetForAttach()
    }
    if !attached {
      attached = true
      service.$connectionState
        .removeDuplicates()
        .receive(on: DispatchQueue.main)
        .sink { [weak self] _ in self?.evaluateLifecycle() }
        .store(in: &cancellables)
      service.$activeHostProfile
        .receive(on: DispatchQueue.main)
        .sink { [weak self] _ in self?.evaluateLifecycle() }
        .store(in: &cancellables)
      fleet.$machines
        .receive(on: DispatchQueue.main)
        .sink { [weak self] _ in self?.evaluateLifecycle() }
        .store(in: &cancellables)
      session.$phase
        .removeDuplicates()
        .receive(on: DispatchQueue.main)
        .sink { [weak self] phase in self?.handleSessionPhase(phase) }
        .store(in: &cancellables)
    }
    scenePhaseChanged(scenePhase)
  }

  func scenePhaseChanged(_ phase: ScenePhase) {
    currentScene = MachineDesktopSceneState(phase)
    let backgrounded = currentScene == .background
    if isBackgrounded != backgrounded {
      isBackgrounded = backgrounded
    }
    evaluateLifecycle()
  }

  func reconnect() async {
    guard isStreamActive, !policy.tornDown else { return }
    await session.reconnect(using: service)
  }

  /// Detaches the local stream subscription and releases control without
  /// stopping the remote display on the host.
  func teardown() {
    // Switch display detaches before dismissing. The subsequent onDisappear
    // must not queue a second unsubscribe against a resumed subscription.
    guard !policy.tornDown else { return }
    startTask?.cancel()
    startTask = nil
    endedCheckTask?.cancel()
    endedCheckTask = nil
    exitTask?.cancel()
    exitTask = nil
    cancellables.removeAll()
    attached = false
    policy.teardown()
    releaseControl()
    session.stop(using: service)
  }

  // MARK: - Explicit close, switch display, and menu stop

  /// Explicit Close (`×`):
  /// - Physical share: leaves this viewer only.
  /// - Temporary (`private`) display: ends it cleanly when confirmed empty, or
  ///   asks to protect unsaved work with explicit End display / Keep running / Cancel.
  func requestClose(onDismiss: @escaping () -> Void, onFailure: @escaping (String) -> Void) {
    guard !isBusy else { return }
    let connected = currentRoute().isConnected
    if !isPrivate || !connected {
      teardown()
      onDismiss()
      return
    }
    isBusy = true
    exitTask?.cancel()
    exitTask = Task { [weak self] in
      guard let self else { return }
      let windows = await self.fetchOpenWindows()
      guard !Task.isCancelled else {
        self.isBusy = false
        return
      }
      self.isBusy = false
      let decision = MachineDesktopClosePolicy.decide(
        isPrivate: self.isPrivate,
        intent: .explicitClose,
        hostConnected: self.currentRoute().isConnected,
        windows: windows
      )
      switch decision {
      case .leaveViewerOnly:
        self.teardown()
        onDismiss()
      case .endDisplayImmediately:
        self.endDisplay(onFinished: onDismiss, onFailure: onFailure)
      case .confirmUnsavedWork(let prompt):
        self.closePromptIntent = .explicitClose
        self.closePrompt = prompt
      }
    }
  }

  /// Menu "Stop desktop" / "Stop sharing": queries open windows on a temporary
  /// display so the confirmation names open apps before ending it.
  func requestStopFromMenu() {
    guard !isBusy else { return }
    if !isPrivate {
      if case .confirmUnsavedWork(let prompt) = MachineDesktopClosePolicy.decide(
        isPrivate: false,
        intent: .stopDisplay,
        hostConnected: currentRoute().isConnected,
        windows: nil
      ) {
        closePromptIntent = .stopDisplay
        closePrompt = prompt
      }
      return
    }
    isBusy = true
    exitTask?.cancel()
    exitTask = Task { [weak self] in
      guard let self else { return }
      let windows = await self.fetchOpenWindows()
      guard !Task.isCancelled else {
        self.isBusy = false
        return
      }
      self.isBusy = false
      if case .confirmUnsavedWork(let prompt) = MachineDesktopClosePolicy.decide(
        isPrivate: true,
        intent: .stopDisplay,
        hostConnected: self.currentRoute().isConnected,
        windows: windows
      ) {
        self.closePromptIntent = .stopDisplay
        self.closePrompt = prompt
      }
    }
  }

  func confirmEndDisplay(
    onClosed: @escaping () -> Void,
    onStopped: @escaping () -> Void,
    onFailure: @escaping (String) -> Void
  ) {
    let intent = closePromptIntent ?? .stopDisplay
    closePrompt = nil
    closePromptIntent = nil
    let finish = intent == .explicitClose ? onClosed : onStopped
    endDisplay(onFinished: finish, onFailure: onFailure)
  }

  func confirmKeepRunning(onDismiss: @escaping () -> Void) {
    closePrompt = nil
    closePromptIntent = nil
    teardown()
    onDismiss()
  }

  func dismissClosePrompt() {
    closePrompt = nil
    closePromptIntent = nil
  }

  /// Leaves the viewer back to the display chooser without ending the display
  /// on the host so the person can switch displays or resume later.
  func switchDisplay(onSwitch: @escaping () -> Void) {
    guard !isBusy else { return }
    closePrompt = nil
    closePromptIntent = nil
    teardown()
    onSwitch()
  }

  // MARK: - Internals

  private func currentRoute() -> MachineDesktopTransportRoute {
    if target.host.key == service.focusedMachineKey {
      return service.connectionState == .connected ? .focused : .disconnected
    }
    if let fleet {
      return fleet.isLive(target.host.key) ? .fleet : .disconnected
    }
    return target.host.connected(service) ? .fleet : .disconnected
  }

  private func evaluateLifecycle() {
    let route = currentRoute()
    if hostConnected != route.isConnected {
      hostConnected = route.isConnected
    }
    let action = policy.update(scene: currentScene, route: route)
    switch action {
    case .none:
      return
    case .start:
      startStream(forceRestart: false)
    case .pauseForBackground:
      startTask?.cancel()
      startTask = nil
      endedCheckTask?.cancel()
      endedCheckTask = nil
      releaseControl()
      session.stop(using: service)
    case .handleDisconnect:
      startTask?.cancel()
      startTask = nil
      endedCheckTask?.cancel()
      endedCheckTask = nil
      releaseControl()
      session.markDisconnected(using: service)
    case .restartForRouteChange:
      startTask?.cancel()
      startTask = nil
      endedCheckTask?.cancel()
      endedCheckTask = nil
      releaseControl()
      session.markDisconnected(using: service)
      startStream(forceRestart: true)
    }
  }

  private func startStream(forceRestart: Bool) {
    startTask?.cancel()
    startTask = Task { [weak self] in
      guard let self else { return }
      if forceRestart {
        await self.session.start(using: self.service)
      } else {
        await self.session.ensureStarted(using: self.service)
      }
    }
  }

  private func handleSessionPhase(_ phase: MacDesktopLiveSession.Phase) {
    guard case .ended(let reason, _) = phase else { return }
    guard !stoppingByUser, !policy.tornDown else { return }
    if reason == "display_destroyed" || reason == "target_lost" || reason == "revoked" {
      finishHostEnded()
      return
    }
    // `stopped` can come from an encoder pause while the display session itself
    // is still running. Verify with the host before kicking the viewer back;
    // transient transport failures must never dismiss an active viewer.
    endedCheckTask?.cancel()
    endedCheckTask = Task { [weak self] in
      guard let self else { return }
      do {
        let raw = try await self.target.call("status", using: self.service)
        guard !Task.isCancelled, !self.stoppingByUser, !self.policy.tornDown else { return }
        let reply = try self.service.decode(raw, as: MachineDesktopSessionStatusReply.self)
        if reply.sessionId == self.target.id, reply.state == "running" {
          self.policy.noteStreamStopped()
          if self.isStreamActive {
            self.evaluateLifecycle()
          }
          return
        }
        self.finishHostEnded()
      } catch {
        guard !Task.isCancelled, !self.stoppingByUser, !self.policy.tornDown else { return }
        let code = (error as NSError).userInfo["ADEErrorCode"] as? String
        if code == "MACHINE_DESKTOP_SESSION_NOT_FOUND" {
          self.finishHostEnded()
          return
        }
        // Transient RPC/network failure: keep the viewer mounted and let
        // stream policy restart once connected.
        self.policy.noteStreamStopped()
        if self.isStreamActive {
          self.evaluateLifecycle()
        }
      }
    }
  }

  private func finishHostEnded() {
    let notify = onSessionEnded
    teardown()
    notify?()
  }

  private func endDisplay(onFinished: @escaping () -> Void, onFailure: @escaping (String) -> Void) {
    guard !isBusy else { return }
    isBusy = true
    stoppingByUser = true
    releaseControl()
    exitTask?.cancel()
    exitTask = Task { [weak self] in
      guard let self else { return }
      defer { self.isBusy = false }
      do {
        _ = try await self.target.call("stop", using: self.service)
        guard !Task.isCancelled else { return }
        self.teardown()
        onFinished()
      } catch {
        guard !Task.isCancelled else { return }
        let code = (error as NSError).userInfo["ADEErrorCode"] as? String
        if code == "MACHINE_DESKTOP_SESSION_NOT_FOUND" {
          self.teardown()
          onFinished()
          return
        }
        self.stoppingByUser = false
        onFailure(error.localizedDescription)
      }
    }
  }

  private func fetchOpenWindows() async -> [MachineDesktopWindowInfo]? {
    guard currentRoute().isConnected else { return nil }
    let target = target
    let service = service
    return await withTaskGroup(of: [MachineDesktopWindowInfo]?.self) { group in
      group.addTask { @MainActor in
        do {
          let raw = try await target.call("windows", using: service)
          return try service.decode(raw, as: MachineDesktopWindowsReply.self).windows
        } catch {
          return nil
        }
      }
      group.addTask {
        try? await Task.sleep(for: .seconds(2))
        return nil
      }
      let first = await group.next() ?? nil
      group.cancelAll()
      return first
    }
  }

  private func releaseControl() {
    lease?.release(laneId: routingKey, using: service)
  }
}
