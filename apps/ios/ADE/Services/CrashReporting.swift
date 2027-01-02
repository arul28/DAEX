import Combine
import Darwin
import Foundation
import Sentry
import os

/// Crash and error reporting through Sentry (sentry-cocoa). App target only:
/// keep Sentry out of `ADE/Shared`, `ADEWidgets` and `ADEClip`, which compile
/// into extensions with tight memory limits.
///
/// Every event passes `ADECrashScrubber` before it leaves the device. The Sentry
/// user is the pseudonymous account hash `ProductAnalytics` already uses, never
/// the Clerk id, email or name. `sendDefaultPii` stays false, so no IP address.
enum CrashReporting {
  private static var didStart = false

  /// Starts Sentry for Release and TestFlight builds. Debug and simulator runs
  /// stay silent unless `ADE_SENTRY_DEV=1` opts in (those events are sent with
  /// environment `development`). `ADE_SENTRY_DSN` overrides the Info.plist DSN.
  /// `ADE_SENTRY_DISABLED=1` or `DO_NOT_TRACK=1` turns reporting off, and so
  /// does an analytics opt-out stored by an earlier build: a choice someone
  /// already made covers error tracking too.
  static func start() {
    guard !didStart else { return }
    let environment = ProcessInfo.processInfo.environment
    // A Debug run turns analytics off. `ADE_SENTRY_DEV=1` still reports, as it
    // did before that. `DO_NOT_TRACK` turns both off.
    if ProductAnalytics.isTruthyFlag(environment["DO_NOT_TRACK"])
      || ProductAnalytics.isTruthyFlag(environment["ADE_SENTRY_DISABLED"]) {
      return
    }
    if !ProductAnalytics.shared.isEnabled && !ProductAnalytics.isTruthyFlag(environment["ADE_SENTRY_DEV"]) {
      return
    }
    #if DEBUG
    let isDebugBuild = true
    #else
    let isDebugBuild = false
    #endif
    #if targetEnvironment(simulator)
    let isSimulator = true
    #else
    let isSimulator = false
    #endif
    let isDevelopmentRun = isDebugBuild || isSimulator
    if isDevelopmentRun, environment["ADE_SENTRY_DEV"] != "1" {
      return
    }
    guard let dsn = resolvedDSN(environment: environment) else { return }

    didStart = true
    // Pre-compile the scrubber's ICU regexes off the main thread so the first
    // launch breadcrumb never compiles them synchronously inside `beforeBreadcrumb`.
    DispatchQueue.global(qos: .utility).async {
      ADECrashScrubber.warmPatterns()
    }
    // Made now, so that its clock starts with the process and not with the first publish.
    _ = ADEHangContext.shared
    let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String
    let firstPartyTargets = firstPartyURLPatterns()
    let distribution = ADEAnalyticsDistribution.current
    SentrySDK.start { options in
      options.dsn = dsn
      // The ADE Beta app reports as `beta`, never as production, so a beta's
      // errors cannot read as the store app's (`sentryEnvironment`).
      options.environment = sentryEnvironment(isDevelopmentRun: isDevelopmentRun, releaseChannel: distribution.releaseChannel)
      options.dist = build
      // releaseName stays unset: the SDK sends bundleId@shortVersion+build,
      // which matches the App Store Connect build.
      options.sendDefaultPii = false
      options.attachScreenshot = false
      options.attachViewHierarchy = false
      options.enableMetricKit = true
      options.enableAppHangTracking = true
      // A hang the main thread was not fully blocked for is a slow frame, not
      // a freeze; MetricKit (on above) still reports those from the OS.
      options.enableReportNonFullyBlockingAppHangs = false
      options.enableWatchdogTerminationTracking = true
      options.enableLogs = true
      // A build below its minimum sends no logs and starts no traces either
      // (see `beforeSend`). A nil from the sampler means "use the rate below".
      options.beforeSendLog = { log in PhoneUpdateGateFlag.isBlocked ? nil : log }
      options.tracesSampler = { _ in PhoneUpdateGateFlag.isBlocked ? NSNumber(value: 0) : nil }
      options.tracesSampleRate = 0.05
      options.tracePropagationTargets = firstPartyTargets
      options.enableCaptureFailedRequests = true
      options.failedRequestTargets = firstPartyTargets
      // With both rates 0 the SDK never draws the screen. Any rate above 0
      // draws it on the main thread all through the launch, error or not, so
      // the choice is per launch and a chosen one keeps every error's replay.
      options.sessionReplay.sessionSampleRate = 0
      options.sessionReplay.onErrorSampleRate = LaunchRecorder.thisLaunch == .sentryOnError ? 1.0 : 0
      options.sessionReplay.maskAllText = true
      options.sessionReplay.maskAllImages = true
      options.beforeBreadcrumb = { crumb in ADECrashScrubber.scrub(crumb) }
      // The budget decides first, on the raw event; the scrubber only cleans.
      options.beforeSend = { event in
        // A build below its minimum is no longer supported: nobody fixes
        // what it reports (`ClientUpdateGate.swift`).
        if PhoneUpdateGateFlag.isBlocked { return nil }
        if isIdleRunLoopAppHang(event) || isNoiseHang(event) || isAccessibilityLoadAppHang(event) { return nil }
        groupAppHang(event)
        guard ADECrashEventLimiter.shared.admit(ADECrashScrubber.fingerprint(for: event)) else { return nil }
        let scrubbed = ADECrashScrubber.scrub(event)
        // PostHog error tracking gets what Sentry admitted, never more.
        if let report = exceptionReport(from: scrubbed) {
          ProductAnalytics.shared.captureException(report)
        }
        return scrubbed
      }
    }
    // The tags every ADE Sentry project carries (`sentryCommonTags` in
    // `shared/sentry/config.ts`). The OS is Sentry's own `os` tag. `machine_id`
    // is this app on this phone, the value PostHog events carry
    // (`DirectPostHogProductAnalyticsSink.machineID`).
    let reportEnvironment = sentryEnvironment(isDevelopmentRun: isDevelopmentRun, releaseChannel: distribution.releaseChannel)
    SentrySDK.configureScope { scope in
      scope.setTag(value: "ios", key: "surface")
      scope.setTag(value: "ios", key: "client")
      scope.setTag(value: isDevelopmentRun ? "development" : distribution.releaseChannel, key: "release_channel")
      scope.setTag(value: reportEnvironment, key: "environment")
      scope.setTag(value: distribution.rawValue, key: "distribution")
      // Lets hangs be compared between launches with and without a recorder.
      scope.setTag(value: LaunchRecorder.thisLaunch.rawValue, key: "launch_recorder")
      if let machineID = DirectPostHogProductAnalyticsSink.machineID {
        scope.setTag(value: machineID, key: "machine_id")
      }
    }
    setReviewTags()
    setUser(accountId: nil)
    // SyncService loads the replica and outbox before ADEApp.init calls start().
    // Drain only after the SDK and its privacy hooks are fully installed.
    let pending = syncDiagnostics.withLock { state in
      state.ready = true
      return state.seen
    }
    for (failure, context) in pending { sendSyncFailure(failure, context: context) }
  }

  /// No payloads, host codes, paths or underlying errors cross this boundary.
  enum SyncFailure: String, Error {
    case replicaOpen = "database.replica_open"
    case replicaReset = "database.replica_reset"
    case outboxDecode = "sync.outbox_decode"
    case outboxEncode = "sync.outbox_encode"
    case outboxInvalid = "sync.outbox_drop_invalid"
    case outboxUnsupported = "sync.outbox_drop_unsupported"
    case outboxProtocol = "sync.outbox_drop_protocol"
    case chatSnapshot = "sync.pending_chat_storage"
    case cursorStorage = "sync.cursor_storage"
    case batchStorage = "sync.batch_storage"
    case intentPayload = "intent.missing_target"
    case intentProtocol = "intent.command_protocol"
    case incomingFrame = "sync.incoming_frame"
    case fleetFrame = "sync.fleet_frame"
    case changesetApply = "sync.changeset_apply"
    case changesetExport = "sync.changeset_export"
    case changesetEncode = "sync.changeset_encode"
    case changesetStalled = "sync.changeset_stalled"
    case historyReset = "sync.host_history_reset"
    case changeLogPrune = "sync.changelog_prune"
    case chatLogReset = "chat_log.corruption_reset"
    case chatLogOpen = "chat_log.unavailable"
    case chatLogFlush = "chat_log.flush_failed"
  }

  // At most once per category per process, even across reconnects. Keep the
  // SDK off the database queue and main actor, including on a startup failure.
  private static let syncDiagnostics = OSAllocatedUnfairLock(
    initialState: (ready: false, seen: [SyncFailure: [String: String]]())
  )

  static func reportSyncFailure(
    _ failure: SyncFailure,
    operation: StaticString? = nil,
    reason: StaticString? = nil,
    outcome: StaticString? = nil,
    retry: StaticString? = nil
  ) {
    let context = syncDiagnostics.withLock { state -> [String: String]? in
      guard state.seen[failure] == nil else { return nil }
      var fields = ["area": failure.rawValue]
      fields["operation"] = operation?.description
      fields["reason"] = reason?.description
      fields["outcome"] = outcome?.description
      fields["retry"] = retry?.description
      state.seen[failure] = fields
      return state.ready ? fields : nil
    }
    if let context { sendSyncFailure(failure, context: context) }
  }

  private static func sendSyncFailure(_ failure: SyncFailure, context: [String: String]) {
    DispatchQueue.global(qos: .utility).async {
      capture(failure, context: context, withText: false)
    }
  }

  /// Marks, or stops marking, every later event as one from Apple's review farm.
  /// `is_internal` means only that here: a person's phone has no team-install
  /// marker.
  static func setReviewTags() {
    guard didStart else { return }
    let review = ADEAnalyticsReviewContext.current
    SentrySDK.configureScope { scope in
      if let review {
        scope.setTag(value: review.rawValue, key: "review_context")
        scope.setTag(value: "true", key: "is_internal")
      } else {
        scope.removeTag(key: "review_context")
        scope.removeTag(key: "is_internal")
      }
    }
  }

  /// Reports a handled error. `context` holds short facts such as `area`; values
  /// are scrubbed before they are sent. Cancellations and benign offline states
  /// are dropped, because they are not bugs. `withText: false` leaves out what
  /// the error says: a computer's answer can name a project or a folder.
  static func capture(_ error: Error, context: [String: String] = [:], withText: Bool = true) {
    if error is CancellationError { return }
    if let urlError = error as? URLError, benignURLErrorCodes.contains(urlError.code) { return }
    // A paired machine that is asleep, busy or on a slow link; the user is
    // told to try again, and nothing on the phone failed.
    if error.localizedDescription == SyncRequestTimeout.message { return }
    let area = context["area"] ?? "unknown"
    let typeName = errorTypeName(error)
    let fingerprint = ["ios", area, typeName]
    var reported = reportableError(error, typeName: typeName)
    if !withText {
      let bare = reported as NSError
      reported = NSError(domain: bare.domain, code: bare.code, userInfo: [NSLocalizedDescriptionKey: typeName])
    }
    _ = SentrySDK.capture(error: reported) { scope in
      scope.setFingerprint(fingerprint)
      scope.setTag(value: area, key: "area")
      scope.setContext(value: ADECrashScrubber.scrubDictionary(context as [String: Any]), key: "ade")
      guard withText else { return }
      // The associated values, which the title must not carry, with every
      // quoted value (a machine name, a route label) left out.
      scope.setExtra(value: redactedErrorDescription(error), key: "error_description")
    }
  }

  /// Reports a project change or copy that failed beside the message the
  /// person sees: its category and codes, never its text. An expected refusal
  /// (no connection, a rule of the account, a folder to choose) is not a bug,
  /// so it stays a breadcrumb.
  static func captureProjectFailure(_ error: Error, area: String) {
    var context = ["area": area]
    var expected = false
    if let change = error as? AccountProjectsClient.ChangeError {
      if let status = change.status {
        context["category"] = status >= 500 || change.unconfirmed ? "server" : "refused"
        context["status"] = String(status)
      } else {
        context["category"] = "no_answer"
      }
      context["code"] = change.code
      let expectedCodes: Set<String> = [
        "verification_required",
        "unverified_ip_rate_limited",
        "account_blocked",
        "rate_limited",
        "hosted_daily_limit",
        "hosted_storage_quota_exceeded",
        "too_many_projects",
        "free_plan_refused",
        "github_required",
        "free_github_hold",
      ]
      expected = change.status == nil || change.code.map(expectedCodes.contains) == true
    } else if let copy = error as? PhoneCopyFailure {
      context["category"] = copy.isRefusal ? "refused" : "copy_stopped"
      expected = copy.isRefusal
    } else {
      context["category"] = "failed"
      context["code"] = String((error as NSError).code)
    }
    if expected {
      breadcrumb(area, message: "expected refusal", data: context)
    } else {
      capture(error, context: context, withText: false)
    }
  }

  /// `production` for the store app (TestFlight or App Store), `beta` for the
  /// ADE Beta app, `development` for a debug or simulator run: the desktop's
  /// rule (`resolveSentryEnvironment`), from the same `releaseChannel`.
  static func sentryEnvironment(isDevelopmentRun: Bool, releaseChannel: String) -> String {
    if isDevelopmentRun || releaseChannel == "development" { return "development" }
    return releaseChannel == "stable" ? "production" : releaseChannel
  }

  /// The error's type, bare: `AccountAdoptionRoutesExhaustedError`, never the
  /// module path with its per-build `(unknown context at $10422b9a4)`.
  static func errorTypeName(_ error: Error) -> String {
    let described = String(describing: type(of: error))
    let bare = described.split(separator: ".").last.map(String.init) ?? described
    return bare.isEmpty ? "Error" : bare
  }

  /// What Sentry titles the issue by. A Swift error is reported under its bare
  /// type name with no description: sentry-cocoa otherwise titles it
  /// `String(describing:)`, associated values and all (a machine's name), and
  /// its domain carries a per-build address. A Foundation error keeps its
  /// domain and code; its description is scrubbed like everything else.
  static func reportableError(_ error: Error, typeName: String) -> Error {
    let nsError = error as NSError
    let swiftNative = nsError.domain.contains("unknown context at")
      || nsError.domain == String(reflecting: type(of: error))
      || nsError.domain.hasSuffix(".\(typeName)")
    guard swiftNative else { return error }
    return NSError(domain: typeName, code: nsError.code, userInfo: [NSLocalizedDescriptionKey: typeName])
  }

  static func redactedErrorDescription(_ error: Error) -> String {
    let described = String(describing: error)
    let unquoted = described.replacingOccurrences(of: #""(?:[^"\\]|\\.)*""#, with: "\"<redacted>\"", options: .regularExpression)
    return String(ADECrashScrubber.scrubString(unquoted).prefix(1_000))
  }

  /// Adds a breadcrumb. Put only names and counts in `data`, never prompt,
  /// transcript, path or token text. The scrubber checks it anyway.
  static func breadcrumb(_ category: String, message: String? = nil, data: [String: String] = [:]) {
    let crumb = Sentry.Breadcrumb(level: .info, category: category)
    crumb.message = message.map { ADECrashScrubber.scrubString($0) }
    crumb.data = ADECrashScrubber.scrubDictionary(data as [String: Any])
    SentrySDK.addBreadcrumb(crumb)
  }

  private static var lastDisplayLayout: String?

  /// The layout the window is in (phone, wide, the Duo's edge bar, its fold),
  /// as tags on every later event plus one breadcrumb when it changes. It
  /// sends nothing of its own, so a Duo crash names its posture at no cost
  /// to the event budget. Geometry calls this often; only changes count.
  static func setDisplayLayout(family: String, edgeBar: Bool, fold: String) {
    guard didStart else { return }
    let key = "\(family)|\(edgeBar)|\(fold)"
    guard key != lastDisplayLayout else { return }
    lastDisplayLayout = key
    SentrySDK.configureScope { scope in
      scope.setTag(value: family, key: "display.family")
      scope.setTag(value: edgeBar ? "yes" : "no", key: "display.edge_bar")
      scope.setTag(value: fold, key: "display.fold")
    }
    breadcrumb("layout", message: "\(family) fold=\(fold) edgeBar=\(edgeBar)")
  }

  private static var lastScreen: String?

  /// The ADE screen shown last, as a tag on every later event plus one
  /// breadcrumb when it changes. An app hang's stack names only system code:
  /// in the 13 hangs of ADE-IOS-1B (2026-10-23 to 2026-11-05) no main thread
  /// held an ADE function, so the screen is what tells which view was
  /// updating. Like the layout, it sends nothing of its own.
  static func setScreen(_ screen: String) {
    guard didStart, screen != lastScreen else { return }
    lastScreen = screen
    SentrySDK.configureScope { scope in
      scope.setTag(value: screen, key: "screen")
    }
    breadcrumb("screen", message: screen)
    MainStackMonitor.checkSoon()
  }

  /// Sets the Sentry user. A non-empty `accountId` (the Clerk user id) is hashed
  /// the same way PostHog hashes it. `nil` falls back to the anonymous install
  /// id that PostHog already uses, so sign-out never keeps the old account.
  /// With analytics off there is no id, and events carry no user.
  static func setUser(accountId: String?) {
    let normalized = accountId?.trimmingCharacters(in: .whitespacesAndNewlines)
    let userId: String?
    if let normalized, !normalized.isEmpty {
      userId = ProductAnalytics.accountHash(normalized)
    } else {
      userId = ProductAnalytics.shared.currentDistinctId()
    }
    guard let userId else {
      SentrySDK.setUser(nil)
      return
    }
    let user = Sentry.User()
    user.userId = userId
    SentrySDK.setUser(user)
  }

  /// An app hang whose main thread sat idle in its run loop: the app was
  /// suspended (or the detector misfired) while nothing ran. Decided on
  /// library names and in-app flags, because Sentry fills in no function
  /// names on device; a hang with real work on the stack is always kept.
  private static func isIdleRunLoopAppHang(_ event: Sentry.Event) -> Bool {
    guard let exception = event.exceptions?.last,
          exception.type?.contains("App Hang") == true else { return false }
    let stacktrace = exception.stacktrace
      ?? event.threads?.first(where: { $0.current?.boolValue == true })?.stacktrace
    guard let frames = stacktrace?.frames else { return false }
    return ADEAppHangStack.isIdleRunLoop(frames.map {
      ADEAppHangStack.Frame(package: $0.package, inApp: $0.inApp?.boolValue == true)
    })
  }

  /// A non-fatal app hang inside iOS loading its accessibility settings bundle
  /// (an accessibility setting changed; Apple's review devices do it on
  /// launch), with no ADE code in the run loop: the system's work, not ours
  /// (ADE-IOS-25). A watchdog kill is always kept.
  private static func isAccessibilityLoadAppHang(_ event: Sentry.Event) -> Bool {
    guard event.level != .fatal, let exception = event.exceptions?.last,
          let type = exception.type, type.contains("App Hang"), !type.hasPrefix("Fatal") else { return false }
    let stacktrace = exception.stacktrace
      ?? event.threads?.first(where: { $0.current?.boolValue == true })?.stacktrace
    guard let frames = stacktrace?.frames else { return false }
    return ADEAppHangStack.isAccessibilityLoad(frames.map {
      ADEAppHangStack.Frame(package: $0.package, inApp: $0.inApp?.boolValue == true)
    })
  }

  /// A hang report that is not a freeze someone saw: see `ADEHangReportFilter`.
  private static func isNoiseHang(_ event: Sentry.Event) -> Bool {
    guard let exception = event.exceptions?.last else { return false }
    return ADEHangReportFilter.isNoise(
      type: exception.type,
      value: exception.value,
      isFatal: event.level == .fatal
    )
  }

  /// Early cold-launch window in which an unattributed hang (no in-app frame
  /// and no shown ADE screen yet) gets its own `launch_no_app_frame`
  /// fingerprint so launch freezes do not merge into the post-launch
  /// `no_app_frame` catch-all bucket (`ADE-IOS-3D`).
  static let launchHangWindowSeconds = 10

  static func appHangSecondsSinceLaunch(
    hangSnapshotSeconds: Int?,
    appContext: [String: Any]?,
    eventTimestamp: Date?
  ) -> Int? {
    if let hangSnapshotSeconds { return hangSnapshotSeconds }
    guard let eventTimestamp, let rawStart = appContext?["app_start_time"] else { return nil }
    let startDate: Date?
    if let date = rawStart as? Date {
      startDate = date
    } else if let text = rawStart as? String {
      startDate = (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(text))
        ?? (try? Date.ISO8601FormatStyle(includingFractionalSeconds: false).parse(text))
    } else if let number = rawStart as? NSNumber {
      startDate = Date(timeIntervalSince1970: number.doubleValue)
    } else {
      startDate = nil
    }
    guard let startDate else { return nil }
    let elapsed = eventTimestamp.timeIntervalSince(startDate)
    guard elapsed.isFinite, elapsed >= 0 else { return nil }
    return Int(elapsed)
  }

  static func appHangFingerprintSite(
    innermostAppFunction: String?,
    shownScreen: String?,
    isMetricKitHang: Bool,
    secondsSinceLaunch: Int?
  ) -> String {
    if let innermostAppFunction { return innermostAppFunction }
    if !isMetricKitHang, let shownScreen { return "screen:\(shownScreen)" }
    if !isMetricKitHang,
       let secondsSinceLaunch,
       (0...launchHangWindowSeconds).contains(secondsSinceLaunch) {
      return "launch_no_app_frame"
    }
    return "no_app_frame"
  }

  /// One issue per kind of app hang, not per duration. The SDK titles a hang
  /// with its length ("App hanging between 3.9 and 4.7 seconds") and the
  /// phone's stacks differ in system frames, so Sentry made a new issue for
  /// nearly every hang. The kind is the exception type (`App Hang Fully
  /// Blocked`, `Fatal App Hang Fully Blocked` for a watchdog kill) plus where
  /// the main thread was: the innermost ADE function when the phone named
  /// one, else the ADE screen shown (`screen` tag), else `launch_no_app_frame`
  /// within the early cold-launch window, else `no_app_frame`.
  /// Keying a stack with no ADE frame on its innermost system library split
  /// one freeze into many issues (SwiftUI, CoreFoundation, QuartzCore, … by
  /// where the sampler caught it); the screen is what tells which view hung.
  ///
  /// The OS's own hang reports (MetricKit's `MXHangDiagnostic`) get the same
  /// treatment: their title carries the duration ("hangDuration:2.4 sec"), so
  /// each one opened its own issue. They group as `mx_hang` plus the ADE
  /// function, else `no_app_frame`: a MetricKit report arrives a day later,
  /// so the screen shown then says nothing about it.
  private static func groupAppHang(_ event: Sentry.Event) {
    guard let exception = event.exceptions?.last, let type = exception.type else { return }
    let isMetricKitHang = type == "MXHangDiagnostic"
    guard isMetricKitHang || type.contains("App Hang") else { return }
    // A MetricKit report may mark no thread as current; its first thread with
    // frames is then the hung one (MetricKit lists the main thread first).
    let stacktrace = exception.stacktrace
      ?? event.threads?.first(where: { $0.current?.boolValue == true })?.stacktrace
      ?? (isMetricKitHang ? event.threads?.first(where: { $0.stacktrace?.frames.isEmpty == false })?.stacktrace : nil)
    let frames = stacktrace?.frames ?? []
    let screenTag: String? = event.tags?["screen"]
    // Only one of ADE's own screen names reaches a fingerprint.
    let shownScreen: String? = screenTag.flatMap { ADEAnalyticsScreen(rawValue: $0)?.rawValue }
    // A MetricKit report arrives a day later, so this launch's age and publish
    // counts say nothing about it.
    let hangSnapshot: [String: Any]? = isMetricKitHang ? nil : ADEHangContext.shared.snapshot(at: event.timestamp)
    // Fatal cold-launch hangs are reported on the next launch, so `hangSnapshot`
    // is nil. Fall back to Sentry's per-event `context.app.app_start_time` vs
    // `event.timestamp` so fatal launch hangs still bucket as `launch_no_app_frame`.
    let secondsSinceLaunch = isMetricKitHang
      ? nil
      : appHangSecondsSinceLaunch(
        hangSnapshotSeconds: hangSnapshot?["seconds_since_launch"] as? Int,
        appContext: event.context?["app"],
        eventTimestamp: event.timestamp
      )
    let site = appHangFingerprintSite(
      innermostAppFunction: innermostAppFunction(frames),
      shownScreen: shownScreen,
      isMetricKitHang: isMetricKitHang,
      secondsSinceLaunch: secondsSinceLaunch
    )
    let kind = isMetricKitHang ? ["ios", "mx_hang"] : ["ios", "app_hang", type]
    event.fingerprint = kind + [site]
    if isMetricKitHang { return }
    // What fed the main thread before the hang. Many hangs hold no ADE frame
    // at all: the stack is SwiftUI working through view updates (ADE-IOS-27,
    // 8 seconds after launch) and says nothing about which state kept
    // changing. The publish counts and the app's age do.
    if var hang = hangSnapshot {
      // A phone in Low Power Mode or running hot is slowed down: a 4 s SwiftUI
      // update with no ADE frame on a throttled CPU (ADE-IOS-2M came at 5%
      // battery) reads differently from one on a cool, charged phone.
      let process = ProcessInfo.processInfo
      hang["low_power_mode"] = process.isLowPowerModeEnabled
      hang["thermal_state"] = thermalStateName(process.thermalState)
      var context = event.context ?? [:]
      context["ade_hang"] = hang
      event.context = context
    }
  }

  private static func thermalStateName(_ state: ProcessInfo.ThermalState) -> String {
    switch state {
    case .nominal: return "nominal"
    case .fair: return "fair"
    case .serious: return "serious"
    case .critical: return "critical"
    @unknown default: return "unknown"
    }
  }

  /// Counts every `objectWillChange` of one of the app's shared models, for
  /// `ADEHangContext`. Does nothing until crash reporting has started, so
  /// tests and previews that build a model pay nothing. One counter per
  /// `source`: watching a source again replaces the earlier watch.
  static func watchPublishes<P: Publisher>(of publisher: P, source: String) where P.Failure == Never {
    guard didStart else { return }
    publishWatches[source] = publisher.sink { _ in ADEHangContext.shared.notePublish(source) }
  }

  private static var publishWatches: [String: AnyCancellable] = [:]

  /// The innermost in-app frame's function, skipping the entry point every
  /// stack has (`main`, `ADEApp.$main`). Nil when the phone sent no names.
  private static func innermostAppFunction(_ frames: [Sentry.Frame]) -> String? {
    frames.reversed().first(where: { frame in
      guard frame.inApp?.boolValue == true, let function = frame.function, !function.isEmpty else { return false }
      return function != "main" && !function.hasSuffix(".$main")
    })?.function
  }

  /// Reads a scrubbed Sentry error event into the report PostHog's
  /// `$exception` is built from. Transactions and info/debug messages are
  /// not errors and are not mirrored.
  static func exceptionReport(from event: Sentry.Event) -> ADEAnalyticsExceptionReport? {
    if let type = event.type, type != "event" { return nil }
    let level: String
    switch event.level {
    case .fatal: level = "fatal"
    case .error: level = "error"
    case .warning: level = "warning"
    default: return nil
    }
    // Sentry lists a cause chain oldest first, so the outermost error comes
    // last. PostHog reads the first entry as the headline, so it is reversed.
    // A handled error carries its stack on the thread that captured it.
    let currentThreadStack = event.threads?.first(where: { $0.current?.boolValue == true })?.stacktrace
    let sentryExceptions = event.exceptions ?? []
    var exceptions: [ADEAnalyticsExceptionReport.Exception] = sentryExceptions.enumerated().reversed().map { index, exception in
      let stacktrace = exception.stacktrace
        ?? (index == sentryExceptions.count - 1 ? currentThreadStack : nil)
      return ADEAnalyticsExceptionReport.Exception(
        type: exception.type ?? "Error",
        value: exception.value,
        mechanism: exception.mechanism?.type,
        handled: exception.mechanism?.handled?.boolValue ?? true,
        frames: (stacktrace?.frames ?? []).map { frame in
          ADEAnalyticsExceptionReport.Frame(
            module: frame.package ?? frame.module,
            filename: frame.fileName,
            function: frame.function,
            line: frame.lineNumber?.intValue,
            instructionAddress: frame.instructionAddress,
            imageAddress: frame.imageAddress,
            inApp: frame.inApp?.boolValue ?? false
          )
        }
      )
    }
    if exceptions.isEmpty {
      // A captured message: no stack, the scrubbed text is the value.
      guard let message = event.message?.formatted, !message.isEmpty else { return nil }
      exceptions = [.init(type: "Problem", value: message, mechanism: "capture_message", handled: true, frames: [])]
    }
    let fingerprint = event.fingerprint.flatMap { $0.isEmpty ? nil : $0.joined(separator: "|") }
    return ADEAnalyticsExceptionReport(
      exceptions: exceptions,
      level: level,
      fingerprint: fingerprint,
      replaySessionId: SessionReplay.currentSessionId(),
      screen: event.tags?["screen"],
      hang: event.context?["ade_hang"].map(hangReport(from:))
    )
  }

  /// The numbers and closed words of an app hang's `ade_hang` context
  /// (`groupAppHang`), for PostHog. `sanitizedExceptionProperties` keeps only
  /// the allowlisted ones.
  private static func hangReport(from context: [String: Any]) -> ADEAnalyticsExceptionReport.Hang {
    var publishes: [String: ADEAnalyticsExceptionReport.Hang.Publishes] = [:]
    for (source, value) in context["publishes"] as? [String: Any] ?? [:] {
      guard let counts = value as? [String: Any] else { continue }
      publishes[source] = ADEAnalyticsExceptionReport.Hang.Publishes(
        last10s: counts["last_10s"] as? Int,
        peakPerSecond: counts["peak_per_second"] as? Int
      )
    }
    return ADEAnalyticsExceptionReport.Hang(
      secondsSinceLaunch: context["seconds_since_launch"] as? Int,
      lowPowerMode: context["low_power_mode"] as? Bool,
      thermalState: context["thermal_state"] as? String,
      publishes: publishes
    )
  }

  // MARK: - Configuration helpers

  /// Network error and trace targets: ADE's own Workers only, never third parties.
  private static func firstPartyURLPatterns() -> [String] {
    ["ADEAccountDirectoryBaseURL", "ADEPushRelayBaseURL"].compactMap { key -> String? in
      guard let raw = Bundle.main.object(forInfoDictionaryKey: key) as? String else { return nil }
      let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !value.isEmpty, !value.hasPrefix("$("),
            let host = URL(string: value)?.host, !host.isEmpty else { return nil }
      return "^https://" + NSRegularExpression.escapedPattern(for: host)
    }
  }

  private static func resolvedDSN(environment: [String: String]) -> String? {
    if let override = environment["ADE_SENTRY_DSN"]?.trimmingCharacters(in: .whitespacesAndNewlines),
       !override.isEmpty {
      return override
    }
    guard let raw = Bundle.main.object(forInfoDictionaryKey: "ADESentryDSN") as? String else {
      return nil
    }
    let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !value.isEmpty, !value.hasPrefix("$(") else { return nil }
    return value
  }

  private static let benignURLErrorCodes: Set<URLError.Code> = [
    .cancelled,
    .notConnectedToInternet,
    .networkConnectionLost,
    .dataNotAllowed,
    // A phone on a weak network, like a lost connection: the network, not ADE.
    .timedOut,
  ]
}

/// Reads an app hang's main-thread stack, outermost frame first.
enum ADEAppHangStack {
  struct Frame {
    /// The image path Sentry records for the frame.
    let package: String?
    let inApp: Bool
  }

  /// True when the stack is the idle main run loop and nothing else: the
  /// innermost frame is in `libsystem_kernel` (waiting in `mach_msg`), every
  /// frame inside `GraphicsServices` (GSEventRunModal) is CoreFoundation's run
  /// loop or the kernel, and no ADE code is on the stack except the entry
  /// point outside the run loop.
  static func isIdleRunLoop(_ frames: [Frame]) -> Bool {
    guard let innermost = frames.last, library(innermost) == "libsystem_kernel.dylib",
          let runLoopEntry = frames.firstIndex(where: { library($0) == "GraphicsServices" }) else {
      return false
    }
    let insideRunLoop = frames[frames.index(after: runLoopEntry)...]
    guard !insideRunLoop.isEmpty else { return false }
    return insideRunLoop.allSatisfy {
      !$0.inApp && idleRunLoopLibraries.contains(library($0))
    }
  }

  private static let idleRunLoopLibraries: Set<String> = ["CoreFoundation", "libsystem_kernel.dylib"]

  /// True when the run loop is busy in iOS's own accessibility loading (its
  /// settings bundle, ADE-IOS-25, or `AXBinaryMonitor` scanning the images
  /// loaded at launch, ADE-IOS-2X) and no ADE code runs inside the run loop.
  /// Accessibility reading ADE's views (SwiftUI below the accessibility
  /// frame, as when VoiceOver walks a large list) is ours, and is kept.
  static func isAccessibilityLoad(_ frames: [Frame]) -> Bool {
    guard let runLoopEntry = frames.firstIndex(where: { library($0) == "GraphicsServices" }) else { return false }
    let insideRunLoop = frames[frames.index(after: runLoopEntry)...]
    guard !insideRunLoop.contains(where: \.inApp),
          let loader = insideRunLoop.firstIndex(where: { accessibilityLoaderLibraries.contains(library($0)) }) else {
      return false
    }
    return !frames[loader...].contains { viewLibraries.contains(library($0)) }
  }

  private static let accessibilityLoaderLibraries: Set<String> = [
    "libAccessibility.dylib", "AccessibilitySettingsLoader", "AXCoreUtilities",
  ]
  private static let viewLibraries: Set<String> = ["SwiftUI", "SwiftUICore", "AttributeGraph"]

  private static func library(_ frame: Frame) -> String {
    guard let package = frame.package else { return "" }
    return package.split(separator: "/").last.map(String.init) ?? package
  }
}

/// Hang reports that describe no freeze a person saw, read from the exception
/// Sentry builds:
/// - A non-fatal `App Hang …` lasting over `maxNonFatalAppHangSeconds`. The
///   detector measured the app suspended in the background (reports ran from
///   200 s to 23,000 s); a real freeze that long ends in a watchdog kill, which
///   arrives as the fatal type and is always kept.
/// - A MetricKit `MXHangDiagnostic` under `minMetricKitHangSeconds`: the
///   keyboard and other system work the OS counts as a hang, not one of ours.
/// A value this cannot read is kept.
enum ADEHangReportFilter {
  static let maxNonFatalAppHangSeconds: Double = 60
  static let minMetricKitHangSeconds: Double = 2

  static func isNoise(type: String?, value: String?, isFatal: Bool) -> Bool {
    guard let type, let value else { return false }
    if type == "MXHangDiagnostic" {
      guard let seconds = metricKitHangSeconds(value) else { return false }
      return seconds < minMetricKitHangSeconds
    }
    guard type.contains("App Hang"), !isFatal, !type.hasPrefix("Fatal") else { return false }
    guard let seconds = appHangMinimumSeconds(value) else { return false }
    return seconds > maxNonFatalAppHangSeconds
  }

  /// "App hanging between 235.3 and 236.1 seconds." -> 235.3
  static func appHangMinimumSeconds(_ value: String) -> Double? {
    guard let range = value.range(of: "between ") else { return nil }
    let number = value[range.upperBound...].prefix { $0.isNumber || $0 == "." }
    return Double(number)
  }

  /// "MXHangDiagnostic hangDuration:1.603 sec" -> 1.603. Sentry formats the
  /// OS's measurement in en_US with the unit it came in.
  static func metricKitHangSeconds(_ value: String) -> Double? {
    guard let range = value.range(of: "hangDuration:") else { return nil }
    let parts = value[range.upperBound...].trimmingCharacters(in: .whitespaces)
      .split(separator: " ", maxSplits: 1)
    guard let first = parts.first, let amount = Double(first.replacingOccurrences(of: ",", with: "")) else {
      return nil
    }
    switch parts.count > 1 ? String(parts[1]) : "" {
    case "ms": return amount / 1_000
    case "sec", "s": return amount
    case "min": return amount * 60
    case "hr", "h": return amount * 3_600
    default: return nil
    }
  }
}

/// Scrubs strings, dictionaries and events before they leave the device.
enum ADECrashScrubber {
  static func scrub(_ event: Sentry.Event) -> Sentry.Event {
    if let user = event.user {
      user.email = nil
      user.username = nil
      user.ipAddress = nil
    }
    if let message = event.message {
      // `formatted` is read-only; a scrubbed message is a new one.
      event.message = SentryMessage(formatted: scrubString(message.formatted))
    }
    event.exceptions?.forEach { exception in
      // Written to compile whether `value` is optional or not in this SDK version.
      if let value = exception.value as String? {
        exception.value = scrubString(value)
      }
    }
    if let request = event.request {
      // A failed-request event names the URL it called; nothing else is kept.
      request.url = request.url.map { scrubString($0) }
      request.queryString = nil
      request.fragment = nil
      request.cookies = nil
      request.headers = nil
    }
    event.breadcrumbs?.forEach { crumb in _ = scrub(crumb) }
    event.tags = event.tags.map { scrubStringDictionary($0) }
    event.extra = event.extra.map { scrubDictionary($0) }
    event.context = event.context.map { contexts in
      contexts.mapValues { scrubDictionary($0) }
    }
    return event
  }

  static let maxBreadcrumbStringLength = 512

  /// Touches lazy `NSRegularExpression` tables off the main thread at launch so
  /// the first breadcrumb never pays ICU regex compilation on the main thread.
  static func warmPatterns() {
    _ = secretRules
    _ = relayPathPatterns
    _ = secretKeyPattern
  }

  /// Strips SwiftUI generic specialization noise (`UIHostingController<ModifiedContent<...>>`)
  /// from Sentry `ui.lifecycle` screen names before scrubbing or JSON serialization.
  static func normalizedLifecycleScreen(_ screen: String) -> String {
    guard let genericStart = screen.firstIndex(of: "<") else { return screen }
    let base = screen[..<genericStart]
    return base.isEmpty ? screen : String(base)
  }

  private static func truncateBreadcrumbString(_ input: String) -> String {
    guard input.count > maxBreadcrumbStringLength else { return input }
    return String(input.prefix(maxBreadcrumbStringLength - 1)) + "…"
  }

  static func scrub(_ crumb: Sentry.Breadcrumb) -> Sentry.Breadcrumb? {
    if let message = crumb.message {
      crumb.message = truncateBreadcrumbString(scrubString(message))
    }
    if var data = crumb.data {
      if crumb.category == "ui.lifecycle", let screen = data["screen"] as? String {
        data["screen"] = normalizedLifecycleScreen(screen)
      }
      crumb.data = scrubBreadcrumbMap(data, depth: 0)
    }
    return crumb
  }

  static func scrubString(_ input: String) -> String {
    guard !input.isEmpty else { return input }
    var hasSlash = false
    var hasEqOrColon = false
    var hasUnderscore = false
    var hasDash = false
    var hasDot = false
    var hasAt = false
    var hasWhitespace = false
    var hasUpperA = false
    for byte in input.utf8 {
      switch byte {
      case UInt8(ascii: "/"): hasSlash = true
      case UInt8(ascii: "="), UInt8(ascii: ":"): hasEqOrColon = true
      case UInt8(ascii: "_"): hasUnderscore = true
      case UInt8(ascii: "-"): hasDash = true
      case UInt8(ascii: "."): hasDot = true
      case UInt8(ascii: "@"): hasAt = true
      case UInt8(ascii: " "), UInt8(ascii: "\t"), UInt8(ascii: "\n"), UInt8(ascii: "\r"), 0x0B, 0x0C:
        hasWhitespace = true
      case UInt8(ascii: "A"): hasUpperA = true
      default:
        if byte >= 0x80 { hasWhitespace = true }
      }
    }
    if !hasSlash && !hasEqOrColon && !hasUnderscore && !hasDash && !hasDot && !hasAt && !hasWhitespace && !hasUpperA {
      return input
    }
    let flags = ScrubScanFlags(
      hasSlash: hasSlash,
      hasEqOrColon: hasEqOrColon,
      hasUnderscore: hasUnderscore,
      hasDash: hasDash,
      hasDot: hasDot,
      hasAt: hasAt,
      hasWhitespace: hasWhitespace,
      hasUpperA: hasUpperA
    )
    var output = input
    for rule in secretRules where rule.mayMatch(output, flags) {
      let range = NSRange(output.startIndex..<output.endIndex, in: output)
      output = rule.pattern.stringByReplacingMatches(
        in: output,
        options: [],
        range: range,
        withTemplate: "[redacted]"
      )
    }
    if hasSlash {
      for (pattern, template) in relayPathPatterns {
        let range = NSRange(output.startIndex..<output.endIndex, in: output)
        output = pattern.stringByReplacingMatches(in: output, options: [], range: range, withTemplate: template)
      }
    }
    return output
  }

  static func scrubDictionary(_ dictionary: [String: Any]) -> [String: Any] {
    scrubMap(dictionary, depth: 0)
  }

  static func scrubStringDictionary(_ dictionary: [String: String]) -> [String: String] {
    var output: [String: String] = [:]
    for (key, value) in dictionary {
      output[key] = keyLooksSecret(key) ? "[redacted]" : scrubString(value)
    }
    return output
  }

  // MARK: - Private

  private struct ScrubScanFlags {
    let hasSlash: Bool
    let hasEqOrColon: Bool
    let hasUnderscore: Bool
    let hasDash: Bool
    let hasDot: Bool
    let hasAt: Bool
    let hasWhitespace: Bool
    let hasUpperA: Bool
  }

  private struct SecretRule {
    let pattern: NSRegularExpression
    let mayMatch: (String, ScrubScanFlags) -> Bool
  }

  /// Code-unit literal substring check (immune to Swift extended grapheme
  /// cluster boundaries like `"/\u{0301}"` that diverge from `NSRegularExpression`).
  private static func containsLiteral(_ string: String, _ needle: String) -> Bool {
    string.range(of: needle, options: .literal) != nil
  }

  private static func makeSecretRule(
    _ pattern: String,
    _ mayMatch: @escaping (String, ScrubScanFlags) -> Bool
  ) -> SecretRule? {
    guard let regex = try? NSRegularExpression(pattern: pattern) else { return nil }
    return SecretRule(pattern: regex, mayMatch: mayMatch)
  }

  /// The secret shapes of `apps/desktop/src/shared/sentry/scrub.ts` (keep the
  /// two lists in step), plus PostHog keys, home-directory paths, and
  /// `code`/`pin` assignments (pairing codes). Each entry pairs its regex with
  /// a mathematically necessary precondition so ordinary breadcrumb strings
  /// skip ICU regex execution on the main thread.
  private static let secretRules: [SecretRule] = [
    makeSecretRule(#"sk-[A-Za-z0-9_-]{16,}"#) { s, f in f.hasDash && s.utf8.count >= 19 && containsLiteral(s, "sk-") },
    makeSecretRule(#"(?:ghp_|gho_|ghu_|ghs_|ghr_|github_pat_)[A-Za-z0-9_]+"#) { s, f in
      f.hasUnderscore && (containsLiteral(s, "gh") || containsLiteral(s, "github_pat_"))
    },
    makeSecretRule(#"xox[abprs]-[A-Za-z0-9-]+"#) { s, f in f.hasDash && containsLiteral(s, "xox") },
    makeSecretRule(#"AKIA[0-9A-Z]{16}"#) { s, f in f.hasUpperA && s.utf8.count >= 20 && containsLiteral(s, "AKIA") },
    makeSecretRule(#"AIza[0-9A-Za-z_-]{35}"#) { s, f in f.hasUpperA && s.utf8.count >= 39 && containsLiteral(s, "AIza") },
    makeSecretRule(#"lin_(?:api|oauth)_[A-Za-z0-9]{20,}"#) { s, f in f.hasUnderscore && s.utf8.count >= 28 && containsLiteral(s, "lin_") },
    makeSecretRule(#"sntrys_[A-Za-z0-9_=-]{20,}"#) { s, f in f.hasUnderscore && s.utf8.count >= 27 && containsLiteral(s, "sntrys_") },
    makeSecretRule(#"(?:xai-|gsk_|hf_|npm_|sk_live_|sk_test_|rk_live_)[A-Za-z0-9_-]{16,}"#) { s, f in
      (f.hasUnderscore || f.hasDash) && s.utf8.count >= 19
    },
    makeSecretRule(#"\b(?:crsr|grok)_[A-Za-z0-9]{24,}"#) { s, f in
      f.hasUnderscore && s.utf8.count >= 29 && (containsLiteral(s, "crsr_") || containsLiteral(s, "grok_"))
    },
    makeSecretRule(#"ya29\.[A-Za-z0-9._-]{20,}"#) { s, f in f.hasDot && s.utf8.count >= 25 && containsLiteral(s, "ya29.") },
    makeSecretRule(#"eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+"#) { s, f in f.hasDot && containsLiteral(s, "eyJ") },
    makeSecretRule(#"(?i)(?:Bearer|Basic)\s+\S+"#) { s, f in
      f.hasWhitespace && (
        s.range(of: "bearer", options: [.caseInsensitive, .literal]) != nil
        || s.range(of: "basic", options: [.caseInsensitive, .literal]) != nil
      )
    },
    makeSecretRule(#"(?i)(?<=://)[^\s/@:]+:[^\s/@]+(?=@)"#) { s, f in f.hasAt && f.hasSlash && f.hasEqOrColon && containsLiteral(s, "://") },
    makeSecretRule(#"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|\z)"#) { s, f in
      f.hasDash && containsLiteral(s, "PRIVATE KEY")
    },
    makeSecretRule(#"(?i)\b(?:api[_-]?key|token|secret|password|authorization|cookie|code|pin|(?:__clerk_)?ticket)"?\s*[:=]\s*(?:"[^"\n]*"|[^\s&#",;}]+)"#) { _, f in
      f.hasEqOrColon
    },
    makeSecretRule(#"phc_[A-Za-z0-9_-]{8,}"#) { s, f in f.hasUnderscore && s.utf8.count >= 12 && containsLiteral(s, "phc_") },
    makeSecretRule(#"/Users/[^/\s]+"#) { s, f in f.hasSlash && containsLiteral(s, "/Users/") },
  ].compactMap { $0 }

  /// The relays address a machine by its `machineKey` in the URL path, and a
  /// custom webhook by `/hooks/<id>/<token>`. Rewritten wherever they appear;
  /// the app holds no file paths that look like these.
  private static let relayPathPatterns: [(NSRegularExpression, String)] = [
    (#"/(host|connect|prewarm|machines)/[^\s/?#"']+"#, "/$1/[key]"),
    (#"/hooks/(?!(?:register|events|ack|subscribe)(?:[/?#\s"']|$))[^\s/?#"']+/[^\s/?#"']+"#, "/hooks/[id]/[token]"),
  ].compactMap { pattern, template in
    (try? NSRegularExpression(pattern: pattern)).map { ($0, template) }
  }

  private static let secretKeyPattern = try? NSRegularExpression(
    pattern: #"(?i)api[_-]?key|token|secret|password|authorization|cookie"#
  )

  private static func keyLooksSecret(_ key: String) -> Bool {
    guard let secretKeyPattern else { return false }
    let range = NSRange(key.startIndex..<key.endIndex, in: key)
    return secretKeyPattern.firstMatch(in: key, options: [], range: range) != nil
  }

  private static func scrubMap(_ dictionary: [String: Any], depth: Int) -> [String: Any] {
    var output: [String: Any] = [:]
    for (key, value) in dictionary {
      output[key] = keyLooksSecret(key) ? "[redacted]" : scrubValue(value, depth: depth)
    }
    return output
  }

  private static func scrubValue(_ value: Any, depth: Int) -> Any {
    guard depth < 6 else { return "[truncated]" }
    switch value {
    case let string as String:
      return scrubString(string)
    case let dictionary as [String: Any]:
      return scrubMap(dictionary, depth: depth + 1)
    case let array as [Any]:
      return array.map { scrubValue($0, depth: depth + 1) }
    default:
      return value
    }
  }

  private static func scrubBreadcrumbMap(_ dictionary: [String: Any], depth: Int) -> [String: Any] {
    var output: [String: Any] = [:]
    for (key, value) in dictionary {
      output[key] = keyLooksSecret(key) ? "[redacted]" : scrubBreadcrumbValue(value, depth: depth)
    }
    return output
  }

  private static func scrubBreadcrumbValue(_ value: Any, depth: Int) -> Any {
    guard depth < 6 else { return "[truncated]" }
    switch value {
    case let string as String:
      return truncateBreadcrumbString(scrubString(string))
    case let dictionary as [String: Any]:
      return scrubBreadcrumbMap(dictionary, depth: depth + 1)
    case let array as [Any]:
      return array.map { scrubBreadcrumbValue($0, depth: depth + 1) }
    default:
      return value
    }
  }

  /// The grouping key for the quota: the caller's fingerprint, else the exception
  /// type, else the message. Read from the raw event, before it is scrubbed.
  fileprivate static func fingerprint(for event: Sentry.Event) -> String {
    if let fingerprint = event.fingerprint, !fingerprint.isEmpty {
      return fingerprint.joined(separator: "|")
    }
    if let type = event.exceptions?.first?.type {
      return "exception|" + type
    }
    return "message|" + (event.message?.formatted ?? "event")
  }
}

/// Client-side quota guard, per process: at most 5 events per fingerprint and
/// 60 in total per hour. Events beyond that are dropped before they are sent.
private final class ADECrashEventLimiter {
  static let shared = ADECrashEventLimiter()

  private let perFingerprintLimit = 5
  private let totalLimit = 60
  private let window: TimeInterval = 3600
  private let lock = NSLock()
  private var total: [Date] = []
  private var perFingerprint: [String: [Date]] = [:]

  func admit(_ fingerprint: String, now: Date = Date()) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    let cutoff = now.addingTimeInterval(-window)
    total.removeAll { $0 < cutoff }
    guard total.count < totalLimit else { return false }
    var recent = perFingerprint[fingerprint, default: []]
    recent.removeAll { $0 < cutoff }
    guard recent.count < perFingerprintLimit else {
      perFingerprint[fingerprint] = recent
      return false
    }
    recent.append(now)
    perFingerprint[fingerprint] = recent
    total.append(now)
    if perFingerprint.count > 256 {
      perFingerprint = perFingerprint.filter { ($0.value.last ?? .distantPast) >= cutoff }
    }
    return true
  }
}

/// How often the app's shared models published in the seconds before a hang,
/// and how old the process was then. A view update storm shows as hundreds of
/// publishes a second from one source; a hang at launch shows as a small age.
/// Written on the main thread on every publish (one lock, one add).
///
/// Sentry sends a hang's event after the hang ends, and sends a fatal hang's
/// event from the next launch, so "now" is the wrong moment in both cases. The
/// snapshot is taken at the event's own timestamp (the moment the hang was
/// detected), and an event from before this process started gets none.
final class ADEHangContext {
  static let shared = ADEHangContext()

  /// One-second buckets kept per source: the seconds reported, plus the
  /// longest hang whose start is still in the ring when its event is sent.
  private static let kept = 60
  /// The seconds before the hang that a snapshot reports.
  private static let reported = 10

  private let lock = NSLock()
  private let startedDate: Date
  /// Launch-age anchor: prefers kernel `p_starttime` only on a non-prewarmed
  /// cold launch when the gap to `startedDate` is within the launch window.
  private let launchStartDate: Date
  // Sentry timestamps advance during device sleep, but systemUptime pauses.
  // Stamp each slot in the event's clock so a resume cannot shift the window.
  private struct Bucket {
    var second = 0
    var count = 0

    mutating func record(at second: Int) {
      count = self.second == second ? count + 1 : 1
      self.second = second
    }
  }
  private var counts: [String: [Bucket]] = [:]
  private var clockAnchor: (wall: Date, instant: ContinuousClock.Instant)?
  private var lastClockChange: Date?

  // Keep only recent transitions. A hang can be delivered after a later
  // foreground, so never attach the current scene or socket to an older event.
  enum Stage: String {
    case firstRender = "first_render"
    case bootstrap, background, foreground, refresh, probe, replace, reconnect, connecting, resting
  }
  private var stages: [(date: Date, stage: Stage)] = []

  func noteStage(_ stage: Stage, at date: Date? = nil, continuousNow: ContinuousClock.Instant? = nil) {
    lock.lock()
    defer { lock.unlock() }
    let now = date ?? Date()
    _ = clockChanged(at: now, instant: continuousNow ?? .now)
    if stages.count == 16 { stages.removeFirst() }
    stages.append((now, stage))
  }

  init() {
    let nowUptime = ProcessInfo.processInfo.systemUptime
    let nowDate = Date()
    self.startedDate = nowDate
    let isPrewarmed = ProcessInfo.processInfo.environment["ActivePrewarm"] == "1"
    if !isPrewarmed,
       let procStart = Self.processStartDate(),
       procStart <= nowDate {
      let gap = nowDate.timeIntervalSince(procStart)
      if gap >= 0, gap <= Double(CrashReporting.launchHangWindowSeconds), gap <= nowUptime {
        self.launchStartDate = procStart
      } else {
        self.launchStartDate = nowDate
      }
    } else {
      self.launchStartDate = nowDate
    }
  }

  /// Kernel process start timestamp (`KERN_PROC_PID` `kp_proc.p_starttime`), so
  /// lazy initialization of `ADEHangContext.shared` after a cold-launch freeze
  /// still measures launch age from actual process start.
  private static func processStartDate() -> Date? {
    var info = kinfo_proc()
    var size = MemoryLayout<kinfo_proc>.stride
    var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
    let status = sysctl(&mib, u_int(mib.count), &info, &size, nil, 0)
    guard status == 0, size == MemoryLayout<kinfo_proc>.stride else { return nil }
    let tv = info.kp_proc.p_starttime
    guard tv.tv_sec > 0, (0..<1_000_000).contains(tv.tv_usec) else { return nil }
    let seconds = Double(tv.tv_sec) + Double(tv.tv_usec) / 1_000_000.0
    return Date(timeIntervalSince1970: seconds)
  }

  private static func slot(for second: Int) -> Int {
    (second % kept + kept) % kept
  }

  // ContinuousClock includes sleep. A wall-clock correction can repeat a
  // window even when the new wall time is later than the last publish.
  // Check on reads too, since there may be no intervening publishes.
  private func clockChanged(at wall: Date, instant: ContinuousClock.Instant) -> Bool {
    defer { clockAnchor = (wall, instant) }
    guard let anchor = clockAnchor else { return false }
    let elapsed = wall.timeIntervalSince(anchor.wall)
    let drift = (instant - anchor.instant) - .seconds(elapsed)
    // Allow sub-bucket jitter between sampling the two clocks.
    guard elapsed < 0 || drift > .milliseconds(500) || drift < .milliseconds(-500) else { return false }
    lastClockChange = wall
    counts.removeAll(keepingCapacity: true)
    stages.removeAll(keepingCapacity: true)
    return true
  }

  func notePublish(_ source: String, at date: Date? = nil, continuousNow: ContinuousClock.Instant? = nil) {
    lock.lock()
    defer { lock.unlock() }
    let now = date ?? Date()
    _ = clockChanged(at: now, instant: continuousNow ?? .now)
    let second = Int(now.timeIntervalSince1970)
    let slot = Self.slot(for: second)
    counts[source, default: Array(repeating: Bucket(), count: Self.kept)][slot].record(at: second)
  }

  /// The context for a hang detected at `date`. Nil when that is before this
  /// process started (a fatal hang, reported by the launch after it).
  func snapshot(
    at date: Date?, now suppliedNow: Date? = nil, continuousNow: ContinuousClock.Instant? = nil
  ) -> [String: Any]? {
    // Sample the clock under the lock so a concurrent publish crossing a
    // second boundary cannot look like a clock correction.
    lock.lock()
    defer { lock.unlock() }
    let now = suppliedNow ?? Date()
    let eventDate = date ?? now
    guard eventDate >= startedDate else { return nil }
    let hangSecond = Int(eventDate.timeIntervalSince1970)
    let launchAgeSeconds = max(0, Int(eventDate.timeIntervalSince(launchStartDate)))
    var result: [String: Any] = ["seconds_since_launch": launchAgeSeconds]
    // A stage or publish may have observed the jump before this delayed
    // event arrived. Never attach the new window to a pre-reset event.
    if clockChanged(at: now, instant: continuousNow ?? .now)
      || (lastClockChange.map { eventDate < $0 } ?? false) {
      result["publishes_status"] = "clock_changed"
      return result
    }
    let nowSecond = Int(now.timeIntervalSince1970)
    guard hangSecond <= nowSecond else {
      result["publishes_status"] = "future_timestamp"
      return result
    }
    let delay = nowSecond - hangSecond
    result["report_delay_seconds"] = min(delay, Self.kept)
    let history = stages.prefix { $0.date <= eventDate }
    if let recent = history.last, eventDate.timeIntervalSince(recent.date) <= Double(Self.kept) {
      result["last_stage"] = recent.stage.rawValue
      result["stage_age_seconds"] = Int(eventDate.timeIntervalSince(recent.date))
    }
    if let scene = history.last(where: { $0.stage == .background || $0.stage == .foreground }),
       scene.stage == .foreground, eventDate.timeIntervalSince(scene.date) <= Double(Self.kept) {
      result["seconds_since_foreground"] = Int(eventDate.timeIntervalSince(scene.date))
      if let background = history.last(where: { $0.stage == .background }) {
        let gap = scene.date.timeIntervalSince(background.date)
        result["background_gap"] = gap < 10 ? "under_10s" : gap < 60 ? "under_1m" : "at_least_1m"
      }
    }
    guard delay <= Self.kept - Self.reported else {
      result["publishes_status"] = "window_expired"
      return result
    }
    result["publishes_status"] = "ok"
    var publishes: [String: Any] = [:]
    for (source, buckets) in counts {
      let before = (0..<Self.reported).map { offset in
        let second = hangSecond - offset
        let bucket = buckets[Self.slot(for: second)]
        return bucket.second == second ? bucket.count : 0
      }
      publishes[source] = [
        "last_\(Self.reported)s": before.reduce(0, +),
        "peak_per_second": before.max() ?? 0,
      ]
    }
    result["publishes"] = publishes
    return result
  }
}
