import Foundation
import SwiftUI

// What a person does to the simulator or the emulator from the live view,
// apart from touching it: build and run, relaunch, rotate, appearance,
// recording, logs. One model serves both viewers. Every action is a command
// that the desktop and the CLI also use.

// MARK: - Requests

enum DevicePlatform: Equatable {
  case apple
  case android

  /// The word for the device in a sentence.
  var noun: String { self == .apple ? "simulator" : "emulator" }
}

extension SyncService {
  /// One method of `apple.invoke` or `android.invoke`, on the machine that
  /// owns the lane. Never queued: a command that runs later would act on a
  /// device nobody looks at.
  func invokeDevice(
    _ platform: DevicePlatform,
    laneId: String,
    chatSessionId: String?,
    method: String,
    args methodArgs: [String: Any] = [:],
    timeoutSeconds: UInt64 = 20
  ) async throws -> Any {
    let trimmed = laneId.trimmingCharacters(in: .whitespacesAndNewlines)
    var nested = methodArgs
    // `sendCommand` takes the machine off the top-level id only.
    nested["laneId"] = workParseRemoteLaneId(trimmed)?.laneId ?? trimmed
    var args: [String: Any] = ["laneId": trimmed, "method": method, "args": nested]
    if let chatSessionId { args["chatSessionId"] = chatSessionId }
    return try await sendCommand(
      action: platform == .apple ? "apple.invoke" : "android.invoke",
      args: args,
      disconnectOnTimeout: false,
      timeoutNanoseconds: timeoutSeconds * 1_000_000_000,
      attemptedLiveFailurePolicy: .preserveForManualRetry,
      queueWhenOffline: false
    )
  }

  /// Starts or stops the lane's recording.
  func setDeviceRecording(_ on: Bool, platform: DevicePlatform, laneId: String, chatSessionId: String?) async throws {
    let trimmed = laneId.trimmingCharacters(in: .whitespacesAndNewlines)
    var args: [String: Any] = ["laneId": trimmed]
    if let chatSessionId { args["chatSessionId"] = chatSessionId }
    _ = try await sendCommand(
      action: "\(platform == .apple ? "apple" : "android").\(on ? "recordStart" : "recordStop")",
      args: args,
      disconnectOnTimeout: false,
      // A stop waits for the video file to close.
      timeoutNanoseconds: (on ? 20 : 60) * 1_000_000_000,
      attemptedLiveFailurePolicy: .preserveForManualRetry,
      queueWhenOffline: false
    )
  }

  func supportsDeviceControl(_ platform: DevicePlatform, laneId: String) -> Bool {
    platform == .apple ? supportsAppleDeviceControl(laneId: laneId) : supportsAndroidDeviceControl(laneId: laneId)
  }

  func supportsDeviceRecording(_ platform: DevicePlatform, laneId: String) -> Bool {
    let prefix = platform == .apple ? "apple" : "android"
    return ["recordStart", "recordStop"].allSatisfy {
      laneCommandDescriptor("\(prefix).\($0)", laneId: laneId)?.policy.allowsPhone == true
    }
  }
}

// MARK: - Model

/// An app of the lane that the Mac can build (`listLaunchTargets`).
struct DeviceLaunchTarget: Decodable, Equatable, Identifiable {
  var id: String
  var kind: String?
  var name: String
  var bundleId: String?
  var canBuild: Bool?
}

/// A result the person has to read: it stays until they close it.
struct DeviceActionFailure: Identifiable, Equatable {
  let id = UUID()
  let title: String
  let message: String
}

/// A short result. The viewer shows it for two seconds.
struct DeviceActionNote: Equatable {
  let id = UUID()
  let text: String
  var warning = false
}

/// The text sizes the menu offers, by `simctl`'s own names.
enum DeviceTextSize: String, CaseIterable, Identifiable {
  case small
  case standard = "large"
  case large = "extra-extra-large"
  case accessibility = "accessibility-large"
  case largest = "accessibility-extra-extra-extra-large"

  var id: String { rawValue }
  var title: String {
    switch self {
    case .small: return "Small"
    case .standard: return "Default"
    case .large: return "Large"
    case .accessibility: return "Accessibility"
    case .largest: return "Largest"
    }
  }
}

@MainActor
final class DeviceActions: ObservableObject {
  enum Operation: Hashable {
    case build, relaunch, rotate, appearance, textSize, recording, fold
  }

  @Published private(set) var running: Set<Operation> = []
  @Published private(set) var note: DeviceActionNote?
  @Published var failure: DeviceActionFailure?
  /// More than one app can be built: the person picks.
  @Published var launchChoices: [DeviceLaunchTarget] = []
  /// `light` or `dark`; nil when not known.
  @Published private(set) var appearance: String?
  /// The simulator's text size, by `simctl`'s name; nil when not known.
  @Published private(set) var textSize: String?

  let platform: DevicePlatform
  private weak var syncService: SyncService?
  private var laneId = ""
  /// Read per call: the claim and the device can change under the viewer.
  private var chatSessionId: () -> String? = { nil }
  private var deviceUdid: () -> String? = { nil }
  private var fallbackBundleId: () -> String? = { nil }
  /// Runs after each action, so the viewer's status follows at once.
  private var onDone: () async -> Void = {}
  /// Tracks the last wide/tall state requested by Rotate, so an app whose
  /// framebuffer refused to rotate can still toggle back on the next tap.
  private var lastRequestedWide: Bool?
  private var lastRotatedDeviceId: String?
  private var lastRotatedInnerPanel: Bool?
  private var lastObservedPictureWide: Bool?

  init(platform: DevicePlatform) {
    self.platform = platform
  }

  func attach(
    syncService: SyncService,
    laneId: String,
    chatSessionId: @escaping () -> String?,
    deviceUdid: @escaping () -> String? = { nil },
    fallbackBundleId: @escaping () -> String? = { nil },
    onDone: @escaping () async -> Void
  ) {
    self.syncService = syncService
    self.laneId = laneId
    self.chatSessionId = chatSessionId
    self.deviceUdid = deviceUdid
    self.fallbackBundleId = fallbackBundleId
    self.onDone = onDone
    lastRequestedWide = nil
    lastRotatedDeviceId = nil
    lastRotatedInnerPanel = nil
    lastObservedPictureWide = nil
  }

  func isRunning(_ operation: Operation) -> Bool { running.contains(operation) }

  /// A build replaces the app, so a relaunch waits for it, and the reverse.
  var appIsBusy: Bool { isRunning(.build) || isRunning(.relaunch) }

  // MARK: App

  /// A cold build of a large app takes many minutes.
  private static let buildTimeoutSeconds: UInt64 = 20 * 60

  /// Builds the lane's app, installs it and opens it.
  func buildAndRun() {
    guard !appIsBusy else { return }
    if platform == .android {
      perform(.build, failureTitle: "The build did not finish") { [self] in
        flash("Building the app…")
        _ = try await invoke("launchApp", ["gradle": [String: Any]()], timeoutSeconds: Self.buildTimeoutSeconds)
        flash("The app is running.")
      }
      return
    }
    perform(.build, failureTitle: "The build did not finish") { [self] in
      let answer = try await invoke("listLaunchTargets", scoped(), timeoutSeconds: 60)
      let targets = try decode(answer, as: [DeviceLaunchTarget].self)
        .filter { $0.kind == "project" && $0.canBuild == true }
      guard let only = targets.first else {
        failure = DeviceActionFailure(
          title: "No app to build",
          message: "\(Brand.name) found no Xcode app in this lane. Ask the agent to set one up."
        )
        return
      }
      if targets.count > 1 {
        launchChoices = targets
        return
      }
      try await launch(only)
    }
  }

  /// Builds the app the person picked.
  func build(_ target: DeviceLaunchTarget) {
    launchChoices = []
    guard !appIsBusy else { return }
    perform(.build, failureTitle: "The build did not finish") { [self] in
      try await launch(target)
    }
  }

  private func launch(_ target: DeviceLaunchTarget) async throws {
    flash("Building \(target.name)…")
    var args = scoped(["targetId": target.id, "build": true, "mode": "live", "openDrawer": false])
    if let bundleId = target.bundleId { args["bundleId"] = bundleId }
    _ = try await invoke("launch", args, timeoutSeconds: Self.buildTimeoutSeconds)
    flash("\(target.name) is running.")
  }

  /// Closes the app in front and opens it again.
  func relaunch() {
    guard !appIsBusy else { return }
    perform(.relaunch) { [self] in
      guard let app = try await foregroundApp() ?? fallbackBundleId() else {
        flash("No app is open on the \(platform.noun).", warning: true)
        return
      }
      _ = try await invoke(
        "relaunchApp",
        platform == .apple ? scoped(["bundleId": app]) : ["packageName": app],
        timeoutSeconds: 60
      )
      flash("Relaunched the app.")
    }
  }

  /// The app in front by its id, or nil on the home screen.
  func foregroundApp() async throws -> String? {
    switch platform {
    case .apple:
      return nonEmptyTrimmed((try await invoke("getForegroundApp", scoped()) as? [String: Any])?["bundleId"] as? String)
    case .android:
      let answer = try await invoke("getDeviceSettings", ["fields": "foreground"]) as? [String: Any]
      return nonEmptyTrimmed(answer?["foregroundPackage"] as? String)
    }
  }

  /// The app whose log to read: the one in front, else the lane's.
  func logApp() async throws -> String? {
    try await foregroundApp() ?? fallbackBundleId()
  }

  // MARK: Device

  /// Turns the device itself, so the app lays out again.
  ///
  /// On an iPhone Duo's inner panel the display is mounted a quarter turn from
  /// the chassis (`appleDuoPanelOrientation`), so `"portrait"` yields a wide
  /// inner picture and `"landscape-left"` yields a tall one — the inverse of
  /// the cover screen and rigid iPhones.
  func rotate(pictureIsWide: Bool, isDuoInnerPanel: Bool = false) {
    perform(.rotate) { [self] in
      let currentDeviceId = nonEmptyTrimmed(deviceUdid())
      if currentDeviceId != lastRotatedDeviceId || isDuoInnerPanel != lastRotatedInnerPanel {
        lastRotatedDeviceId = currentDeviceId
        lastRotatedInnerPanel = isDuoInnerPanel
        lastRequestedWide = nil
        lastObservedPictureWide = pictureIsWide
      } else if let prevWide = lastObservedPictureWide, prevWide != pictureIsWide {
        // The device rotated externally (on the host or via app transition);
        // resync toggle state to observed orientation.
        lastRequestedWide = nil
        lastObservedPictureWide = pictureIsWide
      } else {
        lastObservedPictureWide = pictureIsWide
      }
      let currentlyWide = lastRequestedWide ?? pictureIsWide
      let wantsWide = !currentlyWide
      let next: String
      if platform == .apple && isDuoInnerPanel {
        next = wantsWide ? "portrait" : "landscape-left"
      } else {
        next = wantsWide ? (platform == .apple ? "landscape-left" : "landscape") : "portrait"
      }
      let answer = try await invoke("rotate", scoped(["orientation": next])) as? [String: Any]
      if answer?["applied"] as? Bool == false {
        let reason = answer?["reason"] as? String
        if reason == "APPLE_ROTATE_NOT_ADOPTED" {
          // The hardware rotated even though the foreground screen stayed on
          // its own axis; remember it so a second tap restores cleanly.
          lastRequestedWide = wantsWide
          if isDuoInnerPanel {
            flash("This app kept its orientation.", warning: true)
          } else {
            flash(wantsWide ? "This app stays portrait." : "Returned to portrait.", warning: wantsWide)
          }
        } else {
          flash("This app does not rotate.", warning: true)
        }
      } else {
        lastRequestedWide = wantsWide
      }
    }
  }

  func setAppearance(_ next: String) {
    guard next != appearance else { return }
    perform(.appearance) { [self] in
      readSettings(try await invoke("setAppearance", scoped(["appearance": next]), timeoutSeconds: 30))
      flash(next == "dark" ? "Dark appearance is on." : "Light appearance is on.")
    }
  }

  func setTextSize(_ next: DeviceTextSize) {
    guard platform == .apple, next.rawValue != textSize else { return }
    perform(.textSize) { [self] in
      readSettings(try await invoke("setContentSize", scoped(["contentSize": next.rawValue]), timeoutSeconds: 30))
      flash("Text size: \(next.title)")
    }
  }

  /// A fold pose of a Duo simulator.
  func fold(to pose: String) {
    perform(.fold) { [self] in
      _ = try await invoke("setPosture", scoped(["pose": pose, "follow": true]))
    }
  }

  /// Reads what the menu marks as chosen. The host asks the device several
  /// questions for this, so it runs when the picture starts, not on a poll.
  func loadSettings() async {
    // An old answer or none leaves the menu without a check mark.
    guard let answer = try? await invoke("getDeviceSettings", scoped(), timeoutSeconds: 30) else { return }
    readSettings(answer)
  }

  private func readSettings(_ answer: Any) {
    guard let settings = answer as? [String: Any] else { return }
    if let next = settings["appearance"] as? String {
      appearance = ["light", "dark"].contains(next) ? next : nil
    }
    if let next = settings["contentSize"] as? String { textSize = next }
  }

  func setRecording(_ on: Bool) {
    perform(.recording) { [self] in
      guard let syncService else { return }
      try await syncService.setDeviceRecording(on, platform: platform, laneId: laneId, chatSessionId: chatSessionId())
      flash(on ? "Recording started." : "Recording saved.")
    }
  }

  // MARK: Plumbing

  /// Names the device for the simulator's methods, which take one.
  private func scoped(_ args: [String: Any] = [:]) -> [String: Any] {
    guard platform == .apple, let udid = nonEmptyTrimmed(deviceUdid()) else { return args }
    return args.merging(["deviceUdid": udid]) { own, _ in own }
  }

  /// The log's methods take only the device.
  var logScope: [String: Any] { scoped() }

  func invoke(_ method: String, _ args: [String: Any], timeoutSeconds: UInt64 = 20) async throws -> Any {
    guard let syncService else { throw CancellationError() }
    return try await syncService.invokeDevice(
      platform,
      laneId: laneId,
      chatSessionId: chatSessionId(),
      method: method,
      args: args,
      timeoutSeconds: timeoutSeconds
    )
  }

  func decode<T: Decodable>(_ answer: Any, as type: T.Type) throws -> T {
    guard let syncService else { throw CancellationError() }
    return try syncService.decode(answer, as: type)
  }

  func sentence(for error: Error) -> String {
    platform == .apple
      ? appleSanitizedErrorMessage(SyncUserFacingError.message(for: error))
      : androidErrorSentence(error)
  }

  private func flash(_ text: String, warning: Bool = false) {
    note = DeviceActionNote(text: text, warning: warning)
  }

  /// One action of a kind at a time. A build's reason is long, so it gets an
  /// alert; every other failure is one passing line.
  private func perform(_ operation: Operation, failureTitle: String? = nil, _ work: @escaping @MainActor () async throws -> Void) {
    guard !running.contains(operation) else { return }
    running.insert(operation)
    Task {
      defer { running.remove(operation) }
      do {
        try await work()
      } catch is CancellationError {
        return
      } catch {
        if isSyncRequestTimeoutError(error) || isSyncWriteStillRunningError(error) {
          flash("The computer is still working on it.", warning: true)
        } else if let failureTitle {
          failure = DeviceActionFailure(title: failureTitle, message: sentence(for: error))
        } else {
          flash(sentence(for: error), warning: true)
        }
      }
      await onDone()
    }
  }
}

// MARK: - Presentation

extension View {
  /// What an action can ask or report over the live view: the app to build,
  /// a failed build's reason, and the app's log.
  func deviceActionDialogs(_ actions: DeviceActions, showsLog: Binding<Bool>) -> some View {
    modifier(DeviceActionDialogs(actions: actions, showsLog: showsLog))
  }
}

private struct DeviceActionDialogs: ViewModifier {
  @ObservedObject var actions: DeviceActions
  @Binding var showsLog: Bool

  func body(content: Content) -> some View {
    content
      .alert(
        "Build and run",
        isPresented: Binding(
          get: { !actions.launchChoices.isEmpty },
          set: { if !$0 { actions.launchChoices = [] } }
        )
      ) {
        ForEach(actions.launchChoices) { target in
          Button(target.name) { actions.build(target) }
        }
        Button("Cancel", role: .cancel) {}
      }
      .alert(
        actions.failure?.title ?? "",
        isPresented: Binding(get: { actions.failure != nil }, set: { if !$0 { actions.failure = nil } }),
        presenting: actions.failure
      ) { _ in
        Button("OK", role: .cancel) {}
      } message: { failure in
        Text(failure.message)
      }
      .sheet(isPresented: $showsLog) {
        DeviceLogSheet(actions: actions)
      }
  }
}
