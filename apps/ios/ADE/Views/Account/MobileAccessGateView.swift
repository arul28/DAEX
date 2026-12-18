import AuthenticationServices
import SwiftUI

struct MobileAccessGateView: View {
  #if DEBUG
  /// Whether this launch's `-adePairingLink` argument was handed over.
  @MainActor private static var launchPairingLinkUsed = false
  #endif
  let accountConfigured: Bool
  let accountLoading: Bool
  let accountSignedIn: Bool
  let hasPairedHost: Bool
  /// A saved pairing exists but its credential cannot be read back. Distinct
  /// from "not paired": the user has already done the pairing step, so telling
  /// them to do it again without saying why reads as the app ignoring them.
  var credentialUnreadable: Bool = false
  let onContinue: () -> Void

  @Environment(\.colorScheme) private var scheme
  @Environment(\.duoLayout) private var duoLayout
  @Environment(\.verticalSizeClass) private var verticalSizeClass
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var account = AccountService.shared
  private var syncService: SyncService { syncPublishes.service }
  @State private var presentedSheet: MobileAccessGateSheet?
  @State private var openSignInWithEmail = false
  @State private var gateSignInBusy: GateSignInBusy?
  @State private var gateDirectGithubFallback = false
  @State private var accountConnectionError: String?
  @State private var pinPreset: PinPreset?
  @State private var pinSetupRoute: PinSetupRoute?
  @State private var appeared = false

  private enum GateSignInBusy: Equatable { case github, apple, google }

  var body: some View {
    // Lift the single column slightly when showing a single CTA; keep balanced when the full sign-in stack is on the gate.
    let singleColumn = duoLayout.fold == .none && verticalSizeClass != .compact
    let showsInlineProviders = accountConfigured && !accountSignedIn && !accountLoading
    let spacing: CGFloat = duoLayout.isWide ? 36 : (showsInlineProviders ? 26 : 32)
    NavigationStack {
      HubCenteredPage(maxWidth: 420, spacing: spacing, splitWhenShort: true) {
        SignInHero(heldCode: accountSignedIn ? nil : syncService.pendingInviteCode, appeared: appeared)
      } actions: {
        VStack(spacing: showsInlineProviders ? 24 : spacing) {
          SignInCapabilities()
            .modifier(GateEntrance(appeared: appeared, delay: 0.12))
          accountActions
            .modifier(GateEntrance(appeared: appeared, delay: 0.22))
        }
        .padding(.bottom, singleColumn ? (showsInlineProviders ? 12 : 64) : 0)
      }
      .adeAtmosphericBackground(.hero)
      .toolbar(.hidden, for: .navigationBar)
      .onAppear { appeared = true }
      .navigationTitle("")
      .navigationBarTitleDisplayMode(.inline)
    }
    .sheet(item: $presentedSheet) { sheet in
      switch sheet {
      case .signIn:
        AccountSignInView(
          onConnect: connectToAccountMachine,
          onFinish: onContinue,
          finishesOnSignIn: true,
          startWithEmail: openSignInWithEmail
        )
      case .pairMachine:
        ConnectionSettingsView(syncService: syncService, pairingOnly: true)
      }
    }
    .sheet(item: $pinPreset) { preset in
      SettingsPinSheet(
        preset: preset,
        syncService: syncService,
        onNeedsPinSetup: { route in
          pinPreset = nil
          pinSetupRoute = route
        }
      )
      .presentationDetents([.large])
    }
    .sheet(item: $pinSetupRoute) { route in
      SettingsPinSetupSheet(
        route: route,
        onTryAgain: { preset in
          pinSetupRoute = nil
          pinPreset = preset
        }
      )
      .presentationDetents([.large])
    }
    .onChange(of: syncService.requestedPairingQrNavigation?.id) { _, requestId in
      guard requestId != nil else { return }
      presentedSheet = .pairMachine
    }
    // A pairing link that opened the app from cold arrives before this gate
    // is on screen, so the change above never fires for it.
    .onAppear {
      #if DEBUG
      // `-adePairingLink <url>`: a pairing link handed in at launch, for a
      // simulator whose Safari keeps the link instead of opening the app.
      // Used once per launch: the gate shows again after a sign-out, and the
      // link is spent by then.
      if !Self.launchPairingLinkUsed {
        Self.launchPairingLinkUsed = true
        if syncService.requestedPairingQrNavigation == nil,
           let raw = UserDefaults.standard.string(forKey: "adePairingLink"), !raw.isEmpty {
          syncService.requestedPairingQrNavigation = PairingQrNavigationRequest(raw: raw)
        }
      }
      #endif
      if syncService.requestedPairingQrNavigation != nil {
        presentedSheet = .pairMachine
      }
    }
    .onChange(of: account.phase) { _, newValue in
      guard newValue == .signedIn, presentedSheet == nil else { return }
      PrivacyPolicyNotice.markSeen()
      onContinue()
    }
    .onChange(of: syncService.hasPairedHost) { _, isPaired in
      guard isPaired else { return }
      if presentedSheet == .pairMachine {
        presentedSheet = nil
        onContinue()
      } else if pinPreset != nil {
        pinPreset = nil
        onContinue()
      }
    }
  }

  private var accountActions: some View {
    let lastUsed = AccountService.lastSignInProvider
    return VStack(spacing: 12) {
      if accountLoading {
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          Text("Checking account…")
        }
        .font(.headline)
        .foregroundStyle(ADEColor.textPrimary)
        .frame(maxWidth: .infinity, minHeight: 52)
      } else if accountSignedIn {
        Button {
          accountConnectionError = nil
          openSignInWithEmail = false
          presentedSheet = .signIn
        } label: {
          Text("View your computers")
            .font(.headline)
            .foregroundStyle(scheme == .dark ? ADEColor.pageBackground : Color.white)
            .frame(maxWidth: .infinity, minHeight: 52)
        }
        .buttonStyle(ADEKitButtonStyle(
          prominent: true, wide: true, brand: scheme == .dark ? .white : ADEColor.accentDeep
        ))
        .disabled(!accountConfigured)
      } else if accountConfigured {
        VStack(spacing: 10) {
          AccountProviderButton(
            label: "Continue with GitHub",
            identifier: "account-sign-in-github",
            asset: "ProviderGitHub",
            foreground: scheme == .dark ? ADEColor.pageBackground : .white,
            prominent: true,
            badge: lastUsed == "github" ? "Last used" : nil,
            isBusy: gateSignInBusy == .github
          ) {
            await gateSignInGithub(mode: nil)
          }

          if gateDirectGithubFallback {
            Button("Already installed? Sign in directly") {
              Task { await gateSignInGithub(mode: "authorize") }
            }
            .font(.footnote.weight(.medium))
            .foregroundStyle(ADEColor.accentText)
            .buttonStyle(.plain)
          }

          AccountProviderButton(
            label: "Continue with Apple",
            identifier: "account-sign-in-apple",
            system: "apple.logo",
            foreground: ADEColor.textPrimary,
            badge: lastUsed == "apple" ? "Last used" : nil,
            isBusy: gateSignInBusy == .apple
          ) {
            await gateSignIn(.apple) { try await account.signInWithApple() }
          }

          AccountProviderButton(
            label: "Continue with Google",
            identifier: "account-sign-in-google",
            glyph: .google,
            foreground: ADEColor.textPrimary,
            badge: lastUsed == "google" ? "Last used" : nil,
            isBusy: gateSignInBusy == .google
          ) {
            await gateSignIn(.google) { try await account.signInWithOAuth(.google) }
          }

          Button("Use email instead") {
            accountConnectionError = nil
            openSignInWithEmail = true
            presentedSheet = .signIn
          }
          .font(.footnote.weight(.medium))
          .foregroundStyle(ADEColor.textSecondary)
          .frame(minHeight: 38)
          .buttonStyle(.plain)
          .accessibilityIdentifier("account-sign-in-use-email")
        }
        .disabled(gateSignInBusy != nil && !gateDirectGithubFallback)
      } else {
        Text("Account sign-in is not configured on this device.")
          .font(.footnote)
          .foregroundStyle(ADEColor.textMuted)
          .multilineTextAlignment(.center)
      }

      // Only a paired phone can continue to cached work. An unreadable
      // credential offers repair in the same place.
      if credentialUnreadable || hasPairedHost {
        Button {
          if credentialUnreadable {
            presentedSheet = .pairMachine
          } else {
            onContinue()
          }
        } label: {
          Text(credentialUnreadable ? "Pair again" : "Continue to your work")
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(credentialUnreadable ? ADEColor.accent : ADEColor.textSecondary)
            .frame(minHeight: 44)
            .frame(maxWidth: .infinity)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
      }

      // A pairing whose credential cannot be read is a fault, not a
      // missing step. Without this the button re-presents the same
      // connect sheet the user already completed, with nothing to
      // explain why it did not take.
      if credentialUnreadable {
        Text(
          """
          This iPhone is paired with a computer, but the saved key for it \
          can no longer be read. Pair again to restore the connection.
          """
        )
        .font(.footnote)
        .foregroundStyle(ADEColor.textMuted)
        .multilineTextAlignment(.center)
        .fixedSize(horizontal: false, vertical: true)
      }

      if syncService.connectionState == .connecting,
         let stage = syncService.accountConnectStageLabel {
        Text(stage)
          .font(.footnote.weight(.medium))
          .foregroundStyle(ADEColor.textSecondary)
          .multilineTextAlignment(.center)
          .transition(.opacity)
      }

      if let accountConnectionError {
        VStack(spacing: 8) {
          Text(accountConnectionError)
            .font(.footnote)
            .foregroundStyle(ADEColor.dangerText)
            .multilineTextAlignment(.center)
          if let fallbackHost = syncService.accountPairingPinFallbackHost {
            Button("Pair with PIN instead") {
              pinPreset = .discover(fallbackHost)
            }
            .font(.footnote.weight(.semibold))
            .foregroundStyle(ADEColor.accent)
            .frame(minHeight: 44)
            .buttonStyle(.plain)
          }
        }
      }
    }
    .frame(maxWidth: 336)
  }

  private func gateSignInGithub(mode: String?) async {
    gateDirectGithubFallback = false
    let timer = Task { @MainActor in
      try? await Task.sleep(for: .seconds(6))
      guard !Task.isCancelled, gateSignInBusy == .github else { return }
      gateDirectGithubFallback = true
    }
    defer {
      timer.cancel()
      gateDirectGithubFallback = false
    }
    await gateSignIn(.github) { try await account.signInWithGithubOneStep(mode: mode) }
  }

  private func gateSignIn(_ kind: GateSignInBusy, _ operation: @escaping () async throws -> Void) async {
    guard gateSignInBusy == nil else { return }
    gateSignInBusy = kind
    accountConnectionError = nil
    do {
      try await operation()
      ADEHaptics.success()
    } catch {
      let nsError = error as NSError
      let cancelled = error is CancellationError
        || (nsError.domain == ASAuthorizationError.errorDomain && nsError.code == ASAuthorizationError.canceled.rawValue)
        || (nsError.domain == ASWebAuthenticationSessionError.errorDomain && nsError.code == ASWebAuthenticationSessionError.Code.canceledLogin.rawValue)
      if !cancelled {
        let detail = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        accountConnectionError = detail.isEmpty ? "Sign-in didn't finish. Try again." : detail
        ADEHaptics.error()
      }
    }
    gateSignInBusy = nil
  }

  private func connectToAccountMachine(_ machine: AccountMachine) {
    Task { @MainActor in
      accountConnectionError = nil
      guard let authorization = AccountService.shared.currentPairingAuthorization else {
        accountConnectionError = "Your account session ended. Sign in again, then choose your computer."
        return
      }
      let connected = await syncService.pairWithAccountMachine(
        machine,
        authorization: authorization
      )
      if connected {
        ADEHaptics.medium()
        onContinue()
      } else {
        accountConnectionError = syncService.lastError ?? "\(Brand.name) could not connect to that computer. Try again."
      }
    }
  }
}

/// The compact variant is also used in Settings, where the panel is already visible.
struct SignInHero: View {
  /// The code held for sign-in: a friend's invite, or a promo code.
  var heldCode: String?
  var compact = false
  var appeared = true
  @State private var promoOffer: PromoOffer?

  var body: some View {
    VStack(spacing: compact ? 16 : 26) {
      SignInGlyph(compact: compact)
        .modifier(GateEntrance(appeared: appeared, delay: 0))
      VStack(spacing: 8) {
        Text(Brand.name)
          .font(.system(.footnote, design: .rounded, weight: .bold))
          .tracking(3)
          .foregroundStyle(ADEColor.accentText)
          .accessibilityHidden(true)
        Text("Your agents, anywhere.")
          .font(compact ? .title3.weight(.semibold) : .title.bold())
          .foregroundStyle(ADEColor.textPrimary)
          .accessibilityAddTraits(.isHeader)
        if let heldCode, let reward = promoOffer?.reward {
          PromoRewardCard(code: heldCode, words: reward)
            .padding(.top, 10)
            .accessibilityIdentifier("access-gate-invite")
        } else if let heldCode {
          Label(!PendingInvite.isPromo(heldCode)
            ? "You were invited. Sign up and your invite is added."
            : promoOffer == .closed
              ? "This code has ended. You can still sign in."
              : "\(heldCode) is added when you sign up.", systemImage: "gift.fill")
            .font(.footnote.weight(.medium))
            .foregroundStyle(ADEColor.accentText)
            .padding(.top, 6)
            .accessibilityIdentifier("access-gate-invite")
        }
      }
      .multilineTextAlignment(.center)
      .fixedSize(horizontal: false, vertical: true)
      .modifier(GateEntrance(appeared: appeared, delay: 0.10))
    }
    .task(id: heldCode) {
      promoOffer = nil
      guard let heldCode, PendingInvite.isPromo(heldCode) else { return }
      let offer = await PromoOffer.lookUp(heldCode)
      if !Task.isCancelled { promoOffer = offer }
    }
  }
}

private struct GateEntrance: ViewModifier {
  let appeared: Bool
  let delay: Double
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var scenePhase

  func body(content: Content) -> some View {
    let animate = ADEMotion.allowsAnimation(reduceMotion: reduceMotion, scenePhase: scenePhase)
    let visible = appeared || !animate
    content
      .opacity(visible ? 1 : 0)
      .offset(y: visible ? 0 : 10)
      .animation(animate ? .easeOut(duration: 0.42).delay(delay) : nil, value: appeared)
  }
}

private struct SignInGlyph: View {
  let compact: Bool
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.colorScheme) private var scheme

  var body: some View {
    let height: CGFloat = compact ? 52 : 84
    let radius = height * 1.8
    ADEBrandGlyphHero(height: height)
      .background {
        let glow = RadialGradient(
          colors: [ADEColor.accent.opacity(scheme == .dark ? 0.24 : 0.12), ADEColor.accent.opacity(0)],
          center: .center, startRadius: 0, endRadius: radius
        )
        .frame(width: radius * 2, height: radius * 2)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
        if !compact && ADEMotion.allowsAnimation(reduceMotion: reduceMotion, scenePhase: scenePhase) {
          glow.phaseAnimator([false, true]) { light, bright in
            light.opacity(bright ? 1 : 0.60)
          } animation: { _ in .easeInOut(duration: 3.8) }
        } else {
          glow.opacity(0.8)
        }
      }
  }
}

private struct SignInCapabilities: View {
  var body: some View {
    ViewThatFits(in: .horizontal) {
      HStack(alignment: .lastTextBaseline, spacing: 12) {
        capabilities
      }
      .labelStyle(GateCapabilityStyle())
      VStack(alignment: .leading, spacing: 12) {
        capabilities
      }
    }
    .frame(maxWidth: 336)
    .font(.footnote.weight(.medium))
    .foregroundStyle(ADEColor.textPrimary.opacity(0.82))
    .accessibilityElement(children: .combine)
  }

  @ViewBuilder private var capabilities: some View {
    Label("Any agent", systemImage: "sparkles")
    Label("Your repos", systemImage: "folder")
    Label("Free cloud", systemImage: "cloud")
  }

  private struct GateCapabilityStyle: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
      VStack(spacing: 7) {
        configuration.icon
          .font(.body.weight(.medium))
          .foregroundStyle(ADEColor.accentBright)
        configuration.title
          .fixedSize()
      }
      .frame(maxWidth: .infinity)
    }
  }
}
