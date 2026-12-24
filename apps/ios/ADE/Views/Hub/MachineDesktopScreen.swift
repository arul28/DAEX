import SwiftUI

/// A desktop belongs to a computer. There is no project routing or offline
/// queue on this path, even when the person switches projects mid-session.
struct MachineDesktopHost: Hashable {
  let key: String

  /// The socket is up this instant: what a stream starts and stops by.
  @MainActor
  func connected(_ service: SyncService) -> Bool {
    if key == service.focusedMachineKey { return service.canSendLiveRequests() }
    return service.machineFleet?.hasLink(key) == true
  }

  /// Whether a call may go out: one made while the computer is dialed again
  /// after a return to the app waits for that dial.
  @MainActor
  private func canAsk(_ service: SyncService) -> Bool {
    if key == service.focusedMachineKey { return service.canAskForLiveRequests() }
    return service.machineFleet?.isLive(key) == true
  }

  @MainActor
  func supported(_ service: SyncService) -> Bool {
    if key == service.focusedMachineKey { return service.supportsMachineDesktop }
    return service.machineFleet?.connection(for: key)?.supportsMachineDesktop == true
  }

  @MainActor
  func call(_ operation: String, _ args: [String: Any] = [:], using service: SyncService) async throws -> Any {
    let action = "machineDesktop.\(operation)"
    // An install runs apt-get update, the packages, then a browser on the
    // computer, each allowed 10 minutes there: wait for all three.
    let installs = operation == "setup"
      && args["allowPrompt"] as? Bool == true
      && args["kind"] as? String != "physical"
    // The Windows helper types one character at a time and waits up to 120 s.
    // Keep the input queue waiting for that call before sending the next key.
    let typing = operation == "input" && (args["call"] as? [String: Any])?["kind"] as? String == "type"
    let timeout: UInt64
    switch operation {
    case "windows": timeout = 2_000_000_000 // Close must offer Keep running even on a slow host.
    case "streamUnsubscribe": timeout = 1_500_000_000
    default: timeout = installs ? 1_860_000_000_000 : (operation == "start" || typing) ? 150_000_000_000 : 20_000_000_000
    }
    guard canAsk(service) else { throw DesktopFailure("Reconnect to this computer to continue.") }
    if key != service.focusedMachineKey {
      guard let connection = service.machineFleet?.connection(for: key) else {
        throw DesktopFailure("This computer disconnected.")
      }
      return try await connection.sendCommand(
        action: action, args: args, projectId: nil, projectRootPath: nil, timeoutNanoseconds: timeout
      )
    }
    return try await service.sendCommand(
      action: action, args: args, disconnectOnTimeout: false, timeoutNanoseconds: timeout,
      fallbackToActiveProjectScope: false, attemptedLiveFailurePolicy: .preserveForManualRetry,
      queueWhenOffline: false
    )
  }

  /// Linux only. `install: false` reports what is missing and changes
  /// nothing. `install: true` needs the person's yes first.
  @MainActor
  fileprivate func setUp(install: Bool, using service: SyncService) async throws -> MachineDesktopSetup {
    let raw = try await call("setup", ["allowPrompt": install], using: service)
    return try service.decode(raw, as: MachineDesktopSetup.self)
  }

  /// macOS physical screen permission prompt (`screenRecording` or `accessibility`).
  /// Called only on explicit user tap; returns the updated physical capability.
  @MainActor
  func requestPhysicalPermission(
    _ permission: MachinePhysicalPermission,
    using service: SyncService
  ) async throws -> MachineDisplayOptions.Availability {
    let raw = try await call("setup", [
      "kind": "physical",
      "allowPrompt": true,
      "permission": permission.rawValue
    ], using: service)
    return try service.decode(raw, as: MachineDisplayOptions.Availability.self)
  }
}

private struct MachineDesktopSetup: Decodable {
  let installed: Bool
  /// The computer cannot finish alone (sudo wants a password, for example).
  let needsUser: Bool?
  let command, message: String?
  /// A report only. Absent from an older computer.
  let browserMissing: Bool?
}

private struct DesktopFailure: LocalizedError {
  let errorDescription: String?
  init(_ message: String) { errorDescription = message }
}

struct MachineDesktopTarget: Hashable {
  let host: MachineDesktopHost
  let id: String

  @MainActor
  func call(_ action: String, _ args: [String: Any] = [:], using service: SyncService) async throws -> Any {
    var payload = args
    payload["sessionId"] = id
    return try await host.call(action, payload, using: service)
  }

  @MainActor
  func subscribe(_ subscription: String, using service: SyncService) async throws -> MacDesktopStreamSubscribeResult {
    let raw = try await call("streamSubscribe", [
      "subscriptionId": subscription, "acknowledgements": true, "highRefresh": true,
      "viewerLabel": MacDesktopLiveSession.defaultViewerLabel()
    ], using: service)
    return try service.decode(raw, as: MacDesktopStreamSubscribeResult.self)
  }

  @MainActor
  func unsubscribe(_ subscription: String, using service: SyncService, endIfLast: Bool = false) async {
    _ = try? await call("streamUnsubscribe", ["subscriptionId": subscription, "endIfLast": endIfLast], using: service)
  }

  @MainActor
  func take(_ token: String, using service: SyncService) async throws {
    let raw = try await call("takeControl", [
      "controllerId": token, "controllerLabel": MacDesktopLiveSession.defaultViewerLabel()
    ], using: service)
    guard (raw as? [String: Any])?["holderIsYou"] as? Bool == true else {
      throw DesktopFailure("Another device has control.")
    }
  }

  @MainActor
  func renew(_ token: String, using service: SyncService) async throws -> Bool {
    let raw = try await call("renewLease", ["controllerId": token], using: service)
    return (raw as? [String: Any])?["holderIsYou"] as? Bool == true
  }

  @MainActor
  func release(_ token: String, using service: SyncService) async {
    _ = try? await call("returnControl", ["controllerId": token], using: service)
  }

  @MainActor
  func input(_ event: [String: Any], using service: SyncService) async throws -> (elapsed: Double, finished: Double?)? {
    guard let kind = event["kind"] as? String, var args = event["args"] as? [String: Any] else {
      throw DesktopFailure("Unrecognized input.")
    }
    for key in ["laneId", "mode", "silent"] { args.removeValue(forKey: key) }
    let reply = try await call("input", ["call": ["kind": kind, "args": args], "timing": true], using: service)
    guard let values = reply as? [String: Any], let elapsed = values["hostInputMs"] as? NSNumber else { return nil }
    return (elapsed.doubleValue, (values["hostFinishedMs"] as? NSNumber)?.doubleValue)
  }
}

struct MachineDisplaySession: Decodable, Identifiable {
  struct Display: Decodable { let width, height: Int }
  struct Target: Decodable { let type: String; let id: Int }
  let sessionId, kind, label, state, platform: String
  let display: Display?
  let viewOnly, locked: Bool?
  var target: Target? = nil
  var id: String { sessionId }
}

enum MachinePhysicalPermission: String, Equatable, Hashable {
  case screenRecording
  case accessibility

  var displayName: String {
    switch self {
    case .screenRecording: return "Screen Recording"
    case .accessibility: return "Accessibility"
    }
  }
}

struct MachineDisplayOptions: Decodable {
  struct Availability: Decodable {
    let supported: Bool
    let reason: String?
    let enabled, control, setupRequired, fitSupported: Bool?
    var liveFitSupported: Bool? = nil
    let targets: [String]?
    var missingPermissions: [String]? = nil
    var canRequestPermissions: Bool? = nil
    /// This computer takes a file from this phone.
    var sendFile: MachineDesktopFileLimits? = nil

    var missingPhysicalPermissions: [MachinePhysicalPermission] {
      (missingPermissions ?? []).compactMap(MachinePhysicalPermission.init(rawValue:))
    }

    var needsScreenRecording: Bool {
      missingPhysicalPermissions.contains(.screenRecording)
    }

    var needsAccessibility: Bool {
      missingPhysicalPermissions.contains(.accessibility)
    }

    var isLocked: Bool {
      reason?.localizedCaseInsensitiveContains("locked") == true
    }

    /// Screen Recording blocks viewing; when only Accessibility is missing,
    /// viewing stays allowed. Legacy hosts fall back to `setupRequired`.
    var blocksPhysicalViewing: Bool {
      if needsScreenRecording { return true }
      if needsAccessibility { return false }
      return setupRequired == true
    }

    /// Offered only on Mac when the host supports prompting for this missing
    /// permission and sharing has not been explicitly revoked (`enabled == false`).
    func requestablePermission(
      for permission: MachinePhysicalPermission,
      platform: SettingsMachinePlatform
    ) -> MachinePhysicalPermission? {
      guard platform == .mac,
            supported,
            enabled == true,
            canRequestPermissions == true,
            !isLocked,
            missingPhysicalPermissions.contains(permission) else {
        return nil
      }
      return permission
    }

    func isPermissionSatisfied(
      _ permission: MachinePhysicalPermission,
      platform: SettingsMachinePlatform
    ) -> Bool {
      guard platform == .mac, supported, enabled == true, !isLocked else { return false }
      switch permission {
      case .screenRecording:
        return !blocksPhysicalViewing
      case .accessibility:
        return !needsAccessibility && control == true
      }
    }
  }
  let platform: String?
  let sessions: [MachineDisplaySession]
  let maxSessions: Int
  let idleTimeoutMs: Int
  let `private`, physical: Availability

  // The host can also advertise a private Windows seat for other clients.
  // On the phone, Windows always means sharing a connected screen.
  func viewerSessions(on platform: SettingsMachinePlatform) -> [MachineDisplaySession] {
    platform == .windows ? sessions.filter { $0.kind == "physical" } : sessions
  }

  func replacingPhysical(_ next: Availability) -> MachineDisplayOptions {
    MachineDisplayOptions(
      platform: platform,
      sessions: sessions,
      maxSessions: maxSessions,
      idleTimeoutMs: idleTimeoutMs,
      private: `private`,
      physical: next
    )
  }

  /// What the extra/temporary display action can do now.
  enum PrivateState: Equatable {
    case ready
    /// Linux can install what is missing, after the person agrees.
    case needsSetup
    /// Only a person at the computer can clear it.
    case blocked(String)
  }

  var privateState: PrivateState {
    let reason = `private`.reason?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard `private`.supported else {
      return .blocked(reason.isEmpty ? "Temporary displays are unavailable on this computer." : reason)
    }
    if `private`.setupRequired == true {
      // The Linux reason is written for an agent, so the row uses its own words.
      if platform == "linux" { return .needsSetup }
      return .blocked(reason.isEmpty ? "Finish setup at this computer first." : reason)
    }
    return reason.isEmpty ? .ready : .blocked(reason)
  }

  var resolutions: [String] {
    (`private`.fitSupported == true ? ["fit"] : []) + ["1080p", "1440p"]
  }

  func preferredResolution(_ pick: String? = nil) -> String {
    let choices = resolutions
    return pick.flatMap { choices.contains($0) ? $0 : nil } ?? choices[0]
  }
}

/// The space a desktop gets on this device, and the desktop size that reads
/// best in it while the trackpad is up.
struct MachineDesktopRoom: Equatable {
  /// The safe area, which is what the takeover stage lays out in.
  var size: CGSize = .zero
  /// The active fold, in the same space.
  var fold: CGRect?
  var initialPanel: CGSize?

  /// Match the available panel. Keep transient keyboard and toolbar
  /// changes out of the display size so typing never rearranges windows.
  var screenFit: (width: Int, height: Int) {
    let panel = initialPanel ?? size
    guard panel.width > 0, panel.height > 0 else { return fit }
    // A phone held upright or a narrow panel beside the trackpad must
    // never turn the remote computer into a portrait or square desktop.
    let long = panel.width
    let short = MacDesktopDeckLayout.desktopHeight(in: panel)
    let minimum = max(960 / long, 600 / short)
    let maximum = min(1920 / long, 1440 / short)
    // The Mac takes logical desktop points. Multiplying by the phone's
    // Retina scale fits more windows by shrinking every control and label.
    let scale = min(max(minimum, 1), maximum)
    let wide = Self.even((long * scale / 2).rounded() * 2, in: 960...1920)
    let narrow = Self.even((short * scale / 2).rounded() * 2, in: 600...1440)
    return (wide, narrow)
  }

  /// One point on this device shows this much of a desktop point at best:
  /// 13-point text then reads at about 10.
  private static let comfortableScale: CGFloat = 0.75

  /// Even whole points, 960...1920 by 600...1440. The size is fixed when the
  /// desktop starts, so the shape stays between 16:10 and 4:3: a taller
  /// desktop fills an upright phone but shrinks to a strip after a turn or a
  /// fold. Within that range the most readable shape wins, then the roomiest.
  var fit: (width: Int, height: Int) {
    var best = (readable: -1, area: CGFloat(0), size: CGSize(width: 960, height: 600))
    for height in stride(from: CGFloat(600), through: 720, by: 8) {
      let scale = pictureScale(CGSize(width: 960, height: height))
      let grow = min(max(scale / Self.comfortableScale, 1), 2)
      let size = CGSize(width: 960 * grow, height: height * grow)
      let readable = Int(min(scale, Self.comfortableScale) * 100)
      let area = size.width * size.height
      if (readable, area) > (best.readable, best.area) { best = (readable, area, size) }
    }
    return (Self.even(best.size.width, in: 960...1920), Self.even(best.size.height, in: 600...1440))
  }

  /// How large the stage draws a desktop of this size beside the full deck.
  /// While folded, the smaller of folded and flat.
  private func pictureScale(_ desktop: CGSize) -> CGFloat {
    let folds: [CGRect?] = fold == nil ? [nil] : [nil, fold]
    return folds.map { fold in
      let picture = MacDesktopDeckLayout.make(
        container: size, aspect: desktop.width / desktop.height, showsDeck: true,
        wantsTrackpad: true, keyboardUp: false, fold: fold
      ).picture
      return min(picture.width / desktop.width, picture.height / desktop.height)
    }.min() ?? 0
  }

  private static func even(_ value: CGFloat, in range: ClosedRange<Int>) -> Int {
    min(max(Int(value / 2) * 2, range.lowerBound), range.upperBound)
  }
}

struct MachineDisplayTargets: Decodable {
  struct Display: Decodable, Identifiable {
    let id, width, height: Int
    let name: String
    let primary: Bool
  }
  struct Window: Decodable, Identifiable {
    let id: Int
    let appName, title: String?
  }
  let displays: [Display]
  let windows: [Window]

  var mainDisplay: Display? {
    displays.first(where: \.primary) ?? displays.first
  }
}

enum MachineDesktopSetupOutcome {
  case installed
  case needsUser(MachineScreensRemedy)
  case failed(String)
}

/// Shared host calls for loading capabilities/targets, running Linux setup,
/// and starting/switching displays.
@MainActor
enum MachineDesktopOperations {
  static let permissionRecheckInterval: Duration = .seconds(2.5)
  static let permissionRecheckWindow: TimeInterval = 90
  static let permissionRecheckMaxAttempts = 36

  static func runSetup(
    host: MachineDesktopHost,
    service: SyncService,
    machineTitle: String
  ) async throws -> MachineDesktopSetupOutcome {
    let result = try await host.setUp(install: true, using: service)
    guard !Task.isCancelled else { throw CancellationError() }
    guard result.installed else {
      let message = result.message ?? "Setup didn’t finish on \(machineTitle)."
      if result.needsUser == true, let command = result.command, !command.isEmpty {
        return .needsUser(MachineScreensRemedy(
          title: "Finish setup on \(machineTitle)",
          summary: message,
          steps: [
            "Run the command below on \(machineTitle).",
            "Come back here and tap Refresh."
          ],
          commands: [.init(label: "Run on this computer", command: command)]
        ))
      }
      return .failed(message)
    }
    return .installed
  }

  static func fetchCapabilities(
    host: MachineDesktopHost,
    service: SyncService
  ) async throws -> (options: MachineDisplayOptions, targets: MachineDisplayTargets?) {
    let raw = try await host.call("capabilities", using: service)
    let result = try service.decode(raw, as: MachineDisplayOptions.self)
    guard !Task.isCancelled else { throw CancellationError() }
    if result.physical.supported, result.physical.enabled == true,
       !result.physical.blocksPhysicalViewing, result.physical.targets?.isEmpty == false,
       !result.physical.isLocked {
      let response = try await host.call("targets", using: service)
      guard !Task.isCancelled else { throw CancellationError() }
      let decodedTargets = try service.decode(response, as: MachineDisplayTargets.self)
      return (result, decodedTargets)
    }
    return (result, nil)
  }

  static func startSession(
    host: MachineDesktopHost,
    service: SyncService,
    options: MachineDisplayOptions?,
    room: MachineDesktopRoom,
    kind: String,
    resolutionPick: String? = nil,
    source: String? = nil,
    id: Int? = nil,
    confirmedReplacement: String? = nil
  ) async throws -> MachineDisplaySession {
    if kind == "physical", let existing = options?.sessions.first(where: { $0.kind == "physical" }) {
      if let source, let id,
         existing.target?.type == source, existing.target?.id == id,
         existing.state == "running", existing.display != nil {
        return existing
      }
      guard confirmedReplacement == existing.sessionId else {
        throw DesktopFailure("The shared screen changed. Refresh and select it again.")
      }
      do {
        _ = try await host.call("stop", ["sessionId": existing.sessionId], using: service)
      } catch {
        let code = (error as NSError).userInfo["ADEErrorCode"] as? String
        if code != "MACHINE_DESKTOP_SESSION_NOT_FOUND" { throw error }
      }
      guard !Task.isCancelled else { throw CancellationError() }
    }
    var args: [String: Any] = ["kind": kind]
    if kind == "private", let options {
      let choice = options.preferredResolution(resolutionPick)
      args["resolution"] = choice
      if choice == "fit" {
        let fit = room.fit
        args["fit"] = ["width": fit.width, "height": fit.height]
      }
    }
    // Windows' legacy fit changes the physical monitor. Keep Share Screen unchanged there.
    if kind == "physical", source == "display", options?.platform == "darwin",
       options?.physical.fitSupported == true,
       options?.physical.control == true, options?.physical.needsAccessibility != true {
      let fit = options?.physical.liveFitSupported == true ? room.screenFit : room.fit
      args["resolution"] = "fit"
      args["fit"] = ["width": fit.width, "height": fit.height]
    }
    if let source, let id {
      args["target"] = ["type": source, "id": id] as [String: Any]
      args["viewerLabel"] = MacDesktopLiveSession.defaultViewerLabel()
    }
    let raw = try await host.call("start", args, using: service)
    guard !Task.isCancelled else { throw CancellationError() }
    let item = try service.decode(raw, as: MachineDisplaySession.self)
    guard item.state == "running", item.display != nil else {
      throw DesktopFailure("The display isn’t ready yet. Refresh to check its status.")
    }
    return item
  }
}

/// What a permission request reads and changes on the page that shows it.
struct MachinePermissionPage {
  let host: MachineDesktopHost
  let service: SyncService
  let machine: SettingsMachine
  let options: Binding<MachineDisplayOptions?>
  let targets: Binding<MachineDisplayTargets?>
  let failure: Binding<String?>
  /// The page still shows this computer, with no viewer in front of it.
  let isActive: @MainActor () -> Bool
  let isSceneActive: @MainActor () -> Bool
  let isLoading: @MainActor () -> Bool
  let reload: @MainActor () async -> Void
  /// Runs after a recheck stores new capabilities. The page calls `settle` here.
  let didRefresh: @MainActor (MachineDisplayOptions, MachineDisplayTargets?) -> Void
  #if DEBUG
  var isPreview = false
  #endif

  @MainActor
  fileprivate var platform: SettingsMachinePlatform {
    options.wrappedValue.map { MachineScreensCopy.normalizedPlatform($0, machine: machine) } ?? machine.platform
  }
}

/// Asks a Mac for a screen permission, then rechecks until the person grants
/// it there. `Pending` is what the page opens after the grant.
@MainActor @Observable
final class MachinePermissionFlow<Pending> {
  private(set) var requesting: MachinePhysicalPermission?
  private(set) var waiting: MachinePhysicalPermission?
  private var pending: Pending?
  private var deadline: Date?
  @ObservationIgnored private var requestTask: Task<Void, Never>?
  @ObservationIgnored private var recheckTask: Task<Void, Never>?

  private var newDeadline: Date {
    Date().addingTimeInterval(MachineDesktopOperations.permissionRecheckWindow)
  }

  /// Keeps what to open for one recheck window.
  func hold(_ target: Pending) {
    pending = target
    deadline = newDeadline
  }

  func request(
    _ permission: MachinePhysicalPermission,
    thenOpen target: Pending? = nil,
    on page: MachinePermissionPage
  ) {
    guard page.isActive(), requesting == nil else { return }
    requestTask?.cancel()
    pauseRecheck()
    page.failure.wrappedValue = nil
    if let target { hold(target) }

    #if DEBUG
    if page.isPreview {
      waiting = permission
      deadline = newDeadline
      return
    }
    #endif

    requesting = permission
    requestTask = Task {
      defer {
        if requesting == permission { requesting = nil }
      }
      do {
        let updated = try await page.host.requestPhysicalPermission(permission, using: page.service)
        guard !Task.isCancelled, page.isActive() else { return }
        if let current = page.options.wrappedValue {
          page.options.wrappedValue = current.replacingPhysical(updated)
        }
        let platform = page.platform
        if updated.isPermissionSatisfied(permission, platform: platform) {
          if requesting == permission { requesting = nil }
          clearWait(clearPending: false)
          await page.reload()
          return
        }
        if updated.requestablePermission(for: permission, platform: platform) != nil {
          wait(for: permission, until: newDeadline, on: page)
        } else {
          clearWait(clearPending: true)
        }
      } catch {
        guard !Task.isCancelled, page.isActive() else { return }
        let code = (error as NSError).userInfo["ADEErrorCode"] as? String
        if code == "MACHINE_DESKTOP_SETUP_REQUIRED",
           page.options.wrappedValue?.physical.requestablePermission(for: permission, platform: page.platform) != nil {
          wait(for: permission, until: deadline.flatMap { $0 > Date() ? $0 : nil } ?? newDeadline, on: page)
          return
        }
        clearWait(clearPending: true)
        page.failure.wrappedValue = error.localizedDescription
      }
    }
  }

  /// Stops the recheck in the background. The wait and its deadline stay.
  func pauseRecheck() {
    recheckTask?.cancel()
    recheckTask = nil
  }

  /// Rechecks at once on return to the app. False when there is nothing left to wait for.
  func resumeRecheck(on page: MachinePermissionPage) -> Bool {
    guard let waiting else { return false }
    if let deadline, Date() < deadline {
      startRecheck(waiting, deadline: deadline, immediate: true, on: page)
      return true
    }
    clearWait(clearPending: true)
    return false
  }

  /// Ends the wait when new capabilities answer it. Returns what to open now,
  /// once, if Screen Recording is granted.
  func settle(
    _ physical: MachineDisplayOptions.Availability,
    platform: SettingsMachinePlatform,
    isActive: Bool
  ) -> Pending? {
    if let waiting {
      if physical.isPermissionSatisfied(waiting, platform: platform) {
        clearWait(clearPending: false)
      } else if physical.requestablePermission(for: waiting, platform: platform) == nil {
        clearWait(clearPending: true)
      }
    }
    guard let target = pending else { return nil }
    if let deadline, Date() >= deadline {
      clearPending()
      return nil
    }
    guard isActive else { return nil }
    if physical.isPermissionSatisfied(.screenRecording, platform: platform) {
      clearPending()
      return target
    }
    if physical.enabled == false || !physical.supported || physical.isLocked {
      clearPending()
    }
    return nil
  }

  func cancel() {
    requestTask?.cancel()
    requestTask = nil
    requesting = nil
    clearWait(clearPending: true)
  }

  private func wait(for permission: MachinePhysicalPermission, until end: Date, on page: MachinePermissionPage) {
    waiting = permission
    deadline = end
    startRecheck(permission, deadline: end, immediate: false, on: page)
  }

  private func startRecheck(
    _ permission: MachinePhysicalPermission,
    deadline: Date,
    immediate: Bool,
    on page: MachinePermissionPage
  ) {
    recheckTask?.cancel()
    recheckTask = Task {
      var consecutiveErrors = 0
      for attempt in 0..<MachineDesktopOperations.permissionRecheckMaxAttempts {
        if attempt > 0 || !immediate {
          do {
            try await Task.sleep(for: MachineDesktopOperations.permissionRecheckInterval)
          } catch {
            return
          }
        }
        guard !Task.isCancelled, page.isActive(), page.isSceneActive(), waiting == permission else { return }
        guard Date() < deadline else {
          clearWait(clearPending: true)
          return
        }
        if page.isLoading() || requesting != nil { continue }
        // Wait quietly if the Mac is restarting DAEX after a macOS TCC grant.
        if !page.host.connected(page.service) { continue }
        do {
          let fetched = try await MachineDesktopOperations.fetchCapabilities(host: page.host, service: page.service)
          guard !Task.isCancelled, page.isActive(), waiting == permission else { return }
          consecutiveErrors = 0
          page.options.wrappedValue = fetched.options
          page.targets.wrappedValue = fetched.targets
          page.failure.wrappedValue = nil
          page.didRefresh(fetched.options, fetched.targets)
          if waiting != permission { return }
        } catch {
          guard !Task.isCancelled else { return }
          consecutiveErrors += 1
          if consecutiveErrors >= 4 {
            clearWait(clearPending: true)
            return
          }
        }
      }
      if waiting == permission { clearWait(clearPending: true) }
    }
  }

  private func clearWait(clearPending: Bool) {
    pauseRecheck()
    waiting = nil
    if clearPending { pending = nil }
    if pending == nil { deadline = nil }
  }

  private func clearPending() {
    pending = nil
    deadline = nil
  }
}

/// Embedded single-entry screen section for the unified per-computer page.
/// Opens the real main display (or resumes an active session, or adds on a
/// headless/non-physical host) directly into the viewer; secondary displays,
/// and individual windows are available in the viewer.
struct MachineScreensSection: View {
  let machine: SettingsMachine
  let service: SyncService
  var viewportSize: CGSize = .zero
  var viewportFold: CGRect? = nil
  /// Incremented by the host page's pull-to-refresh or Refresh action.
  var refreshToken: Int = 0
  var returnToListOnClose = false
  @Environment(\.dismiss) private var dismissMachine
  @Environment(\.scenePhase) private var scenePhase
  #if DEBUG
  var previewScenario: MachineScreensPreviewScenario? = nil
  #endif

  private enum PendingOpen { case mainDisplay }

  @State private var targets: MachineDisplayTargets?
  @State private var options: MachineDisplayOptions?
  @Environment(\.machineViewerRequest) private var machineViewerRequest
  @State private var localViewerRequest: MachineViewerRequest?
  @State private var failure: String?
  @State private var loading = false
  @State private var confirmSetup = false
  @State private var launchTask: Task<Void, Never>?
  @State private var launchGeneration: UInt64 = 0
  @State private var isPageActive = false
  @State private var starting = false
  @State private var settingUp = false
  @State private var remedy: MachineScreensRemedy?
  @State private var permissions = MachinePermissionFlow<PendingOpen>()

  #if DEBUG
  private var isPreview: Bool { previewScenario != nil }
  #endif

  @Environment(\.duoLayout) private var duo
  @Environment(\.desktopWindowGeometry) private var geometry

  private var room: MachineDesktopRoom {
    let fallbackSize = viewportSize.width > 0 && viewportSize.height > 0
      ? viewportSize
      : CGSize(width: 393, height: 852)
    var room = MachineDesktopRoom(size: fallbackSize, fold: viewportFold)
    // Before the player mounts, use the window that will present it.
    // The division region is a seam, not a measure of the panel's width.
    let window = geometry.size
    if window.width > 0, window.height > 0 {
      room.initialPanel = MacDesktopChromeLayout.initialPicture(in: duo, geometry: geometry)
    } else if case .stacked(let hinge) = duo.fold {
      room.initialPanel = CGSize(width: hinge.width, height: hinge.midY.rounded())
    }
    return room
  }

  private var effectiveHost: MachineDesktopHost? {
    if let key = machine.machineKey { return MachineDesktopHost(key: key) }
    #if DEBUG
    if previewScenario != nil { return MachineDesktopHost(key: "preview:\(machine.id)") }
    #endif
    return nil
  }

  var body: some View {
    let host = effectiveHost
    let viewerOpen = (machineViewerRequest ?? $localViewerRequest).wrappedValue != nil
    VStack(alignment: .leading, spacing: 0) {
      if let failure {
        MachineScreenFailureNotice(
          message: failure,
          retry: host.map { host in { Task { await load(host) } } }
        )
        .padding(.bottom, 12)
      }
      if loading && options == nil {
        ADEFlatSectionHeader("Screen")
          .padding(.bottom, 6)
        MachineScreensSkeletonRow()
      } else if let options, let host {
        let platform = MachineScreensCopy.normalizedPlatform(options, machine: machine)
        primaryScreenEntry(options, host: host, platform: platform)
      }
    }
    .tint(ADEColor.accentText)
    .onAppear { isPageActive = true }
    .onDisappear {
      isPageActive = false
      invalidatePendingLaunch()
    }
    .onChange(of: "\(machine.id)-\(effectiveHost?.key ?? "")") { _, _ in
      invalidatePendingLaunch()
    }
    // A fold can replace the original machine row behind the cover. Refresh
    // the row that's visible when the viewer closes, not the one that opened it.
    .task(id: "\(machine.id)-\(machine.machineKey ?? "")-\(refreshToken)-\(viewerOpen)") {
      guard !viewerOpen, let host = effectiveHost else { return }
      await load(host)
    }
    .onChange(of: viewerOpen) { _, isOpen in
      if isOpen { permissions.cancel() }
    }
    .onChange(of: scenePhase) { _, phase in
      if phase == .background {
        permissions.pauseRecheck()
        return
      }
      guard phase == .active, isPageActive, !viewerOpen, let host else { return }
      if permissions.resumeRecheck(on: permissionPage(host)) { return }
      guard options?.physical.supported == true,
            targets == nil || options?.physical.control == false || options?.physical.needsAccessibility == true else { return }
      Task { await load(host) }
    }
    .sheet(item: $remedy) { item in
      MachineScreensRemedySheet(remedy: item) {
        remedy = nil
        if let host = effectiveHost {
          Task { await load(host) }
        }
      }
    }
    .fullScreenCover(item: $localViewerRequest, onDismiss: {
      if returnToListOnClose { dismissMachine() }
    }) { request in
      request.content { localViewerRequest = nil }
    }
  }

  private func openViewer(_ item: MachineDisplaySession?, host: MachineDesktopHost) {
    let presentation = machineViewerRequest ?? $localViewerRequest
    let returnToList: (() -> Void)? = returnToListOnClose ? { dismissMachine() } : nil
    presentation.wrappedValue = MachineViewerRequest(returnToList: returnToList) { close in
      viewerSheet(initial: item, host: host, close: close)
    }
  }

  private func viewerSheet(
    initial: MachineDisplaySession?, host: MachineDesktopHost, close: @escaping () -> Void
  ) -> MachineDesktopViewerSheet {
    #if DEBUG
    return MachineDesktopViewerSheet(
      machine: machine, host: host, service: service, initialSession: initial,
      initialOptions: options, initialTargets: targets, room: room,
      previewScenario: previewScenario, onCloseToMachine: close
    )
    #else
    return MachineDesktopViewerSheet(
      machine: machine, host: host, service: service, initialSession: initial,
      initialOptions: options, initialTargets: targets, room: room, onCloseToMachine: close
    )
    #endif
  }

  @ViewBuilder
  private func primaryScreenEntry(
    _ options: MachineDisplayOptions,
    host: MachineDesktopHost,
    platform: SettingsMachinePlatform
  ) -> some View {
    let candidates = options.viewerSessions(on: platform).filter { $0.kind == "physical" || targets?.mainDisplay == nil }
    let active = candidates.filter { $0.state == "running" && $0.display != nil }
    if let running = active.first(where: { $0.kind == "physical" }) ?? active.first {
      let title = MachineScreensCopy.sessionDisplayTitle(running, platform: platform, targets: targets)
      let isViewOnly = running.kind == "physical"
        && (running.viewOnly == true || options.physical.control == false || (platform == .mac && options.physical.needsAccessibility))
      let detailParts = [title, isViewOnly ? "View only" : nil].compactMap { $0 }
      VStack(alignment: .leading, spacing: 6) {
        MachineOpenScreenButton(
          title: running.kind == "physical" ? "Start" : "Resume separate desktop",
          symbol: running.kind == "physical" ? "display" : "rectangle.on.rectangle",
          detail: detailParts.joined(separator: " · "),
          busy: starting
        ) {
          openViewer(running, host: host)
        }
        if isViewOnly {
          physicalViewOnlyHint(options, host: host, platform: platform)
        }
      }
    } else if !candidates.isEmpty {
      MachineOpenScreenButton(title: "Start", detail: "Starting…", busy: true) {}
    } else if platform == .windows && (!options.physical.supported || targets?.displays.isEmpty == true) {
      MachineScreenHint(
        title: "Screen unavailable",
        detail: options.physical.supported
          ? "Connect a monitor to the PC, then refresh."
          : "Update \(Brand.name) on this PC to share its screen.",
        loading: loading
      ) { Task { await load(host) } }
    } else if platform == .mac || options.physical.supported {
      if let targets {
        if let main = targets.mainDisplay {
          let name = platform == .windows && targets.displays.count == 1 ? "Main screen" : main.name
          let detail = platform == .mac && options.physical.fitSupported == true && options.physical.control == true
            ? "\(main.name) · May resize while you watch"
            : "\(name) · \(main.width) × \(main.height)"
          VStack(alignment: .leading, spacing: 6) {
            MachineOpenScreenButton(
              title: "Start",
              symbol: "display",
              detail: detail,
              busy: starting
            ) {
              beginLaunch(host: host) { generation in
                await start(host, kind: "physical", source: "display", id: main.id, generation: generation)
              }
            }
            if options.physical.control == false || (platform == .mac && options.physical.needsAccessibility) {
              physicalViewOnlyHint(options, host: host, platform: platform)
            }
          }
        } else {
          // Headless host (no physical display attached): allow adding a temporary
          // display directly when ready, or surface why it is blocked.
          if targets.windows.isEmpty {
            headlessOrPrivateEntry(options, host: host, platform: platform, headless: true)
          } else {
            MachineOpenScreenButton(title: "Choose a window", symbol: "macwindow") {
              openViewer(nil, host: host)
            }
          }
        }
      } else if options.physical.supported {
        let hint = MachineScreensCopy.screenHint(options.physical, platform: platform)
        let requestable = options.physical.requestablePermission(for: .screenRecording, platform: platform)
        MachineScreenHint(
          title: hint.title,
          detail: hint.detail,
          loading: loading,
          actionTitle: requestable != nil ? MachineScreensCopy.openSettingsActionTitle : nil,
          actionBusy: permissions.requesting == .screenRecording,
          actionStatus: permissions.waiting == .screenRecording
            ? MachineScreensCopy.waitingForPermissionStatus(.screenRecording) : nil,
          action: requestable.map { permission in
            { permissions.request(permission, thenOpen: .mainDisplay, on: permissionPage(host)) }
          }
        ) {
          Task { await load(host) }
        }
      } else {
        ADEFlatSectionHeader("Screen")
          .padding(.bottom, 4)
        Text("This Mac doesn’t list real screens yet. Update \(Brand.name) on it.")
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
          .padding(.vertical, 8)
      }
    } else {
      headlessOrPrivateEntry(options, host: host, platform: platform, headless: false)
    }
    if platform == .windows, let targets, targets.displays.count > 1, options.physical.supported {
      Button("Choose another screen") { openViewer(nil, host: host) }
        .font(.subheadline)
        .frame(minHeight: 44)
        .disabled(starting || loading)
    }
  }

  private func physicalViewOnlyHint(
    _ options: MachineDisplayOptions,
    host: MachineDesktopHost,
    platform: SettingsMachinePlatform
  ) -> some View {
    let requestable = options.physical.requestablePermission(for: .accessibility, platform: platform)
    return MachineScreenHint(
      title: "View only",
      detail: MachineScreensCopy.controlHint(options.physical, platform: platform),
      loading: loading,
      actionTitle: requestable != nil ? MachineScreensCopy.openSettingsActionTitle : nil,
      actionBusy: permissions.requesting == .accessibility,
      actionStatus: permissions.waiting == .accessibility
        ? MachineScreensCopy.waitingForPermissionStatus(.accessibility) : nil,
      action: requestable.map { permission in
        { permissions.request(permission, on: permissionPage(host)) }
      }
    ) { Task { await load(host) } }
  }

  @ViewBuilder
  private func headlessOrPrivateEntry(
    _ options: MachineDisplayOptions,
    host: MachineDesktopHost,
    platform: SettingsMachinePlatform,
    headless: Bool
  ) -> some View {
    let idleMins = MachineScreensCopy.idleMinutes(options)
    switch options.privateState {
    case .ready:
      let detail: String = {
        if headless { return "No monitor attached · temporary display · closes after \(idleMins) min away" }
        switch platform {
        case .windows: return "Closes after \(idleMins) min away"
        case .linux: return "Separate desktop · closes after \(idleMins) min away"
        case .mac, .unknown: return "Temporary display · closes after \(idleMins) min away"
        }
      }()
      MachineOpenScreenButton(
        title: platform == .windows || platform == .linux ? "Open separate desktop" : "Open temporary display",
        symbol: "rectangle.badge.plus",
        detail: detail,
        busy: starting
      ) {
        beginLaunch(host: host) { generation in
          await start(host, kind: "private", generation: generation)
        }
      }

    case .needsSetup:
      ADEFlatSectionHeader("Screen")
        .padding(.bottom, 4)
      HStack(spacing: 12) {
        MachineChoiceLabel(
          machine: machine,
          symbol: "rectangle.badge.plus",
          title: "Set up Linux display",
          detail: "Needs desktop packages installed on this computer",
          busy: settingUp,
          busyDetail: "Installing… may take a few minutes",
          chevron: false
        )
        if !settingUp {
          Button("Set up") { confirmSetup = true }
            .buttonStyle(ADEKitButtonStyle(tone: .accent))
            .fixedSize()
            .disabled(loading)
        }
      }
      .alert(
        "Set up a display on \(machine.title)?",
        isPresented: $confirmSetup
      ) {
        Button("Set up") {
          beginLaunch(host: host) { generation in
            await setUp(host, generation: generation)
          }
        }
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
      let title: String = {
        switch platform {
        case .windows: return "Windows desktop"
        case .linux: return "Linux display"
        case .mac, .unknown: return "Display"
        }
      }()
      ADEFlatSectionHeader("Screen")
        .padding(.bottom, 4)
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

  private func load(_ host: MachineDesktopHost) async {
    guard !loading else { return }
    failure = nil
    loading = true
    var fetchedResult: (options: MachineDisplayOptions, targets: MachineDisplayTargets?)?
    do {
      #if DEBUG
      if let previewScenario {
        let sample = previewScenario.fixture(for: machine)
        options = sample.options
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
      handleCapabilitiesUpdated(fetchedResult, host: host)
    }
  }

  private func permissionPage(_ host: MachineDesktopHost) -> MachinePermissionPage {
    var page = MachinePermissionPage(
      host: host, service: service, machine: machine,
      options: $options, targets: $targets, failure: $failure,
      isActive: { isShowing(host) },
      isSceneActive: { scenePhase == .active },
      isLoading: { loading },
      reload: { await load(host) },
      didRefresh: { handleCapabilitiesUpdated(($0, $1), host: host) }
    )
    #if DEBUG
    page.isPreview = isPreview
    #endif
    return page
  }

  private func handleCapabilitiesUpdated(
    _ fetched: (options: MachineDisplayOptions, targets: MachineDisplayTargets?),
    host: MachineDesktopHost
  ) {
    let platform = MachineScreensCopy.normalizedPlatform(fetched.options, machine: machine)
    guard permissions.settle(
      fetched.options.physical, platform: platform, isActive: isShowing(host)
    ) != nil else { return }
    if let running = fetched.options.sessions.first(where: {
      $0.kind == "physical" && $0.state == "running" && $0.display != nil
    }) {
      openViewer(running, host: host)
    } else if let main = fetched.targets?.mainDisplay {
      beginLaunch(host: host) { generation in
        await start(host, kind: "physical", source: "display", id: main.id, generation: generation)
      }
    }
  }

  private func isShowing(_ host: MachineDesktopHost) -> Bool {
    let viewerOpen = (machineViewerRequest ?? $localViewerRequest).wrappedValue != nil
    return isPageActive && !viewerOpen && effectiveHost == host
  }

  private func ownsLaunch(_ generation: UInt64, host: MachineDesktopHost) -> Bool {
    !Task.isCancelled && launchGeneration == generation && isShowing(host)
  }

  private func invalidatePendingLaunch() {
    launchGeneration &+= 1
    launchTask?.cancel()
    launchTask = nil
    permissions.cancel()
    if starting || settingUp {
      starting = false
      settingUp = false
      loading = false
    }
  }

  private func beginLaunch(
    host: MachineDesktopHost,
    operation: @escaping @MainActor (UInt64) async -> Void
  ) {
    guard isPageActive, effectiveHost == host else { return }
    #if DEBUG
    let allowWhileLoading = isPreview
    #else
    let allowWhileLoading = false
    #endif
    guard allowWhileLoading || !loading else { return }
    permissions.cancel()
    launchTask?.cancel()
    launchGeneration &+= 1
    let generation = launchGeneration
    launchTask = Task {
      await operation(generation)
      if launchGeneration == generation {
        launchTask = nil
      }
    }
  }

  /// Runs after the person agreed in the dialog, then opens the temporary display.
  private func setUp(_ host: MachineDesktopHost, generation: UInt64) async {
    guard ownsLaunch(generation, host: host) else { return }
    #if DEBUG
    if isPreview { return await start(host, kind: "private", generation: generation) }
    #endif
    guard !loading else { return }
    loading = true
    settingUp = true
    failure = nil
    let outcome: MachineDesktopSetupOutcome
    do {
      defer {
        if launchGeneration == generation {
          loading = false
          settingUp = false
        }
      }
      outcome = try await MachineDesktopOperations.runSetup(
        host: host, service: service, machineTitle: machine.title
      )
    } catch {
      guard ownsLaunch(generation, host: host) else { return }
      failure = error.localizedDescription
      return
    }
    guard ownsLaunch(generation, host: host) else { return }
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
    await load(host)
    guard ownsLaunch(generation, host: host), failure == nil else { return }
    guard options?.privateState == .ready else {
      failure = "Setup finished, but this computer still can’t start a display."
      return
    }
    await start(host, kind: "private", generation: generation)
  }

  private func start(
    _ host: MachineDesktopHost,
    kind: String,
    source: String? = nil,
    id: Int? = nil,
    generation: UInt64
  ) async {
    guard ownsLaunch(generation, host: host) else { return }
    #if DEBUG
    if isPreview {
      let display = targets?.displays.first { $0.id == id }
      let window = targets?.windows.first { $0.id == id }
      let item = MachineDisplaySession(
        sessionId: "preview-\(kind)-\(id ?? 0)", kind: kind,
        label: display?.name ?? window?.appName ?? "Temporary display",
        state: "running", platform: options?.platform ?? "darwin",
        display: .init(width: display?.width ?? 1440, height: display?.height ?? 900),
        viewOnly: kind == "physical" && options?.physical.control != true, locked: false,
        target: source.flatMap { src in id.map { .init(type: src, id: $0) } }
      )
      openViewer(item, host: host)
      return
    }
    #endif
    guard !loading else { return }
    loading = true
    starting = true
    failure = nil
    var needsPermissionRefresh = false
    var launchError: String?
    do {
      let item = try await MachineDesktopOperations.startSession(
        host: host, service: service, options: options, room: room,
        kind: kind, source: source, id: id
      )
      if launchGeneration == generation {
        loading = false
        starting = false
      }
      guard ownsLaunch(generation, host: host) else { return }
      openViewer(item, host: host)
      return
    } catch {
      if launchGeneration == generation {
        loading = false
        starting = false
      }
      guard ownsLaunch(generation, host: host) else { return }
      let code = (error as NSError).userInfo["ADEErrorCode"] as? String
      if kind == "physical", code == "MACHINE_DESKTOP_SETUP_REQUIRED" {
        needsPermissionRefresh = true
      }
      launchError = error.localizedDescription
    }
    if needsPermissionRefresh {
      await load(host)
      guard ownsLaunch(generation, host: host) else { return }
      if failure == nil, options?.physical.blocksPhysicalViewing == true,
         options?.physical.enabled == true, options?.physical.supported == true {
        permissions.hold(.mainDisplay)
      } else if failure == nil {
        failure = launchError
      }
    } else {
      failure = launchError
    }
  }
}
