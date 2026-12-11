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

  @ObservedObject private var account = AccountService.shared
  @Environment(\.dismiss) private var dismiss
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private enum Step: Equatable {
    case identifier
    case emailCode
    case machines
  }

  @State private var step: Step = .identifier
  @State private var email = ""
  @State private var code = ""
  @State private var busy: BusyKind?
  @State private var errorText: String?
  /// The invite box: filled from a held invite (`SyncService.pendingInviteCode`).
  @State private var inviteText = ""
  @State private var inviteHeldAtOpen = false
  @FocusState private var focusedField: Field?

  private enum Field { case email, code }
  private enum BusyKind: Equatable { case email, apple, google, github, verify }

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(spacing: 22) {
          header
          switch step {
          case .identifier: identifierStep
          case .emailCode: emailCodeStep
          case .machines: machinesStep
          }
        }
        .padding(.horizontal, 22)
        .padding(.top, 8)
        .padding(.bottom, 32)
        // A readable column wherever the sheet is wide (the Duo's inner
        // display shows it as a large form sheet).
        .frame(maxWidth: 460)
        .frame(maxWidth: .infinity)
      }
      .background(ADEColor.pageBackground.ignoresSafeArea())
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
          Task {
            await account.loadMachines()
            busy = nil
            // Only a list that loaded and is empty: a failed read shows the step and its error.
            if account.machinesState == .loaded && account.machines.isEmpty {
              onFinish()
              dismiss()
            } else {
              step = .machines
            }
          }
        }
      }
      .onAppear {
        guard account.isSignedIn, step != .machines else { return }
        step = .machines
        Task { await account.loadMachines() }
      }
    }
  }

  // MARK: - Header

  private var header: some View {
    VStack(spacing: 14) {
      // The real ADE wordmark, rendered directly (no circled monogram).
      Image("BrandMark")
        .resizable()
        .renderingMode(.original)
        .interpolation(.high)
        .aspectRatio(contentMode: .fit)
        .frame(maxWidth: 168)
        .frame(height: 52)
        .accessibilityLabel(Brand.name)

      VStack(spacing: 5) {
        Text(headerTitle)
          .font(.system(size: 22, weight: .bold))
          .foregroundStyle(ADEColor.textPrimary)
          .multilineTextAlignment(.center)
        Text(headerSubtitle)
          .font(.subheadline)
          .foregroundStyle(ADEColor.textSecondary)
          .multilineTextAlignment(.center)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .padding(.top, 12)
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
      return "Choose a method below. If you're new, we'll create your account automatically."
    case .emailCode:
      return "Enter the 6-digit code we sent to \(email)."
    case .machines:
      if let name = account.identity?.displayName {
        return "Signed in as \(name). Here are your machines."
      }
      return "Here are your machines."
    }
  }

  // MARK: - Identifier step (email + social)

  private var identifierStep: some View {
    VStack(spacing: 16) {
      VStack(spacing: 10) {
        HStack(spacing: 10) {
          Image(systemName: "envelope.fill")
            .font(.system(size: 14, weight: .semibold))
            .foregroundStyle(ADEColor.textSecondary)
          TextField("you@example.com", text: $email)
            // Agents drive this screen first, and an element with no identity
            // leaves them tapping coordinates — the one query tier that
            // survives nothing. See `ade-apple`.
            .accessibilityIdentifier("account-sign-in-email")
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .keyboardType(.emailAddress)
            .textContentType(.emailAddress)
            .submitLabel(.continue)
            .focused($focusedField, equals: .email)
            .onSubmit { Task { await continueWithEmail() } }
        }
        .adeKitField()

        primaryButton(
          title: "Continue with email",
          identifier: "account-sign-in-continue-email",
          isBusy: busy == .email,
          disabled: !emailLooksValid
        ) {
          await continueWithEmail()
        }
      }

      dividerLabel

      VStack(spacing: 10) {
        AccountProviderButton(
          label: "Continue with Apple",
          identifier: "account-sign-in-apple",
          system: "apple.logo",
          foreground: ADEColor.textPrimary,
          isBusy: busy == .apple
        ) {
          await signIn(.apple) { try await account.signInWithApple() }
        }

        AccountProviderButton(
          label: "Continue with Google",
          identifier: "account-sign-in-google",
          glyph: .google,
          foreground: ADEColor.textPrimary,
          isBusy: busy == .google
        ) {
          await signIn(.google) { try await account.signInWithOAuth(.google) }
        }

        AccountProviderButton(
          label: "Continue with GitHub",
          identifier: "account-sign-in-github",
          asset: "ProviderGitHub",
          foreground: ADEColor.textPrimary,
          isBusy: busy == .github
        ) {
          await signIn(.github) { try await account.signInWithOAuth(.github) }
        }
      }

      inviteField

      errorView

      legalAgreement
    }
    .disabled(busy != nil)
    .onAppear {
      guard inviteText.isEmpty, let held = SyncService.shared?.pendingInviteCode else { return }
      inviteText = held
      inviteHeldAtOpen = true
    }
    // An invite link opened while the sheet shows fills the box too.
    .onReceive(SyncService.shared?.$pendingInviteCode.eraseToAnyPublisher() ?? Empty().eraseToAnyPublisher()) { held in
      guard let held, PendingInvite.code(from: inviteText) != held else { return }
      inviteText = held
      inviteHeldAtOpen = true
    }
  }

  /// "Invited by a friend?": every sign-up on the phone passes here, so the
  /// invite does too. A code held from a `daex://invite` link comes filled in;
  /// Paste takes the link the website's invite page copied (no paste prompt).
  /// It is held and entered right after sign-in (`redeemPendingInviteAfterSignIn`).
  private var inviteField: some View {
    let code = PendingInvite.code(from: inviteText)
    let invalid = !inviteText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && code == nil
    return VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 6) {
        Image(systemName: "gift.fill")
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(ADEColor.accent)
        Text(inviteHeldAtOpen ? "You were invited" : "Invited by a friend?")
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(ADEColor.textSecondary)
        Spacer(minLength: 0)
        if !inviteHeldAtOpen {
          Text("Optional")
            .font(.caption)
            .foregroundStyle(ADEColor.textMuted)
        }
      }
      HStack(spacing: 8) {
        TextField("Invite link or code", text: $inviteText)
          .accessibilityIdentifier("account-sign-in-invite")
          .textInputAutocapitalization(.characters)
          .autocorrectionDisabled()
          .font(.adeMono(14))
        if code != nil {
          Image(systemName: "checkmark.circle.fill")
            .foregroundStyle(ADEColor.success)
            .accessibilityLabel("Invite code added")
        } else {
          PasteButton(payloadType: String.self) { strings in
            guard let first = strings.first else { return }
            Task { @MainActor in inviteText = first }
          }
          .labelStyle(.iconOnly)
          .buttonBorderShape(.capsule)
          .accessibilityIdentifier("account-sign-in-invite-paste")
        }
      }
      .adeKitField()
      Text(invalid
        ? "That isn't an invite link or code. Codes are 8 letters and numbers."
        : "You and your friend both get free \(Brand.cloudName) credits once your first chat runs there.")
        .font(.caption)
        .foregroundStyle(invalid ? ADEColor.danger : ADEColor.textMuted)
        .fixedSize(horizontal: false, vertical: true)
    }
    .padding(.top, 4)
    .onChange(of: inviteText) { _, text in
      // Half-typed is no code: hold one only once the box reads as one.
      let next = PendingInvite.code(from: text)
      if SyncService.shared?.pendingInviteCode != next { SyncService.shared?.pendingInviteCode = next }
    }
  }

  /// Every sign-up on the phone passes this step, so the agreement lives here.
  private var legalAgreement: some View {
    // A literal, so SwiftUI reads the Markdown links (an interpolated URL is not parsed).
    Text("By continuing, you agree to DAEX's [Terms](https://daex.dev/terms) and [Privacy Policy](https://daex.dev/privacy).")
      .font(.caption)
      .foregroundStyle(ADEColor.textMuted)
      .tint(ADEColor.accent)
      .multilineTextAlignment(.center)
      .fixedSize(horizontal: false, vertical: true)
      .frame(maxWidth: .infinity)
      .padding(.top, 4)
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
          .accessibilityIdentifier("account-sign-in-code")
          .keyboardType(.numberPad)
          .textContentType(.oneTimeCode)
          .font(.system(.title3, design: .monospaced).weight(.semibold))
          .focused($focusedField, equals: .code)
      }
      .adeKitField()

      primaryButton(
        title: "Verify code",
        identifier: "account-sign-in-verify-code",
        isBusy: busy == .verify,
        disabled: code.trimmingCharacters(in: .whitespaces).count < 4
      ) {
        await verifyCode()
      }

      Button("Use a different email") {
        withAnimation(ADEMotion.standard(reduceMotion: reduceMotion)) {
          step = .identifier
          code = ""
          errorText = nil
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
      .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true))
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
        .foregroundStyle(ADEColor.textMuted)
      line
    }
  }

  private var line: some View {
    Rectangle()
      .fill(ADEKit.rule)
      .frame(height: 0.75)
      .frame(maxWidth: .infinity)
  }

  @ViewBuilder
  private var errorView: some View {
    if let errorText {
      Text(errorText)
        .font(.caption)
        .foregroundStyle(ADEColor.danger)
        .frame(maxWidth: .infinity, alignment: .leading)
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
      .frame(maxWidth: .infinity)
    }
    .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true))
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
    do {
      try await account.sendEmailCode(to: email)
      withAnimation(ADEMotion.standard(reduceMotion: reduceMotion)) {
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
    do {
      try await account.verifyEmailCode(code)
      // Phase change to .signedIn advances to the machines step via onChange.
    } catch {
      showError(error)
    }
    busy = nil
  }

  private func signIn(_ kind: BusyKind, _ operation: @escaping () async throws -> Void) async {
    guard busy == nil else { return }
    busy = kind
    errorText = nil
    do {
      try await operation()
      ADEHaptics.success()
    } catch {
      if Self.isUserCancellation(error) {
        // User dismissed Apple or the OAuth sheet; don't flash a red error banner.
      } else {
        showError(error, for: kind)
      }
    }
    busy = nil
  }

  private static func isUserCancellation(_ error: Error) -> Bool {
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

  private func showError(_ error: Error, for kind: BusyKind? = nil) {
    let nsError = error as NSError
    let message: String
    if kind == .apple,
       nsError.domain == ASAuthorizationError.errorDomain,
       nsError.code == ASAuthorizationError.unknown.rawValue {
      message = "Sign in with Apple isn't available on this device. Enter your email above to sign in with a 6-digit code."
      focusedField = .email
    } else if kind == .github {
      let detail = (error as? LocalizedError)?.errorDescription ?? ""
      message = detail.isEmpty
        ? "GitHub sign-in didn't finish. Try again, or enter your email above to sign in with a 6-digit code."
        : "\(detail) You can also enter your email above to sign in with a 6-digit code."
    } else {
      let raw = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
      message = raw.isEmpty ? "Something went wrong. Try again." : raw
    }
    withAnimation(ADEMotion.standard(reduceMotion: reduceMotion)) {
      errorText = message
    }
    ADEHaptics.error()
  }
}

/// A provider sign-in button (Apple / Google / GitHub) styled as a kit row
/// with a leading brand glyph, matching the design system.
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
  let foreground: Color
  let isBusy: Bool
  let action: () async -> Void

  init(
    label: String,
    identifier: String,
    system: String? = nil,
    asset: String? = nil,
    glyph: Glyph = .none,
    foreground: Color,
    isBusy: Bool,
    action: @escaping () async -> Void
  ) {
    self.label = label
    self.identifier = identifier
    self.system = system
    self.asset = asset
    self.glyph = glyph
    self.foreground = foreground
    self.isBusy = isBusy
    self.action = action
  }

  var body: some View {
    Button {
      Task { await action() }
    } label: {
      HStack(spacing: 10) {
        icon
          .frame(width: 22, height: 22)
        Text(label)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(foreground)
        Spacer(minLength: 0)
        if isBusy {
          ProgressView().controlSize(.small)
        }
      }
      .padding(.horizontal, ADEKit.inset)
      .frame(minHeight: 48)
      .adeKitCard(padding: nil)
    }
    .buttonStyle(ADEScaleButtonStyle())
    .accessibilityLabel(label)
    .accessibilityIdentifier(identifier)
  }

  @ViewBuilder
  private var icon: some View {
    if let system {
      Image(systemName: system)
        .font(.system(size: 18, weight: .medium))
        .foregroundStyle(foreground)
    } else if let asset {
      // A template, in the row's text colour: the GitHub mark ships white
      // and vanished on the light card.
      Image(asset)
        .renderingMode(.template)
        .resizable()
        .aspectRatio(contentMode: .fit)
        .foregroundStyle(foreground)
    } else if glyph == .google {
      GoogleGlyph()
    }
  }
}

/// A compact multi-color "G" mark for the Google button (no bundled asset).
private struct GoogleGlyph: View {
  var body: some View {
    Text("G")
      .font(.system(size: 15, weight: .bold, design: .rounded))
      .foregroundStyle(
        LinearGradient(
          colors: [
            Color(red: 0x42 / 255, green: 0x85 / 255, blue: 0xF4 / 255),
            Color(red: 0x34 / 255, green: 0xA8 / 255, blue: 0x53 / 255),
            Color(red: 0xFB / 255, green: 0xBC / 255, blue: 0x05 / 255),
            Color(red: 0xEA / 255, green: 0x43 / 255, blue: 0x35 / 255),
          ],
          startPoint: .topLeading,
          endPoint: .bottomTrailing
        )
      )
      .frame(width: 22, height: 22)
      .background(Color.white, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
  }
}
