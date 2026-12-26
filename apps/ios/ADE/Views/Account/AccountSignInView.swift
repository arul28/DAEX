import AuthenticationServices
import ClerkKit
import Combine
import SwiftUI

/// Native account flow matching `ADEDesignSystem`. Covers email one-time-code,
/// Apple, Google, and GitHub. On success the launch gate's sheet closes onto
/// the Hub (`finishesOnSignIn`); a sheet opened from Settings shows the
/// "here are your machines" step instead, but only when the account has a
/// computer to connect: with none it closes like the gate's.
///
/// Structurally close to ClerkKit's `AuthView` (identifier-first, then a
/// dedicated code step) but rendered entirely with ADE's kit primitives.
struct AccountSignInView: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  /// Invoked when the user taps Connect on a machine in the first-run step. The
  /// presenter dismisses and routes into the existing pairing/connect flow.
  var onConnect: (AccountMachine) -> Void = { _ in }
  /// Called when an interactive sign-in is complete and the user chooses to
  /// enter the app without selecting a machine from this sheet.
  var onFinish: () -> Void = {}
  /// The launch gate's sign-in: a completed sign-in goes straight to the Hub,
  /// which lists the account's projects with or without a computer. The
  /// machines step stays for a sheet opened to look at the computers.
  var finishesOnSignIn = false
  /// Opens with the email input expanded and focused ("Use email instead" on the launch gate).
  var startWithEmail = false

  @ObservedObject private var account = AccountService.shared
  @Environment(\.colorScheme) private var scheme
  @Environment(\.dismiss) private var dismiss
  @Environment(\.horizontalSizeClass) private var horizontalSizeClass
  @Environment(\.pixelLength) private var pixel
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var scenePhase

  private enum Step: Hashable {
    case identifier
    case emailCode
    case machines
  }

  @State private var step: Step = .identifier
  @State private var email = ""
  @State private var code = ""
  @State private var busy: BusyKind?
  /// After sign-in, the machines load owns `busy`: the sign-in action that
  /// finished leaves it set, so no button re-enables while the list loads.
  @State private var finishingSignIn = false
  @State private var errorText: String?
  /// The invite box: filled from a held invite (`SyncService.pendingInviteCode`).
  @State private var inviteText = ""
  @State private var promoOffer: PromoOffer?
  @State private var inviteHeldAtOpen = false
  @State private var showInviteField = false
  @State private var showEmailField = AccountService.lastSignInProvider == .email
  @State private var showDirectGithubFallback = false
  @FocusState private var focusedField: Field?

  private enum Field { case email, code, invite }
  private enum BusyKind: Equatable { case email, apple, google, github, verify }

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(spacing: 14) {
          ADEBrandGlyphHero()

          VStack(spacing: 22) {
            header
            switch step {
            case .identifier: identifierStep
            case .emailCode: emailCodeStep
            case .machines: machinesStep
            }
          }
          .id(step)
          .transition(stepTransition)
        }
        .frame(maxWidth: step == .machines ? 416 : 380)
        .padding(.horizontal, 24)
        // Balance the close toolbar above the column with space below the footer.
        .padding(.top, 4)
        .padding(.bottom, horizontalSizeClass == .regular ? 52 : 36)
        .frame(maxWidth: .infinity)
      }
      // Center only when everything fits. Taller content keeps its natural
      // height and scrolls from the top, including when the keyboard appears.
      .defaultScrollAnchor(.center, for: .alignment)
      .scrollBounceBehavior(.basedOnSize)
      .scrollDismissesKeyboard(.interactively)
      .background {
        ADELandingMistLayer()
      }
      .adeAtmosphericBackground(.sheet)
      .adeNavigationGlass()
      .navigationTitle("")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(role: .close) {
            if account.isSignedIn { onFinish() }
            dismiss()
          }
          .accessibilityLabel(step == .machines ? "Done" : "Close")
        }
      }
      .onChange(of: account.phase) { _, newValue in
        // This sheet showed the agree line for the current policy, so a
        // sign-in here needs no "We updated our Privacy Policy" notice.
        if newValue == .signedIn { PrivacyPolicyNotice.markSeen() }
        // A completed authentication (from any provider) advances to the
        // machines step.
        if newValue == .signedIn, finishesOnSignIn {
          // The sign-in itself loads the machines and the project list.
          onFinish()
          dismiss()
          return
        }
        // The machines step is for picking a computer to connect. With none
        // (every new account) it is a dead end, so the sheet just closes and
        // the person is in. The code step keeps its spinner while they load.
        if newValue == .signedIn, step != .machines {
          busy = busy ?? .verify
          finishingSignIn = true
          Task {
            await account.loadMachines()
            finishingSignIn = false
            busy = nil
            // Only a list that loaded and is empty: a failed read shows the step and its error.
            if account.machinesState == .loaded && account.machines.isEmpty {
              onFinish()
              dismiss()
            } else {
              withAnimation(stepAnimation) { step = .machines }
            }
          }
        }
      }
      .onAppear {
        if startWithEmail {
          showEmailField = true
          focusedField = .email
        }
        guard account.isSignedIn, step != .machines else { return }
        withAnimation(stepAnimation) { step = .machines }
        Task { await account.loadMachines() }
      }
      .onChange(of: account.lastError) { _, newError in
        guard let newError, !newError.isEmpty else { return }
        withAnimation(stepAnimation) {
          errorText = newError
        }
        ADEHaptics.error()
      }
    }
  }

  // MARK: - Header

  private var stepAnimation: Animation? {
    ADEMotion.animation(.snappy(duration: 0.28, extraBounce: 0), reduceMotion: reduceMotion, scenePhase: scenePhase)
  }

  private var stepTransition: AnyTransition {
    guard ADEMotion.allowsAnimation(reduceMotion: reduceMotion, scenePhase: scenePhase) else { return .identity }
    return .asymmetric(
      insertion: .opacity.combined(with: .offset(y: 12)),
      removal: .opacity
    )
  }

  private var header: some View {
    VStack(spacing: 6) {
      Text(headerTitle)
        .font(.title2.bold())
        .foregroundStyle(ADEColor.textPrimary)
        .accessibilityAddTraits(.isHeader)
      Text(headerSubtitle)
        .font(.subheadline)
        .foregroundStyle(ADEColor.textSecondary)
    }
    .multilineTextAlignment(.center)
    .fixedSize(horizontal: false, vertical: true)
  }

  private var headerTitle: String {
    switch step {
    case .identifier: return "Continue to \(Brand.name)"
    case .emailCode: return "Check your email"
    case .machines:
      switch account.authenticationOutcome {
      case .newAccount: return "Your \(Brand.name) account is ready"
      case .returningUser: return "Welcome back"
      case .unknown: return "You're in"
      }
    }
  }

  private var headerSubtitle: String {
    switch step {
    case .identifier:
      return "Sign in or create an account."
    case .emailCode:
      return streamerMode ? "Enter the 6-digit code from your email." : "Enter the 6-digit code we sent to \(email)."
    case .machines:
      if !streamerMode, let name = account.identity?.displayName {
        return "Signed in as \(name). Here are your machines."
      }
      return "Here are your machines."
    }
  }

  // MARK: - Identifier step (email + social)

  private var identifierStep: some View {
    VStack(spacing: 12) {
      AccountSocialProviderStack(
        lastUsed: AccountService.lastSignInProvider,
        busyProvider: socialBusyProvider,
        showDirectGithubFallback: showDirectGithubFallback,
        onGithub: { mode in await signInGithubOneStep(mode: mode) },
        onApple: { await signIn(.apple) { try await account.signInWithApple() } },
        onGoogle: { await signIn(.google) { try await account.signInWithOAuth(.google) } }
      )

      if showEmailField {
        dividerLabel

        VStack(spacing: 10) {
          HStack(spacing: 10) {
            Image(systemName: "envelope")
              .font(.body.weight(.medium))
              .foregroundStyle(ADEColor.textSecondary)
              .frame(width: 20)
              .accessibilityHidden(true)
            TextField(
              "you@example.com", text: $email,
              prompt: Text("you@example.com").foregroundStyle(ADEColor.textSecondary)
            )
              .streamerFieldMask(streamerMode && !email.isEmpty)
              .accessibilityIdentifier("account-sign-in-email")
              .textInputAutocapitalization(.never)
              .autocorrectionDisabled()
              .keyboardType(.emailAddress)
              .textContentType(.emailAddress)
              .submitLabel(.continue)
              .focused($focusedField, equals: .email)
              .onSubmit { Task { await continueWithEmail() } }
          }
          .signInControl(edge: focusedField == .email ? ADEColor.accent : ADEKit.edge)
          .onTapGesture { focusedField = .email }

          primaryButton(
            title: "Continue with email",
            identifier: "account-sign-in-continue-email",
            isBusy: busy == .email,
            disabled: !emailLooksValid
          ) {
            await continueWithEmail()
          }
        }
      } else {
        Button("Use email instead") {
          withAnimation(stepAnimation) { showEmailField = true }
          focusedField = .email
        }
        .font(.footnote.weight(.medium))
        .foregroundStyle(ADEColor.textSecondary)
        .frame(minHeight: 40)
        .buttonStyle(.plain)
        .accessibilityIdentifier("account-sign-in-use-email")
      }

      VStack(spacing: 12) {
        inviteField
        errorView
        legalAgreement
      }
    }
    .disabled(busy != nil)
    .onAppear {
      guard inviteText.isEmpty, let held = SyncService.shared?.pendingInviteCode else { return }
      inviteText = held
      inviteHeldAtOpen = true
    }
    // An invite link opened while the sheet shows fills the box too.
    .onReceive(PendingInvite.fromLink) { held in
      inviteText = held
      inviteHeldAtOpen = true
    }
  }

  private var socialBusyProvider: ADEAnalyticsSignInProvider? {
    switch busy {
    case .github: return .github
    case .apple: return .apple
    case .google: return .google
    default: return nil
    }
  }

  private func signInGithubOneStep(mode: String?) async {
    let attemptedInstall = (mode ?? (AccountService.lastSignInProvider == .github ? "authorize" : "install")) == "install"
    await signIn(.github) { try await account.signInWithGithubOneStep(mode: mode) }
    // If an install-mode sign-in was cancelled or didn't complete (e.g. returning
    // user landed on GitHub's Configure screen), offer direct authorize sign-in.
    if !account.isSignedIn, attemptedInstall {
      withAnimation(stepAnimation) { showDirectGithubFallback = true }
    } else if account.isSignedIn {
      showDirectGithubFallback = false
    }
  }

  /// A held link or a draft stays visible. Only an empty, optional field
  /// can collapse, so an invite can never be applied out of sight.
  private var inviteField: some View {
    let hasInvite = inviteHeldAtOpen || !inviteText.isEmpty
    return VStack(spacing: 4) {
      if let promoCode, let reward = promoOffer?.reward {
        PromoRewardCard(code: promoCode, words: reward) {
          withAnimation(stepAnimation) { inviteText = "" }
        }
        .transition(.opacity)
      } else if hasInvite {
        Label(PendingInvite.code(from: inviteText).map { !PendingInvite.isPromo($0) } == true ? "You were invited" : "Promo or invite code", systemImage: "gift")
          .font(.footnote.weight(.semibold))
          .foregroundStyle(ADEColor.accentText)
          .frame(minHeight: 44)
      } else {
        Button {
          withAnimation(stepAnimation) { showInviteField.toggle() }
        } label: {
          HStack(spacing: 6) {
            Image(systemName: "gift")
            Text("Have a promo or invite code?")
            Image(systemName: "chevron.down")
              .font(.caption2.weight(.semibold))
              .rotationEffect(.degrees(showInviteField ? 180 : 0))
          }
          .font(.footnote.weight(.medium))
          .foregroundStyle(ADEColor.accentText)
          .frame(minHeight: 44)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Have a promo or invite code?")
        .accessibilityValue(showInviteField ? "Expanded" : "Collapsed")
        .accessibilityIdentifier("account-sign-in-invite-toggle")
      }
      if promoOffer?.reward == nil, hasInvite || showInviteField {
        inviteInput
          .transition(.opacity)
      }
    }
    // What a promo code gives, asked once typing pauses. A changed code drops the old answer at once.
    .task(id: promoCode) {
      promoOffer = nil
      guard let promoCode else { return }
      try? await Task.sleep(for: .milliseconds(450))
      guard !Task.isCancelled else { return }
      let offer = await PromoOffer.lookUp(promoCode)
      guard !Task.isCancelled else { return }
      if offer.reward != nil { focusedField = nil }
      withAnimation(stepAnimation) { promoOffer = offer }
    }
    .onChange(of: showInviteField) { _, expanded in
      if expanded { focusedField = .invite }
    }
    .onChange(of: inviteText) { _, text in
      // Cleared by hand: the held invite is gone, the box stays open to type another.
      if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, inviteHeldAtOpen {
        inviteHeldAtOpen = false
        showInviteField = true
      }
      // Half-typed is no code: hold one only once the box reads as one.
      let next = PendingInvite.code(from: text)
      if SyncService.shared?.pendingInviteCode != next { SyncService.shared?.pendingInviteCode = next }
    }
  }

  /// The box's text as a promo code; nil for a friend's invite or no code.
  private var promoCode: String? {
    PendingInvite.code(from: inviteText).flatMap { PendingInvite.isPromo($0) ? $0 : nil }
  }

  private var inviteInput: some View {
    let code = PendingInvite.code(from: inviteText)
    let invalid = !inviteText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && code == nil
    return VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        TextField(
          "Promo code, or invite link or code", text: $inviteText,
          prompt: Text("Promo code or invite link").foregroundStyle(ADEColor.textSecondary)
        )
          .accessibilityIdentifier("account-sign-in-invite")
          .textInputAutocapitalization(.characters)
          .autocorrectionDisabled()
          .font(.adeMono(14))
          .focused($focusedField, equals: .invite)
          .submitLabel(.done)
        // Only the server knows a promo code: no tick while it is asked, or when it says no.
        if code != nil, promoCode == nil || promoOffer == .unavailable {
          Image(systemName: "checkmark.circle.fill")
            .foregroundStyle(ADEColor.success)
            .accessibilityLabel("Code added")
        } else if code == nil {
          PasteButton(payloadType: String.self) { strings in
            guard let first = strings.first else { return }
            Task { @MainActor in inviteText = first }
          }
          .labelStyle(.iconOnly)
          .buttonStyle(.borderless)
          .tint(ADEColor.accentText)
          .frame(minWidth: 44, minHeight: 44)
          .accessibilityIdentifier("account-sign-in-invite-paste")
        }
      }
      .signInControl(edge: focusedField == .invite ? ADEColor.accent : ADEKit.edge)
      Text(inviteNote(code: code, invalid: invalid))
        .font(.caption)
        .foregroundStyle(invalid ? ADEColor.dangerText : ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  private func inviteNote(code: String?, invalid: Bool) -> String {
    if invalid { return "That isn't a code or an invite link." }
    guard let code else { return "Adds free \(Brand.cloudName) credits that never expire." }
    if PendingInvite.isPromo(code) {
      switch promoOffer {
      case nil: return "Checking your code…"
      case .closed: return "This code doesn't work. You can still sign in."
      default: return "\(Brand.name) checks this code when you sign in."
      }
    }
    return "You and your friend both get free \(Brand.cloudName) credits once your first chat runs there."
  }

  /// Every sign-up on the phone passes this step, so the agreement lives here.
  private var legalAgreement: some View {
    // A literal, so SwiftUI reads the Markdown links (an interpolated URL is not parsed).
    Text("By continuing, you agree to \(Brand.name)'s\n[Terms](https://daex.dev/terms) and [Privacy Policy](https://daex.dev/privacy).")
      .font(.caption)
      .foregroundStyle(ADEColor.textSecondary)
      .tint(ADEColor.accentText)
      .multilineTextAlignment(.center)
      .lineSpacing(3)
      .fixedSize(horizontal: false, vertical: true)
      .frame(maxWidth: .infinity)
      .accessibilityIdentifier("account-sign-in-legal")
  }

  // MARK: - Email code step

  private var emailCodeStep: some View {
    VStack(spacing: 16) {
      HStack(spacing: 10) {
        Image(systemName: "number")
          .font(.system(size: 14, weight: .semibold))
          .foregroundStyle(ADEColor.textSecondary)
        TextField("123456", text: $code)
          .streamerFieldMask(streamerMode && !code.isEmpty)
          .accessibilityIdentifier("account-sign-in-code")
          .keyboardType(.numberPad)
          .textContentType(.oneTimeCode)
          .font(.system(.title3, design: .monospaced).weight(.semibold))
          .focused($focusedField, equals: .code)
      }
      .signInControl(edge: focusedField == .code ? ADEColor.accent : ADEKit.edge)
      .onTapGesture { focusedField = .code }

      primaryButton(
        title: "Verify code",
        identifier: "account-sign-in-verify-code",
        isBusy: busy == .verify,
        disabled: code.trimmingCharacters(in: .whitespaces).count < 4
      ) {
        await verifyCode()
      }

      Button("Use a different email") {
        withAnimation(stepAnimation) {
          step = .identifier
          code = ""
          errorText = nil
          account.lastError = nil
        }
      }
      .font(.caption.weight(.medium))
      .foregroundStyle(ADEColor.textSecondary)
      .accessibilityIdentifier("account-sign-in-change-email")
      .frame(minHeight: 44)

      errorView
    }
    .disabled(busy != nil)
    .onAppear { focusedField = .code }
  }

  // MARK: - Machines (first-run) step

  private var machinesStep: some View {
    VStack(spacing: 14) {
      if let identity = account.identity {
        AccountIdentityCard(identity: identity)
      }


      AccountMachinesList(
        onConnect: { machine in
          dismiss()
          onConnect(machine)
        }
      )

      Button("Done") {
        onFinish()
        dismiss()
      }
      .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true, brand: ADEColor.accentDeep))
      .padding(.top, 4)
    }
    .task { await account.loadMachines() }
  }

  // MARK: - Shared pieces

  private var dividerLabel: some View {
    HStack(spacing: 12) {
      line
      Text("or")
        .font(.caption.weight(.medium))
        .foregroundStyle(ADEColor.textSecondary)
      line
    }
  }

  private var line: some View {
    Rectangle()
      .fill(ADEColor.textPrimary.opacity(0.16))
      .frame(height: pixel)
      .frame(maxWidth: .infinity)
  }

  @ViewBuilder
  private var errorView: some View {
    if let displayedError = errorText ?? account.lastError {
      Text(displayedError)
        .font(.caption)
        .foregroundStyle(ADEColor.dangerText)
        .frame(maxWidth: .infinity, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
        .transition(.opacity)
    }
  }

  private func primaryButton(
    title: String,
    identifier: String,
    isBusy: Bool,
    disabled: Bool,
    action: @escaping () async -> Void
  ) -> some View {
    Button {
      Task { await action() }
    } label: {
      HStack(spacing: 8) {
        if isBusy {
          ProgressView().controlSize(.small).tint(.white)
        }
        Text(title)
      }
      .font(.subheadline.weight(.semibold))
      .foregroundStyle(disabled ? ADEColor.accentText : Color.white)
      .padding(.vertical, 8)
      .signInControl(
        fill: disabled ? ADEColor.accent.opacity(0.14) : ADEColor.accentDeep,
        edge: .clear
      )
    }
    .buttonStyle(.plain)
    .accessibilityIdentifier(identifier)
    .disabled(disabled || busy != nil)
  }

  private var emailLooksValid: Bool {
    let trimmed = email.trimmingCharacters(in: .whitespaces)
    return trimmed.contains("@") && trimmed.contains(".")
  }

  // MARK: - Actions

  private func continueWithEmail() async {
    guard emailLooksValid, busy == nil else { return }
    busy = .email
    errorText = nil
    account.lastError = nil
    do {
      try await account.sendEmailCode(to: email)
      withAnimation(stepAnimation) {
        step = .emailCode
      }
    } catch {
      showError(error)
    }
    busy = nil
  }

  private func verifyCode() async {
    guard busy == nil else { return }
    busy = .verify
    errorText = nil
    account.lastError = nil
    do {
      try await account.verifyEmailCode(code)
      // Phase change to .signedIn advances to the machines step via onChange.
    } catch {
      showError(error)
    }
    if !finishingSignIn { busy = nil }
  }

  private func signIn(_ kind: BusyKind, _ operation: @escaping () async throws -> Void) async {
    guard busy == nil else { return }
    busy = kind
    errorText = nil
    account.lastError = nil
    do {
      try await operation()
      ADEHaptics.success()
    } catch {
      if AccountSignInCancellation.isUserCancellation(error) {
        // User dismissed Apple or the OAuth sheet; don't flash a red error banner.
      } else {
        showError(error, for: kind)
      }
    }
    if !finishingSignIn { busy = nil }
  }

  private func showError(_ error: Error, for kind: BusyKind? = nil) {
    let nsError = error as NSError
    let message: String
    if kind == .apple,
       nsError.domain == ASAuthorizationError.errorDomain,
       nsError.code == ASAuthorizationError.unknown.rawValue {
      let emailPrompt = showEmailField
        ? "Enter your email above to sign in with a 6-digit code."
        : "Tap 'Use email instead' below to sign in with a 6-digit code."
      message = "Sign in with Apple isn't available on this device. \(emailPrompt)"
      if showEmailField { focusedField = .email }
    } else if kind == .github {
      let detail = (error as? LocalizedError)?.errorDescription ?? ""
      let emailPrompt = showEmailField
        ? "enter your email above to sign in with a 6-digit code."
        : "tap 'Use email instead' below to sign in with a 6-digit code."
      message = detail.isEmpty
        ? "GitHub sign-in didn't finish. Try again, or \(emailPrompt)"
        : "\(detail) You can also \(emailPrompt)"
    } else {
      let raw = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
      message = raw.isEmpty ? "Something went wrong. Try again." : raw
    }
    withAnimation(stepAnimation) {
      errorText = message
    }
    ADEHaptics.error()
  }
}

private extension View {
  func signInControl(fill: Color = ADEKit.track, edge: Color = ADEKit.edge) -> some View {
    let shape = RoundedRectangle(cornerRadius: ADEKit.radius, style: .continuous)
    return padding(.horizontal, 16)
      .frame(maxWidth: .infinity, minHeight: 48)
      .background(fill, in: shape)
      .overlay {
        shape.strokeBorder(edge, lineWidth: 0.75)
          .allowsHitTesting(false)
      }
      .contentShape(shape)
  }
}

enum AccountSignInCancellation {
  static func isUserCancellation(_ error: Error) -> Bool {
    if error is CancellationError { return true }
    let nsError = error as NSError
    if nsError.domain == ASAuthorizationError.errorDomain,
       nsError.code == ASAuthorizationError.canceled.rawValue {
      return true
    }
    if (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin
      || (nsError.domain == ASWebAuthenticationSessionError.errorDomain
        && nsError.code == ASWebAuthenticationSessionError.Code.canceledLogin.rawValue) {
      return true
    }
    return false
  }
}

/// Shared GitHub / Apple / Google sign-in button stack used by both the launch
/// gate (`MobileAccessGateView`) and the sign-in sheet (`AccountSignInView`).
struct AccountSocialProviderStack: View {
  let lastUsed: ADEAnalyticsSignInProvider?
  let busyProvider: ADEAnalyticsSignInProvider?
  let showDirectGithubFallback: Bool
  let onGithub: @MainActor (_ mode: String?) async -> Void
  let onApple: @MainActor () async -> Void
  let onGoogle: @MainActor () async -> Void

  var body: some View {
    VStack(spacing: 10) {
      AccountProviderButton(
        label: "Continue with GitHub",
        identifier: "account-sign-in-github",
        asset: "ProviderGitHub",
        prominent: true,
        badge: lastUsed == .github ? "Last used" : nil,
        isBusy: busyProvider == .github
      ) {
        await onGithub(nil)
      }

      if showDirectGithubFallback {
        VStack(spacing: 8) {
          Text("Already installed \(Brand.name) on GitHub? Sign in directly instead.")
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
            .multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true)
          Button {
            Task { await onGithub("authorize") }
          } label: {
            Label("Sign in directly with GitHub", systemImage: "arrow.right.circle")
          }
          .buttonStyle(ADEKitButtonStyle(prominent: false))
          .accessibilityIdentifier("account-sign-in-github-direct")
        }
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(ADEKit.surface.opacity(0.65), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 12, style: .continuous)
            .strokeBorder(ADEKit.edge, lineWidth: 0.75)
        )
      }

      AccountProviderButton(
        label: "Continue with Apple",
        identifier: "account-sign-in-apple",
        system: "apple.logo",
        badge: lastUsed == .apple ? "Last used" : nil,
        isBusy: busyProvider == .apple
      ) {
        await onApple()
      }

      AccountProviderButton(
        label: "Continue with Google",
        identifier: "account-sign-in-google",
        glyph: .google,
        badge: lastUsed == .google ? "Last used" : nil,
        isBusy: busyProvider == .google
      ) {
        await onGoogle()
      }
    }
  }
}

/// Reserve the same space on either side so the label stays centered
/// across providers, even while one is waiting for a response.
struct AccountProviderButton: View {
  enum Glyph { case none, google }

  let label: String
  /**
   * The query an agent uses to press this button.
   *
   * Explicit rather than derived from `label`: a display string is copy, and
   * copy changes. `pos:` coordinates survive nothing, so a control an agent
   * must press needs a name that outlives a wording tweak.
   */
  let identifier: String
  var system: String?
  var asset: String?
  var glyph: Glyph = .none
  var prominent: Bool = false
  var badge: String? = nil
  let isBusy: Bool
  let action: () async -> Void

  init(
    label: String,
    identifier: String,
    system: String? = nil,
    asset: String? = nil,
    glyph: Glyph = .none,
    prominent: Bool = false,
    badge: String? = nil,
    isBusy: Bool,
    action: @escaping () async -> Void
  ) {
    self.label = label
    self.identifier = identifier
    self.system = system
    self.asset = asset
    self.glyph = glyph
    self.prominent = prominent
    self.badge = badge
    self.isBusy = isBusy
    self.action = action
  }

  @Environment(\.colorScheme) private var scheme

  private var ink: Color {
    prominent ? (scheme == .dark ? ADEColor.pageBackground : Color.white) : ADEColor.textPrimary
  }

  var body: some View {
    let prominentFill = scheme == .dark ? Color.white : ADEColor.accentDeep
    let secondaryFill = ADEKit.surface.opacity(scheme == .dark ? 0.52 : 0.85)
    return Button {
      Task { await action() }
    } label: {
      HStack(spacing: 10) {
        icon
          .frame(width: 20, height: 20)
        Text(label)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ink)
          .multilineTextAlignment(.center)
          .padding(.vertical, 8)
          .frame(maxWidth: .infinity)
        Group {
          if isBusy {
            ProgressView().controlSize(.small).tint(prominent ? ink : nil)
              .frame(width: 20, height: 20)
          } else if let badge {
            Text(badge)
              .font(.caption2.weight(.semibold))
              .foregroundStyle(prominent ? ink : ADEColor.accentText)
              .padding(.horizontal, 7)
              .padding(.vertical, 3)
              .background(
                prominent ? ink.opacity(0.14) : ADEColor.accent.opacity(0.14),
                in: Capsule()
              )
          } else {
            Color.clear.frame(width: 20, height: 20)
          }
        }
      }
      .signInControl(
        fill: prominent ? prominentFill : secondaryFill,
        edge: prominent ? .clear : ADEKit.edge
      )
    }
    .buttonStyle(.plain)
    .accessibilityLabel(label)
    .accessibilityIdentifier(identifier)
  }

  @ViewBuilder
  private var icon: some View {
    if let system {
      Image(systemName: system)
        .font(.system(size: 18, weight: .medium))
        .foregroundStyle(ink)
    } else if let asset {
      // A template, in the row's text colour: the GitHub mark ships white
      // and vanished on the light card.
      Image(asset)
        .renderingMode(.template)
        .resizable()
        .aspectRatio(contentMode: .fit)
        .foregroundStyle(ink)
    } else if glyph == .google {
      GoogleGlyph()
    }
  }
}

/// The four filled paths of the desktop sign-in mark, in its 48 × 48 view box.
private struct GoogleGlyph: View {
  var body: some View {
    Canvas { context, size in
      func point(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: x, y: y) }
      context.scaleBy(x: size.width / 48, y: size.height / 48)

      var red = Path()
      red.move(to: point(24, 9.5))
      red.addCurve(to: point(33.21, 13.1), control1: point(27.54, 9.5), control2: point(30.71, 10.72))
      red.addLine(to: point(40.06, 6.25))
      red.addCurve(to: point(24, 0), control1: point(35.9, 2.38), control2: point(30.47, 0))
      red.addCurve(to: point(2.56, 13.22), control1: point(14.62, 0), control2: point(6.51, 5.38))
      red.addLine(to: point(10.53, 19.41))
      red.addCurve(to: point(24, 9.5), control1: point(12.43, 13.72), control2: point(17.74, 9.5))
      context.fill(red, with: .color(Color(red: 234 / 255, green: 67 / 255, blue: 53 / 255)))

      var yellow = Path()
      yellow.move(to: point(10.53, 28.59))
      yellow.addCurve(to: point(9.77, 24), control1: point(10.05, 27.14), control2: point(9.77, 25.6))
      yellow.addCurve(to: point(10.53, 19.41), control1: point(9.77, 22.4), control2: point(10.04, 20.86))
      yellow.addLine(to: point(2.56, 13.22))
      yellow.addCurve(to: point(0, 24), control1: point(0.92, 16.46), control2: point(0, 20.12))
      yellow.addCurve(to: point(2.56, 34.78), control1: point(0, 27.88), control2: point(0.92, 31.54))
      context.fill(yellow, with: .color(Color(red: 251 / 255, green: 188 / 255, blue: 5 / 255)))

      var green = Path()
      green.move(to: point(24, 48))
      green.addCurve(to: point(39.89, 42.2), control1: point(30.48, 48), control2: point(35.93, 45.87))
      green.addLine(to: point(32.16, 36.2))
      green.addCurve(to: point(24, 38.5), control1: point(30.01, 37.65), control2: point(27.24, 38.5))
      green.addCurve(to: point(10.53, 28.59), control1: point(17.74, 38.5), control2: point(12.43, 34.28))
      green.addLine(to: point(2.56, 34.78))
      green.addCurve(to: point(24, 48), control1: point(6.51, 42.62), control2: point(14.62, 48))
      context.fill(green, with: .color(Color(red: 52 / 255, green: 168 / 255, blue: 83 / 255)))

      var blue = Path()
      blue.move(to: point(46.98, 24.55))
      blue.addCurve(to: point(46.6, 20), control1: point(46.98, 22.98), control2: point(46.83, 21.46))
      blue.addLine(to: point(24, 20))
      blue.addLine(to: point(24, 29.02))
      blue.addLine(to: point(36.94, 29.02))
      blue.addCurve(to: point(32.16, 36.2), control1: point(36.36, 31.98), control2: point(34.68, 34.5))
      blue.addLine(to: point(39.89, 42.2))
      blue.addCurve(to: point(46.98, 24.55), control1: point(44.4, 38.02), control2: point(46.98, 31.84))
      context.fill(blue, with: .color(Color(red: 66 / 255, green: 133 / 255, blue: 244 / 255)))
    }
    .frame(width: 20, height: 20)
    .accessibilityHidden(true)
  }
}
