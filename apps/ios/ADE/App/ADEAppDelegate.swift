import BackgroundTasks
import UIKit
import UserNotifications
import WidgetKit

/// Minimal `UIApplicationDelegate` bridged into the SwiftUI lifecycle via
/// `@UIApplicationDelegateAdaptor`. It receives the APNs token callbacks,
/// routes incoming notifications, and answers
/// `supportedInterfaceOrientationsFor` from `ADEOrientationLock`.
/// Push policy lives in `PushNotificationService` and `DeepLinkRouter`.
final class ADEAppDelegate: NSObject, UIApplicationDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        // `ProductAnalytics` is configured in `ADEApp.init`, before crash reporting.
        UNUserNotificationCenter.current().delegate = self
        registerNotificationCategories()
        registerBackgroundRefreshTask()
        // A push-to-start notification wakes the process before SwiftUI scene
        // tasks are guaranteed to run. Install ActivityKit observers at launch
        // so the newly-created activity and its update token cannot be missed.
        #if DEBUG
        // Fixture-screen mode starts none of the app's live machinery.
        if ADEPreviewScreen.requested != nil { return true }
        #endif
        MainActor.assumeIsolated {
            LiveActivityService.shared.start()
        }
        return true
    }

    // MARK: - Started by a notification

    /// The chat this launch opened on, until its notification is handled.
    private var launchChatId: String?

    /// A tap that started the app arrives before the first screen is made: that
    /// screen is the chat then, not what the last session left.
    @MainActor
    private func openLaunch(on userInfo: [AnyHashable: Any]) {
        guard !LaunchGateState.isOpen, !ClientUpdateGateStore.shared.isPhoneBlocked,
              let sessionId = Self.sessionId(from: userInfo),
              AppServices.sync.openLaunch(
                  onTappedChat: sessionId, accountMachineKey: Self.accountMachineKey(from: userInfo)
              )
        else { return }
        UserDefaults.standard.set("work", forKey: "ade.navigation.lastRootTab")
        launchChatId = sessionId
    }

    /// The tap's own request follows once Work shows the chat: before that it
    /// would take the chat's place in the first screen.
    @MainActor
    private func launchShows(_ userInfo: [AnyHashable: Any]) async {
        guard let sessionId = launchChatId, sessionId == Self.sessionId(from: userInfo) else { return }
        launchChatId = nil
        for _ in 0..<60 where AppServices.sync.hasRestoredWorkSession {
            try? await Task.sleep(nanoseconds: 50_000_000)
        }
    }

    /// The computer a push is about: its own key, or the one in its link.
    static func accountMachineKey(from userInfo: [AnyHashable: Any]) -> String? {
        let link = (userInfo["deepLink"] as? String).flatMap { URLComponents(string: $0) }
        let named = userInfo["accountMachineKey"] as? String
            ?? link?.queryItems?.first { $0.name == "accountMachineKey" || $0.name == "machine" }?.value
        guard let key = named?.trimmingCharacters(in: .whitespacesAndNewlines), !key.isEmpty else { return nil }
        return key
    }

    /// Transcript render caches (parsed Markdown blocks, inline attributed
    /// strings, syntax highlighting) are all derived state — a long chat can
    /// hold megabytes of it, and every entry can be rebuilt on demand. When the
    /// system says it wants memory back, give it these first.
    func applicationDidReceiveMemoryWarning(_ application: UIApplication) {
        workPurgeMarkdownRenderCaches()
        clearWorkTimelineMemos()
        clearWorkErrorAndMessageMemos()
        clearWorkRemoteRepoMemos()
        hubResetFleetMergeCaches()
        hubResetPresentationMemoCache()
        rosterResetProjectIndexCache()
        ADECodeRenderingCache.shared.purgeOnMemoryWarning()
        MainActor.assumeIsolated {
            WorkPendingUploadPreviewStore.shared.purge()
            WorkChatProofMetadataCache.shared.trimOnMemoryWarning()
        }
    }

    /// The orientations the app allows right now. `ADEOrientationLock` holds
    /// the answer. It is `.all` except while a view forces one, and the result
    /// is still limited by `UISupportedInterfaceOrientations` in `Info.plist`.
    func application(
        _ application: UIApplication,
        supportedInterfaceOrientationsFor window: UIWindow?
    ) -> UIInterfaceOrientationMask {
        MainActor.assumeIsolated { ADEOrientationLock.mask }
    }

    /// Register the approval-alert category so approval pushes carry inline
    /// Approve / Deny actions on the lock screen and in Notification Center. The
    /// brain stamps `aps.category = "ADE_APPROVAL"` on those alerts; the action
    /// identifiers are matched in `didReceive response`.
    private func registerNotificationCategories() {
        let approve = UNNotificationAction(
            identifier: ADEAppDelegate.approveActionIdentifier,
            title: "Approve",
            options: [.authenticationRequired]
        )
        let deny = UNNotificationAction(
            identifier: ADEAppDelegate.denyActionIdentifier,
            title: "Deny",
            options: [.authenticationRequired, .destructive]
        )
        let category = UNNotificationCategory(
            identifier: ADEAppDelegate.approvalCategoryIdentifier,
            actions: [approve, deny],
            intentIdentifiers: [],
            options: []
        )
        // A lane share request (someone asks to join, for more access, or to
        // wake a cloud computer): answered on the lane's computer, so it works
        // only while that computer is online. The brain stamps
        // `aps.category = "ADE_LANE_SHARE_REQUEST"` and the request id as `itemId`.
        let letIn = UNNotificationAction(
            identifier: ADEAppDelegate.laneShareApproveActionIdentifier,
            title: "Approve",
            options: [.authenticationRequired]
        )
        let refuse = UNNotificationAction(
            identifier: ADEAppDelegate.laneShareDenyActionIdentifier,
            title: "Deny",
            options: [.authenticationRequired, .destructive]
        )
        let laneShareRequest = UNNotificationCategory(
            identifier: ADEAppDelegate.laneShareRequestCategoryIdentifier,
            actions: [letIn, refuse],
            intentIdentifiers: [],
            options: []
        )
        // Out-of-chat DAEX Cloud approval (terminal CLI or DAEX MCP): Approve/Decline
        // sent back to the brain via `cloud.respondExternalApproval`.
        let cloudApprove = UNNotificationAction(
            identifier: ADEAppDelegate.cloudApproveActionIdentifier,
            title: "Approve",
            options: [.authenticationRequired]
        )
        let cloudDecline = UNNotificationAction(
            identifier: ADEAppDelegate.cloudDeclineActionIdentifier,
            title: "Decline",
            options: [.authenticationRequired, .destructive]
        )
        let cloudApproval = UNNotificationCategory(
            identifier: ADEAppDelegate.cloudApprovalCategoryIdentifier,
            actions: [cloudApprove, cloudDecline],
            intentIdentifiers: [],
            options: []
        )
        UNUserNotificationCenter.current().setNotificationCategories([category, laneShareRequest, cloudApproval])
    }

    // Identifiers shared with the brain's APNs payload contract.
    static let approvalCategoryIdentifier = "ADE_APPROVAL"
    static let approveActionIdentifier = "ADE_APPROVE"
    static let denyActionIdentifier = "ADE_DENY"
    static let laneShareRequestCategoryIdentifier = "ADE_LANE_SHARE_REQUEST"
    static let laneShareApproveActionIdentifier = "ADE_LANE_SHARE_APPROVE"
    static let laneShareDenyActionIdentifier = "ADE_LANE_SHARE_DENY"
    static let cloudApprovalCategoryIdentifier = "ADE_CLOUD_APPROVAL"
    static let cloudApproveActionIdentifier = "ADE_CLOUD_APPROVE"
    static let cloudDeclineActionIdentifier = "ADE_CLOUD_DECLINE"

    // MARK: - Background refresh

    /// Must match `BGTaskSchedulerPermittedIdentifiers` in `ADE/Info.plist`.
    static let activityRefreshTaskIdentifier = "com.ade.ios.activity.refresh"

    /// The widget renders a cached App-Group snapshot, and that cache was only
    /// ever written while the app was in the foreground — so a backgrounded or
    /// killed app left the widget re-rendering hours-old numbers no matter how
    /// often its timeline fired. Pushes now refresh the snapshot before the
    /// reload (`didReceiveRemoteNotification` below), and this is the path for
    /// the quiet stretches where no push arrives at all.
    ///
    /// The system decides if and when this runs. It is a way for the widget to
    /// *age gracefully*, not a guarantee of freshness — which is exactly why
    /// the widget also renders the snapshot's age rather than trusting it.
    private func registerBackgroundRefreshTask() {
        // Returns false when the identifier is missing from
        // `BGTaskSchedulerPermittedIdentifiers`. Nothing to recover from at
        // runtime — the widget falls back to reporting its own staleness — but
        // the result must not be silently dropped, because a typo in either
        // half of the pair disables background refresh with no other symptom.
        let registered = BGTaskScheduler.shared.register(
            forTaskWithIdentifier: Self.activityRefreshTaskIdentifier,
            using: nil
        ) { task in
            // `using: nil` runs this on a system-chosen *background* queue, so
            // hop to the main actor before touching `BGTask` or any service —
            // and keep every touch of the task on that one actor.
            Task { @MainActor in
                await ADEAppDelegate.runActivityRefresh(task: task)
            }
        }
        assert(registered, "BGTaskSchedulerPermittedIdentifiers is missing \(Self.activityRefreshTaskIdentifier)")
    }

    @MainActor
    private static func runActivityRefresh(task: BGTask) async {
        // Re-arm first: a handler that returns without scheduling the next one
        // silently ends background refresh for the life of the install.
        scheduleActivityRefresh()

        let work = Task { @MainActor in
            // A background launch has no active scene, so the root view's
            // bootstrap task is not guaranteed to have run — and an
            // unbootstrapped `AccountService` has no session, so the refresh
            // would return without fetching anything. `bootstrap()` guards on
            // its own `didConfigure` flag, so this is a no-op in the warm case.
            await AccountService.shared.bootstrap()
            await AccountService.shared.refreshAttentionSnapshot()
        }
        task.expirationHandler = { work.cancel() }
        await work.value
        // `refreshAttentionSnapshot` reloads timelines itself on a successful
        // write. Reload again regardless so a *failed* refresh still re-renders
        // the widget, which is how the staleness copy appears without waiting
        // for a timeline entry the system may never grant.
        WidgetCenter.shared.reloadAllTimelines()
        task.setTaskCompleted(success: !work.isCancelled)
    }

    /// Ask for a wake in roughly fifteen minutes. iOS treats this as a floor
    /// and a hint, never a promise.
    @MainActor
    static func scheduleActivityRefresh() {
        let request = BGAppRefreshTaskRequest(identifier: activityRefreshTaskIdentifier)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        // Throws when the identifier is not permitted (missing Info.plist
        // entry) or the app is over its pending-request budget. Neither is
        // worth failing a launch over — the widget degrades to saying it is
        // stale, which is the honest outcome anyway.
        try? BGTaskScheduler.shared.submit(request)
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        MainActor.assumeIsolated {
            ADEAppDelegate.scheduleActivityRefresh()
        }
    }

    func application(
        _ application: UIApplication,
        didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        // Delegate callbacks arrive on the main thread; hop into the main actor
        // without a hop-and-await so the token is handed off synchronously.
        MainActor.assumeIsolated {
            PushNotificationService.shared.didRegisterForRemoteNotifications(deviceToken: deviceToken)
        }
    }

    func application(
        _ application: UIApplication,
        didFailToRegisterForRemoteNotificationsWithError error: Error
    ) {
        MainActor.assumeIsolated {
            CrashReporting.capture(error, context: ["area": "push_registration"])
            ProductAnalytics.shared.captureError(.pushRegistration)
            PushNotificationService.shared.didFailToRegisterForRemoteNotifications(error: error)
        }
    }

    /// Silent-push wake. The snapshot is refreshed *before* anything reloads:
    /// a `reloadAllTimelines` on its own only re-reads the same cached
    /// App-Group snapshot, which is why a push used to leave the widget exactly
    /// as wrong as it was.
    func application(
        _ application: UIApplication,
        didReceiveRemoteNotification userInfo: [AnyHashable: Any]
    ) async -> UIBackgroundFetchResult {
        let arrivedAt = ContinuousClock.now
        let previousRevision = await MainActor.run {
            PushNotificationService.shared.notePushReceived()
            return AccountService.shared.attentionSnapshotRevision
        }
        let reads = Task { @MainActor in
            // A cold background push wake has no active scene, so the root view's
            // bootstrap task may not have run yet. Bootstrap AccountService first
            // (idempotent when already configured) so `refreshAttentionSnapshot`
            // sees the signed-in session instead of returning early.
            await AccountService.shared.bootstrap()
            async let chat: Void = Self.readChat(of: userInfo)
            await AccountService.shared.refreshAttentionSnapshot()
            await chat
        }
        await Self.wait(for: reads, until: arrivedAt + .seconds(24))
        let refreshedRevision = await MainActor.run {
            AccountService.shared.attentionSnapshotRevision
        }
        // A successful refresh already reloaded. Reload on the failure path too
        // so the widget re-renders and can say how far behind it now is.
        if refreshedRevision == previousRevision {
            WidgetCenter.shared.reloadAllTimelines()
        }
        return refreshedRevision != previousRevision ? .newData : .noData
    }

    /// iOS ends an app that takes longer than 30 seconds over a push. A slow
    /// network or a computer that does not answer can: the reads stop here,
    /// unless a person has opened the app by now.
    @MainActor
    private static func wait(for read: Task<Void, Never>, until deadline: ContinuousClock.Instant) async {
        let (ended, end) = AsyncStream<Void>.makeStream()
        Task {
            await read.value
            end.finish()
        }
        let timer = Task {
            try? await Task.sleep(until: deadline, clock: .continuous)
            end.finish()
        }
        for await _ in ended {}
        timer.cancel()
        if UIApplication.shared.applicationState == .background { read.cancel() }
    }

    @MainActor
    private static func readChat(of userInfo: [AnyHashable: Any]) async {
        guard let sessionId = sessionId(from: userInfo) else { return }
        // Made here when the push started the app: it has no screen then.
        _ = AppServices.fleet
        await AppServices.sync.readPushedChat(
            sessionId: sessionId, accountMachineKey: accountMachineKey(from: userInfo)
        )
    }
}

// MARK: - UNUserNotificationCenterDelegate

extension ADEAppDelegate: UNUserNotificationCenterDelegate {
    /// Foreground presentation. We still show a banner + sound when the app is
    /// active, EXCEPT for the chat the user is currently reading — surfacing a
    /// banner for the session already on screen is just noise.
    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        let userInfo = notification.request.content.userInfo
        let isLaneSharePush = Self.isLaneShareNotification(
            userInfo: userInfo,
            categoryIdentifier: notification.request.content.categoryIdentifier
        )
        Task { @MainActor in
            await AccountService.shared.refreshAttentionSnapshot()
            if isLaneSharePush {
                await LaneShareGuestStore.shared.refreshAll(force: true)
            }
        }
        Task { await Self.readChat(of: userInfo) }
        return await MainActor.run {
            PushNotificationService.shared.notePushReceived()
            if let sessionId = ADEAppDelegate.sessionId(from: userInfo),
               SyncService.shared?.subscribedChatSessionIds.contains(sessionId) == true {
                return []
            }
            return [.banner, .list, .sound]
        }
    }

    /// Notification tap → route through the existing deep-link router, which
    /// already knows how to read the payload's `deepLink` / `sessionId` / `prId`
    /// keys and flip navigation (or pop a "send to Mac" card).
    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        // At once, not in the task: that one runs after the first screen.
        if response.actionIdentifier == UNNotificationDefaultActionIdentifier {
            openLaunch(on: response.notification.request.content.userInfo)
        }
        Task {
            await handle(response)
            completionHandler()
        }
    }

    private func handle(_ response: UNNotificationResponse) async {
        let userInfo = response.notification.request.content.userInfo
        let sessionId = (userInfo["sessionId"] as? String) ?? ""
        let itemId = (userInfo["itemId"] as? String) ?? ""
        let isLaneSharePush = Self.isLaneShareNotification(
            userInfo: userInfo,
            categoryIdentifier: response.notification.request.content.categoryIdentifier
        )
        Task { @MainActor in
            await AccountService.shared.refreshAttentionSnapshot()
            if isLaneSharePush {
                await LaneShareGuestStore.shared.refreshAll(force: true)
            }
        }

        // Both ids are required to target the pending approval — a payload
        // missing either (older host, malformed push) falls through to the
        // deep-link path so the user lands in the app instead of a command
        // that cannot resolve.
        switch response.actionIdentifier {
        case ADEAppDelegate.approveActionIdentifier where !sessionId.isEmpty && !itemId.isEmpty:
            await MainActor.run {
                PushNotificationService.shared.notePushReceived()
                ProductAnalytics.shared.captureFeature(
                    .pushAction,
                    outcome: .approved,
                    source: .notificationApprove
                )
            }
            await ADEIntentCommandRegistry.dispatch(
                .approveSession,
                payload: Self.approvalPayload(sessionId: sessionId, itemId: itemId, userInfo: userInfo)
            )
        case ADEAppDelegate.denyActionIdentifier where !sessionId.isEmpty && !itemId.isEmpty:
            await MainActor.run {
                PushNotificationService.shared.notePushReceived()
                ProductAnalytics.shared.captureFeature(
                    .pushAction,
                    outcome: .denied,
                    source: .notificationDeny
                )
            }
            await ADEIntentCommandRegistry.dispatch(
                .denySession,
                payload: Self.approvalPayload(sessionId: sessionId, itemId: itemId, userInfo: userInfo)
            )
        case ADEAppDelegate.laneShareApproveActionIdentifier where !itemId.isEmpty,
             ADEAppDelegate.laneShareDenyActionIdentifier where !itemId.isEmpty:
            let approve = response.actionIdentifier == ADEAppDelegate.laneShareApproveActionIdentifier
            await MainActor.run {
                PushNotificationService.shared.notePushReceived()
                ProductAnalytics.shared.captureFeature(
                    .pushAction,
                    outcome: approve ? .approved : .denied,
                    source: approve ? .notificationApprove : .notificationDeny
                )
            }
            var payload: [String: Any] = ["itemId": itemId]
            if let machineKey = (userInfo["accountMachineKey"] as? String)?
                .trimmingCharacters(in: .whitespacesAndNewlines),
               !machineKey.isEmpty {
                payload["accountMachineKey"] = machineKey
            }
            await ADEIntentCommandRegistry.dispatch(approve ? .approveLaneShareRequest : .denyLaneShareRequest, payload: payload)
        case ADEAppDelegate.cloudApproveActionIdentifier where !itemId.isEmpty,
             ADEAppDelegate.cloudDeclineActionIdentifier where !itemId.isEmpty:
            let approve = response.actionIdentifier == ADEAppDelegate.cloudApproveActionIdentifier
            await MainActor.run {
                PushNotificationService.shared.notePushReceived()
                ProductAnalytics.shared.captureFeature(
                    .pushAction,
                    outcome: approve ? .approved : .denied,
                    source: approve ? .notificationApprove : .notificationDeny
                )
            }
            var payload: [String: Any] = ["itemId": itemId]
            let directMachineKey = (userInfo["accountMachineKey"] as? String)?
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let linkMachineKey: String? = {
                guard let rawLink = userInfo["deepLink"] as? String,
                      let components = URLComponents(string: rawLink),
                      let value = components.queryItems?.first(where: { $0.name == "machine" })?.value else {
                    return nil
                }
                let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
                return trimmed.isEmpty ? nil : trimmed
            }()
            if let machineKey = (directMachineKey?.isEmpty == false ? directMachineKey : linkMachineKey) {
                payload["accountMachineKey"] = machineKey
            }
            await ADEIntentCommandRegistry.dispatch(approve ? .approveCloudApproval : .declineCloudApproval, payload: payload)
        default:
            // A recognized action reaches this fallback only if its target
            // was missing. Regular taps and dismissals are expected here.
            if [Self.approveActionIdentifier, Self.denyActionIdentifier,
                Self.laneShareApproveActionIdentifier, Self.laneShareDenyActionIdentifier,
                Self.cloudApproveActionIdentifier, Self.cloudDeclineActionIdentifier].contains(response.actionIdentifier) {
                CrashReporting.reportSyncFailure(.intentPayload, operation: "notification_action", outcome: "navigation_fallback")
            }
            // Default tap (and any action we don't handle) routes through the
            // existing deep-link navigation, which knows the payload keys.
            await launchShows(userInfo)
            await MainActor.run {
                PushNotificationService.shared.notePushReceived()
                ProductAnalytics.shared.captureFeature(
                    .pushNotification,
                    outcome: .opened,
                    source: .notification
                )
                LaunchGateState.whenShown { DeepLinkRouter.shared.handleNotificationUserInfo(userInfo) }
            }
        }
    }

    /// The Approve/Deny command payload. Carries the push's `accountMachineKey`
    /// so the command goes to the machine that asked, not the workspace owner.
    static func approvalPayload(
        sessionId: String,
        itemId: String,
        userInfo: [AnyHashable: Any]
    ) -> [String: Any] {
        var payload: [String: Any] = ["sessionId": sessionId, "itemId": itemId]
        if let machineKey = (userInfo["accountMachineKey"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !machineKey.isEmpty {
            payload["accountMachineKey"] = machineKey
        }
        return payload
    }

    /// Extract a session id from the APNs payload — either the explicit
    /// `sessionId` key or the `deepLink` `ade://session/<id>` URL.
    static func sessionId(from userInfo: [AnyHashable: Any]) -> String? {
        if let direct = userInfo["sessionId"] as? String, !direct.isEmpty {
            return direct
        }
        if let deepLink = userInfo["deepLink"] as? String,
           let url = URL(string: deepLink),
           ADEDeepLinkURLParsing.isADELinkScheme(url.scheme),
           url.host?.lowercased() == "session" {
            let components = url.pathComponents.filter { $0 != "/" }
            return components.first.flatMap { $0.removingPercentEncoding ?? $0 }
        }
        return nil
    }

    /// True when an APNs payload belongs to lane sharing (incoming request, invite,
    /// or knock-approved notification), so the app refreshes `LaneShareGuestStore`
    /// alongside the attention snapshot.
    static func isLaneShareNotification(
        userInfo: [AnyHashable: Any],
        categoryIdentifier: String
    ) -> Bool {
        if categoryIdentifier == ADEAppDelegate.laneShareRequestCategoryIdentifier {
            return true
        }
        if let grantId = (userInfo["grantId"] as? String) ?? (userInfo["laneShareGrantId"] as? String),
           !grantId.isEmpty {
            return true
        }
        if let deepLink = userInfo["deepLink"] as? String,
           let url = URL(string: deepLink),
           ADEDeepLinkURLParsing.isADELinkScheme(url.scheme),
           let host = url.host?.lowercased(),
           host == "lane-share" || host == "lane-share-link" || host == "lane-share-request" {
            return true
        }
        return false
    }
}

// MARK: - Orientation lock

/// An app-wide orientation limit that one view can set for as long as it is on
/// screen. The macOS desktop viewer sets `.landscape` during Take over and
/// puts `.all` back when control ends or the viewer closes. A view that sets it
/// must also call `setNeedsUpdateOfSupportedInterfaceOrientations()` so UIKit
/// reads the new value.
@MainActor
enum ADEOrientationLock {
    static var mask: UIInterfaceOrientationMask = .all
}
