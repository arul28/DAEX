import Combine
import OSLog
import SwiftUI
import UIKit

private let settingsAccountLog = Logger(subsystem: "com.ade.ios", category: "SettingsAccount")

/// Settings › Account: the desktop's Account page (`AccountPage.tsx`) on the
/// phone, in its order. Signed in: who you are, your computers, then the
/// account's details and Sign out (this phone only). Signed out: the sign-in
/// card. The desktop's "This computer" panel and its update-other-machines
/// block have no phone counterpart and are left out.
struct SettingsAccountPage: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  let syncService: SyncService
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject var machineController: SettingsMachineController
  let onSignIn: () -> Void
  let machinesPage: () -> AnyView
  let integrationsPage: () -> AnyView
  @ObservedObject private var account = AccountService.shared
  @ObservedObject private var hidden = HiddenMachineStore.shared
  @ObservedObject private var github = GitHubAccountConnection.shared
  /// The cloud account, for its unit.
  @ObservedObject private var cloudStore = AccountCloudStore.shared
  @Environment(\.openURL) private var openURL
  @State private var confirmGitHubDisconnect = false
  @State private var githubDisconnecting = false
  /// After a disconnect: where the person can also revoke the App on GitHub.
  @State private var githubRevokeURL: URL?
  @EnvironmentObject private var fleet: MachineFleet
  /// The desktop's "hide this suggestion" for the GitHub row, by the same key.
  @SavedSetting("ade.account.repoBridgeDismissed.v1") private var repoBridgeDismissed = false
  @State private var githubNotConnected = false
  @State private var showIntegrations = false
  @State private var confirmSignOut = false
  @State private var signingOut = false
  @State private var copiedAccountId = false
  @State private var showDeleteAccount = false
  /// The account's invite summary, read only with ADE Cloud (`cloud.read referral`).
  @State private var referral: CloudPhoneReferral? = SettingsAccountMemory.referral
  /// The latest referral read: an older read that answers late can't undo a newer one.
  @State private var referralRead = 0
  /// The connected computer's live connection routes (`account.getConnectionRoutes`).
  @State private var connectionRoutes: SettingsConnectionRoutes? = SettingsAccountMemory.routes(SyncService.shared?.workspaceMachineKey)
  @State private var routesMachineKey: String? = SyncService.shared?.workspaceMachineKey
  @State private var refreshingRoutes = false
  @State private var routesError: String?

  private func readReferral() async {
    referralRead += 1
    let read = referralRead
    let latest = await syncService.readCloudReferral()
    // Nil is no answer: the invite box read before stays.
    guard read == referralRead, let latest else { return }
    if referral != latest { referral = latest }
    SettingsAccountMemory.note(latest)
  }

  var body: some View {
    ADESettingsPage(route: .account) {
      if account.phase == .loading {
        // A cached session is still restoring; do not offer Sign in yet.
        ADESettingsRows {
          ADESettingsLoadingRow(title: "Checking your account…")
        }
      } else if let identity = account.identity, account.phase == .signedIn {
        heroSection(identity)
        githubAccountSection
        computersSection
        connectionRoutesSection
        // Passwords & Secrets has its own top-level page under Agents, where
        // the desktop keeps it. A second way in from here offered the same
        // page twice in one Settings.
        detailsSection(identity)
        if let referral {
          SettingsInviteSection(referral: referral, words: cloudStore.account.map { CloudBalanceWords($0) }, syncService: syncService) { Task { await readReferral() } }
        }
        leavingSection
      } else {
        signedOutPanel
      }
    }
    .navigationDestination(isPresented: $showIntegrations) { integrationsPage() }
    .task(id: githubCheckKey) { await loadGitHub() }
    .task(id: account.phase == .signedIn) {
      if account.phase == .signedIn { await github.refreshStatus() }
    }
    .alert("Disconnect GitHub from \(Brand.name)?", isPresented: $confirmGitHubDisconnect) {
      Button("Disconnect", role: .destructive) {
        Task {
          githubDisconnecting = true
          githubRevokeURL = await github.disconnect()
          githubDisconnecting = false
        }
      }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text("Your devices and computers stop using this GitHub sign-in. Computers with their own GitHub CLI sign-in or token keep using it.")
    }
    // The invite box is part of DAEX Cloud: read from the account server when
    // signed in, else through the computer; no answer, no box.
    .task(id: "\(account.identity?.userId ?? "-"):\(account.phase == .signedIn):\(syncService.cloudAvailable && syncService.cloudSupported)") {
      await readReferral()
    }
    // Another account signed in on this page: the last one's invite box, and a
    // read still out for it, are not this one's.
    .onChange(of: account.identity?.userId) { _, _ in
      referralRead += 1
      referral = SettingsAccountMemory.referral
    }
    // The invite held at sign-in was just entered: the box this page offers is spent.
    .onReceive(syncService.$signInInviteOutcome.dropFirst()) { outcome in
      guard outcome != nil else { return }
      Task { await readReferral() }
    }
    .task(id: "\(syncService.connectionState == .connected):\(syncService.workspaceMachineKey ?? "-")") {
      let machineKey = syncService.workspaceMachineKey
      if routesMachineKey != machineKey {
        connectionRoutes = SettingsAccountMemory.routes(machineKey)
        routesMachineKey = machineKey
        routesError = nil
      }
      guard syncService.connectionState == .connected else { return }
      guard syncService.supportsRemoteAction("account.getConnectionRoutes") else {
        connectionRoutes = nil
        routesError = nil
        return
      }
      do {
        let fetched = try await syncService.fetchConnectionRoutes()
        guard syncService.workspaceMachineKey == machineKey else { return }
        connectionRoutes = fetched
        routesError = nil
        SettingsAccountMemory.note(fetched, machineKey: machineKey)
      } catch {
        settingsAccountLog.notice("connection_routes.load_failed error=\(error.localizedDescription, privacy: .public)")
      }
    }
    .sheet(isPresented: $showDeleteAccount) {
      AccountDeleteSheet()
    }
    .alert("Sign out of \(Brand.name)?", isPresented: $confirmSignOut) {
      Button("Sign out", role: .destructive) {
        Task {
          signingOut = true
          await account.signOut()
          signingOut = false
        }
      }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text("This \(UIDevice.current.model) forgets every computer, including ones paired with a code.")
    }
  }

  // MARK: Who you are

  private func heroSection(_ identity: AccountIdentity) -> some View {
    VStack(spacing: 12) {
      SettingsProfileAvatar(identity: identity, diameter: 68)
        .background {
          Circle().fill(ADEColor.accent.opacity(0.10)).padding(-7)
        }
        .padding(.vertical, 6)
      VStack(spacing: 3) {
        Text(streamerMode ? "Your account" : identity.displayName)
          .font(.title2.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
        if !streamerMode, let email = identity.email, email != identity.displayName {
          Text(email)
            .font(.subheadline)
            .foregroundStyle(ADEColor.textSecondary)
        }
      }
      SettingsProfilePill(symbol: "key.fill", text: identity.providerLabel)
    }
    .multilineTextAlignment(.center)
    .fixedSize(horizontal: false, vertical: true)
    .frame(maxWidth: .infinity)
    .padding(20)
    .background(SettingsProfileWash(center: .top))
    .adeKitCard(padding: nil)
    .accessibilityElement(children: .combine)
  }

  // MARK: Your computers

  private var accountMachines: [SettingsMachine] {
    settingsMachines(syncService: syncService, account: account, fleet: fleet, hidden: hidden)
      .filter { $0.account != nil }
  }

  private var computersSection: some View {
    let machines = accountMachines
    // Keep live connections first, even when the directory lists an idle computer first.
    let live = machines.filter(\.isLive)
    let online = machines.filter { !$0.isLive && $0.online && !$0.isAsleep }
    let preview = (live + online).prefix(2)
    let manage = machines.count > preview.count && machines.count > 1
      ? "Manage all \(machines.count) computers" : "Manage connections"
    return ADESettingsSection(
      "Your computers",
      symbol: "desktopcomputer",
      tint: .blue
    ) {
      ADESettingsRows {
        if machines.isEmpty {
          switch account.machinesState {
          case .idle, .loading:
            ADESettingsLoadingRow(title: "Loading computers…")
          case .unconfigured:
            ADESettingsRow("This build has no account directory", hint: "Pair a computer with a code from Machines.")
          case .unreachable(let message):
            ADESettingsRow("Couldn't load your computers", hint: message)
          case .loaded:
            // No row saying there is nothing: the DAEX Cloud row and Manage connections below are what to do.
            EmptyView()
          }
        }
        ForEach(preview) { machine in
          // `SettingsMachineListRow`, not a row inside one `NavigationLink`:
          // SwiftUI gives a button nested in another button's label no taps
          // of its own, so Connect and Retry needed a long press here while
          // one tap worked on Machines.
          SettingsMachineListRow(
            machine: machine,
            busy: machineController.busyMachineIds.contains(machine.id),
            error: machineController.errors[machine.id],
            onConnect: { machineController.connect(machine) },
            onRetry: { machineController.retry(machine) }
          ) {
            SettingsMachinePage(syncService: syncService, controller: machineController, machineId: machine.id)
          }
        }
        // ADE Cloud is one machine: one row here, never a row per lane computer.
        SettingsCloudMachineRow(inSection: false)
        ADESettingsPageLink(title: SettingsRoute.machines.title, destination: machinesPage) { _, pushes in
          ADESettingsRow(title: manage) {
            if pushes { ADESettingsChevron() }
          }
          .machineIcon(SettingsRoute.machines.symbol, tint: SettingsRoute.machines.tint)
        }
      }
    }
    .task { await account.loadMachines() }
  }

  // MARK: Connection routes

  @ViewBuilder
  private var connectionRoutesSection: some View {
    if let routes = connectionRoutes, syncService.presentedLink.showsLive {
      ADESettingsSection(
        "Connections",
        hint: "How \(syncService.machineDisplayName) accepts connections from your devices.",
        symbol: "antenna.radiowaves.left.and.right",
        tint: .blue
      ) {
        ADESettingsRows {
          let tailscaleStatus: String = {
            if routes.tailnet?.published == true { return "Published" }
            switch routes.tailscale?.state {
            case "running": return "Running"
            case "needs_login": return "Sign in needed"
            case "starting": return "Starting"
            case "stopped": return "Stopped"
            case "not_installed": return "Not installed"
            default: return "Unknown"
            }
          }()
          ADESettingsValueRow(
            title: "Tailscale",
            value: tailscaleStatus,
            hint: routes.tailscale?.dnsName ?? routes.tailscale?.readError
          )
          let relayStatus: String = {
            if routes.relay?.enabled == false { return "Off" }
            if routes.relay?.connected == true { return "Connected" }
            return routes.relay?.observed == true ? "Disconnected" : "Enabled"
          }()
          ADESettingsValueRow(
            title: "Cloud relay",
            value: relayStatus,
            hint: routes.relay?.error
          )
          if let routesError {
            SettingsInlineNotice(message: routesError, tone: .warn)
          }
          ADESettingsActionRow(title: refreshingRoutes ? "Refreshing…" : "Refresh routes", symbol: "arrow.clockwise") {
            guard !refreshingRoutes else { return }
            let machineKey = syncService.workspaceMachineKey
            refreshingRoutes = true
            routesError = nil
            Task {
              defer { refreshingRoutes = false }
              do {
                let next = try await syncService.fetchConnectionRoutes(refresh: true)
                guard syncService.workspaceMachineKey == machineKey else { return }
                connectionRoutes = next
                SettingsAccountMemory.note(next, machineKey: machineKey)
              } catch {
                guard syncService.workspaceMachineKey == machineKey else { return }
                settingsAccountLog.notice("connection_routes.refresh_failed error=\(error.localizedDescription, privacy: .public)")
                routesError = SyncUserFacingError.message(for: error)
              }
            }
          }
          .disabled(refreshingRoutes)
        }
      }
    }
  }

  // MARK: Account

  private func detailsSection(_ identity: AccountIdentity) -> some View {
    // The route's own glyph and tone, so the section reads as the page it is on.
    ADESettingsSection("Account", symbol: SettingsRoute.account.symbol, tint: SettingsRoute.account.tint) {
      ADESettingsRows {
        if !identity.userId.isEmpty {
          ADESettingsRow(title: "Account ID", symbol: "person.text.rectangle", sizesControlFirst: false) {
            HStack(spacing: 8) {
              Text(streamerMode ? StreamerMode.hidden : identity.userId)
                .font(.adeMono(12))
                .foregroundStyle(ADEColor.textSecondary)
                .lineLimit(1)
                .truncationMode(.middle)
              Button {
                UIPasteboard.general.string = identity.userId
                copiedAccountId = true
                Task { @MainActor in
                  try? await Task.sleep(nanoseconds: 1_500_000_000)
                  copiedAccountId = false
                }
              } label: {
                Image(systemName: copiedAccountId ? "checkmark" : "doc.on.doc")
                  .font(.system(size: 13, weight: .semibold))
              }
              .buttonStyle(.borderless)
              .accessibilityLabel(copiedAccountId ? "Copied" : "Copy account ID")
            }
          }
        }
        if githubNotConnected && !repoBridgeDismissed && github.state == .unsupported {
          // The phone cannot connect GitHub; Integrations says where to. One
          // more row of this panel, not a notice card drawn inside it.
          SettingsInlineNotice(
            message: "GitHub is not connected on \(syncService.machineDisplayName). Lanes, pull requests and checks need it.",
            tone: .neutral,
            actionTitle: "Open Integrations",
            action: { showIntegrations = true },
            dismiss: { repoBridgeDismissed = true }
          )
        }
      }
    }
  }

  // MARK: Leaving

  /// The two ways out, together and last: one takes this phone off the
  /// account, the other ends the account. Kept out of the facts panel above
  /// so a red row never sits between two things to read.
  private var leavingSection: some View {
    ADESettingsSection(
      "Leaving",
      symbol: "rectangle.portrait.and.arrow.right",
      tint: .red
    ) {
      ADESettingsRows {
        Button {
          confirmSignOut = true
        } label: {
          ADESettingsRow(
            title: "Sign out of this \(UIDevice.current.model)",
            hint: "Your computers and other devices stay signed in.",
            symbol: "rectangle.portrait.and.arrow.right",
            titleColor: ADEColor.danger,
            tint: .red
          ) {
            if signingOut { ProgressView().controlSize(.small) }
          }
        }
        .buttonStyle(ADEKitRowButtonStyle())
        .disabled(signingOut)
        Button {
          showDeleteAccount = true
        } label: {
          ADESettingsRow(
            title: "Delete account",
            hint: "Can't be undone. Projects on your computers stay.",
            symbol: "trash",
            titleColor: ADEColor.danger,
            tint: .red
          ) {
            EmptyView()
          }
        }
        .buttonStyle(ADEKitRowButtonStyle())
        .accessibilityIdentifier("settings-account-delete")
      }
    }
  }

  // MARK: GitHub (the account's sign-in)

  /// The account's GitHub sign-in (spec 3.9). Hidden with an account
  /// directory that has no GitHub App routes: then the machine notice below
  /// says where to connect, as before.
  @ViewBuilder
  private var githubAccountSection: some View {
    switch github.state {
    case .signedOut, .unsupported:
      EmptyView()
    default:
      ADESettingsSection(
        "GitHub",
        symbol: "arrow.triangle.pull",
        tint: .slate
      ) {
        ADESettingsRows {
          githubAccountRow
          if github.state.isConnected,
             let cloudAccount = cloudStore.account,
             cloudAccount.hasSwitchableGitHubHold,
             let holdLine = cloudFreeGithubHoldLine(cloudAccount) {
            SettingsInlineNotice(
              message: holdLine,
              tone: .warn,
              actionTitle: githubDisconnecting ? nil : (github.connecting ? "Switching…" : "Switch GitHub account"),
              action: githubDisconnecting ? nil : { Task { await github.switchAccount() } }
            )
          }
          if github.cloudLaunchReadyAfterConnect,
             github.state.isConnected,
             let cloudAccount = cloudStore.account,
             cloudFreeGithubHoldLine(cloudAccount) == nil {
            SettingsInlineNotice(
              message: "GitHub connected — your free cloud computer is ready.",
              tone: .ok,
              actionTitle: "Start free cloud computer",
              action: { github.requestHubCloudLaunch() },
              dismiss: { github.dismissCloudLaunchReady() }
            )
          }
          if let githubRevokeURL, github.state == .notConnected {
            SettingsInlineNotice(
              message: "GitHub is disconnected from \(Brand.name). To also remove \(Brand.name)'s access on GitHub, revoke it there.",
              tone: .neutral,
              actionTitle: "Revoke on GitHub",
              action: { openURL(githubRevokeURL) },
              dismiss: { self.githubRevokeURL = nil }
            )
          }
          if let problem = github.problem {
            SettingsInlineNotice(message: problem, tone: .crit)
          }
        }
      }
    }
  }

  @ViewBuilder
  private var githubAccountRow: some View {
    switch github.state {
    case .unknown:
      ADESettingsLoadingRow(title: "Checking GitHub…")
    case .connected(let login):
      ADESettingsRow(title: streamerMode ? "GitHub connected" : "Connected as @\(login)", symbol: "checkmark.seal", tint: .green) {
        HStack(spacing: 8) {
          Button(github.connecting ? "Switching…" : "Switch") { Task { await github.switchAccount() } }
            .buttonStyle(ADEKitButtonStyle())
            .disabled(github.connecting || githubDisconnecting)
          Button(githubDisconnecting ? "Disconnecting…" : "Disconnect") { confirmGitHubDisconnect = true }
            .buttonStyle(ADEKitButtonStyle())
            .disabled(githubDisconnecting || github.connecting)
        }
      }
    case .needsReauth:
      githubConnectRow(
        title: "GitHub connection ended",
        hint: "Connect GitHub again to keep working with pull requests.",
        symbol: "exclamationmark.triangle",
        tint: .amber
      )
    case .unavailable(let retryAt):
      ADESettingsRow(
        "GitHub isn't answering",
        hint: retryAt.map { "GitHub isn't answering right now. \(Brand.name) tries again at \($0.formatted(date: .omitted, time: .shortened))." }
          ?? "GitHub isn't answering right now. \(Brand.name) tries again soon.",
        symbol: "clock",
        tint: .slate
      )
    default:
      githubConnectRow(
        title: "GitHub repositories and pull requests",
        hint: nil,
        symbol: "link",
        tint: .slate
      )
    }
  }

  /// A GitHub state with Connect GitHub under its text. Beside the text, the
  /// wide button cut the title and hint to "…" on a small phone.
  private func githubConnectRow(title: String, hint: String?, symbol: String, tint: ADESettingsTint) -> some View {
    VStack(alignment: .leading, spacing: 0) {
      ADESettingsRow(title, hint: hint, symbol: symbol, tint: tint)
      VStack(alignment: .leading, spacing: 2) {
        githubConnectButton
        GitHubSignInInsteadButton()
      }
      // Under the text, past the 28 pt icon tile and its 12 pt gap.
      .padding(.leading, ADEKit.inset + 40)
      .padding(.bottom, 12)
    }
  }

  private var githubConnectButton: some View {
    Button {
      githubRevokeURL = nil
      Task { await github.connect() }
    } label: {
      HStack(spacing: 6) {
        if github.connecting { ProgressView().controlSize(.mini).tint(.white) }
        Text(github.connecting ? "Connecting…" : "Connect GitHub")
      }
    }
    .buttonStyle(ADEKitButtonStyle(prominent: true))
    .disabled(github.connecting)
  }

  // MARK: GitHub (the machine)

  /// GitHub status is read from the workspace owner's open project.
  private var githubCheckKey: String {
    [
      account.phase == .signedIn ? "in" : "out",
      syncService.connectionState.rawValue,
      syncService.activeProjectId ?? "",
    ].joined(separator: "|")
  }

  private func loadGitHub() async {
    guard account.phase == .signedIn, !repoBridgeDismissed else {
      githubNotConnected = false
      return
    }
    // The row keeps its last answer while the link is down and being read.
    guard syncService.connectionState == .connected,
          syncService.activeProject != nil,
          syncService.supportsRemoteAction("github.getStatus") else { return }
    do {
      let status = try await syncService.fetchGitHubSettingsStatus()
      guard !Task.isCancelled else { return }
      githubNotConnected = IntegrationSummary(github: status) == .notConnected
    } catch {
      // A new check cancels this one; that is not a failure.
      guard !Task.isCancelled else { return }
      // The notice stays hidden; the log says why.
      settingsAccountLog.warning("github status check failed: \(error.localizedDescription, privacy: .public)")
    }
  }

  /// Signed out: the same sign-in as the app's first screen
  /// (`MobileAccessGateView`): the wordmark, its one line, and one wide Sign
  /// in that opens the same sign-in sheet. Not a second design of its own.
  private var signedOutPanel: some View {
    VStack(spacing: 0) {
      SignInHero(heldCode: account.isConfigured ? syncService.pendingInviteCode : nil, compact: true)
      if account.isConfigured {
        Button("Sign in", action: onSignIn)
          .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true))
          .frame(maxWidth: 360)
          .padding(.top, 32)
      } else {
        Text("Account sign-in isn't available in this build. Pair a computer with a code instead.")
          .font(.footnote)
          .foregroundStyle(ADEColor.textMuted)
          .multilineTextAlignment(.center)
          .fixedSize(horizontal: false, vertical: true)
          .padding(.top, 24)
      }
    }
    .padding(.horizontal, 22)
    .padding(.vertical, 40)
    .frame(maxWidth: .infinity)
  }
}

private struct SettingsProfileWash: View {
  let center: UnitPoint

  var body: some View {
    EllipticalGradient(
      colors: [ADEColor.accent.opacity(0.22), ADEColor.accent.opacity(0.07), ADEColor.accent.opacity(0)],
      center: center, endRadiusFraction: 0.96
    )
    .allowsHitTesting(false)
    .accessibilityHidden(true)
  }
}

private struct SettingsProfileAvatar: View {
  let identity: AccountIdentity
  let diameter: CGFloat

  var body: some View {
    // AccountAvatar renders both the photo and the initials at 44pt.
    AccountAvatar(identity: identity)
      .scaleEffect(diameter / 44)
      .frame(width: diameter, height: diameter)
      .padding(3)
      .overlay {
        Circle().strokeBorder(
          LinearGradient(
            colors: [ADEColor.accent, identity.accent.opacity(0.45)],
            startPoint: .topLeading, endPoint: .bottomTrailing
          ), lineWidth: 1.5
        )
      }
      .accessibilityHidden(true)
  }
}

private struct SettingsProfilePill: View {
  let symbol: String
  let text: String

  var body: some View {
    HStack(spacing: 5) {
      Image(systemName: symbol).imageScale(.small).accessibilityHidden(true)
      Text(text)
    }
    .font(.caption.weight(.semibold))
    .foregroundStyle(ADEColor.accentText)
    .padding(.horizontal, 9)
    .padding(.vertical, 4)
    .background(ADEColor.accent.opacity(0.12), in: Capsule())
    .overlay(Capsule().strokeBorder(ADEColor.accent.opacity(0.22), lineWidth: 0.75))
  }
}

/// The root list's account row: avatar, name and email, opening Account. A
/// sidebar row, so on the Duo's two columns it fills the right column
/// instead of pushing.
struct SettingsAccountHeaderLink<Destination: View>: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  let identity: AccountIdentity
  let plan: String?
  @ViewBuilder var destination: () -> Destination

  var body: some View {
    ADESettingsPageLink(title: SettingsRoute.account.title, shape: .sidebar, destination: destination) { _, pushes in
      label(pushes: pushes)
    }
  }

  private func label(pushes: Bool) -> some View {
    let status = SettingsProfilePill(symbol: plan == nil ? "checkmark" : "cloud.fill", text: plan ?? "Signed in")
    let email = streamerMode || identity.email == identity.displayName ? nil : identity.email
    let displayName = streamerMode ? "Your account" : identity.displayName
    let name = Text(displayName)
      .font(.headline)
      .foregroundStyle(ADEColor.textPrimary)
    return HStack(spacing: 12) {
      SettingsProfileAvatar(identity: identity, diameter: 44)
      VStack(alignment: .leading, spacing: 4) {
        ViewThatFits(in: .horizontal) {
          HStack(spacing: 8) {
            name
            status
          }
          .fixedSize()
          VStack(alignment: .leading, spacing: 5) {
            name
            status
          }
        }
        if let email {
          Text(email)
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(1)
            .truncationMode(.middle)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      if pushes {
        ADESettingsChevron()
      }
    }
    .padding(14)
    .background {
      SettingsProfileWash(center: UnitPoint(x: 0.16, y: 0))
        .clipShape(RoundedRectangle(cornerRadius: pushes ? ADEKit.radius : 9, style: .continuous))
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel([displayName, email].compactMap { $0 }.joined(separator: ", "))
    .accessibilityValue(plan.map { "\($0) plan" } ?? "Signed in")
    .accessibilityHint("Opens Account.")
  }
}

/// The account's code (desktop `AccountInviteFact`): a line to add one while the
/// account can, then one still to pay.
struct SettingsInviteSection: View {
  let referral: CloudPhoneReferral
  /// Nil until the account is read: a promo code's amount is then left out.
  let words: CloudBalanceWords?
  @ObservedObject var syncService: SyncService
  var onDone: () -> Void = {}

  var body: some View {
    if let opened = syncService.openedInviteCode, !referral.offersCodeBox {
      // A code opened on an account that can't take one: say why, not nothing.
      ADESettingsSection(referral.promo == nil ? "Invite" : "Promo code", symbol: "gift", tint: .pink) {
        if let promo = referral.promo, promo.state != "refused" {
          CloudPromoState(promo: promo, words: words)
        } else {
          Text(referral.promo == nil ? Self.unavailableText(referral) : CloudPhonePromoUse.refusal)
            .font(.system(size: 13))
            .foregroundStyle(ADEColor.textMuted)
            .fixedSize(horizontal: false, vertical: true)
            .adeKitCard()
        }
      }
      .onDisappear {
        if syncService.openedInviteCode == opened { syncService.openedInviteCode = nil }
      }
    } else {
      CloudAccountCode(referral: referral, syncService: syncService, words: words, onDone: onDone)
    }
  }

  /// Why an opened invite link can't be added here (desktop `AccountInviteFact`).
  static func unavailableText(_ referral: CloudPhoneReferral) -> String {
    if referral.hasReferrer {
      switch referral.referredState {
      case "rewarded": return "Your invite is added, and you and your friend both got free \(Brand.cloudName) credits."
      case "refused": return "This account has an invite, but it can't give credits on this account."
      default: return "Your invite is added. You and your friend both get free \(Brand.cloudName) credits when your first chat runs there."
      }
    }
    if referral.enterCodeUntil == nil { return "Couldn't check this code. Try again soon." }
    return referral.pastCodeDeadline ? "Codes are for new accounts" : CloudPhonePromoUse.refusal
  }
}

/// The two sections of the account page that another service answers, as they
/// were last read, so they open in their place instead of pushing the page
/// apart. Kept in `ScreenMemory` per account (and computer).
@MainActor
private enum SettingsAccountMemory {
  private static var userId: String { AccountService.shared.identity?.userId ?? "-" }

  static var referral: CloudPhoneReferral? {
    ScreenMemory.shared.value("settings-account-referral", scope: userId)
  }

  static func note(_ referral: CloudPhoneReferral) {
    ScreenMemory.shared.store(referral, "settings-account-referral", scope: userId)
  }

  static func routes(_ machineKey: String?) -> SettingsConnectionRoutes? {
    ScreenMemory.shared.value("settings-account-routes", scope: "\(userId)|\(machineKey ?? "none")")
  }

  static func note(_ routes: SettingsConnectionRoutes, machineKey: String?) {
    ScreenMemory.shared.store(routes, "settings-account-routes", scope: "\(userId)|\(machineKey ?? "none")")
  }
}
