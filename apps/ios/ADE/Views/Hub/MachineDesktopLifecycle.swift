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
  /// keeping the remote display running on the host and the last picture here.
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

/// Cancelling a SwiftUI task cannot undo a display switch already sent to
/// the Mac. Finish that call, then let only the still-current layout proceed.
/// A second request can arrive before the first status or video update.
@MainActor
final class MachineDesktopDisplayChanges {
  private var active: Task<Void, Never>?
  var isChanging: Bool { active != nil }

  func perform(_ change: @escaping @MainActor () async -> Void) async {
    while let previous = active {
      await previous.value
    }
    guard !Task.isCancelled else { return }
    let task = Task { @MainActor in
      defer { self.active = nil }
      await change()
    }
    active = task
    await task.value
  }
}

/// Why the viewer is leaving or stopping a remote machine display.
enum MachineDesktopExitIntent: Equatable {
  /// Close protects unsaved work on temporary displays. Stop disconnects
  /// this viewer and ends a physical share when the last viewer leaves.
  case explicitClose
  /// App moved to the background: pauses stream and releases control, never
  /// ends the remote display.
  case background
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
  let keepRunningActionTitle: String?
  let openApps: [String]
}

enum MachineDesktopCloseDecision: Equatable {
  /// Detach without ending the display for other viewers.
  case leaveViewerOnly
  /// Confirm before ending so unsaved work is protected with clear actions.
  case confirmUnsavedWork(MachineDesktopUnsavedWorkPrompt)
}

/// Pure decision rules distinguishing explicit close of a temporary display
/// from backgrounding and disconnecting a viewer from a physical share.
enum MachineDesktopClosePolicy {
  static func decide(
    isPrivate: Bool,
    intent: MachineDesktopExitIntent,
    hostConnected: Bool,
    windows: [MachineDesktopWindowInfo]?
  ) -> MachineDesktopCloseDecision {
    switch intent {
    case .background:
      return .leaveViewerOnly
    case .explicitClose:
      guard isPrivate, hostConnected else { return .leaveViewerOnly }
      // The window list is only a point-in-time snapshot and headless seats can
      // hold unsaved work without visible windows. Always confirm before ending.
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

  init(target: MachineDesktopTarget, desktop: MachineDisplaySession, name: String, routingKey: String, service: SyncService) {
    self.target = target
    self.isPrivate = desktop.kind == "private"
    self.name = name
    self.routingKey = routingKey
    self.service = service
    self.hostConnected = target.host.connected(service)
    // A closed player may still have an unsubscribe in flight on this socket.
    self.session = MacDesktopLiveSession(
      laneId: routingKey,
      subscriptionId: UUID().uuidString,
      viewerLabel: MacDesktopLiveSession.defaultViewerLabel(),
      hostName: name,
      machineDesktop: target
    )
    // Windows shares the selected monitor as-is. Preserve an already-fitted
    // virtual display when joining so taking control does not tear it down.
    if desktop.platform == "win32" { session.wantsVirtualDisplay = desktop.displayMode == "virtual" }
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
    endedCheckTask?.cancel()
    await session.reconnect(using: service)
  }

  /// Detach locally. Only an explicit Stop asks the host to end the last physical share.
  func teardown(endIfLast: Bool = false) {
    // Stop detaches before dismissing. The subsequent onDisappear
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
    session.stop(using: service, endIfLast: endIfLast)
  }

  // MARK: - Disconnect or close a temporary display

  /// Explicit Stop or Close:
  /// - Physical share: ends the share if connected and last to leave.
  /// - Connected temporary (`private`) display: fetches open window names when
  ///   available and always asks to protect unsaved work with explicit
  ///   End display / Keep running / Cancel actions.
  func requestClose(onDismiss: @escaping () -> Void) {
    guard !isBusy else { return }
    let connected = currentRoute().isConnected
    if !isPrivate || !connected {
      teardown(endIfLast: !isPrivate && connected)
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
      case .confirmUnsavedWork(let prompt):
        self.closePrompt = prompt
      }
    }
  }

  func confirmEndDisplay(
    onClosed: @escaping () -> Void,
    onFailure: @escaping (String) -> Void
  ) {
    closePrompt = nil
    endDisplay(onFinished: onClosed, onFailure: onFailure)
  }

  func confirmKeepRunning(onDismiss: @escaping () -> Void) {
    closePrompt = nil
    teardown()
    onDismiss()
  }

  func dismissClosePrompt() {
    closePrompt = nil
  }

  // MARK: - Internals

  private func currentRoute() -> MachineDesktopTransportRoute {
    if target.host.key == service.focusedMachineKey {
      return service.connectionState == .connected ? .focused : .disconnected
    }
    if let fleet {
      return fleet.hasLink(target.host.key) ? .fleet : .disconnected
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
      session.pause(using: service)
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
    guard phase == session.phase, case .ended(let reason, let message) = phase else { return }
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
          self.session.recoverStoppedStream(message)
          return
        }
        self.finishHostEnded()
      } catch {
        guard !Task.isCancelled, !self.stoppingByUser, !self.policy.tornDown else { return }
        let code = (error as NSError).userInfo["ADEErrorCode"] as? String
        switch code {
        case "MACHINE_DESKTOP_SESSION_NOT_FOUND", "MACHINE_DESKTOP_PHYSICAL_NOT_ALLOWED",
             "MACHINE_DESKTOP_PHYSICAL_UNSUPPORTED", "forbidden_command":
          self.finishHostEnded()
        default:
          self.session.recoverStoppedStream(error.localizedDescription)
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
    guard isPrivate, !isBusy else { return }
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
    do {
      let raw = try await target.call("windows", using: service)
      return try service.decode(raw, as: MachineDesktopWindowsReply.self).windows
    } catch {
      return nil
    }
  }

  private func releaseControl() {
    lease?.release(laneId: routingKey, using: service)
  }
}
