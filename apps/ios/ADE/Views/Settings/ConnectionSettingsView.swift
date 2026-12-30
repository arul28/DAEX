import Combine
import SwiftUI
import UIKit
import UserNotifications

/// Which account was last clearly told it has ADE Cloud. The Settings row
/// follows it while the next answer is out, instead of dropping into the list
/// a moment after it opened. Nothing is kept for a "no" or for no answer, so
/// an account that never had ADE Cloud never sees the row. Removed at sign-out.
@MainActor
enum CloudAccessMemory {
  private static let key = "ade.cloud.settingsAccess.v1"

  static var hadAccess: Bool {
    guard let userId = AccountService.shared.identity?.userId, !userId.isEmpty else { return false }
    return UserDefaults.standard.string(forKey: key) == userId
  }

  static func note(_ enabled: Bool) {
    guard enabled, let userId = AccountService.shared.identity?.userId, !userId.isEmpty else {
      forget()
      return
    }
    UserDefaults.standard.set(userId, forKey: key)
  }

  static func forget() {
    UserDefaults.standard.removeObject(forKey: key)
  }
}

struct ConnectionSettingsView: View {
  let syncService: SyncService
  let pairingOnly: Bool

  @Environment(\.dismiss) private var dismiss
  @SavedSetting("ade.colorScheme") private var colorSchemeRaw: String = ADEColorSchemeChoice.system.rawValue

  @StateObject private var presentationModel = SettingsConnectionPresentationModel()
  @StateObject private var machineController = SettingsMachineController()
  @EnvironmentObject private var machineFleet: MachineFleet
  @ObservedObject private var account = AccountService.shared
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  // Observed only so the root rows' trailing values stay live. Each one is
  // state these services already publish; the list asks for nothing new.
  @ObservedObject private var push = PushNotificationService.shared
  @ObservedObject private var vault = PasswordsVault.shared
  @ObservedObject private var cloudStore = AccountCloudStore.shared
  @ObservedObject private var accountProjects = AccountProjectStore.shared
  @State private var signInPresented = false
  /// The invite result that arrived while the sign-in sheet showed.
  @State private var heldInviteToast: ADEToastMessage?
  /// The root row whose page is open (nil: the list), when the caller does
  /// not keep it (`openPageStore`).
  @State private var ownOpenPage: String?
  /// The caller's copy of the open row. Held landscape on the Duo's inner
  /// display Settings is a full-screen window, elsewhere a sheet; a pose
  /// change between them builds this view again, so the caller keeps it.
  private let openPageStore: Binding<String?>?
  @State private var presentedSheet: SettingsPairSheetRoute?
  @State private var pinPreset: PinPreset?

  init(
    syncService: SyncService,
    pairingOnly: Bool = false,
    openPage: Binding<String?>? = nil
  ) {
    self.syncService = syncService
    self.pairingOnly = pairingOnly
    self.openPageStore = openPage
  }

  private var openPage: Binding<String?> {
    openPageStore ?? $ownOpenPage
  }

  private var colorSchemeChoice: ADEColorSchemeChoice {
    ADEColorSchemeChoice(rawValue: colorSchemeRaw) ?? .system
  }

  var body: some View {
    // The Duo's inner display gets Apple Settings' two columns: this list on
    // the left, the page a row opens on the right. It opens on the first row,
    // Machines. Everywhere else it is one pushed stack.
    Group {
      if pairingOnly {
        NavigationStack {
          settingsRootBar(
            ScrollView {
              pairingOnlyGroup
                .padding(.horizontal, 16)
                .padding(.top, 8)
                .padding(.bottom, 36)
            }
            .scrollIndicators(.hidden)
          )
        }
        .environment(\.settingsClose, { dismiss() })
        .hubHeaderStaysOnTop()
      } else {
        DuoSettingsSplit(onClose: { dismiss() }, landingTitle: SettingsRoute.machines.title, openPage: openPage) {
          settingsRootBar(settingsList)
        } page: { title in
          page(SettingsRoute.allCases.first { $0.title == title } ?? .general)
        }
      }
    }
    // Keep lifecycle binding, sheets, toasts, and alerts outside the stack root:
    // when Settings opens deep-linked to a subpage (e.g. Machines from the Hub
    // menu), NavigationStack pushes the destination immediately and the root
    // list's `onAppear` does not run until the user pops back.
    .settingsPairingSheets(
      syncService: syncService,
      route: $presentedSheet,
      pinPreset: $pinPreset,
      handleDeepLinkQr: true
    )
    .preferredColorScheme(colorSchemeChoice.preferredColorScheme)
    .overlay(alignment: .top) {
      // Animated in here only: a computer that connects changes rows of the
      // page in the same update, and those must not move with the toast.
      ZStack(alignment: .top) {
        if let label = syncService.accountConnectSuccessLabel {
          AccountConnectStatusToast(label: label)
            .padding(.horizontal, 20)
            .padding(.top, 12)
            .transition(.move(edge: .top).combined(with: .opacity))
        }
      }
      .animation(.spring(response: 0.35, dampingFraction: 0.86), value: syncService.accountConnectSuccessLabel)
    }
    .machineViewerHost()
    .adeToast($machineController.toast)
    .onChange(of: syncService.settingsLinkNotice, initial: true) { _, notice in
      guard let notice else { return }
      machineController.toast = notice
      syncService.settingsLinkNotice = nil
    }
    // Settings is a sheet over the app root, which hides the root's toast: a
    // sign-up from Settings › Account says what happened to its invite here.
    // Held while the sign-in sheet covers this page, so it is seen.
    .onReceive(syncService.$signInInviteOutcome.dropFirst()) { outcome in
      guard let outcome else { return }
      if signInPresented { heldInviteToast = .inviteAtSignIn(outcome) } else { machineController.toast = .inviteAtSignIn(outcome) }
    }
    .onChange(of: signInPresented) { _, presented in
      guard !presented, let held = heldInviteToast else { return }
      heldInviteToast = nil
      machineController.toast = held
    }
    .sheet(isPresented: $signInPresented) {
      AccountSignInView(onConnect: connectToAccountMachine)
    }
    .settingsMachineLimitDialog(machineController)
    // Ask again whether the account has ADE Cloud each time Settings opens
    // or the connection comes back: the phone may now be on a machine of
    // another account. Until the answer, the ADE Cloud row follows the last
    // clear one (`CloudAccessMemory`).
    .task(id: syncService.connectionState == .connected) {
      guard syncService.connectionState == .connected else { return }
      await syncService.refreshCloudAvailability()
    }
    .onAppear {
      machineController.bind(syncService: syncService, fleet: machineFleet)
      MachineUpdateStore.shared.bind(syncService: syncService, fleet: machineFleet)
      presentationModel.bind(to: syncService)
    }
  }

  /// The title and close button the settings root carries, whichever column
  /// layout hosts it. Close shows where the stack sets `settingsClose`: not on
  /// the Duo's list column, whose page column has it.
  private func settingsRootBar<Content: View>(_ content: Content) -> some View {
    content
      .adeAtmosphericBackground(.ambient)
      .adeNavigationGlass()
      .navigationTitle(pairingOnly ? "Connect a computer" : "Settings")
      // Inline, as on every settings page: a large title spent ~90pt on the name.
      .navigationBarTitleDisplayMode(.inline)
      .settingsPageClose()
  }

  /// Pairing-only entry point (from the no-account gate): connection status +
  /// the pair actions, nothing else.
  @ViewBuilder
  private var pairingOnlyGroup: some View {
    VStack(alignment: .leading, spacing: ADEKit.sectionGap) {
      ADESettingsSection("Connection") {
        connectionStatus().adeKitCard()
      }

      SettingsPairingSection(
        snapshot: presentationModel.pairingSnapshot,
        presentedSheet: $presentedSheet
      )
    }
  }

  private func connectionStatus(machineShownAbove: Bool = false) -> some View {
    SettingsConnectionHeader(
      snapshot: presentationModel.connectionSnapshot,
      onDisconnect: { syncService.disconnectForUserConnectionChange() },
      onReconnect: {
        Task { await syncService.reconnectForUserConnectionChange() }
      },
      onPairWithPin: {
        if let host = syncService.accountPairingPinFallbackHost {
          pinPreset = .discover(host)
        }
      },
      onWake: wakeAsleepMachine,
      machineShownAbove: machineShownAbove
    )
  }

  /// The root list, as the desktop's settings sidebar lays it out: who you
  /// are, then each group in turn.
  ///
  /// Two shapes for two windows. Beside a page column (the Duo's inner
  /// display held landscape) this is a split view's list column, so it wears
  /// the flat sidebar rows iPadOS and macOS give one and the picked row keeps
  /// its accent plane. Alone on the screen — every iPhone, the Duo's outer
  /// display, its inner display held upright — it wears Apple Settings' own
  /// shape: each group's rows in one inset-grouped card under a quiet
  /// heading.
  private var settingsList: some View {
    // Grouped once per pass, not once per group: the filter reads the account
    // and the connection, and the list has five groups.
    let grouped = Dictionary(grouping: visibleRoutes, by: \.group)
    return ScrollView {
      SettingsRootShape(
        sidebar: { sidebarColumnList(grouped) },
        grouped: { groupedCardList(grouped) }
      )
    }
    .scrollIndicators(.hidden)
  }

  /// The split view's list column: flat rows, no cards.
  private func sidebarColumnList(_ grouped: [SettingsRouteGroup: [SettingsRoute]]) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      accountHeader
        .padding(.bottom, 8)
      ForEach(SettingsRouteGroup.allCases, id: \.self) { group in
        let routes = grouped[group] ?? []
        if !routes.isEmpty {
          if let title = groupTitle(group) {
            ADESettingsSidebarGroupLabel(text: title)
          }
          ForEach(routes) { route in
            ADESettingsSidebarLink(title: route.title, symbol: route.symbol, tint: route.tint, value: rowValue(route)) {
              page(route)
            }
            .settingsCopyLinkMenu(route) { machineController.toast = $0 }
          }
        }
      }
    }
    .padding(.horizontal, 10)
    .padding(.top, 4)
    .padding(.bottom, 36)
  }

  /// The phone's own Settings root: the profile header on its own card, then
  /// one inset-grouped card per group, each under its heading.
  private func groupedCardList(_ grouped: [SettingsRouteGroup: [SettingsRoute]]) -> some View {
    VStack(alignment: .leading, spacing: ADEKit.sectionGap) {
      // A build with no account directory draws no header at all, so the
      // card would be an empty box.
      if accountHeaderShows {
        accountHeader
          .adeKitCard(padding: nil)
      }
      ForEach(SettingsRouteGroup.allCases, id: \.self) { group in
        let routes = grouped[group] ?? []
        if !routes.isEmpty {
          VStack(alignment: .leading, spacing: 8) {
            if let title = groupTitle(group) {
              Text(title)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(ADEColor.textMuted)
                .lineLimit(1)
                .padding(.horizontal, 4)
                .accessibilityAddTraits(.isHeader)
            }
            ADESettingsRows {
              ForEach(routes) { route in
                SettingsRootRowLink(title: route.title, symbol: route.symbol, tint: route.tint, value: rowValue(route)) {
                  page(route)
                }
                .settingsCopyLinkMenu(route) { machineController.toast = $0 }
              }
            }
          }
        }
      }
    }
    .padding(.horizontal, 16)
    .padding(.top, 12)
    .padding(.bottom, 36)
  }

  /// The project pages act on the open project, so they show only while the
  /// phone has one, as the desktop shows them only with a project open.
  /// ADE Cloud shows only for an account with access, on a machine that can
  /// run the page: a "no" or a never known answer is hidden. Account shows as a row only where
  /// the profile header cannot draw itself, so the list never offers the same
  /// page twice. Spend cap is reached from Usage, which is where the desktop's
  /// own description puts it, so it takes no line of its own; it stays a real
  /// route so every link ever made to it still lands.
  /// Passwords & Secrets needs the account's vault, so it needs a sign-in.
  private var visibleRoutes: [SettingsRoute] {
    let headerShows = accountHeaderShows
    return SettingsRoute.allCases.filter { route in
      switch route {
      case .adeCloud: return syncService.cloudSettingsOffered
      case .account: return !headerShows
      case .agents: return false
      case .passwords: return account.isSignedIn
      case .projects: return account.isSignedIn
      default: return route.group != .projects || syncService.activeProject != nil
      }
    }
  }

  /// Whether the profile header at the top of the list draws a row. It is the
  /// way to the Account page, so the list leaves that page's own row out.
  private var accountHeaderShows: Bool {
    guard account.isConfigured else { return false }
    if account.phase == .signedIn { return account.identity != nil }
    return true
  }

  /// The desktop names the project group after the open project
  /// ("Project: ADE").
  private func groupTitle(_ group: SettingsRouteGroup) -> String? {
    guard group == .projects else { return group.title }
    guard let project = syncService.activeProject else { return group.title }
    return "Project: \(project.displayName)"
  }

  /// The quiet value on a root row's right. Every one of these is state the
  /// list already holds or a service already publishes, so the root costs no
  /// request to draw: a row with nothing to say shows nothing.
  private func rowValue(_ route: SettingsRoute) -> String? {
    switch route {
    case .appearance: return colorSchemeChoice.label
    case .machines:
      // Folded once: `machines` rebuilds the whole list on each read.
      let list = machines
      let live = machineController.liveCount(list)
      if live > 0 { return "\(live) live" }
      // "Offline" only where there is a computer to be offline from.
      guard !list.isEmpty, !syncService.presentedLink.showsLive else { return nil }
      return "Offline"
    case .notifications:
      if push.accountDeliveryPaused { return "Paused" }
      return push.permissionStatus == .denied ? "Off" : nil
    case .passwords:
      let count = vault.items.count
      return count > 0 ? "\(count)" : nil
    case .projects:
      let count = AccountProjectStore.shared.liveProjects.count
      return count > 0 ? "\(count)" : nil
    case .adeCloud:
      // The plan only once the account has been read; the row never waits on it.
      guard let cloudAccount = cloudStore.account else { return nil }
      return cloudPlanLabel(cloudAccount.currentPlanId)
    default: return nil
    }
  }

  @ViewBuilder
  private func page(_ route: SettingsRoute) -> some View {
    switch route {
    case .general: generalPage
    case .account: accountPage
    case .usage: SettingsUsagePage(syncService: syncService)
    case .chat: SettingsChatPage(syncService: syncService)
    case .voice: SettingsVoicePage()
    case .providers: SettingsProvidersPage(syncService: syncService)
    case .integrations:
      SettingsIntegrationsPage(syncService: syncService)
        .id(account.currentPairingAuthorization?.generation)
    case .passwords:
      // A stale link from before a sign-out still lands on the page, which
      // says it needs an account rather than showing an empty vault.
      PasswordsListPage()
    case .adeCloud:
      if syncService.cloudSettingsOffered {
        CloudSettingsPage(syncService: syncService)
      } else {
        // A link, or a page left open while access changed.
        ADESettingsPage(route: .adeCloud) {
          ADESettingsNotice(
            message: account.isSignedIn
              ? "\(Brand.cloudName) is not available for this account."
              : "Sign in to \(Brand.name) to use \(Brand.cloudName).",
            tone: .neutral
          )
        }
      }
    case .projects:
      SettingsProjectsPage(syncService: syncService)
        .id(account.currentPairingAuthorization?.generation)
    case .notifications:
      ADESettingsPage(route: .notifications) {
        SettingsPushDeliverySection(
          snapshot: presentationModel.pushDeliverySnapshot,
          pushService: PushNotificationService.shared
        )
      }
    case .appearance:
      ADESettingsPage(route: .appearance) { SettingsAppearanceSection() }
    case .lanes: SettingsLanesPage(syncService: syncService)
    case .sharing: SettingsSharingPage(syncService: syncService)
    case .agents: SettingsAgentsPage(syncService: syncService)
    case .deletedArchived: SettingsDeletedArchivedPage(syncService: syncService)
    case .machines: machinesPage
    case .advanced: advancedPage
    }
  }

  /// General, where Settings opens: what needs attention, you, the machine
  /// this phone works on, and ADE on every machine.
  private var generalPage: some View {
    SettingsGeneralPage(
      syncService: syncService,
      machines: machines,
      onSignIn: { signInPresented = true },
      accountPage: { AnyView(page(.account)) },
      usagePage: { AnyView(page(.usage)) },
      providersPage: { AnyView(page(.providers)) },
      machinesPage: { AnyView(machinesPage) },
      advancedPage: { AnyView(advancedPage) },
      integrationsPage: { AnyView(page(.integrations)) },
      connection: { machineShownAbove in AnyView(connectionStatus(machineShownAbove: machineShownAbove)) }
    )
  }

  /// Every machine Settings lists: connected, signed in, or saved.
  private var machines: [SettingsMachine] {
    settingsMachines(
      syncService: syncService,
      account: account,
      fleet: machineFleet,
      hidden: HiddenMachineStore.shared
    )
  }

  private var accountPage: some View {
    SettingsAccountPage(
      syncService: syncService,
      machineController: machineController,
      onSignIn: { signInPresented = true },
      machinesPage: { AnyView(machinesPage) },
      integrationsPage: { AnyView(page(.integrations)) }
    )
  }

  /// Machines: the unified production Machines list shared with the Hub, with
  /// `+` in the toolbar instead of a floating bottom pill.
  private var machinesPage: some View {
    MachinesListView(
      syncService: syncService,
      controller: machineController,
      updateOrigin: MachinesListView.defaultUpdateOrigin,
      onAdd: { presentedSheet = .discover },
      onSignIn: { signInPresented = true }
    )
    .navigationTitle(SettingsRoute.machines.title)
    .navigationBarTitleDisplayMode(.large)
    .settingsPageClose()
    .toolbar {
      ToolbarItem(placement: .topBarTrailing) {
        SettingsMachineAddMenu(
          discoveredHostCount: presentationModel.pairingSnapshot.discoveredHostCount
        ) { route in
          presentedSheet = route
        }
      }
    }
  }

  /// Advanced: how the phone reaches its machine, why a notification did or
  /// did not arrive, live host diagnostics, and this phone's build and ids.
  private var advancedPage: some View {
    ADESettingsPage(route: .advanced) {
      SettingsDiagnosticsSection(snapshot: presentationModel.diagnosticsSnapshot, content: .connection)
      SettingsHostDiagnosticsSection(syncService: syncService)
      ADESettingsSection("Notifications", symbol: "bell.badge", tint: .red) {
        ADESettingsRows {
          ADESettingsLink(title: "Delivery diagnostics", symbol: "stethoscope") {
            ADESettingsPage(title: "Delivery diagnostics") {
              SettingsPushDeliverySection(
                snapshot: presentationModel.pushDeliverySnapshot,
                pushService: PushNotificationService.shared,
                content: .diagnostics
              )
            }
          }
        }
      }
      SettingsDiagnosticsSection(snapshot: presentationModel.diagnosticsSnapshot, content: .about)
    }
  }

  /// The signed-in account as the list's header row, as the desktop sidebar
  /// opens on who you are. Opens Account.
  @ViewBuilder
  private var accountHeader: some View {
    if account.isConfigured {
      switch account.phase {
      case .signedIn:
        if let identity = account.identity {
          SettingsAccountHeaderLink(
            identity: identity,
            plan: syncService.cloudSettingsOffered ? rowValue(.adeCloud) : nil
          ) {
            accountPage
          }
          .settingsCopyLinkMenu(.account) { machineController.toast = $0 }
        }
      case .loading:
        HStack(spacing: 12) {
          ADESkeletonView(width: 50, height: 50, cornerRadius: 25)
          VStack(alignment: .leading, spacing: 8) {
            ADESkeletonView(height: 15).frame(maxWidth: 112)
            ADESkeletonView(height: 11).frame(maxWidth: 164)
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Checking your account…")
      default:
        Button {
          signInPresented = true
        } label: {
          HStack(spacing: 12) {
            ADESettingsIconTile(symbol: "person.crop.circle.badge.plus", tint: .accent, size: 40)
            VStack(alignment: .leading, spacing: 2) {
              Text("Sign in to \(Brand.name)")
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(ADEColor.accent)
              Text("Your machines and settings, on every device.")
                .font(.system(size: 12.5))
                .foregroundStyle(ADEColor.textSecondary)
                .lineLimit(1)
            }
            Spacer(minLength: 0)
          }
          .padding(.horizontal, 12)
          .padding(.vertical, 10)
        }
        .buttonStyle(ADEKitRowButtonStyle(shape: .sidebar))
      }
    }
  }

  /// Account machines pair through the verified relay and then reconnect with
  /// a device-bound secret. The user does not need to find or re-enter a PIN.
  private func connectToAccountMachine(_ machine: AccountMachine) {
    Task { @MainActor in
      guard let authorization = AccountService.shared.currentPairingAuthorization else {
        return
      }
      let connected = await syncService.pairWithAccountMachine(
        machine,
        authorization: authorization
      )
      if connected {
        ADEHaptics.medium()
      }
    }
  }

  /// Dials the machine the connection card says is asleep. Dialling is what
  /// wakes it, so this is the same call the machine row makes — aimed at the
  /// machine the card NAMES, never at whichever one the saved profile holds.
  ///
  /// Bounded by the connect attempt itself: it ends attached, or it ends with
  /// a named failure and this same button. There is no third outcome and no
  /// spinner that outlives the attempt.
  ///
  /// The key arrives from the card, which only renders the button when it has
  /// one (`settingsWakeMachineKey`), so this is never asked to dial nothing.
  private func wakeAsleepMachine(machineKey: String) {
    guard let machine = AccountService.shared.machines.first(where: { $0.machineKey == machineKey })
    else { return }
    connectToAccountMachine(machine)
  }
}

/// Shared pairing-sheet host for Settings and the Hub's Machines sheet:
/// Discover, QR scanner (with untrusted-relay confirmation), SSH, and PIN flows
/// open directly with no intermediate pairing sheet.
private struct SettingsPairingSheetHost: ViewModifier {
  let syncService: SyncService
  @Binding var route: SettingsPairSheetRoute?
  let externalPinPreset: Binding<PinPreset?>?
  let handleDeepLinkQr: Bool

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @State private var ownPinPreset: PinPreset?
  @State private var pinSetupRoute: PinSetupRoute?
  @State private var pendingPairingConfirmation: PendingPairingQrConfirmation?
  @State private var qrRoutingGeneration: UInt64 = 0

  private var pinPreset: Binding<PinPreset?> {
    externalPinPreset ?? $ownPinPreset
  }

  func body(content: Content) -> some View {
    content
      .sheet(item: $route) { activeRoute in
        presentedPairingSheet(activeRoute)
      }
      .sheet(item: pinPreset) { preset in
        SettingsPinSheet(
          preset: preset,
          syncService: syncService,
          onNeedsPinSetup: { nextRoute in
            pinPreset.wrappedValue = nil
            pinSetupRoute = nextRoute
          }
        )
        .presentationDetents([.large])
      }
      .sheet(item: $pinSetupRoute) { nextRoute in
        SettingsPinSetupSheet(
          route: nextRoute,
          onTryAgain: { preset in
            pinSetupRoute = nil
            pinPreset.wrappedValue = preset
          }
        )
        .presentationDetents([.large])
      }
      .alert(
        pendingPairingConfirmation?.title ?? "",
        isPresented: Binding(
          get: { pendingPairingConfirmation != nil },
          set: { if !$0 { pendingPairingConfirmation = nil } }
        ),
        presenting: pendingPairingConfirmation
      ) { pending in
        Button(pending.confirmLabel) {
          pendingPairingConfirmation = nil
          routePairingQr(
            pending.payload,
            isFromDeepLink: pending.isFromDeepLink,
            userConfirmed: true,
            confirmedAccountMachine: pending.accountMachine,
            confirmedAccountOwnerId: pending.accountOwnerId
          )
        }
        Button("Cancel", role: .cancel) {
          pendingPairingConfirmation = nil
        }
      } message: { pending in
        Text(pending.message)
      }
      .onAppear {
        guard handleDeepLinkQr, let request = syncService.requestedPairingQrNavigation else { return }
        syncService.requestedPairingQrNavigation = nil
        handleScannedPairingCode(request.raw, isFromDeepLink: request.isFromDeepLink)
      }
      .onChange(of: syncPublishes.service.requestedPairingQrNavigation?.id) { _, _ in
        guard handleDeepLinkQr, let request = syncService.requestedPairingQrNavigation else { return }
        syncService.requestedPairingQrNavigation = nil
        handleScannedPairingCode(request.raw, isFromDeepLink: request.isFromDeepLink)
      }
  }

  @ViewBuilder
  private func presentedPairingSheet(_ activeRoute: SettingsPairSheetRoute) -> some View {
    switch activeRoute {
    case .discover:
      DiscoverHostsSheet { host in
        route = nil
        pinPreset.wrappedValue = .discover(host)
      }
      .environmentObject(syncService)

    case .scan:
      SettingsPairingScannerSheet { payload in
        route = nil
        routePairingQr(payload, isFromDeepLink: false)
      }

    case .ssh:
      SSHPairingView(syncService: syncService)
        .presentationDetents([.large])
    }
  }

  private func handleScannedPairingCode(_ raw: String, isFromDeepLink: Bool) {
    guard let payload = PairingQrPayload.parse(raw) else { return }
    routePairingQr(payload, isFromDeepLink: isFromDeepLink)
  }

  private func routePairingQr(
    _ payload: PairingQrPayload,
    isFromDeepLink: Bool,
    userConfirmed: Bool = false,
    confirmedAccountMachine: AccountMachine? = nil,
    confirmedAccountOwnerId: String? = nil
  ) {
    let trustedRelayCandidates = payload.relayCandidateHosts.filter(syncIsTrustedRelayRoute)
    let untrustedRelayHosts: [String] = payload.relayCandidateHosts
      .filter { !syncIsTrustedRelayRoute($0) }
      .compactMap { URLComponents(string: $0)?.host ?? $0 }
    let isKnownMachine = syncService.hasSavedProfileForPairingQr(hostIdentity: payload.hostIdentity.deviceId)
    let wantedDeviceId = payload.hostIdentity.deviceId
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .lowercased()
    let findOnlineAccountMachine: () -> AccountMachine? = {
      guard !wantedDeviceId.isEmpty else { return nil }
      return AccountService.shared.machines.first { machine in
        machine.online
          && machine.deviceId?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == wantedDeviceId
      }
    }
    let currentAuth = AccountService.shared.currentPairingAuthorization
    let matchedAccountMachine = currentAuth != nil ? findOnlineAccountMachine() : nil
    let isAccountMachine = matchedAccountMachine != nil
    if !userConfirmed && (!untrustedRelayHosts.isEmpty || (isFromDeepLink && (isKnownMachine || isAccountMachine))) {
      pendingPairingConfirmation = PendingPairingQrConfirmation(
        payload: payload,
        isFromDeepLink: isFromDeepLink,
        isKnownMachine: isKnownMachine,
        accountMachine: matchedAccountMachine,
        accountOwnerId: matchedAccountMachine != nil ? currentAuth?.ownerId : nil,
        untrustedRelayHosts: Array(Set(untrustedRelayHosts)).sorted()
      )
      return
    }
    let directCandidates = payload.directCandidateHosts
    qrRoutingGeneration &+= 1
    let routingGeneration = qrRoutingGeneration
    Task { @MainActor in
      let reconnected = await syncService.reconnectUsingPairingQr(
        hostIdentity: payload.hostIdentity.deviceId,
        port: payload.port,
        directCandidates: directCandidates,
        relayCandidates: trustedRelayCandidates
      )
      guard qrRoutingGeneration == routingGeneration else { return }
      if reconnected {
        ADEHaptics.medium()
        return
      }
      // If the scanned computer is already online on the signed-in DAEX account,
      // adopt it directly (which supports Relay) instead of falling into the
      // LAN/Tailscale-only PIN sheet. Unconfirmed external deep links must
      // confirm the directory-verified machine before switching the connected Mac.
      if let authorization = AccountService.shared.currentPairingAuthorization, !wantedDeviceId.isEmpty {
        let matchingMachine: AccountMachine?
        if let confirmedAccountMachine {
          // Only adopt the exact confirmed directory machine under the same signed-in account.
          let sameAccount = confirmedAccountOwnerId == nil || authorization.ownerId == confirmedAccountOwnerId
          let sameDevice = confirmedAccountMachine.deviceId?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() == wantedDeviceId
          matchingMachine = (sameAccount && sameDevice) ? confirmedAccountMachine : nil
        } else {
          var found = findOnlineAccountMachine()
          if found == nil && (directCandidates.isEmpty || AccountService.shared.machines.isEmpty) {
            await AccountService.shared.loadMachines(debounced: true)
            guard qrRoutingGeneration == routingGeneration else { return }
            found = findOnlineAccountMachine()
          }
          matchingMachine = found
        }
        if let matchingMachine {
          if isFromDeepLink && confirmedAccountMachine == nil {
            pendingPairingConfirmation = PendingPairingQrConfirmation(
              payload: payload,
              isFromDeepLink: true,
              isKnownMachine: isKnownMachine,
              accountMachine: matchingMachine,
              accountOwnerId: authorization.ownerId,
              untrustedRelayHosts: Array(Set(untrustedRelayHosts)).sorted()
            )
            return
          }
          if await syncService.pairWithAccountMachine(matchingMachine, authorization: authorization) {
            ADEHaptics.medium()
            return
          }
          if syncService.lastAccountPairingWasSuperseded || qrRoutingGeneration != routingGeneration {
            return
          }
        }
      }
      guard qrRoutingGeneration == routingGeneration else { return }
      pinPreset.wrappedValue = .qr(payload)
    }
  }
}

extension View {
  func settingsPairingSheets(
    syncService: SyncService,
    route: Binding<SettingsPairSheetRoute?>,
    pinPreset: Binding<PinPreset?>? = nil,
    handleDeepLinkQr: Bool = false
  ) -> some View {
    modifier(SettingsPairingSheetHost(
      syncService: syncService,
      route: route,
      externalPinPreset: pinPreset,
      handleDeepLinkQr: handleDeepLinkQr
    ))
  }
}

private struct PendingPairingQrConfirmation {
  let payload: PairingQrPayload
  let isFromDeepLink: Bool
  let isKnownMachine: Bool
  let accountMachine: AccountMachine?
  let accountOwnerId: String?
  let untrustedRelayHosts: [String]

  private var isAccountMachine: Bool { accountMachine != nil }

  /// Prefer the directory-verified machine name over the untrusted QR/link label.
  private var displayMachineName: String {
    accountMachine?.displayName ?? payload.hostIdentity.name
  }

  var title: String {
    if !untrustedRelayHosts.isEmpty {
      return "Unverified relay in pairing code"
    }
    if isKnownMachine {
      return "Reconnect to \(displayMachineName)?"
    }
    return "Connect to \(displayMachineName)?"
  }

  var confirmLabel: String {
    if isKnownMachine { return "Update routes & reconnect" }
    if isAccountMachine { return "Connect" }
    return "Continue to PIN entry"
  }

  var message: String {
    if !untrustedRelayHosts.isEmpty {
      let hosts = untrustedRelayHosts.joined(separator: ", ")
      return "This pairing code for \(displayMachineName) includes a custom relay (\(hosts)) that is not an official \(Brand.name) relay. \(Brand.name) will not send your account token to it."
    }
    if isKnownMachine {
      return "An external link asked to update connection addresses for your paired computer \(displayMachineName)."
    }
    return "An external link asked to switch this device to \(displayMachineName)."
  }
}

/// Picks the root list's shape from the window it is actually in.
///
/// Not from `duoLayout.isWide`: the Duo's inner display is wide held either
/// way, and held upright Settings is one pushed stack there, where a flat
/// sidebar would be a list column with no page column beside it. The one
/// signal that says "this list is a sidebar" is the split view handing it a
/// way to show a page beside itself (`duoSettingsShow`), and only a view
/// inside the list can read the environment the split sets on it.
private struct SettingsRootShape<Sidebar: View, Grouped: View>: View {
  @ViewBuilder let sidebar: () -> Sidebar
  @ViewBuilder let grouped: () -> Grouped
  @Environment(\.duoSettingsShow) private var splitShow

  var body: some View {
    if splitShow != nil {
      sidebar()
    } else {
      grouped()
    }
  }
}

struct SettingsConnectionSnapshot: Equatable {
  var health: SyncConnectionHealth
  var connectionState: RemoteConnectionState
  var routeKind: SyncConnectionRouteKind?
  /// The machine this phone is attached to, or was last attached to.
  var hostDisplayName: String?
  /// The machine the in-flight or just-failed attempt is aimed at. Kept apart
  /// from `hostDisplayName` because these are only the same Mac by coincidence.
  var connectAttemptHostName: String?
  /// The machine this phone is attached to right now, if any. `hostDisplayName`
  /// is the card's SUBJECT and follows the attempt; this one never does, which
  /// is what lets the card say "…is asleep, you're still on <the other one>".
  var attachedMachineName: String?
  /// Set only when the machine an attempt is waking, or just failed to wake, is
  /// asleep. Drives the outcome-first card.
  var asleepMachineName: String?
  /// Directory key of that machine, so the card's Wake button dials the machine
  /// it names rather than whichever one the saved profile points at.
  var wakeMachineKey: String?
  var canReconnectToSavedHost: Bool
  var errorMessage: String?
  var accountConnectStageLabel: String?
  var canPairWithPin = false
  var hostCompatibilityMode: SyncHostCompatibilityMode = .unknown
  var hostCompatibilityMissingActions: [String] = []
  var hostStallNotice: SyncHostStallNotice?
  var hostStorageWaitNotice: SyncHostStorageWaitNotice?
  /// The workspace owner is off the link because it is installing an update
  /// ("Updating Studio…" and its detail). Nil while connected or in any doubt.
  var updatingTitle: String?
  var updatingDetail: String?
}

struct SettingsPairingSnapshot: Equatable {
  var discoveredHostCount = 0
  var savedReconnectHostCount = 0
}

struct SettingsDiagnosticsSnapshot: Equatable {
  var connectionRoute: String?
  var connectionPerformance: String?
  var pairedMachineIdentity: String?
  var lastSyncDescription: String?
  var deviceIdentity: String?
}

@MainActor
private final class SettingsConnectionPresentationModel: ObservableObject {
  @Published private(set) var connectionSnapshot = SettingsConnectionSnapshot(
    health: syncConnectionHealth(
      connectionState: .disconnected,
      prefersReducedSyncLoad: false,
      lastError: nil
    ),
    connectionState: .disconnected,
    routeKind: nil,
    hostDisplayName: nil,
    connectAttemptHostName: nil,
    canReconnectToSavedHost: false,
    errorMessage: nil
  )
  @Published private(set) var pairingSnapshot = SettingsPairingSnapshot()
  @Published private(set) var diagnosticsSnapshot = SettingsDiagnosticsSnapshot()
  @Published private(set) var pushDeliverySnapshot = SettingsPushDeliverySnapshot()

  private weak var boundService: SyncService?
  private var cancellable: AnyCancellable?
  private var pushCancellable: AnyCancellable?
  private var accountCancellable: AnyCancellable?
  /// `SyncService.lastSyncAt` is not published (every sync batch would redraw
  /// the whole app): this page reads it on its own clock while it is open.
  private var lastSyncClock: AnyCancellable?

  func bind(to syncService: SyncService) {
    guard boundService !== syncService else {
      refresh(from: syncService)
      return
    }

    boundService = syncService
    refresh(from: syncService)
    lastSyncClock = Timer.publish(every: 2, on: .main, in: .common)
      .autoconnect()
      .sink { [weak self] _ in
        MainActor.assumeIsolated {
          guard let self, let service = self.boundService else { return }
          var next = self.diagnosticsSnapshot
          next.lastSyncDescription = service.lastSyncAt.map(adeShortRelativeTime)
          self.update(&self.diagnosticsSnapshot, to: next)
        }
      }
    cancellable = syncService.objectWillChange
      .throttle(for: .milliseconds(250), scheduler: RunLoop.main, latest: true)
      .sink { [weak self, weak syncService] _ in
        Task { @MainActor in
          guard let syncService else { return }
          self?.refresh(from: syncService)
        }
      }
    // Push-delivery state lives on its own singleton; mirror its changes into
    // the panel snapshot so the section stays a pure function of Equatable state.
    pushCancellable = PushNotificationService.shared.objectWillChange
      .throttle(for: .milliseconds(200), scheduler: RunLoop.main, latest: true)
      .sink { [weak self] _ in
        Task { @MainActor in self?.refreshPushSnapshot() }
      }
    accountCancellable = AccountService.shared.objectWillChange
      .throttle(for: .milliseconds(200), scheduler: RunLoop.main, latest: true)
      .sink { [weak self] _ in
        Task { @MainActor in
          guard let self else { return }
          if let syncService = self.boundService {
            self.refresh(from: syncService)
          } else {
            self.refreshPushSnapshot()
          }
        }
      }
  }

  private func refresh(from syncService: SyncService) {
    let activeProfile = syncService.activeHostProfile
    let health = syncService.connectionHealth
    let hostDisplayName = accountMachinePresentationName(
      hostIdentity: activeProfile?.hostIdentity,
      fallback: Self.trimmedNonEmpty(syncService.hostName) ?? Self.trimmedNonEmpty(activeProfile?.hostName),
      machines: AccountService.shared.machines
    )
    // Resolved through the directory too, so a machine the user renamed reads
    // the same while you're reaching for it as it does once you're on it.
    let attemptHostName = syncService.connectAttemptTarget.flatMap { target in
      accountMachinePresentationName(
        hostIdentity: target.machineIdentity,
        fallback: target.machineName,
        machines: AccountService.shared.machines
      )
    }
    // One name for the whole card. While an attempt is in flight — or has just
    // failed — every line names the machine the user aimed at; the saved host
    // takes over again only once the card is idle or attached.
    let subjectMachineName = syncConnectionSubjectMachineName(
      transport: health.transport,
      attemptMachineName: attemptHostName,
      hostDisplayName: hostDisplayName
    )
    // A machine that is asleep owns the card. Name and identity are resolved
    // together so the copy and the "Wake it" can never come from two different
    // machines — see `syncAsleepCardSubject`.
    let asleepMachine = syncAsleepCardSubject(
      transport: health.transport,
      attemptIsWakingMachine: syncService.connectAttemptIsWakingMachine,
      attemptMachineName: attemptHostName,
      attemptMachineIdentity: syncService.connectAttemptTarget?.machineIdentity,
      failure: syncService.lastConnectAttemptFailure
    )
    // Identity first, name only as a fallback: two Macs in one account can
    // carry the same name, and the wake has to dial the one that was tapped.
    let wakeMachineKey = asleepMachine.flatMap { subject -> String? in
      let machines = AccountService.shared.machines
      if let identity = subject.identity,
         let byIdentity = machines.first(where: {
           $0.deviceId?.caseInsensitiveCompare(identity) == .orderedSame
         }) {
        return byIdentity.machineKey
      }
      return machines.first(where: { $0.displayName == subject.name })?.machineKey
    }
    // The workspace owner went quiet to install an update: say so instead of
    // "Can't reach this computer".
    let updating: SyncMachineUpdatingVerdict? = health.transport.isConnected ? nil : {
      let identity = activeProfile?.hostIdentity?.trimmingCharacters(in: .whitespacesAndNewlines)
      let account = identity.flatMap { identity in
        AccountService.shared.machines.first { $0.deviceId?.caseInsensitiveCompare(identity) == .orderedSame }
      }
      return syncMachineUpdatingVerdict(
        machineKey: syncService.workspaceMachineKey,
        account: account,
        connected: false,
        currentVersion: syncService.workspaceMachineKey.flatMap { syncService.hostAppVersionByMachineKey[$0] },
        facts: syncService.workspaceMachineKey.flatMap { syncService.hostUpdateFactsByMachineKey[$0] },
        manuallyDisconnected: syncService.workspaceDisconnectedByUser,
        syncService: syncService,
        fleet: nil
      )
    }()
    let updatingName = hostDisplayName ?? "This computer"
    let address = Self.trimmedNonEmpty(syncService.currentAddress) ?? Self.trimmedNonEmpty(activeProfile?.lastSuccessfulAddress)
    let displayedDiscovery = syncDiscoveredHostsForDisplay(
      savedHosts: syncService.savedReconnectHosts,
      liveHosts: syncService.discoveredHosts
    )

    update(
      &connectionSnapshot,
      to: SettingsConnectionSnapshot(
        health: health,
        connectionState: syncService.presentedConnectionState,
        routeKind: health.transport.isConnected ? syncService.lastConnectedRouteKind : nil,
        hostDisplayName: subjectMachineName,
        connectAttemptHostName: health.transport == .connecting || health.transport == .unreachable
          ? subjectMachineName
          : nil,
        attachedMachineName: health.transport.isConnected ? hostDisplayName : nil,
        asleepMachineName: asleepMachine?.name,
        wakeMachineKey: wakeMachineKey,
        canReconnectToSavedHost: syncService.canReconnectToSavedHost,
        errorMessage: health.transport == .unreachable ? health.lastFailureMessage : nil,
        accountConnectStageLabel: syncService.accountConnectStageLabel,
        canPairWithPin: syncService.accountPairingPinFallbackHost != nil,
        hostCompatibilityMode: syncService.hostCompatibilityMode,
        hostCompatibilityMissingActions: syncService.hostCompatibilityMissingActions,
        hostStallNotice: syncService.hostStallNotice,
        hostStorageWaitNotice: syncService.hostStorageWaitNotice,
        updatingTitle: updating?.shortLine(machineName: updatingName),
        updatingDetail: updating?.detailLine(machineName: updatingName)
      )
    )

    update(
      &pairingSnapshot,
      to: SettingsPairingSnapshot(
        discoveredHostCount: displayedDiscovery.liveHosts.count,
        savedReconnectHostCount: displayedDiscovery.savedHosts.count
      )
    )

    update(
      &diagnosticsSnapshot,
      to: SettingsDiagnosticsSnapshot(
        connectionRoute: Self.routeLine(address: address, port: activeProfile?.port),
        connectionPerformance: settingsConnectedRouteChipText(
          durationMs: syncService.lastConnectDurationMs,
          routeKind: syncService.lastConnectedRouteKind
        ),
        pairedMachineIdentity: activeProfile?.hostIdentity.map(Self.shortIdentity),
        lastSyncDescription: syncService.lastSyncAt.map(adeShortRelativeTime),
        deviceIdentity: activeProfile?.pairedDeviceId.map(Self.shortIdentity)
      )
    )

    refreshPushSnapshot()
  }

  private func refreshPushSnapshot() {
    let push = PushNotificationService.shared
    let diagnostics = push.diagnostics
    var snapshot = SettingsPushDeliverySnapshot()
    snapshot.registrationState = push.registrationState
    snapshot.permissionStatus = push.permissionStatus
    snapshot.apnsEnvironment = diagnostics.apsEnvironment
    snapshot.tokenSuffix = diagnostics.tokenSuffix
    snapshot.lastRegisteredAt = diagnostics.lastRegisteredAt
    snapshot.lastPushReceivedAt = diagnostics.lastPushReceivedAt
    snapshot.lastError = diagnostics.lastError
    snapshot.relayRefreshError = push.relayRefreshError
    snapshot.canRefreshRelayStatus = boundService?.canSendPushCommands == true
    snapshot.isPaired = boundService?.hasPairedHost == true
    snapshot.accountDeliveryAvailable = AccountService.shared.isSignedIn
    snapshot.liveActivitiesAuthorized = push.liveActivitiesAuthorized
    snapshot.liveActivityTokenPresent = diagnostics.liveActivityPushToStartTokenSuffix != nil
    snapshot.liveActivityTokenRegistered =
      diagnostics.liveActivityPushToStartTokenSuffix != nil
      && diagnostics.liveActivityPushToStartTokenSuffix
        == diagnostics.liveActivityRegisteredTokenSuffix
    if let relay = push.relayStatus {
      snapshot.relayResolved = true
      snapshot.publisherEnabled = relay.publisherEnabled
      snapshot.relayApnsConfigured = relay.relayApnsConfigured
      snapshot.relayUrl = relay.relayUrl
      snapshot.deviceRegistered = relay.deviceRegistered
      snapshot.registeredDeviceCount = relay.registeredDeviceCount
      snapshot.lastPublishAt = relay.lastPublishAt
      snapshot.lastPublishError = relay.lastPublishError
      snapshot.lastRelayContactAt = relay.lastRelayContactAt
    }
    update(&pushDeliverySnapshot, to: snapshot)
  }

  private func update<Value: Equatable>(_ value: inout Value, to nextValue: Value) {
    guard value != nextValue else { return }
    value = nextValue
  }

  private static func routeLine(address: String?, port: Int?) -> String? {
    guard let address else { return nil }
    // A full wss:// relay URL carries an opaque `/connect/<machineKey>` path and
    // its own port — showing it raw is noise. Name the route instead.
    if syncIsFullWebSocketRoute(address) {
      return "\(Brand.name) relay"
    }
    let prefix = syncIsTailscaleRoute(address) ? "Tailscale " : ""
    if let port {
      return "\(prefix)\(address) · :\(port)"
    }
    return "\(prefix)\(address)"
  }

  private static func trimmedNonEmpty(_ value: String?) -> String? {
    guard let value = value?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else {
      return nil
    }
    return value
  }

  private static func shortIdentity(_ raw: String) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.count > 12 else { return trimmed }
    let prefix = trimmed.prefix(6)
    let suffix = trimmed.suffix(4)
    return "\(prefix)…\(suffix)"
  }
}

// MARK: - Machines section (M5 / M14)

/// The message a failed row should carry.
///
/// `lastError` describes the CONNECTION, and after a failed switch the
/// connection is fine — it is the previous machine's, restored — so `lastError`
/// is nil exactly when the user most needs to be told why the machine they
/// picked would not answer. `lastConnectAttemptFailure` outlives that restore
/// and is the only source that still knows.
func settingsMachineRowErrorMessage(
  attemptFailure: SyncConnectAttemptFailure?,
  lastError: String?,
  fallback: String
) -> String {
  func nonEmpty(_ value: String?) -> String? {
    guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines),
          !trimmed.isEmpty else { return nil }
    return trimmed
  }
  return nonEmpty(attemptFailure?.message) ?? nonEmpty(lastError) ?? fallback
}

/// A row failure describes one attempt against one machine, so it survives
/// exactly as long as it stays true: attaching to a machine disproves that
/// machine's failure. Failures against OTHER machines are left alone
/// deliberately — a failed switch restores the connection it interrupted, so
/// "connected to the Studio, MacBook row explaining why it would not answer" is
/// the honest steady state rather than the contradiction it used to be.
func settingsMachineRowErrorsRetiring<Failure>(
  _ existing: [String: Failure],
  attachedEntryId: String?
) -> [String: Failure] {
  guard let attachedEntryId else { return existing }
  var remaining = existing
  remaining.removeValue(forKey: attachedEntryId)
  return remaining
}

// MARK: - Settings › Projects

/// The account's projects, one list whatever computer holds them.
/// Tapping a project opens `SettingsProjectDetailPage` to manage which DAEX MCP
/// accounts apply to the project and open `ProjectLocationScreen` for folders and copies.
private struct SettingsProjectsPage: View {
  let syncService: SyncService
  @ObservedObject private var store = AccountProjectStore.shared
  @ObservedObject private var account = AccountService.shared
  /// The project a link named (`?project=ap_…`), opened over the list.
  @State private var linkedProject: LinkedProject?

  private struct LinkedProject: Identifiable { let id: String }

  private var projects: [AccountProject] {
    store.liveProjects.sorted { lhs, rhs in
      lhs.shownName.localizedCaseInsensitiveCompare(rhs.shownName) == .orderedAscending
    }
  }

  var body: some View {
    ADESettingsPage(route: .projects) {
      if account.phase != .signedIn {
        ADESettingsNotice(message: "Sign in to see your projects.", tone: .neutral)
      } else if projects.isEmpty {
        ADESettingsNotice(message: "No projects yet. Start one from Home.", tone: .neutral)
      } else {
        ADESettingsSection("Your projects", symbol: "folder", tint: .teal) {
          ADESettingsRows {
            ForEach(projects) { project in
              NavigationLink {
                SettingsProjectDetailPage(projectId: project.id, syncService: syncService)
              } label: {
                ADESettingsRow(
                  title: project.shownName,
                  hint: project.storageKind == "local"
                    ? hubLocalPlaceLine(project, machines: account.machines)
                    : project.addressLabel,
                  symbol: "folder",
                  tint: .teal
                ) {
                  ADESettingsChevron()
                }
              }
              .buttonStyle(ADEKitRowButtonStyle())
            }
          }
        }
      }
    }
    .refreshable { await store.refresh() }
    // A sheet, not a push: a push is dropped while this page itself slides in.
    .sheet(item: $linkedProject) { linked in
      NavigationStack {
        SettingsProjectDetailPage(projectId: linked.id, syncService: syncService)
          .toolbar {
            ToolbarItem(placement: .confirmationAction) {
              Button("Done") { linkedProject = nil }
            }
          }
      }
      // The page's own Close would close all of Settings.
      .environment(\.settingsClose, nil)
    }
    // After the publish: the new value is not readable, or clearable, inside it.
    .onReceive(syncService.$settingsRequestedAnchor) { _ in Task { @MainActor in openLinkedProject() } }
    .onChange(of: store.phase) { _, _ in openLinkedProject() }
    .onChange(of: account.phase) { _, _ in openLinkedProject() }
    .task(id: account.phase == .signedIn) {
      if account.phase == .signedIn && store.liveProjects.isEmpty {
        await store.refresh()
      }
    }
  }

  /// Once the first read ends: before that, every project looks removed. With
  /// no list (signed out, offline), the page says why and the link is spent.
  private func openLinkedProject() {
    guard let id = syncService.settingsRequestedAnchor, ADEDeepLinkURLParsing.isAccountProjectId(id), account.phase != .loading else { return }
    if account.phase == .signedIn, projects.isEmpty, store.phase == .inactive || store.phase == .loading { return }
    syncService.settingsRequestedAnchor = nil
    if account.phase == .signedIn, !projects.isEmpty || store.phase == .ready { linkedProject = LinkedProject(id: id) }
  }
}
