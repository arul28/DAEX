import SwiftUI
import UIKit

/// Drives one sign-in the host runs for an account: start it, poll it, pass the
/// pasted code back. The provider's CLI runs on the machine, so the login lands
/// in that account's folder there; the phone only opens the page and relays.
@MainActor
final class ProviderAccountSignInController: ObservableObject {
  @Published private(set) var login: ProviderAccountLogin?
  @Published private(set) var starting = false
  @Published private(set) var submitting = false
  @Published private(set) var reconnecting = false
  @Published var errorMessage: String?

  let account: ProviderAccount
  private let client: ProviderAccountsClient?
  private let pollLoop: SignInPollLoop
  private let submitRetryWaitsNanoseconds: [UInt64]
  private var closed = false
  private var pollEndedWithError = false

  init(
    account: ProviderAccount,
    host: ProviderAccountsHost?,
    pollIntervalNanoseconds: UInt64 = 1_200_000_000,
    reconnectPollIntervalNanoseconds: UInt64 = 1_500_000_000,
    submitRetryWaitsNanoseconds: [UInt64] = signInSubmitReconnectRetryNanoseconds
  ) {
    self.account = account
    self.client = host.map(ProviderAccountsClient.init(host:))
    self.pollLoop = SignInPollLoop(
      intervalNanoseconds: pollIntervalNanoseconds,
      reconnectIntervalNanoseconds: reconnectPollIntervalNanoseconds
    )
    self.submitRetryWaitsNanoseconds = submitRetryWaitsNanoseconds
  }

  #if DEBUG
  init(account: ProviderAccount, fixture: ProviderAccountLogin?) {
    self.account = account
    self.client = nil
    self.pollLoop = SignInPollLoop(intervalNanoseconds: 1_200_000_000, reconnectIntervalNanoseconds: 1_500_000_000)
    self.submitRetryWaitsNanoseconds = signInSubmitReconnectRetryNanoseconds
    self.login = fixture
  }
  #endif

  var provider: ProviderAccountProvider { ProviderAccountProvider(rawValue: account.provider) ?? .claude }

  /// Pauses polling while the app leaves the foreground (e.g. approving in
  /// Safari) and resumes immediately on return unless polling ended with a
  /// permanent host refusal.
  func setSceneActive(_ active: Bool) {
    guard pollLoop.setSceneActive(active) else { return }
    if !closed, !pollEndedWithError, login?.isLive == true {
      poll(immediate: true)
    }
  }

  func start() async {
    guard let client, !starting else { return }
    pollLoop.stop()
    if let previous = login, previous.isLive {
      let previousId = previous.loginId
      Task { _ = try? await client.cancelLogin(loginId: previousId) }
    }
    starting = true
    closed = false
    pollEndedWithError = false
    reconnecting = false
    errorMessage = nil
    defer { starting = false }
    do {
      let started = try await client.startLogin(id: account.id, provider: provider)
      login = started
      // The sheet closed while the host was starting: end this sign-in too.
      if closed { cancel(); return }
      poll()
    } catch {
      errorMessage = signInFailureMessage(error)
    }
  }

  func submit(code: String) async {
    guard let client, let loginId = login?.loginId, !submitting else { return }
    submitting = true
    errorMessage = nil
    defer { submitting = false }
    do {
      let updated = try await retryTransientSignInTransport(
        host: client.host,
        waits: submitRetryWaitsNanoseconds,
        isCancelled: { [weak self] in
          guard let self else { return true }
          return self.closed || self.login?.loginId != loginId
        },
        onReconnecting: { [weak self] in
          if self?.closed == false, self?.login?.loginId == loginId {
            self?.reconnecting = true
          }
        }
      ) {
        try await client.submitLoginCode(loginId: loginId, code: code)
      }
      guard !closed, login?.loginId == loginId else { return }
      reconnecting = false
      login = updated
      errorMessage = nil
    } catch {
      guard !closed, login?.loginId == loginId else { return }
      reconnecting = false
      errorMessage = signInFailureMessage(error)
    }
  }

  func cancel() {
    closed = true
    reconnecting = false
    pollLoop.stop()
    guard let client, let login, login.isLive else { return }
    let loginId = login.loginId
    Task { _ = try? await client.cancelLogin(loginId: loginId) }
  }

  private func poll(immediate: Bool = false) {
    guard let client, let loginId = login?.loginId, login?.isLive == true else { return }
    pollLoop.start(
      immediate: immediate,
      host: client.host,
      isLive: { [weak self] in
        guard let self else { return false }
        return !self.closed && !self.pollEndedWithError && self.login?.loginId == loginId && self.login?.isLive == true
      },
      onReconnecting: { [weak self] value in
        if self?.login?.loginId == loginId { self?.reconnecting = value }
      },
      poll: { [weak self] in
        let status = try await client.loginStatus(loginId: loginId)
        guard let self, !self.closed, self.login?.loginId == loginId else { return }
        self.login = status
      },
      onFatalError: { [weak self] error in
        guard let self, !self.closed, self.login?.loginId == loginId else { return }
        self.pollEndedWithError = true
        self.errorMessage = signInFailureMessage(error)
      }
    )
  }
}

struct ProviderAccountSignInSheet: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  @StateObject private var controller: ProviderAccountSignInController
  let expectedEmail: String?
  let onKeySaved: (() -> Void)?
  let onDone: (String?) -> Void
  private let authHost: ProviderAccountsHost?
  @Environment(\.dismiss) private var dismiss
  @Environment(\.openURL) private var openURL
  @Environment(\.scenePhase) private var scenePhase
  @State private var code = ""
  @State private var copied = false
  @State private var openedPage = false
  @State private var reportedDone = false
  @State private var addingKey = false
  @FocusState private var codeFocused: Bool

  init(
    account: ProviderAccount,
    host: ProviderAccountsHost?,
    expectedEmail: String? = nil,
    onKeySaved: (() -> Void)? = nil,
    onDone: @escaping (String?) -> Void
  ) {
    _controller = StateObject(wrappedValue: ProviderAccountSignInController(account: account, host: host))
    authHost = host
    self.expectedEmail = expectedEmail
    self.onKeySaved = onKeySaved
    self.onDone = onDone
  }

  #if DEBUG
  init(controller: ProviderAccountSignInController, expectedEmail: String? = nil) {
    _controller = StateObject(wrappedValue: controller)
    authHost = nil
    self.expectedEmail = expectedEmail
    self.onKeySaved = nil
    self.onDone = { _ in }
  }
  #endif

  private var login: ProviderAccountLogin? { controller.login }
  private var account: ProviderAccount { controller.account }
  private var machineName: String? {
    (authHost as? MachineConnection)?.hostName ?? (authHost as? SyncService)?.hostName
  }
  private var resolvedExpectedEmail: String? {
    nonEmptyTrimmed(expectedEmail) ?? nonEmptyTrimmed(account.account?.email)
  }
  private var signedInEmail: String? {
    nonEmptyTrimmed(login?.email)
  }
  private var hasAccountMismatch: Bool {
    guard login?.state == "succeeded",
          let expected = resolvedExpectedEmail,
          let actual = signedInEmail else { return false }
    return expected.caseInsensitiveCompare(actual) != .orderedSame
  }

  @ViewBuilder var body: some View {
    if account.provider == "claude" || account.provider == "codex" {
      if let authHost {
        ClaudeTerminalSignInSheet(
          provider: account.provider,
          host: authHost,
          machineName: machineName ?? "This computer",
          instanceId: account.id,
          expectedEmail: resolvedExpectedEmail,
          onKeySaved: onKeySaved,
          onSignedIn: onDone
        )
      } else {
        Text("Connect to this computer to sign in.")
      }
    } else {
      classicSignIn
    }
  }

  private var classicSignIn: some View {
    NavigationStack {
      ScrollView {
        VStack(spacing: 22) {
          header
          if let authHost, ProviderSignInKeySheet.supports(account.provider), login?.state != "succeeded" {
            Button("Use API key instead") { addingKey = true }
              .font(.footnote).foregroundStyle(.secondary)
              .sheet(isPresented: $addingKey) {
                ProviderSignInKeySheet(provider: account.provider, host: authHost, onSaved: {
                  onKeySaved?()
                  dismiss()
                })
              }
          }
          stepList
          content
          if let error = controller.errorMessage ?? failureMessage {
            ADESettingsNotice(message: error, tone: .crit, actionTitle: "Retry") {
              Task { await controller.start() }
            }
          }
        }
        .padding(.horizontal, 20)
        .padding(.top, 12)
        .padding(.bottom, 32)
      }
      .background(ADEColor.pageBackground.ignoresSafeArea())
      .navigationTitle("Sign in")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(login?.state == "succeeded" ? "Close" : "Cancel") { dismiss() }
        }
      }
      .task {
        if controller.login == nil { await controller.start() }
      }
      .onAppear { controller.setSceneActive(scenePhase == .active) }
      .onChange(of: scenePhase) { _, next in
        controller.setSceneActive(next == .active)
      }
      .onChange(of: login?.awaitingCode ?? false) { _, awaiting in
        if awaiting { codeFocused = true }
      }
      .onChange(of: login?.state) { _, state in
        if state == "succeeded" && !hasAccountMismatch { ADEHaptics.success() }
      }
      .animation(.snappy, value: login)
    }
    // Every way out (Cancel, a swipe down, Done) ends a sign-in still running
    // on the host, so its login CLI does not linger until the timeout, and a
    // sign-in that succeeded is reported however the sheet closed (never while
    // an unconfirmed wrong-account mismatch is awaiting user confirmation).
    .onDisappear {
      controller.cancel()
      if login?.state == "succeeded" && !hasAccountMismatch { reportDone() }
    }
  }

  // MARK: Pieces

  private var addingAccount: Bool { !account.isMachineLogin && !account.hasLogin && account.email == nil }

  private var accountTitle: String {
    if addingAccount {
      if let machineName, !streamerMode { return "Add a new account on \(machineName)" }
      return "Add a new account to this computer"
    }
    return streamerMode ? StreamerMode.hidden : account.displayName
  }

  private var header: some View {
    VStack(spacing: 6) {
      Text(accountTitle)
        .multilineTextAlignment(.center)
        .font(.title3.weight(.semibold))
        .foregroundStyle(ADEColor.textPrimary)
      HStack(spacing: 5) {
        WorkProviderBareLogo(provider: account.provider, fallbackSymbol: "sparkles", tint: ADEColor.textSecondary, size: 12)
        Text(controller.provider.title)
          .font(.caption.weight(.medium))
          .foregroundStyle(ADEColor.textSecondary)
      }
      Text(addingAccount || resolvedExpectedEmail != nil
        ? providerSignInAccountNote(provider: account.provider, expected: streamerMode ? nil : resolvedExpectedEmail)
        : controller.provider.signInSubtitle)
        .font(.caption)
        .foregroundStyle(ADEColor.textSecondary)
        .multilineTextAlignment(.center)
        .fixedSize(horizontal: false, vertical: true)
    }
    .frame(maxWidth: .infinity)
  }


  private enum Step: Int { case open, approve, finish }

  private var currentStep: Step {
    guard let login else { return .open }
    if login.state == "verifying" || login.state == "succeeded" { return .finish }
    // The page is step one until it has been opened.
    if openedPage { return .approve }
    return .open
  }

  private var stepList: some View {
    let titles = controller.provider.signInSteps
    return HStack(alignment: .top, spacing: 0) {
      ForEach(Array(titles.enumerated()), id: \.offset) { index, title in
        let state = stepState(index)
        VStack(spacing: 6) {
          ZStack {
            Circle()
              .fill(state == .done ? ADEColor.accent : state == .active ? ADEColor.accent.opacity(0.16) : ADEColor.textPrimary.opacity(0.06))
              .frame(width: 26, height: 26)
            if state == .done {
              Image(systemName: "checkmark").font(.system(size: 11, weight: .bold)).foregroundStyle(.white)
            } else {
              Text("\(index + 1)")
                .font(.system(size: 12, weight: .semibold, design: .rounded))
                .foregroundStyle(state == .active ? ADEColor.accent : ADEColor.textMuted)
            }
          }
          Text(title)
            .font(.caption2.weight(state == .active ? .semibold : .regular))
            .foregroundStyle(state == .upcoming ? ADEColor.textMuted : ADEColor.textPrimary)
            .multilineTextAlignment(.center)
            .lineLimit(2)
            .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity)
      }
    }
  }

  private enum StepState { case done, active, upcoming }

  private func stepState(_ index: Int) -> StepState {
    if login?.state == "succeeded" { return .done }
    let current = currentStep.rawValue
    if index < current { return .done }
    return index == current ? .active : .upcoming
  }

  @ViewBuilder
  private var content: some View {
    if login?.state == "succeeded" {
      if hasAccountMismatch {
        mismatchCard
      } else {
        successCard
      }
    } else if login?.state == "verifying" {
      progressCard("Checking the new login on your computer…")
    } else if let login, login.isLive {
      VStack(spacing: 14) {
        if let deviceCode = login.deviceCode {
          deviceCodeCard(deviceCode)
        }
        if let url = login.url.flatMap(URL.init(string:)) {
          if openedPage {
            Button {
              openURL(url)
            } label: {
              Label("Open sign-in page again", systemImage: "safari")
            }
            .buttonStyle(ADEKitButtonStyle(wide: true))
          } else {
            Button {
              if let deviceCode = login.deviceCode {
                UIPasteboard.general.string = deviceCode
                copied = true
              }
              openedPage = true
              openURL(url)
            } label: {
              Label(login.deviceCode == nil ? "Open sign-in page" : "Copy code & open sign-in page", systemImage: "safari")
            }
            .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true))
          }
        } else {
          progressCard("Starting sign-in on your computer…")
        }
        if login.awaitingCode {
          codeEntry
        } else if openedPage {
          HStack(spacing: 8) {
            ProgressView().controlSize(.small)
            Text(login.deviceCode == nil ? "Waiting for you to approve in the browser…" : "Paste the code on the page and approve. This finishes by itself.")
              .font(.footnote)
              .foregroundStyle(ADEColor.textSecondary)
          }
          .padding(.top, 2)
        } else if login.url != nil, !controller.provider.usesDeviceCode {
          Text("After you approve, the page shows a code. Come back here to paste it.")
            .font(.footnote)
            .foregroundStyle(ADEColor.textMuted)
            .multilineTextAlignment(.center)
        }
        if controller.reconnecting {
          HStack(spacing: 6) {
            ProgressView().controlSize(.mini)
            Text("Reconnecting to your computer…")
              .font(.caption)
              .foregroundStyle(ADEColor.textMuted)
          }
        }
      }
    } else if controller.starting || login == nil, controller.errorMessage == nil {
      progressCard("Starting sign-in on your computer…")
    } else if login?.state == "failed" || login?.state == "cancelled" {
      Button {
        Task { await controller.start() }
      } label: {
        Label("Try again", systemImage: "arrow.clockwise")
      }
      .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true))
    }
  }


  private func deviceCodeCard(_ deviceCode: String) -> some View {
    VStack(spacing: 10) {
      ADEEyebrow("Your code")
      Text(streamerMode ? StreamerMode.hidden : deviceCode)
        .font(.system(size: 34, weight: .semibold, design: .monospaced))
        .tracking(3)
        .foregroundStyle(ADEColor.textPrimary)
        .streamerSelection(streamerMode, value: deviceCode, label: "Copy code")
        .minimumScaleFactor(0.6)
        .lineLimit(1)
      Button {
        UIPasteboard.general.string = deviceCode
        ADEHaptics.light()
        copied = true
      } label: {
        Label(copied ? "Copied" : "Copy code", systemImage: copied ? "checkmark" : "doc.on.doc")
      }
      .buttonStyle(ADEKitButtonStyle())
    }
    .frame(maxWidth: .infinity)
    .padding(.vertical, 18)
    .adeKitCard(padding: nil)
  }

  private var codeEntry: some View {
    let hasCode = !code.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    return VStack(alignment: .leading, spacing: 10) {
      Text("Paste the code from the browser")
        .font(.subheadline.weight(.semibold))
        .foregroundStyle(ADEColor.textPrimary)
      HStack(spacing: 8) {
        TextField("Code", text: $code)
          .streamerFieldMask(streamerMode && !code.isEmpty)
          .font(.adeMono(15))
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled()
          .focused($codeFocused)
          .submitLabel(.go)
          .onSubmit(submit)
        Button {
          if let pasted = UIPasteboard.general.string { code = pasted.trimmingCharacters(in: .whitespacesAndNewlines) }
          ADEHaptics.light()
        } label: {
          Label("Paste", systemImage: "doc.on.clipboard")
            .font(.caption.weight(.semibold))
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(ADEKit.track, in: Capsule())
            .foregroundStyle(ADEColor.textPrimary)
        }
        .buttonStyle(.plain)
      }
      .padding(.leading, 14)
      .padding(.trailing, 8)
      .padding(.vertical, 8)
      .background(ADEKit.surface, in: RoundedRectangle(cornerRadius: ADEKit.radius, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: ADEKit.radius, style: .continuous)
          .strokeBorder(codeFocused ? ADEColor.accent : ADEKit.edge, lineWidth: codeFocused ? 1.25 : 0.75)
      )
      Button(action: submit) {
        Group {
          if controller.submitting { ProgressView().tint(.white) } else { Text("Finish sign-in") }
        }
      }
      .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true))
      .disabled(!hasCode || controller.submitting)
      .padding(.top, 4)
    }
  }

  private var mismatchCard: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text(
        streamerMode
          ? "You signed in to a different account."
          : "Signed in as \(signedInEmail ?? "another account") instead of \(resolvedExpectedEmail ?? "the expected account")."
      )
      .font(.system(size: 15, weight: .semibold))
      .foregroundStyle(ADEColor.danger)
      .fixedSize(horizontal: false, vertical: true)
      if !streamerMode, let actual = signedInEmail {
        Text("\(controller.provider.title) on \(machineName ?? "this computer") now uses \(actual).")
          .font(.system(size: 13))
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      HStack(spacing: 10) {
        Button("Try again") {
          openedPage = false
          code = ""
          copied = false
          Task { await controller.start() }
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true))
        Button("Keep") {
          reportDone()
          dismiss()
        }
        .buttonStyle(ADEKitButtonStyle())
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .adeKitCard()
  }

  private var successCard: some View {
    VStack(spacing: 12) {
      Image(systemName: "checkmark.circle.fill")
        .font(.system(size: 46, weight: .semibold))
        .foregroundStyle(ADEColor.success)
        .symbolEffect(.bounce, value: login?.state)
      Text("Signed in")
        .font(.headline)
        .foregroundStyle(ADEColor.textPrimary)
      if !streamerMode, let email = login?.email {
        Text(email)
          .font(.subheadline)
          .foregroundStyle(ADEColor.textSecondary)
      }
      Button {
        reportDone()
      } label: {
        Text("Done")
      }
      .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true))
      .padding(.top, 6)
    }
    .frame(maxWidth: .infinity)
    .padding(.vertical, 8)
  }

  private func progressCard(_ text: String) -> some View {
    HStack(spacing: 10) {
      ProgressView()
      Text(text)
        .font(.subheadline)
        .foregroundStyle(ADEColor.textSecondary)
    }
    .frame(maxWidth: .infinity)
    .padding(.vertical, 18)
  }

  private var failureMessage: String? {
    guard let login else { return nil }
    if login.state == "failed" { return login.message ?? "The sign-in did not finish. Try again." }
    if login.state == "cancelled" { return "The sign-in was cancelled." }
    return nil
  }

  /// Tells the caller the sign-in finished, once, from Done or from closing.
  private func reportDone() {
    guard !reportedDone else { return }
    reportedDone = true
    onDone(login?.email)
  }

  private func submit() {
    let trimmed = code.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    Task { await controller.submit(code: trimmed) }
  }
}

/// Keys go to the selected host's credential store. Saving one never answers
/// a subscription challenge or resends a message on a different billing route.
struct ProviderSignInKeySheet: View {
  let provider: String
  let host: ProviderAccountsHost
  let onSaved: () -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var name = ""
  @State private var providerId = ""
  @State private var key = ""
  @State private var busy = false
  @State private var saved = false
  @State private var failed = false
  @FocusState private var keyFocused: Bool

  // The direct vendor choices from providerKeySpecs.ts.
  private static let specs: [String: (vendor: String, variable: String?)] = [
    "claude": ("anthropic", "ANTHROPIC_API_KEY"), "codex": ("openai", "OPENAI_API_KEY"),
    "cursor": ("cursor", "CURSOR_API_KEY"), "droid": ("droid", "FACTORY_API_KEY"),
    "pi": ("pi", nil), "muse": ("meta", "META_API_KEY"), "opencode": ("opencode", nil),
    "qwen": ("qwen", "OPENAI_API_KEY"), "kimi": ("moonshotai", "MOONSHOT_API_KEY"),
    "grok": ("xai", "XAI_API_KEY"), "copilot": ("copilot", "GITHUB_TOKEN"),
    "devin": ("devin-cli", "WINDSURF_API_KEY"), "antigravity": ("antigravity-gemini", "GEMINI_API_KEY")
  ]

  static func supports(_ provider: String) -> Bool { specs[provider] != nil }

  var body: some View {
    NavigationStack {
      Form {
        if saved {
          Label("API key saved", systemImage: "checkmark.circle.fill").foregroundStyle(.green)
          Text("Choose this key when you select a model. Your subscription sign-in hasn’t changed.")
        } else {
          Section {
            if provider == "opencode" {
              TextField("Provider ID", text: $providerId).textInputAutocapitalization(.never).autocorrectionDisabled()
            }
            TextField("Key name", text: $name)
            SecureField("API key", text: $key)
              .textInputAutocapitalization(.never).autocorrectionDisabled().focused($keyFocused)
          } footer: {
            Text("Saves a key for \(workProviderSignInLabel(provider)) on the selected computer.")
          }
          if failed { Text("Couldn’t save this key. Check the connection and try again.").foregroundStyle(ADEColor.danger) }
        }
      }
      .navigationTitle("Add API key")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        if !saved {
          ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(busy) }
          ToolbarItem(placement: .confirmationAction) {
            Button(busy ? "Saving…" : "Save") { Task { await save() } }
              .disabled(busy || nonEmptyTrimmed(key) == nil || (provider == "opencode" && nonEmptyTrimmed(providerId) == nil))
          }
        } else {
          ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss(); onSaved() } }
        }
      }
    }
    .onAppear { keyFocused = true }
    .interactiveDismissDisabled(busy || saved)
  }

  private func save() async {
    guard !busy, let spec = Self.specs[provider], let value = nonEmptyTrimmed(key) else { return }
    busy = true
    failed = false
    defer { busy = false }
    var args: [String: Any] = [
      "provider": provider == "opencode" ? providerId : spec.vendor,
      "label": nonEmptyTrimmed(name) ?? workProviderSignInLabel(provider),
      "key": value
    ]
    if let variable = spec.variable { args["envVar"] = variable }
    do {
      let reply = try await host.runProviderAccountsCommand("ai.addProviderApiKey", args: args) as? [String: Any]
      guard reply?["saved"] as? Bool == true else { throw URLError(.badServerResponse) }
      key = ""
      saved = true
    } catch { failed = true }
  }
}
