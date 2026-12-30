import SwiftUI
import UIKit

// The provider sign-in step a DAEX Cloud launch or a woken chat waits on,
// and the words around it. Showing it never wakes a computer.

/// Shared by a pending launch, a sign-in hold and a child waiting on its Lead.
struct ClaudeSignInCard<Content: View>: View {
  var provider: String = "claude"
  var machineName: String = Brand.cloudName
  var showsDescription = true
  var onClose: (() -> Void)? = nil
  var heading: String? = nil
  @ViewBuilder let content: () -> Content

  private var label: String { provider == "codex" ? "Codex" : "Claude" }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 9) {
        WorkProviderLogo(provider: provider, tint: providerTint(provider), size: 22)
        Text(heading ?? "Sign in to \(label)").font(.subheadline.weight(.semibold))
        Spacer(minLength: 0)
        if let onClose {
          Button(action: onClose) {
            Image(systemName: "xmark").font(.caption.bold()).frame(width: 30, height: 30)
          }
          .accessibilityLabel("Not now")
        }
      }
      .foregroundStyle(.white)
      .padding(.horizontal, 14).frame(minHeight: 46)
      .background(LinearGradient(colors: [Color(white: 0.15), Color(white: 0.09)], startPoint: .topLeading, endPoint: .bottomTrailing))
      VStack(alignment: .leading, spacing: 10) {
        if showsDescription {
          Text("Sign in on \(machineName) to continue.")
            .font(.footnote).foregroundStyle(ADEColor.textSecondary)
        }
        content()
      }
      .padding(14)
    }
    .adeKitCard(padding: nil)
  }
}

/// An expired sign-in has no reusable code. Only a person can wake the
/// original computer, sign in there and then choose to run the saved prompt.
struct CloudCliRecoveryCard: View {
  let recovery: CloudCliRecovery
  let sync: SyncService
  @ObservedObject private var launches = AccountCloudLaunchStore.shared
  @State private var target: CloudCliSignInTarget?
  @State private var confirmWake = false
  @State private var showLogin = false
  @State private var verified = false
  @State private var problem: String?
  @State private var task: Task<Void, Never>?

  private var submitted: Bool { launches.submittedCliRecoveries.contains(recovery.launchId) }
  private var provider: String { recovery.login.provider }
  private var heading: String? {
    if submitted { return "Check the CLI" }
    return verified ? "Signed in to \(provider == "codex" ? "Codex" : "Claude")" : nil
  }

  var body: some View {
    ClaudeSignInCard(provider: provider, showsDescription: false, heading: heading) {
      if submitted {
        Text(task == nil ? "Couldn’t confirm whether the CLI started. Check Work before starting another session." : "Checking the CLI…")
          .font(.footnote)
        Button("Check status") {
          task = Task {
            await launches.refresh(recovery.launchId, using: sync)
            task = nil
          }
        }
      } else {
        Text(verified ? "Continue your original request on this computer." : "Sign-in didn’t finish, so the CLI hasn’t started. Your request is saved.")
          .font(.footnote)
        if let problem { Text(problem).font(.footnote).foregroundStyle(ADEColor.warning) }
        Button(verified ? "Continue in CLI" : "Wake and sign in") {
          if verified, let target {
            task = Task {
              let usable = await launches.continueSignedInCli(target, using: sync)
              if !submitted {
                verified = usable
                problem = usable
                  ? "The CLI didn’t start. Continue again, or sign in again."
                  : "Couldn’t confirm the original launch. Check the lane before signing in again."
              }
              task = nil
            }
          } else {
            confirmWake = true
          }
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true))
        if verified, problem != nil {
          Button("Sign in again") { confirmWake = true }
        }
        if task != nil { ProgressView().controlSize(.small) }
      }
    }
    .disabled(task != nil)
    .alert("Connect to the original computer?", isPresented: $confirmWake) {
      Button("Cancel", role: .cancel) {}
      Button("Connect and sign in") {
        problem = nil
        verified = false
        task = Task {
          defer { task = nil }
          guard let destination = await launches.connectForCliSignIn(recovery, using: sync) else {
            problem = "Couldn’t verify the original computer or its support for CLI recovery. Check the lane and its DAEX version."
            return
          }
          target = destination
          showLogin = true
        }
      }
    } message: {
      Text("If asleep, this computer will wake and may use credits. You can review your request after signing in.")
    }
    .sheet(isPresented: $showLogin) {
      if let target {
        ClaudeTerminalSignInSheet(provider: provider, host: target.host, machineName: Brand.cloudName,
          instanceId: recovery.login.providerInstanceId, allowApiKey: false, fallbackToDefaultAccount: false) { _ in
          verified = true
        }
      }
    }
    .onDisappear { task?.cancel() }
  }
}

/// A sign-in that the Cloud launch flow cannot complete remotely.
func cloudDesktopSignInSentence(label: String) -> String {
  "\(label) signs in on each computer. \(Brand.name) no longer copies its login."
}

/// The sentence under the sign-in step's title, by kind (the same on every
/// client): what to do with the link or the code. `api_key` and `desktop`
/// keep their own lines (the computer's `reason`, the desktop sentence).
func cloudSignInLead(_ signIn: CloudLaunchSignIn) -> String? {
  switch signIn.kind {
  case "url_paste":
    return signIn.needsPastedCode ? "Open sign-in, then paste the code it shows here." : nil
  case "device":
    return signIn.userCode == nil ? nil : "Open the page and type this code:"
  default:
    return nil
  }
}

/// "You have 15 minutes.": the minutes left of the wait, rounded down. Worked
/// out when the step renders for another reason; there is no countdown.
func cloudSignInTimeLine(expiresAt: Double?, now: Date = Date()) -> String? {
  guard let expiresAt else { return nil }
  let minutes = Int(((expiresAt - now.timeIntervalSince1970 * 1000) / 60_000).rounded(.down))
  guard minutes >= 1 else { return nil }
  return "You have \(minutes) \(minutes == 1 ? "minute" : "minutes")."
}

/// What the person does for the provider sign-in a launch or a woken chat
/// waits on (`CloudLaunchSignIn`). The same step on every client. A code or
/// a link is never logged or kept: the field clears once the code is sent.
struct CloudSignInStepDetail: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  let signIn: CloudLaunchSignIn
  let instanceId: String?
  /// The launch this step belongs to: it enables "Start with … instead".
  /// Nil for a woken chat's step.
  var launchId: String? = nil
  let isCli: Bool
  /// The code or key went through: read the launch or the chat again.
  var onDone: @MainActor () async -> Void = {}

  /// What came of the last code sent.
  enum CodeState: Equatable {
    case idle
    case checking
    case refused(String)
    case unavailable(String)
    case accepted
    case sent
  }

  /// The note under "Start with … instead" (`cloudSignInStepWords` on the desktop):
  /// a DAEX Free Model shows ads, OpenCode Zen's none.
  static let daexFreeModelNote = "The model is free with ads. The computer is charged as usual, from when this wait started."
  static let zenFreeModelNote = "The model is free. The computer is charged as usual, from when this wait started."

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var launches = AccountCloudLaunchStore.shared
  private var syncService: SyncService { syncPublishes.service }
  @Environment(\.openURL) private var openURL
  @State private var value = ""
  @State private var error: String?
  @State private var codeState: CodeState
  @State private var freeModelBusy = false
  @State private var freeModelError: String?
  @State private var consentOpen = false
  @State private var attempt = UUID()
  private struct Choice {
    let provider: String
    let modelId: String
    let label: String
    let expectedCloudKeyVersion: CloudKeyVersion?
  }
  @State private var billingChoice: Choice?
  @State private var consentChoice: Choice?
  private var entry: AccountCloudLaunchStore.Entry? {
    launches.entries.first { $0.launchId == launchId }
  }
  @State private var terminalHost: ProviderAccountsHost?
  @State private var showTerminal = false
  @State private var connecting = false
  @State private var verified = false
  private var isTerminal: Bool { signIn.kind == "terminal" || signIn.provider == "claude" || signIn.provider == "codex" }
  private var terminalProvider: String { signIn.provider == "codex" ? "codex" : "claude" }
  private var terminalLabel: String { terminalProvider == "codex" ? "Codex" : "Claude" }
  /// Dropped on send: the keyboard would hide the answer under the field.
  @FocusState private var fieldFocused: Bool

  init(signIn: CloudLaunchSignIn, instanceId: String?, launchId: String? = nil, isCli: Bool = false, codeState: CodeState = .idle, consentOpen: Bool = false, onDone: @escaping @MainActor () async -> Void = {}) {
    self.signIn = signIn
    self.instanceId = instanceId
    self.launchId = launchId
    self.isCli = isCli
    self.onDone = onDone
    _codeState = State(initialValue: codeState)
    _consentOpen = State(initialValue: consentOpen)
  }

  // Fixed instructions from the account service. Other reasons may include
  // a provider's raw output, including a previous or reformatted code.
  private static let restartMessages: Set<String> = [
    "The sign-in page changed. Open it again.",
    "The code expired. Open the page again and type the new code.",
    "That code didn't work. Open sign-in again and paste the new code.",
    CloudSignInCodeOutcome.refusalFallback
  ]

  private static let accessUnread = "Couldn't check Free Models access. Check your account and try again."

  // Gemini requires an explicit switch even after saving its key.
  private var isKey: Bool { signIn.kind == "api_key" && signIn.provider != "antigravity" }
  private var waitingGeminiModelId: String? {
    guard !isCli, signIn.provider == "antigravity", let entry, entry.kind == "chat",
          entry.record?.state == "waiting_for_sign_in", entry.shownProvider == "antigravity" else { return nil }
    return nonEmptyTrimmed(entry.shownModelId)
  }
  @State private var checkingGeminiKey = false
  private var busy: Bool { codeState == .checking }
  /// The code field goes while a code is checked and once it is taken. A refused
  /// code, or a call that failed, brings it back with the text still in it.
  private var takesCode: Bool { signIn.needsPastedCode && !busy && codeState != .accepted }
  private var needsInput: Bool { isKey || takesCode }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if let pending = entry?.pendingSwitch {
        Label("Switched to \(pending.label)", systemImage: "checkmark.circle")
          .font(.caption).foregroundStyle(.green)
      } else if isTerminal {
        if verified {
          Label("Signed in to \(terminalLabel) · Waiting for setup…", systemImage: "checkmark.circle")
            .font(.caption).foregroundStyle(.green)
        } else {
          ClaudeSignInCard(provider: terminalProvider, showsDescription: false) { terminalStep }
        }
      } else if signIn.kind == "desktop" {
        line(cloudDesktopSignInSentence(label: signIn.label))
      } else {
        if let lead = cloudSignInLead(signIn), signIn.kind != "url_paste" || takesCode {
          line(lead)
          if signIn.kind == "device", let code = signIn.userCode {
            HStack(spacing: 8) {
              Text(streamerMode ? StreamerMode.hidden : code)
                .font(.system(size: 17, weight: .semibold, design: .monospaced))
                .foregroundStyle(ADEColor.textPrimary)
                .streamerSelection(streamerMode, value: code, label: "Copy code")
                .accessibilityLabel(streamerMode ? "Code hidden" : "Sign-in code \(code)")
              Button {
                UIPasteboard.general.string = code
              } label: {
                Image(systemName: "doc.on.doc")
              }
              .buttonStyle(ADEKitButtonStyle())
              .accessibilityLabel("Copy the code")
            }
          }
        }
        // url_paste and device: set only for a change of the link or the
        // code, or a start error. api_key: the instruction.
        if let reason = signIn.reason {
          if streamerMode && (!isKey || signIn.userCode != nil) && !Self.restartMessages.contains(reason) {
            line("Streamer mode hides the sign-in message.")
          } else {
            line(reason)
          }
        }
        if let time = cloudSignInTimeLine(expiresAt: signIn.expiresAt) {
          line(time, muted: true)
        }
        if let link = signIn.url.flatMap(URL.init(string:)) {
          Button {
            openURL(link)
          } label: {
            Label("Open sign-in", systemImage: "arrow.up.right.square")
          }
          .buttonStyle(ADEKitButtonStyle())
        }
        if needsInput {
          HStack(spacing: 8) {
            SecureField(isKey ? "API key" : "Code from the page", text: $value)
              .textInputAutocapitalization(.never)
              .autocorrectionDisabled()
              .font(.system(size: 14))
              .padding(.horizontal, 10)
              .frame(minHeight: 36)
              .background(ADEColor.recessedBackground, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
              .focused($fieldFocused)
              .onSubmit(submit)
            Button(isKey ? "Save" : "Send code", action: submit)
              .buttonStyle(ADEKitButtonStyle(prominent: true))
              .disabled(busy || value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
          }
          // A code or a key is short: the open pose keeps the field near it.
          .frame(maxWidth: 480, alignment: .leading)
        }
        codeLine
        // Opened again after a code went in: this view has no answer of its own.
        if signIn.kind == "url_paste", !signIn.needsPastedCode, signIn.jobId != nil, signIn.reason == nil, codeState == .idle {
          line("Waiting for the sign-in to finish…")
        }
        if let error {
          line(streamerMode ? "Sign-in failed. Check your details and try again." : error, tone: ADEColor.danger)
        }
        waysOut
      }
      if entry?.pendingSwitch == nil {
        if let modelId = waitingGeminiModelId {
          geminiKeyOption(modelId)
            .disabled(busy || freeModelBusy || checkingGeminiKey)
        }
        if !isTerminal { switchMenu }
        if let freeModelError { line(freeModelError, tone: ADEColor.danger) }
      }
    }
    .alert("Switch and send with an API key?", isPresented: Binding(
      get: { billingChoice != nil }, set: { if !$0 { billingChoice = nil } }
    ), presenting: billingChoice) { choice in
      Button("Cancel", role: .cancel) {}
      Button("Switch and send") { switchModel(choice) }
    } message: { choice in
      Text("This sends your waiting message to \(choice.label) using your saved \(choice.provider == "codex" ? "OpenAI" : choice.provider == "antigravity" ? "Gemini" : "Anthropic") API key. API usage is billed separately.")
    }
    .task(id: [launchId, signIn.provider]) {
      guard launchId != nil else { return }
      if waitingGeminiModelId != nil { await refreshGeminiKey() }
      else { await launches.loadCatalogIfNeeded(using: syncService) }
    }
    .onChange(of: entry?.shownModelId) { _, _ in billingChoice = nil }
    // A new link, job or code from the computer: the last code's result is over.
    .onChange(of: [launchId, instanceId] + signIn.attemptIdentity) { _, _ in
      attempt = UUID()
      billingChoice = nil
      codeState = .idle
      error = nil
      value = ""
      freeModelBusy = false
      freeModelError = nil
      consentOpen = false
      consentChoice = nil
      verified = false
      showTerminal = false
      terminalHost = nil
      connecting = false
    }
    // The same sign-in asks for a code again: the last one's answer is over.
    .onChange(of: signIn.needsPastedCode) { _, needsCode in
      if needsCode, codeState == .accepted || codeState == .sent { codeState = .idle }
    }
    .sheet(isPresented: $consentOpen) {
      let token = attempt
      if let modelId = consentChoice?.modelId ?? signIn.freeModel?.modelId,
         let label = consentChoice?.label ?? signIn.freeModel?.label {
        WorkFreeModelsGateSheet(modelId: modelId, modelName: label) {
          if let failure = await cloudSaveFreeModelsAnswer(CloudSponsoredState.granted) { return failure }
          resumeAfterConsent(token)
          return nil
        } onReady: {
          resumeAfterConsent(token)
        } onClose: {
          if token == attempt { consentOpen = false }
        } onDeclined: {
          guard token == attempt else { return }
          consentOpen = false
          // A no moves nothing by itself: the server then offers a free model without ads.
          freeModelError = "Ads are off, so \(label) can't start. Pick another model, or turn ads on in Settings › \(Brand.cloudName)."
          Task { await onDone() }
        }
      }
    }
  }

  private func resumeAfterConsent(_ token: UUID) {
    guard token == attempt, consentOpen else { return }
    consentOpen = false
    if let consentChoice { switchModel(consentChoice, afterConsent: true) }
    else { startOnFreeModel(afterConsent: true) }
  }

  // The waiting model can use the account key even when the catalog lists
  // only its Google sign-in variant. Saving a key never sends the message.
  @ViewBuilder private func geminiKeyOption(_ modelId: String) -> some View {
    if checkingGeminiKey {
      line("Checking Gemini key…", muted: true)
    } else if let version = launches.launchKeyVersion("antigravity") {
      Button("Use Gemini key · billed separately") {
        let label = launches.catalog?.providers.first { $0.provider == "antigravity" }?
          .models.first { $0.id == modelId }?.displayName ?? signIn.label
        billingChoice = Choice(provider: "antigravity", modelId: modelId, label: label, expectedCloudKeyVersion: version)
      }
      .buttonStyle(ADEKitButtonStyle())
    } else if !launches.hasCurrentAccountSignIns || launches.accountSignIns?.launchKeyState("antigravity") == .unknown {
      Button("Check for Gemini key again") { Task { await refreshGeminiKey() } }
        .buttonStyle(ADEKitButtonStyle())
    } else {
      if launches.accountSignIns?.launchKeyState("antigravity") == .rejected {
        line("Google rejected the saved key. Replace it or sign in with Google.", tone: ADEColor.danger)
      }
      // A new sign-in link or code must not clear a key being typed.
      CloudGeminiKeyOption(syncService: syncService)
        .id([launchId, instanceId])
    }
  }

  private func refreshGeminiKey() async {
    checkingGeminiKey = true
    defer { checkingGeminiKey = false }
    launches.signInsMayHaveChanged()
    await launches.loadCatalogIfNeeded(using: syncService)
  }

  @ViewBuilder private var switchMenu: some View {
    if launchId != nil, let providers = launches.catalog?.providers {
      Menu("Switch model") {
        ForEach(providers, id: \.provider) { provider in
          let needsKey = !isCli && (provider.provider == "claude" || provider.provider == "codex")
          let version = launches.launchKeyVersion(provider.provider)
          let eligible = !isCli && version != nil
          let models = provider.models.filter {
            ($0.id != entry?.shownModelId || needsKey || (provider.provider == "antigravity" && $0.credentialId == "default"))
              && (!isCli || !workIsAdeFreeModel($0.id))
              && (!needsKey || (eligible && ($0.credentialId == nil || $0.credentialId == "default")))
              // A Gemini model on its API key is offered only while that key is saved and usable.
              && ($0.credentialId != "default" || eligible)
          }
          if !models.isEmpty {
            Menu(provider.label) {
              ForEach(models, id: \.id) { model in
                Button(model.displayName) {
                  // Claude and Codex run on the key here; a Gemini model runs on it only when it is the keyed one. Either way it asks first.
                  let useKey = needsKey || model.credentialId == "default"
                  guard !useKey || version != nil else { return }
                  let next = Choice(provider: provider.provider, modelId: model.id, label: model.displayName,
                                    expectedCloudKeyVersion: useKey ? version : nil)
                  if useKey { billingChoice = next } else { switchModel(next) }
                }
              }
            }
          }
        }
      }.font(.footnote).disabled(busy || freeModelBusy || connecting)
    }
  }

  private func switchModel(_ choice: Choice, afterConsent: Bool = false) {
    guard let launchId, !freeModelBusy else { return }
    let token = attempt
    freeModelBusy = true
    freeModelError = nil
    Task {
      defer { if token == attempt { freeModelBusy = false } }
      guard let allowed = await trackingAllows(choice.modelId) else {
        if token == attempt { freeModelError = Self.accessUnread }
        return
      }
      guard allowed else {
        guard token == attempt else { return }
        consentChoice = choice
        consentOpen = true
        return
      }
      guard token == attempt else { return }
      do {
        try await launches.switchModel(launchId, provider: choice.provider, modelId: choice.modelId, label: choice.label,
          expectedCloudKeyVersion: choice.expectedCloudKeyVersion, using: syncService)
      } catch CloudServerClient.Failure.refused(let code, _, _) where code == "free_models_consent" && !afterConsent {
        guard token == attempt else { return }
        consentChoice = choice
        consentOpen = true
      } catch {
        guard token == attempt else { return }
        freeModelError = cloudServerFailureMessage(error)
        if choice.provider == "antigravity", choice.expectedCloudKeyVersion != nil { await refreshGeminiKey() }
      }
    }
  }

  /// With ads already on, Apple's question is all a DAEX Free Model still needs, and no sheet of ours
  /// asks it. False: tracking stays off, which the gate sheet explains. Nil: the account can't be
  /// read, so nothing starts.
  private func trackingAllows(_ modelId: String) async -> Bool? {
    guard workIsAdeFreeModel(modelId) else { return true }
    let sponsored = CloudSponsoredStore.shared
    sponsored.refreshTracking()
    if sponsored.tracking == CloudSponsoredTracking.authorized { return true }
    // Not read yet: whether ads are on decides who asks first, Apple or the sheet.
    if AccountCloudStore.shared.account == nil { await AccountCloudStore.shared.refreshFreeModelsUsage(using: syncService) }
    guard let account = AccountCloudStore.shared.account else { return nil }
    guard account.freeModels?.granted == true else { return true }
    await sponsored.askTrackingOnce()
    return sponsored.tracking == CloudSponsoredTracking.authorized
  }

  private var terminalStep: some View {
    VStack(alignment: .leading, spacing: 8) {
      TimelineView(.periodic(from: .now, by: 1)) { tick in
        let remaining = signIn.expiresAt.map { expires in
          let seconds = max(0, Int(expires / 1000 - tick.date.timeIntervalSince1970))
          return String(format: "%d:%02d left", seconds / 60, seconds % 60)
        }
        Text([remaining, signIn.charge?.sentence].compactMap { $0 }.joined(separator: " · "))
          .font(.caption.monospacedDigit()).foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      HStack {
        Button(connecting ? "Connecting…" : "Sign in to \(terminalLabel)") {
          guard let instanceId else { return }
          connecting = true
          error = nil
          let token = attempt
          Task {
            let host = await syncService.claudeAuthHost(instanceId: instanceId)
            guard token == attempt else { return }
            connecting = false
            terminalHost = host
            if terminalHost == nil { error = "Waiting for the cloud computer to connect. Try again shortly." }
            else { showTerminal = true }
          }
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true))
        .disabled(connecting || freeModelBusy || instanceId == nil)
        Spacer(minLength: 4)
        switchMenu
      }
      if let error { line(error, tone: ADEColor.danger) }
    }
    .sheet(isPresented: $showTerminal) {
      let token = attempt
      if let terminalHost {
        let canUseApiKey = launchId != nil && (signIn.providerInstanceId == nil || signIn.providerInstanceId == terminalProvider)
        ClaudeTerminalSignInSheet(provider: terminalProvider, host: terminalHost, machineName: Brand.cloudName,
                                  instanceId: signIn.providerInstanceId, allowApiKey: canUseApiKey, onKeySaved: {
          guard token == attempt else { return }
          Task { await onDone() }
        }) { _ in
          guard token == attempt else { return }
          verified = true
          Task { await onDone() }
        }
      }
    }
  }

  /// What came of the code (or key) sent. It stays when the code field goes.
  @ViewBuilder private var codeLine: some View {
    switch codeState {
    case .idle:
      EmptyView()
    case .checking:
      HStack(spacing: 6) {
        ProgressView().controlSize(.mini)
        line(isKey ? "Saving the key…" : "Checking the code…")
      }
    case .unavailable(let instruction):
      line(instruction, tone: ADEColor.danger)
    case .refused(let reason):
      let hide = streamerMode && !Self.restartMessages.contains(reason)
      line(hide ? "Check the code and try again." : reason, tone: ADEColor.danger)
    case .accepted:
      line("Code accepted. Starting the chat…")
    case .sent:
      line(isKey ? "Key saved. The chat starts when the computer reads it." : "Code sent. The chat starts when the sign-in is done.")
    }
  }

  /// The ways past the step, each only when the server says so, and what the wait costs.
  @ViewBuilder private var waysOut: some View {
    if let freeModel = signIn.freeModel, launchId != nil {
      VStack(alignment: .leading, spacing: 3) {
        Button { startOnFreeModel() } label: {
          HStack(spacing: 6) {
            if freeModelBusy { ProgressView().controlSize(.mini) }
            Text("Start with \(freeModel.label) instead")
          }
        }
        .buttonStyle(ADEKitButtonStyle())
        .disabled(freeModelBusy)
        // The server names a DAEX Free Model (ads) or OpenCode Zen's (none): `cloudSignInStepWords`.
        line(workIsAdeFreeModel(freeModel.modelId) ? Self.daexFreeModelNote : Self.zenFreeModelNote, muted: true)
      }
      .padding(.top, 2)
    }
    // Antigravity's Google sign-in stays on each computer: sharing can't pass this step.
    if !isTerminal && signIn.ownComputer && signIn.provider != "antigravity" {
      line("Signed in on your own computer? Turn on Share my sign-ins in Settings › \(Brand.cloudName), and this step goes away.", muted: true)
    }
    if let sentence = signIn.charge?.sentence {
      line(sentence, muted: true)
    }
  }

  private func line(_ text: String, muted: Bool = false, tone: Color? = nil) -> some View {
    Text(text)
      .font(.system(size: muted ? 11.5 : 12.5))
      .foregroundStyle(tone ?? (muted ? ADEColor.textMuted : ADEColor.textSecondary))
      .fixedSize(horizontal: false, vertical: true)
  }

  /// One request per tap. A consent refusal opens the sheet only when a fresh
  /// read of the account says there is no yes yet; a refusal right after a
  /// yes, or with the account still agreeing, shows a sentence and stops.
  private func startOnFreeModel(afterConsent: Bool = false) {
    guard let launchId, let freeModel = signIn.freeModel, !freeModelBusy else { return }
    freeModelBusy = true
    freeModelError = nil
    consentChoice = nil
    let token = attempt
    Task {
      defer { if token == attempt { freeModelBusy = false } }
      guard let allowed = await trackingAllows(freeModel.modelId) else {
        if token == attempt { freeModelError = Self.accessUnread }
        return
      }
      guard allowed else {
        if token == attempt { consentOpen = true }
        return
      }
      guard token == attempt else { return }
      let answer = await launches.startOnFreeModel(launchId, freeModel: freeModel, using: syncService)
      guard token == attempt else { return }
      switch answer {
      case .started: break
      case .failed(let message): freeModelError = message
      case .needsConsent(let message):
        // Refused again right after a yes: the server's sentence, and stop.
        guard !afterConsent else { freeModelError = message; return }
        let stuck = "\(Brand.name) couldn't start \(freeModel.label). Try again in a moment."
        if let client = await syncService.cloudServerClient(), let owner = AccountService.shared.currentPairingAuthorization {
          await AccountCloudStore.shared.refresh(client: client, owner: owner)
        }
        guard token == attempt else { return }
        guard let state = AccountCloudStore.shared.account?.freeModels, state.lists(freeModel.modelId) else {
          freeModelError = "\(Brand.name) Free Models aren't open for this account right now."
          return
        }
        guard !state.granted else { freeModelError = stuck; return }
        consentOpen = true
      }
    }
  }

  private func submit() {
    let text = value.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty, !busy else { return }
    codeState = .checking
    error = nil
    fieldFocused = false
    let token = attempt
    Task {
      let client = await syncService.cloudServerClient()
      guard token == attempt else { return }
      guard let client else {
        codeState = .unavailable("Sign in to \(Brand.name) again, then try again.")
        return
      }
      do {
        if isKey {
          guard let signInId = signIn.signInId else {
            codeState = .unavailable("\(Brand.cloudName) didn't say which key to save.")
            return
          }
          _ = try await client.saveAccountSignIn(signInId, key: text)
          guard token == attempt else { return }
          codeState = .sent
        } else {
          guard let instanceId, let jobId = signIn.jobId else {
            codeState = .unavailable("The computer isn't ready for the code yet. Try again in a moment.")
            return
          }
          let answer = try await client.sendSignInCode(instanceId: instanceId, jobId: jobId, code: text)
          guard token == attempt else { return }
          switch answer {
          case .refused(let reason):
            codeState = .refused(reason)
            return
          case .accepted: codeState = .accepted
          case .sent: codeState = .sent
          }
        }
        value = ""
        await onDone()
      } catch {
        guard token == attempt else { return }
        codeState = .idle
        self.error = cloudServerFailureMessage(error)
      }
    }
  }
}

/// Saves a Gemini key to the account. The parent offers a separate billing
/// confirmation once the account reports a usable key version.
private struct CloudGeminiKeyOption: View {
  let syncService: SyncService

  @SavedSetting(StreamerMode.key) private var streamerMode = false
  @Environment(\.openURL) private var openURL
  @State private var open = false
  @State private var key = ""
  @State private var saving = false
  @State private var problem: String?
  @FocusState private var focused: Bool

  private var trimmedKey: String { key.trimmingCharacters(in: .whitespacesAndNewlines) }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      if open {
        HStack(spacing: 8) {
          SecureField("Gemini API key", text: $key)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .font(.system(size: 14))
            .padding(.horizontal, 10)
            .frame(minHeight: 36)
            .background(ADEColor.recessedBackground, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .focused($focused)
            .onSubmit(save)
          Button(saving ? "Saving…" : "Save", action: save)
            .buttonStyle(ADEKitButtonStyle(prominent: true))
            .disabled(saving || trimmedKey.isEmpty)
        }
        .frame(maxWidth: 480, alignment: .leading)
        HStack(spacing: 8) {
          Button("Cancel") {
            open = false
            key = ""
            problem = nil
          }
          .buttonStyle(ADEKitButtonStyle())
          Button("Get a key") { openURL(geminiApiKeyPage) }
            .buttonStyle(ADEKitButtonStyle())
        }
        .disabled(saving)
        note("\(Brand.cloudName) saves this key to your account. You’ll confirm before this chat uses it.")
      } else {
        Button("Or save a Gemini API key") { open = true }
          .font(.footnote)
      }
      if let problem {
        Text(streamerMode ? "The key wasn't saved. Try again." : problem)
          .font(.system(size: 12.5))
          .foregroundStyle(ADEColor.danger)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
  }

  private func note(_ text: String) -> some View {
    Text(text)
      .font(.system(size: 12.5))
      .foregroundStyle(ADEColor.textSecondary)
      .fixedSize(horizontal: false, vertical: true)
  }

  private func save() {
    let text = trimmedKey
    guard !text.isEmpty, !saving else { return }
    saving = true
    problem = nil
    focused = false
    let launches = AccountCloudLaunchStore.shared
    let stamp = launches.signInsStamp()
    Task {
      defer { saving = false }
      guard let client = await syncService.cloudServerClient() else {
        problem = "Sign in to \(Brand.name) again, then try again."
        return
      }
      do {
        launches.noteAccountSignIns(try await client.saveAccountSignIn("antigravity", key: text), savedAt: stamp)
        key = ""
        open = false
      } catch {
        problem = cloudServerFailureMessage(error)
      }
    }
  }
}

/// Where a person gets a Gemini API key.
let geminiApiKeyPage = URL(string: "https://aistudio.google.com/apikey")!
