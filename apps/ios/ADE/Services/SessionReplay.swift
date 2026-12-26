import Foundation
import PostHog
import SwiftUI
import UIKit

/// Which screen recorder, if any, this launch runs. Both draw the masked window
/// on the main thread again and again while the person scrolls and types
/// (Sentry's about once a second, waiting for an error; PostHog's after layout,
/// via its main run-loop observer). So most launches run
/// neither. It is one draw, made before either SDK installs its recorder, and
/// no launch runs both. Crash, hang and error reports do not depend on it.
enum LaunchRecorder: String {
  case none
  /// Sentry keeps the last seconds in memory and sends them with an error.
  case sentryOnError = "sentry"
  /// PostHog replay, for people its flags allow.
  case postHogReplay = "posthog"

  static let sentryOnErrorFraction = 0.05
  static let postHogReplayFraction = 0.10

  /// `draw` is uniform in 0..<1.
  static func chosen(for draw: Double) -> LaunchRecorder {
    if draw < sentryOnErrorFraction { return .sentryOnError }
    if draw < sentryOnErrorFraction + postHogReplayFraction { return .postHogReplay }
    return .none
  }

  /// `ADE_POSTHOG_REPLAY_DEV=1` or `ADE_SENTRY_REPLAY_DEV=1` picks the recorder
  /// for a developer run.
  static let thisLaunch: LaunchRecorder = {
    let environment = ProcessInfo.processInfo.environment
    if ProductAnalytics.isTruthyFlag(environment["ADE_POSTHOG_REPLAY_DEV"]) { return .postHogReplay }
    if ProductAnalytics.isTruthyFlag(environment["ADE_SENTRY_REPLAY_DEV"]) { return .sentryOnError }
    return chosen(for: .random(in: 0..<1))
  }()
}

/// PostHog mobile session replay. App target only: keep PostHog out of
/// `ADE/Shared`, `ADEWidgets` and `ADEClip`.
///
/// The SDK is linked for replay and nothing else. Every event it would send
/// besides `$snapshot` (lifecycle, screens, `$identify`, flag calls,
/// exceptions) is dropped in `beforeSend`; product events still go through
/// `ProductAnalytics`' own Capture API client. Recordings are screenshots with
/// every text, text input, image and system-sandboxed view masked, and the
/// surfaces that draw their own pixels (terminals, device streams, videos,
/// web scenes) are masked whole with `adeReplayMasked()`.
///
/// Recording follows analytics: no configuration or `DO_NOT_TRACK=1` means
/// no replay. Developer builds stay silent unless `ADE_POSTHOG_REPLAY_DEV=1`.
/// Only launches `LaunchRecorder` picked get this far; in the others the SDK is
/// never set up, so its run-loop observer is never installed and no flags are asked.
/// Who is recorded is the project's call: recording is linked to the
/// `session-replay-real-users` flag, false for DAEX team accounts. The SDK is
/// set up with replay off and recording starts only after a `/flags` answer
/// for the distinct id the product events use says true: the SDK's own start
/// reads its disk cache, which can belong to an earlier identity, and would
/// record an opening window before PostHog answered.
///
/// It records only while the app is active. The SDK draws a frame 25 ms after
/// it decides to, and checks then that it still records but not that the app
/// is still active; SwiftUI traps when its layers are drawn in the background
/// (ADE-IOS-3R).
enum SessionReplay {
  /// The project's linked flag, shared with the desktop and web recorders.
  static let linkedFlagKey = "session-replay-real-users"
  /// Turns replay off on iOS only. Recording needs this flag to be off or
  /// absent, so it exists in PostHog only while it is needed.
  static let killSwitchFlagKey = "session-replay-ios-disabled"
  /// How long one `/flags` answer serves later activations. Control Center
  /// and Face ID deactivate the app too, and a request for each would use up
  /// the project's flag quota. The first activation after it reads the kill
  /// switch; a session that stays in the foreground does not.
  static let answerLifetime: Duration = .seconds(30 * 60)
  /// Long enough to stay off the cold-start path.
  static let startDelay: Duration = .seconds(3)

  private static let lock = NSLock()
  private static var didSetup = false
  private static var didSchedule = false

  /// False from the start of `willResignActive`, where `applicationState`
  /// still reads active.
  @MainActor private static var isAppActive = false
  /// PostHog's last answer, and whom it was about.
  @MainActor private static var answer: (distinctId: String, allowed: Bool, at: ContinuousClock.Instant)?

  /// Sets replay up once, `startDelay` after launch. Call after the account
  /// has been reconciled, so the first `/flags` request names the right person.
  @MainActor
  static func scheduleStart() {
    guard LaunchRecorder.thisLaunch == .postHogReplay else { return }
    let shouldSchedule = lock.withLock { () -> Bool in
      guard !didSchedule else { return false }
      didSchedule = true
      return true
    }
    guard shouldSchedule else { return }
    Task { @MainActor in
      try? await Task.sleep(for: startDelay)
      await start()
    }
  }

  /// Points the SDK at the distinct id `ProductAnalytics` uses now (after a
  /// sign-in, sign-out or account switch). Recording stops at once and
  /// resumes only if PostHog's answer for the new id allows it.
  @MainActor
  static func syncIdentity() {
    guard lock.withLock({ didSetup }) else { return }
    let sdk = PostHogSDK.shared
    guard let distinctId = ProductAnalytics.shared.currentDistinctId() else {
      sdk.stopSessionRecording()
      return
    }
    guard sdk.getDistinctId() != distinctId else { return }
    sdk.stopSessionRecording()
    // An identified SDK keeps its id through `identify`; reset first.
    // The reset also drops the flags, so an earlier answer cannot start replay.
    sdk.reset()
    answer = nil
    sdk.identify(distinctId)
    startIfFlagAllows()
  }

  /// Records only while the app is active, on a true linked flag with the
  /// kill switch off. Asks PostHog for this distinct id's flags unless it
  /// answered lately. A failed request records nothing: the SDK would serve
  /// the flags it has on disk.
  @MainActor
  private static func startIfFlagAllows() {
    let sdk = PostHogSDK.shared
    let requestedFor = sdk.getDistinctId()
    guard isAppActive, ProductAnalytics.shared.currentDistinctId() == requestedFor else { return }
    if let answer, answer.distinctId == requestedFor, ContinuousClock.now - answer.at < answerLifetime {
      if answer.allowed { sdk.startSessionRecording(resumeCurrent: true) }
      return
    }
    sdk.reloadFeatureFlags { result in
      let errorsLoading = result.errorsLoading
      Task { @MainActor in
        let sdk = PostHogSDK.shared
        // An answer for an identity that has since changed decides nothing.
        guard sdk.getDistinctId() == requestedFor,
              ProductAnalytics.shared.currentDistinctId() == requestedFor else { return }
        let allowed = !errorsLoading
          && sdk.isFeatureEnabled(linkedFlagKey, sendFeatureFlagEvent: false)
          && !sdk.isFeatureEnabled(killSwitchFlagKey, sendFeatureFlagEvent: false)
        if !errorsLoading { answer = (requestedFor, allowed, .now) }
        // The app can leave the foreground while PostHog answers.
        if allowed, isAppActive {
          sdk.startSessionRecording(resumeCurrent: true)
        } else {
          sdk.stopSessionRecording()
        }
      }
    }
  }

  /// Stops recording as the app resigns active and resumes it on return.
  /// `start` calls it once, before setup, so nothing is missed meanwhile;
  /// until `didSetup` a notification only moves `isAppActive`. With no queue
  /// the block runs inside UIKit's notification, on the main thread, so a
  /// frame the SDK has already scheduled finds recording stopped.
  @MainActor
  private static func observeAppState() {
    isAppActive = UIApplication.shared.applicationState == .active
    let center = NotificationCenter.default
    center.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: nil) { _ in
      MainActor.assumeIsolated {
        isAppActive = false
        guard lock.withLock({ didSetup }) else { return }
        PostHogSDK.shared.stopSessionRecording()
      }
    }
    center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: nil) { _ in
      MainActor.assumeIsolated {
        isAppActive = true
        guard lock.withLock({ didSetup }) else { return }
        startIfFlagAllows()
      }
    }
  }

  /// The replay session id while recording, for `$exception` to link to.
  static func currentSessionId() -> String? {
    guard lock.withLock({ didSetup }), PostHogSDK.shared.isSessionReplayActive() else { return nil }
    return PostHogSDK.shared.getSessionId()
  }

  @MainActor
  private static func start() async {
    guard !lock.withLock({ didSetup }) else { return }
    guard isAllowedForThisBuild(),
          let configuration = ProductAnalytics.shared.replayConfiguration(),
          let distinctId = ProductAnalytics.shared.currentDistinctId() else {
      return
    }

    observeAppState()
    let projectToken = configuration.projectToken
    let host = configuration.host.absoluteString
    // The config is built off the main thread too: the first `PostHogConfig`
    // realizes the SDK's Objective-C classes, which waits on the runtime lock
    // while launch is still loading images, and froze the main thread past the
    // watchdog (ADE-IOS-34, in `PostHogRageClickConfig`'s init). `setup` opens
    // the SDK's disk storage and starts its queues, which froze it for seconds
    // on a cold device. The SDK supports setup off the main thread (it hops to
    // main itself for the UIKit reads), so only the wait happens here. Nothing
    // touches the SDK before `didSetup`.
    await Task.detached(priority: .utility) {
      PostHogSDK.shared.setup(makeConfig(projectToken: projectToken, host: host, distinctId: distinctId))
    }.value
    lock.withLock { didSetup = true }
    // A bootstrap is ignored for an install the SDK already identified as
    // someone else, and the account can change while setup runs; this moves
    // it to the id the product events use now (and then asks for flags).
    if PostHogSDK.shared.getDistinctId() != ProductAnalytics.shared.currentDistinctId() {
      syncIdentity()
    } else {
      startIfFlagAllows()
    }
  }

  /// Replay only, masked, off until `startIfFlagAllows` has PostHog's answer.
  /// `start` builds it on a background task.
  private static func makeConfig(projectToken: String, host: String, distinctId: String) -> PostHogConfig {
    let config = PostHogConfig(projectToken: projectToken, host: host)
    // Same person as the product events and the flag evaluation.
    config.bootstrap = PostHogBootstrapConfig(
      distinctId: distinctId,
      isIdentifiedId: distinctId.hasPrefix("ade_user_"),
      featureFlags: nil,
      featureFlagPayloads: nil
    )
    // Nothing but replay.
    config.captureApplicationLifecycleEvents = false
    config.captureScreenViews = false
    config.captureElementInteractions = false
    config.captureSwiftUIElementInteractions = false
    config.capturePushNotificationSubscriptions = false
    config.capturePushNotificationOpened = false
    config.sendFeatureFlagEvent = false
    config.surveys = false
    config.rageClickConfig.enabled = false
    config.errorTrackingConfig.autoCapture = false
    config.setDefaultPersonProperties = false
    config.disableGeoIp = true
    // `.identifiedOnly` lets signed-in replays link to the identified person
    // profile while signed-out snapshots stay personless (`$process_person_profile: false`).
    // Its own `$identify` is dropped below (`ProductAnalytics` owns `$identify`).
    config.personProfiles = .identifiedOnly
    // `startIfFlagAllows` explicitly loads flags via `reloadFeatureFlags`, so
    // skip the automatic preload during `setup()` to avoid doubling `/flags` calls.
    config.preloadFeatureFlags = false

    // Off at setup: `startIfFlagAllows` starts it once PostHog has answered.
    config.sessionReplay = false
    let replay = config.sessionReplayConfig
    // posthog-ios 4.x always records session replay as screenshots; the three
    // `maskAll*` flags below keep every text, input, image and sandboxed system
    // view painted over before a frame leaves the device. Scale is relative to
    // native pixels.
    replay.screenshotScale = 0.2
    replay.throttleDelay = 3
    replay.maskAllTextInputs = true
    replay.maskAllImages = true
    replay.maskAllSandboxedViews = true
    replay.captureNetworkTelemetry = false
    replay.captureLogs = false

    // Bound the offline backlog separately from cumulative queue writes.
    config.maxQueueSize = 100
    config.flushAt = 10
    config.maxBatchSize = 20
    config.flushIntervalSeconds = 30
    let budget = ReplayWriteBudget()
    config.setBeforeSend { event in
      guard event.event == "$snapshot" else { return nil }
      // Check the snapshot's own distinctId rather than current live identity
      // so a late touch batch flushed during sign-in/sign-out keeps its own
      // person-profile marker.
      let isIdentified = event.distinctId.hasPrefix("ade_user_")
      if isIdentified {
        event.properties.removeValue(forKey: "$process_person_profile")
      } else {
        event.properties["$process_person_profile"] = false
      }
      event.properties["$geoip_disable"] = true
      guard JSONSerialization.isValidJSONObject(event.properties),
            let data = try? JSONSerialization.data(withJSONObject: event.properties),
            budget.admit(bytes: data.count + event.distinctId.utf8.count + projectToken.utf8.count + 512)
      else { return nil }
      return event
    }

    #if DEBUG
    config.debug = ProductAnalytics.isTruthyFlag(ProcessInfo.processInfo.environment["ADE_POSTHOG_REPLAY_DEBUG"])
    #endif
    return config
  }

  /// Shipped builds record; a developer run from Xcode or a simulator only
  /// with `ADE_POSTHOG_REPLAY_DEV=1`, like Sentry's `ADE_SENTRY_DEV`. Apple's
  /// review farm (`ADEAnalyticsReviewContext`) is never recorded: its signed-out
  /// sessions filled most recordings. Other signed-out sessions still record.
  private static func isAllowedForThisBuild() -> Bool {
    guard ADEAnalyticsReviewContext.current == nil else { return false }
    #if DEBUG
    let isDevelopmentRun = true
    #elseif targetEnvironment(simulator)
    let isDevelopmentRun = true
    #else
    let isDevelopmentRun = false
    #endif
    guard isDevelopmentRun else { return true }
    return ProductAnalytics.isTruthyFlag(ProcessInfo.processInfo.environment["ADE_POSTHOG_REPLAY_DEV"])
  }
}

extension View {
  /// Paints this view over in session replay. For surfaces that draw their
  /// own pixels, where replay's text and image masking cannot see the content:
  /// terminals, device and desktop streams, video, web scenes.
  func adeReplayMasked() -> some View {
    postHogMask()
  }
}

/// Charge before PostHog persists each snapshot, including touches. At most
/// 25 hourly buckets overlap any 24 hours (300 MiB), leaving room for replay
/// buffer migration, file overhead and other app writes. Reserve in chunks
/// so relaunches cannot reset the allowance or require a write per frame.
final class ReplayWriteBudget: @unchecked Sendable {
  private let lock = NSLock()
  private let defaults: UserDefaults
  private let key = "ade.replay.writeReservation"
  private var hour = -1
  private var reserved = 0
  private var remaining = 0

  init(defaults: UserDefaults = .standard) {
    self.defaults = defaults
    if let saved = defaults.dictionary(forKey: key) as? [String: Int] {
      hour = saved["hour"] ?? -1
      reserved = saved["bytes"] ?? 0
    }
  }

  func admit(bytes: Int, now: Date = Date()) -> Bool {
    lock.withLock {
      let current = Int(now.timeIntervalSince1970 / 3600)
      if current > hour {
        hour = current
        reserved = 0
        remaining = 0
      }
      // Round up to a file block, including the event envelope above.
      let charge = ((bytes + 4095) / 4096) * 4096
      let available = 12 * 1024 * 1024 - reserved
      guard charge <= remaining + available else { return false }
      if charge > remaining {
        let chunk = min(available, max(256 * 1024, charge - remaining))
        reserved += chunk
        remaining += chunk
        defaults.set(["hour": hour, "bytes": reserved], forKey: key)
      }
      remaining -= charge
      return true
    }
  }
}
