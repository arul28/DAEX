import SwiftUI
import UIKit
import UserNotifications

/// Value snapshot of push-delivery state for the settings panel. Built by
/// `SettingsConnectionPresentationModel` from `PushNotificationService` +
/// `push.getStatus`, so the view stays a pure function of Equatable state.
struct SettingsPushDeliverySnapshot: Equatable {
    var registrationState: PushRegistrationState = .notDetermined
    var permissionStatus: UNAuthorizationStatus = .notDetermined
    var apnsEnvironment: String = PushNotificationService.apsEnvironment
    var tokenSuffix: String?
    var lastRegisteredAt: Date?
    var lastPushReceivedAt: Date?
    var lastError: String?
    var relayRefreshError: String?
    var canRefreshRelayStatus = false
    /// Whether this device has a current machine command path.
    var isPaired = false
    /// Signed-in accounts register directly with the account Attention relay,
    /// so push delivery does not require a currently paired Mac.
    var accountDeliveryAvailable = false

    var liveActivitiesAuthorized = true
    var liveActivityTokenPresent = false
    var liveActivityTokenRegistered = false

    // Relay status (push.getStatus). `nil` until the first successful refresh.
    var relayResolved = false
    var publisherEnabled = false
    var relayApnsConfigured = false
    var relayUrl: String?
    var deviceRegistered = false
    var registeredDeviceCount = 0
    var lastPublishAt: Date?
    var lastPublishError: String?
    var lastRelayContactAt: Date?

    var needsPermissionPrompt: Bool {
        permissionStatus == .notDetermined || permissionStatus == .denied
    }

    var canEnableNotifications: Bool {
        isPaired || accountDeliveryAvailable
    }
}

struct SettingsPushDeliverySection: View {
    enum Content: Equatable {
        case controls
        case diagnostics
    }

    let snapshot: SettingsPushDeliverySnapshot
    /// Observed for instant toggle / prefs feedback (the snapshot is throttled).
    @ObservedObject var pushService: PushNotificationService
    var content: Content = .controls
    @State private var resumeFailed = false

    var body: some View {
        Group {
            if content == .controls {
                controls
            } else {
                diagnosticsContent
            }
        }
        .task {
            await pushService.refreshNotificationSettings()
            if content == .controls {
                await pushService.refreshAccountMutedSessions()
            }
            await pushService.refreshStatus()
        }
    }

    // MARK: - Controls

    @ViewBuilder
    private var controls: some View {
        if let notice = permissionNotice {
            ADESettingsCallout(
                symbol: "bell.slash",
                tone: .warn,
                title: notice.title,
                detail: notice.detail,
                actionTitle: notice.actionTitle,
                action: notice.action
            )
        }

        // Delivery paused for the whole account turns every switch below into
        // a promise ADE is not keeping. It said so in 12pt hint text under one
        // row; said here it reads before the switches do.
        if pushService.accountDeliveryPaused {
            pausedCallout
        }

        ADESettingsSection("Push delivery", hint: "Alerts and Live Activities from your computers.", symbol: "bell.badge", tint: .red) {
            ADESettingsRows {
                toggleRow(
                    "Notifications on this device",
                    hint: notificationDeliveryHint,
                    isOn: notificationsBinding
                )
                toggleRow("Live Activities", hint: "Agent runs on the Lock Screen", isOn: liveActivitiesBinding)
                toggleRow("Hide details", hint: "Private Lock Screen previews", isOn: hideDetailsBinding)
                if AccountService.shared.isSignedIn && pushService.accountPreferencesLoaded {
                    toggleRow(
                        "Pause all notifications",
                        hint: "Applies to every computer and phone on your account",
                        isOn: Binding(
                            get: { !pushService.accountNotificationsEnabled },
                            set: { paused in
                                Task { _ = await pushService.setAccountNotificationsEnabled(!paused) }
                            }
                        )
                    )
                    ADESettingsRow(
                        title: "Wait while at a computer",
                        hint: "Delay phone push while active on a Mac or PC"
                    ) {
                        Menu {
                            ForEach(Self.escalationChoices, id: \.seconds) { choice in
                                Button {
                                    Task { _ = await pushService.setAccountDesktopFirstDelay(choice.seconds) }
                                } label: {
                                    if pushService.accountDesktopFirstDelaySeconds == choice.seconds {
                                        Label(choice.label, systemImage: "checkmark")
                                    } else {
                                        Text(choice.label)
                                    }
                                }
                            }
                        } label: {
                            HStack(spacing: 4) {
                                Text(Self.escalationLabel(for: pushService.accountDesktopFirstDelaySeconds))
                                    .font(.system(size: 14))
                                    .foregroundStyle(ADEColor.textSecondary)
                                Image(systemName: "chevron.up.chevron.down")
                                    .font(.system(size: 10.5, weight: .semibold))
                                    .foregroundStyle(ADEColor.textMuted)
                            }
                            .padding(.vertical, 4)
                            .contentShape(Rectangle())
                        }
                        .accessibilityLabel("Wait while at a computer")
                    }
                }
            }
        }

        if AccountService.shared.isSignedIn && pushService.accountPreferencesLoaded {
            eventsSection
        }

        mutedChatsSection

        ADESettingsSection("Quiet hours", symbol: "moon", tint: .violet) {
            ADESettingsRows {
                toggleRow("Mute pushes on a schedule", hint: nil, isOn: quietHoursBinding)
                if pushService.prefs.quietHoursEnabled {
                    ADESettingsRow(title: "From") {
                        DatePicker("", selection: quietHoursDateBinding(\.quietHoursStart), displayedComponents: .hourAndMinute)
                            .labelsHidden()
                    }
                    ADESettingsRow(title: "To") {
                        DatePicker("", selection: quietHoursDateBinding(\.quietHoursEnd), displayedComponents: .hourAndMinute)
                            .labelsHidden()
                    }
                    ADESettingsValueRow(
                        title: "Time zone",
                        value: Self.shortTimezone(pushService.prefs.quietHoursTimezone),
                        mono: true
                    )
                }
            }
        }
    }

    // MARK: - Muted chats

    /// A muted chat, and its name where this phone already knows it.
    /// `PushNotificationService` reads the list on `.task`; naming the chats
    /// costs nothing more, because the sessions are already loaded.
    private struct MutedChat: Identifiable {
        let id: String
        let title: String?
    }

    private var mutedChats: [MutedChat] {
        let sync = SyncService.shared
        var titles: [String: String] = [:]
        for session in sync?.activeSessions ?? [] {
            if let title = session.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
                titles[session.sessionId] = title
            }
        }
        for chat in sync?.personalChatSessions ?? [] {
            if let title = chat.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
                titles[chat.sessionId] = title
            }
        }
        // `mutedSessionIdsSnapshot`, not the account set on its own: it is the
        // set `isSessionMuted` answers from, so it is owner-checked and takes
        // in the per-device mutes older builds wrote.
        return pushService.mutedSessionIdsSnapshot
            .map { MutedChat(id: $0, title: titles[$0]) }
            // Named chats first, then by name, so the list is stable between
            // passes (a Set has no order of its own).
            .sorted { lhs, rhs in
                switch (lhs.title, rhs.title) {
                case (let left?, let right?): return left.localizedCaseInsensitiveCompare(right) == .orderedAscending
                case (.some, .none): return true
                case (.none, .some): return false
                case (.none, .none): return lhs.id < rhs.id
                }
            }
    }

    /// Muting a chat is a per-chat setting with nowhere on the phone to undo
    /// it: the chat has to be found again first. Listed here, every mute is
    /// visible and reversible from the page that owns notifications.
    @ViewBuilder
    private var mutedChatsSection: some View {
        let chats = mutedChats
        if !chats.isEmpty {
            ADESettingsSection(
                "Muted chats",
                hint: chats.count == 1
                    ? "One chat sends you nothing. It stays muted on every device."
                    : "\(chats.count) chats send you nothing. They stay muted on every device.",
                symbol: "bell.slash",
                tint: .amber
            ) {
                ADESettingsRows {
                    ForEach(chats) { chat in
                        ADESettingsRow(
                            title: chat.title ?? "Muted chat",
                            hint: chat.title == nil
                                ? "This \(UIDevice.current.model) hasn't loaded its name · \(Self.shortId(chat.id))"
                                : nil,
                            symbol: "bubble.left",
                            tint: .slate
                        ) {
                            Button("Unmute") { pushService.setMuted(false, sessionId: chat.id) }
                                .buttonStyle(ADEKitButtonStyle())
                        }
                    }
                    if chats.count > 1 {
                        ADESettingsActionRow(title: "Unmute all") {
                            for chat in chats { pushService.setMuted(false, sessionId: chat.id) }
                        }
                    }
                }
            }
        }
    }

    /// The pause callout: resumes both this phone and account-wide delivery right from iOS.
    @ViewBuilder
    private var pausedCallout: some View {
        ADESettingsCallout(
            symbol: "pause.circle",
            tone: .warn,
            title: pushService.accountDeliveryPausedAccountWide
                ? "Notifications are paused for your account"
                : "Notifications are paused",
            detail: resumeFailed
                ? "Couldn't resume them. Check your connection and try again."
                : (pushService.accountDeliveryPausedAccountWide
                    ? "Nothing is delivered to any device until you resume them."
                    : "Nothing is delivered to this phone until you resume them."),
            actionTitle: pushService.isResumingDelivery ? "Resuming…" : "Resume",
            action: resume
        )
    }

    private func resume() {
        guard !pushService.isResumingDelivery else { return }
        resumeFailed = false
        Task {
            let resumed = await pushService.resumeDeliveryOnThisPhone()
            resumeFailed = !resumed && pushService.accountDeliveryPaused
        }
    }

    // MARK: - Account event policies (desktop ACTIVITY_EVENT_CATALOG)

    private struct EventRowSpec: Identifiable {
        let id: String
        let label: String
        let defaultPolicy: String
    }

    private static let agentEvents: [EventRowSpec] = [
        .init(id: "agent_needs_you", label: "Agent asks a question", defaultPolicy: "notify"),
        .init(id: "agent_failed", label: "Agent fails", defaultPolicy: "notify"),
        .init(id: "agent_completed", label: "Agent finishes", defaultPolicy: "ambient"),
        .init(id: "agent_running", label: "Agent starts working", defaultPolicy: "ambient"),
        .init(id: "agent_message", label: "Agent message", defaultPolicy: "notify"),
    ]

    private static let prEvents: [EventRowSpec] = [
        .init(id: "pr_checks_failing", label: "CI fails", defaultPolicy: "notify"),
        .init(id: "pr_review_requested", label: "Review requested", defaultPolicy: "ambient"),
        .init(id: "pr_changes_requested", label: "Changes requested", defaultPolicy: "ambient"),
        .init(id: "pr_merge_ready", label: "PR ready to merge", defaultPolicy: "ambient"),
        .init(id: "pr_merged", label: "PR merged", defaultPolicy: "ambient"),
        .init(id: "pr_opened", label: "PR opened", defaultPolicy: "ambient"),
        .init(id: "pr_closed", label: "PR closed", defaultPolicy: "off"),
    ]

    private static let policyChoices: [(value: String, label: String)] = [
        ("notify", "Notify"),
        ("ambient", "Activity"),
        ("off", "Off"),
    ]

    private static let escalationChoices: [(seconds: Int, label: String)] = [
        (0, "Immediately"),
        (30, "30 seconds"),
        (120, "2 minutes"),
        (300, "5 minutes"),
    ]

    private static func escalationLabel(for seconds: Int) -> String {
        if let exact = escalationChoices.first(where: { $0.seconds == seconds }) {
            return exact.label
        }
        return seconds <= 0 ? "Immediately" : "\(seconds)s"
    }

    private static func policyLabel(for value: String) -> String {
        switch value {
        case "notify": return "Notify"
        case "ambient": return "Activity"
        case "off": return "Off"
        default: return "Activity"
        }
    }

    @ViewBuilder
    private var eventsSection: some View {
        ADESettingsSection(
            "Events",
            hint: "Choose which events push an alert, stay quietly in Activity, or stay off across your account.",
            symbol: "slider.horizontal.3",
            tint: .violet
        ) {
            ADESettingsRows {
                ForEach(Self.agentEvents) { spec in
                    eventPolicyRow(spec)
                }
            }
            ADESettingsRows {
                ForEach(Self.prEvents) { spec in
                    eventPolicyRow(spec)
                }
            }
        }
    }

    private func eventPolicyRow(_ spec: EventRowSpec) -> some View {
        let current = pushService.accountEventPolicies[spec.id] ?? spec.defaultPolicy
        return ADESettingsRow(title: spec.label) {
            Menu {
                ForEach(Self.policyChoices, id: \.value) { choice in
                    Button {
                        Task { _ = await pushService.setAccountEventPolicy(kind: spec.id, policy: choice.value) }
                    } label: {
                        if current == choice.value {
                            Label(choice.label, systemImage: "checkmark")
                        } else {
                            Text(choice.label)
                        }
                    }
                }
            } label: {
                HStack(spacing: 4) {
                    Text(Self.policyLabel(for: current))
                        .font(.system(size: 14, weight: current == "notify" ? .medium : .regular))
                        .foregroundStyle(current == "notify" ? ADEColor.accent : ADEColor.textSecondary)
                    Image(systemName: "chevron.up.chevron.down")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(ADEColor.textMuted)
                }
                .padding(.vertical, 4)
                .contentShape(Rectangle())
            }
            .accessibilityLabel("\(spec.label), \(Self.policyLabel(for: current))")
        }
    }

    /// A chat this phone has no name for, by the head and tail of its id.
    private static func shortId(_ raw: String) -> String {
        guard raw.count > 12 else { return raw }
        return "\(raw.prefix(6))…\(raw.suffix(4))"
    }

    private var notificationDeliveryHint: String {
        // Paused delivery is the callout above the switches, not 12pt under
        // one of them: it decides whether any of them do anything.
        snapshot.accountDeliveryAvailable
            ? "Account notification settings also apply"
            : "Approvals, replies and failures"
    }

    private func toggleRow(_ title: String, hint: String?, isOn: Binding<Bool>) -> some View {
        ADESettingsToggleRow(title: title, hint: hint, isOn: isOn)
    }

    /// What stands between this phone and its first push, with the fix.
    private var permissionNotice: (title: String, detail: String, actionTitle: String?, action: (() -> Void)?)? {
        let permissionStatus = pushService.permissionStatus
        if !snapshot.canEnableNotifications {
            return ("No notifications yet", "Sign in or pair a computer to get them.", nil, nil)
        }
        if permissionStatus == .denied {
            return ("Notifications are off", "Turn them on for \(Brand.name) in iOS Settings.", "Open Settings", {
                if let url = URL(string: UIApplication.openSettingsURLString) {
                    UIApplication.shared.open(url)
                }
            })
        }
        if permissionStatus == .notDetermined {
            return ("Notifications are not on yet", "Get approvals, replies and failures as they happen.", "Turn on", {
                Task { await pushService.enableIfPaired() }
            })
        }
        return nil
    }

    // MARK: - Diagnostics

    @ViewBuilder
    private var diagnosticsContent: some View {
        ADESettingsSection("This device", symbol: "iphone", tint: .slate) {
            ADESettingsRows {
                ADESettingsValueRow(title: "Status", value: statusValue, tone: statusTone)
                if let tokenSuffix = snapshot.tokenSuffix {
                    ADESettingsValueRow(title: "APNs token", value: "…\(tokenSuffix) · \(snapshot.apnsEnvironment)", mono: true)
                }
                ADESettingsValueRow(title: "Live Activity", value: liveActivityDiagnosticValue)
                if let lastPush = snapshot.lastPushReceivedAt {
                    ADESettingsValueRow(title: "Last push", value: Self.relativeDescription(lastPush))
                } else if let registered = snapshot.lastRegisteredAt {
                    ADESettingsValueRow(title: "Registered", value: Self.relativeDescription(registered))
                }
            }
        }

        ADESettingsSection("Relay", symbol: "antenna.radiowaves.left.and.right", tint: .blue, trailing: {
            Button {
                Task { await pushService.refreshStatus() }
            } label: {
                if pushService.isRefreshingStatus {
                    ProgressView().controlSize(.mini)
                } else {
                    Text("Refresh")
                }
            }
            .buttonStyle(ADEKitButtonStyle())
            .disabled(pushService.isRefreshingStatus || !snapshot.canRefreshRelayStatus)
            .accessibilityLabel("Refresh status")
        }) {
            ADESettingsRows {
                if snapshot.relayResolved {
                    ADESettingsValueRow(title: "Relay", value: relayValue)
                    if snapshot.registeredDeviceCount > 0 {
                        ADESettingsValueRow(title: "Registered devices", value: "\(snapshot.registeredDeviceCount)", mono: true)
                    }
                    if let lastPublish = snapshot.lastPublishAt {
                        ADESettingsValueRow(title: "Last delivery", value: Self.relativeDescription(lastPublish))
                    }
                    if let publishError = snapshot.lastPublishError {
                        ADESettingsRow("Delivery error", hint: publishError)
                    }
                } else {
                    ADESettingsRow(
                        snapshot.canRefreshRelayStatus ? "Not checked yet" : "Connect a computer to check the relay"
                    )
                }
            }
        }

        if let inlineStatusMessage {
            ADESettingsNotice(
                message: inlineStatusMessage,
                tone: snapshot.relayRefreshError == nil ? .crit : .warn
            )
        }
    }

    // MARK: - Bindings

    private var notificationsBinding: Binding<Bool> {
        Binding(
            get: { pushService.prefs.enabled },
            set: { newValue in
                pushService.updatePrefs { $0.enabled = newValue }
                if newValue { Task { await pushService.enableIfPaired() } }
            }
        )
    }

    private var liveActivitiesBinding: Binding<Bool> {
        Binding(
            get: { pushService.prefs.liveActivitiesEnabled },
            set: { newValue in pushService.updatePrefs { $0.liveActivitiesEnabled = newValue } }
        )
    }

    private var hideDetailsBinding: Binding<Bool> {
        Binding(
            get: { pushService.prefs.hideDetails },
            set: { newValue in pushService.updatePrefs { $0.hideDetails = newValue } }
        )
    }

    private var quietHoursBinding: Binding<Bool> {
        Binding(
            get: { pushService.prefs.quietHoursEnabled },
            set: { newValue in pushService.updatePrefs { $0.quietHoursEnabled = newValue } }
        )
    }

    private func quietHoursDateBinding(_ keyPath: WritableKeyPath<PushPrefs, String>) -> Binding<Date> {
        Binding(
            get: { Self.date(fromHHmm: pushService.prefs[keyPath: keyPath]) },
            set: { newDate in
                let value = Self.hhmm(from: newDate)
                pushService.updatePrefs { prefs in
                    prefs[keyPath: keyPath] = value
                    prefs.quietHoursTimezone = TimeZone.current.identifier
                }
            }
        )
    }

    // MARK: - Derived display

    private var statusTone: ADEKitTone? {
        if snapshot.permissionStatus == .denied { return .warn }
        switch snapshot.registrationState {
        case .registered: return .ok
        case .failed, .permissionDenied: return .crit
        default: return nil
        }
    }

    private var statusValue: String {
        if snapshot.permissionStatus == .denied { return "Permission off" }
        switch snapshot.registrationState {
        case .registered: return "Registered"
        case .registering: return "Registering…"
        case .awaitingToken: return "Waiting for token"
        case .waitingForMachine: return "Waiting for machine"
        case .failed: return "Failed"
        case .permissionDenied: return "Permission off"
        case .unsupported:
            return snapshot.accountDeliveryAvailable
                ? "Not registered"
                : "Sign in or pair a machine"
        case .notDetermined: return "Not enabled"
        }
    }

    private var relayValue: String {
        guard snapshot.publisherEnabled else { return "Publisher off" }
        return snapshot.relayApnsConfigured ? "Reachable · APNs key configured" : "Reachable · APNs key missing"
    }

    private var liveActivityDiagnosticValue: String {
        guard pushService.prefs.liveActivitiesEnabled else { return "Disabled in \(Brand.name)" }
        guard snapshot.liveActivitiesAuthorized else { return "Off in iOS Settings" }
        if snapshot.liveActivityTokenRegistered { return "Push-to-start registered" }
        if snapshot.liveActivityTokenPresent { return "Token ready · registration pending" }
        return "Waiting for push-to-start token"
    }

    private var inlineStatusMessage: String? {
        snapshot.relayRefreshError ?? snapshot.lastError
    }

    // MARK: - Formatting helpers

    private static let relativeDateFormatterLock = NSLock()
    private static let relativeDateFormatter: RelativeDateTimeFormatter = {
        let formatter = RelativeDateTimeFormatter()
        formatter.unitsStyle = .short
        return formatter
    }()

    private static func relativeDescription(_ date: Date) -> String {
        let age = abs(Date().timeIntervalSince(date))
        guard age >= 5 else { return "just now" }
        relativeDateFormatterLock.lock()
        defer { relativeDateFormatterLock.unlock() }
        return relativeDateFormatter.localizedString(for: date, relativeTo: Date())
    }

    private static func shortTimezone(_ identifier: String) -> String {
        (TimeZone(identifier: identifier) ?? .current).abbreviation() ?? identifier
    }

    private static func date(fromHHmm value: String) -> Date {
        let parts = value.split(separator: ":").compactMap { Int($0) }
        var components = DateComponents()
        components.hour = parts.first ?? 0
        components.minute = parts.count > 1 ? parts[1] : 0
        return Calendar.current.date(from: components) ?? Date()
    }

    private static func hhmm(from date: Date) -> String {
        let components = Calendar.current.dateComponents([.hour, .minute], from: date)
        return String(format: "%02d:%02d", components.hour ?? 0, components.minute ?? 0)
    }
}
