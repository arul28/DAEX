import SwiftUI

/// Linear connection management screen, pushed from the pane's gear button.
/// When connected, shows the workspace (logo + name + viewer + auth/expiry
/// status) with Reconnect and Disconnect. When disconnected, offers the same
/// inline connect actions as the pane's empty state so the gear is never a
/// dead end. It closes when another project opens.
struct LinearConnectionScreen: View {
  @ObservedObject var store: LinearPaneStore
  /// Previews only.
  var previewStatus: LinearConnectionStatus?
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @Environment(\.dismiss) private var dismiss
  @Environment(\.colorScheme) private var scheme

  @StateObject private var runner = LinearOAuthRunner()
  /// The project that the page is about.
  @State private var project = SyncMenuSafePublisher.shared.service.openProject
  @State private var checking = false
  /// The connect form is in use. A check that fails meanwhile must not take it away.
  @State private var connecting = false
  @State private var showDisconnectConfirm = false
  @State private var disconnecting = false
  @State private var actionError: String?
  @State private var confirmation: String?

  private var status: LinearConnectionStatus? {
    previewStatus ?? syncService.linearConnectionStatus ?? store.quickView?.connection
  }

  private var isConnected: Bool { status?.connected == true }

  private var orgName: String {
    store.quickView?.organization?.name
      ?? status?.organizationName
      ?? "Linear"
  }

  private var orgLogoUrl: String? {
    store.quickView?.organization?.logoUrl ?? status?.organizationLogoUrl
  }

  private var viewerName: String? {
    store.viewerLabel ?? status?.viewerName
  }

  private var supportsReconnect: Bool {
    runner.isRunning
      || (syncService.computerCanChangeConnections && syncService.supportsRemoteAction("cto.startLinearMobileOAuth"))
  }

  private var supportsDisconnect: Bool {
    syncService.computerCanChangeConnections && syncService.supportsViewerRemoteAction("cto.clearLinearToken")
  }

  var body: some View {
    ScrollView {
      VStack(spacing: 20) {
        if isConnected || runner.isRunning {
          connectedCard
        } else if status?.checkFailed == true, !connecting {
          checkFailedCard
        } else {
          connectHero
        }

        if let confirmation {
          Label(confirmation, systemImage: "checkmark.circle.fill")
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(ADEColor.successText)
            .frame(maxWidth: .infinity, alignment: .leading)
            .transition(.opacity)
        }

        if let actionError {
          Text(actionError)
            .font(.footnote)
            .foregroundStyle(ADEColor.dangerText)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
      }
      .padding(20)
      .frame(maxWidth: 800)
      .frame(maxWidth: .infinity)
    }
    .defaultScrollAnchor(isConnected ? .top : .center, for: .alignment)
    .scrollDismissesKeyboard(.interactively)
    .scrollContentBackground(.hidden)
    .adeAtmosphericBackground(isConnected ? .subtle : .ambient, accent: LinearBrand.primary)
    .navigationTitle("Linear")
    .navigationBarTitleDisplayMode(.inline)
    .settingsPageClose()
    .stays(with: $project, shared: syncService.projectConnectionsAreShared, closes: true)
    .alert(
      "Disconnect Linear?",
      isPresented: $showDisconnectConfirm
    ) {
      Button("Disconnect Linear", role: .destructive) {
        Task { await disconnect() }
      }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text("This disconnects Linear for this project\(syncService.projectConnectionsAreShared ? " on all your computers" : ""). You can connect again anytime.")
    }
  }

  // MARK: Connected

  private var connectedCard: some View {
    VStack(alignment: .leading, spacing: 18) {
      HStack(spacing: 14) {
        LinearOrgAvatar(logoUrl: orgLogoUrl, name: orgName, size: 46)
        VStack(alignment: .leading, spacing: 3) {
          Text(orgName)
            .font(.headline)
            .foregroundStyle(ADEColor.textPrimary)
          if let viewerName {
            Text(viewerName)
              .font(.subheadline)
              .foregroundStyle(ADEColor.textSecondary)
          }
        }
        Spacer(minLength: 0)
      }

      HStack(spacing: 7) {
        Circle()
          .fill(ADEColor.success)
          .frame(width: 8, height: 8)
        Text(statusLine)
          .font(.footnote.weight(.medium))
          .foregroundStyle(ADEColor.textSecondary)
      }
      .accessibilityElement(children: .ignore)
      .accessibilityLabel("Linear \(statusLine), workspace \(orgName)")

      VStack(spacing: 10) {
        if supportsReconnect {
          Button {
            Task { await reconnect() }
          } label: {
            HStack(spacing: 8) {
              if runner.isRunning {
                ProgressView().controlSize(.small).tint(.white)
              } else {
                Image(systemName: "arrow.triangle.2.circlepath")
              }
              Text(runner.isRunning ? "Reconnecting\u{2026}" : "Reconnect")
                .fontWeight(.semibold)
            }
            .frame(maxWidth: .infinity)
          }
          .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true, brand: LinearBrand.primaryDeep))
          .disabled(runner.isRunning || disconnecting)
        }

        Button(role: .destructive) {
          showDisconnectConfirm = true
        } label: {
          HStack(spacing: 8) {
            if disconnecting {
              ProgressView().controlSize(.small)
            } else {
              Image(systemName: "link.badge.minus")
            }
            Text("Disconnect")
              .fontWeight(.semibold)
              .foregroundStyle(ADEColor.dangerText)
          }
          .frame(maxWidth: .infinity)
        }
        .buttonStyle(ADEKitButtonStyle(tone: .crit, wide: true))
        .disabled(!supportsDisconnect || runner.isRunning || disconnecting)

        if !supportsDisconnect {
          Text(syncService.connectionChangeBlockedReason("Linear", to: supportsReconnect ? "disconnect" : "change"))
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
            .frame(maxWidth: .infinity, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
    }
    .adeKitCard(padding: 20)
  }

  // MARK: Not known

  /// Nobody answered, so Linear can be connected: no offer to connect it.
  private var checkFailedCard: some View {
    ADEEmptyStateView(
      symbol: "exclamationmark.triangle",
      title: "Couldn't check Linear",
      message: status?.message ?? "\(Brand.name) got no answer about this project's Linear connection.",
      tint: ADEColor.warning
    ) {
      Button {
        Task { await checkAgain() }
      } label: {
        HStack(spacing: 8) {
          if checking { ProgressView().controlSize(.small) }
          Text(checking ? "Checking\u{2026}" : "Retry")
        }
      }
      .buttonStyle(ADEKitButtonStyle())
      .disabled(checking)
    }
  }

  // MARK: Disconnected

  private var connectHero: some View {
    VStack(spacing: 26) {
      // ADEStateMedallion is private to the design system. Keep its circular
      // light treatment here with the provider mark in place of an SF Symbol.
      let tint = scheme == .dark ? LinearBrand.primaryBright : LinearBrand.primaryDeep
      LinearMark(size: 38)
        .foregroundStyle(tint)
        .frame(width: 80, height: 80)
        .background(tint.opacity(0.05), in: Circle())
        .overlay(ADEKitRim(shape: Circle(), tint: tint))
        .background {
          RadialGradient(
            colors: [tint.opacity(0.18), tint.opacity(0)],
            center: .center, startRadius: 0, endRadius: 60
          )
          .padding(-20)
        }
        .accessibilityHidden(true)

      VStack(spacing: 10) {
        Text("Connect Linear")
          .font(.title.bold())
          .foregroundStyle(ADEColor.textPrimary)
          .accessibilityAddTraits(.isHeader)
        Text(linearConnectIntro(shared: syncService.projectConnectionsAreShared))
          .font(.body)
          .lineSpacing(3)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      .multilineTextAlignment(.center)

      LinearConnectActions(store: store, onUse: { connecting = $0 }) { status in
        ADEHaptics.success()
        withAnimation { confirmation = "Connected to \(status.organizationName ?? orgName)" }
      }
    }
    .frame(maxWidth: 420)
    .padding(.vertical, 24)
  }

  // MARK: Derived copy

  private var statusLine: String {
    guard let status, status.connected else { return "Not connected" }
    switch status.authMode {
    case "oauth":
      if let expiry = linearTokenExpiryText(status.tokenExpiresAt) {
        return "Connected \u{00B7} OAuth \u{00B7} \(expiry)"
      }
      return "Connected \u{00B7} OAuth"
    case "manual":
      return "Connected \u{00B7} API key"
    default:
      return "Connected"
    }
  }

  // MARK: Actions

  private func reconnect() async {
    actionError = nil
    let outcome = await runner.connect(using: syncService, for: .project(project))
    switch outcome {
    case let .connected(status):
      ADEHaptics.success()
      withAnimation { confirmation = "Connected to \(status.organizationName ?? orgName)" }
      await store.restartAfterConnectionChange()
    case .canceled:
      break
    case let .failed(message):
      ADEHaptics.warning()
      actionError = message
    }
  }

  private func checkAgain() async {
    checking = true
    defer { checking = false }
    await syncService.refreshLinearConnection()
    if isConnected { await store.restartAfterConnectionChange() }
  }

  private func disconnect() async {
    guard syncService.isSameProject(project, shared: syncService.projectConnectionsAreShared) else { return }
    actionError = nil
    confirmation = nil
    disconnecting = true
    defer { disconnecting = false }
    do {
      let status = try await syncService.clearLinearToken()
      guard syncService.isSameProject(project, shared: syncService.projectConnectionsAreShared) else { return }
      await store.restartAfterConnectionChange()
      guard !status.connected else {
        ADEHaptics.warning()
        actionError = "Linear is still connected: \(syncService.machineDisplayName) has a Linear key of its own, outside \(Brand.name)."
        return
      }
      ADEHaptics.success()
      dismiss()
    } catch {
      ADEHaptics.warning()
      actionError = SyncUserFacingError.message(for: error)
      // A computer that answered too late can have done it.
      await syncService.refreshLinearConnection()
    }
  }
}

/// What connecting Linear gives, and for what: the project, not the computer
/// that runs the sign-in.
func linearConnectIntro(shared: Bool) -> String {
  "Browse issues, link them to lanes, and start agents on them. "
    + (shared ? "Linear connects for this project, on all your computers." : "Linear connects for this project.")
}

// MARK: - Connect actions (shared by the connection screen + disconnected pane)

/// The two connect affordances: "Sign in with Linear" (worker-bounce OAuth) and
/// an expandable "Use an API key" path. Owns its own OAuth runner and reloads
/// the pane store on success before calling `onConnected`.
struct LinearConnectActions: View {
  @ObservedObject var store: LinearPaneStore
  /// A sign-in runs, or the key field is open.
  var onUse: (Bool) -> Void = { _ in }
  var onConnected: (LinearConnectionStatus) -> Void = { _ in }

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @StateObject private var runner = LinearOAuthRunner()
  /// The project that this offer is about. The Linear pane stays open when a
  /// link opens another one.
  @State private var project = SyncMenuSafePublisher.shared.service.openProject
  @State private var showApiKey = false
  @State private var apiKey = ""
  @State private var submitting = false
  @State private var errorMessage: String?
  @FocusState private var apiKeyFocused: Bool

  private var busy: Bool { runner.isRunning || submitting }

  private var supportsOAuth: Bool {
    runner.isRunning
      || (syncService.computerCanChangeConnections && syncService.supportsRemoteAction("cto.startLinearMobileOAuth"))
  }

  private var supportsApiKey: Bool {
    syncService.computerCanChangeConnections && syncService.supportsViewerRemoteAction("cto.setLinearToken")
  }

  var body: some View {
    VStack(spacing: 12) {
      if supportsOAuth {
        Button {
          Task { await runOAuth() }
        } label: {
          HStack(spacing: 8) {
            if runner.isRunning {
              ProgressView().controlSize(.small).tint(.white)
            } else {
              LinearMark(size: 16).foregroundStyle(.white)
            }
            Text(runner.isRunning ? "Signing in\u{2026}" : "Sign in with Linear")
              .fontWeight(.semibold)
          }
          .frame(maxWidth: .infinity)
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true, brand: LinearBrand.primaryDeep))
        .disabled(busy)
      }

      if supportsApiKey {
        Button {
          withAnimation { showApiKey.toggle() }
          if showApiKey {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { apiKeyFocused = true }
          }
        } label: {
          HStack(spacing: 6) {
            Image(systemName: "key.horizontal")
            Text("Use an API key")
            Spacer()
            Image(systemName: showApiKey ? "chevron.up" : "chevron.down")
              .font(.caption.weight(.semibold))
          }
          .foregroundStyle(ADEColor.textSecondary)
        }
        .buttonStyle(ADEKitButtonStyle(wide: true))
        .disabled(busy)
      }

      if supportsApiKey && showApiKey {
        apiKeyForm
      }

      if !supportsOAuth && !supportsApiKey {
        Text(syncService.connectionChangeBlockedReason("Linear"))
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
          .frame(maxWidth: .infinity, alignment: .leading)
          .fixedSize(horizontal: false, vertical: true)
      }

      if let errorMessage {
        Text(errorMessage)
          .font(.footnote)
          .foregroundStyle(ADEColor.dangerText)
          .frame(maxWidth: .infinity, alignment: .leading)
      }
    }
    .frame(maxWidth: 420)
    .frame(maxWidth: .infinity)
    .onChange(of: busy || showApiKey) { _, inUse in onUse(inUse) }
    .stays(with: $project, shared: syncService.projectConnectionsAreShared, closes: false)
  }

  private var apiKeyForm: some View {
    VStack(alignment: .leading, spacing: 10) {
      SecureField(
        "Linear API key", text: $apiKey,
        prompt: Text("Linear API key").foregroundStyle(ADEColor.textSecondary)
      )
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled(true)
        .focused($apiKeyFocused)
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(ADEColor.surfaceBackground, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(ADEKit.edge, lineWidth: 1))

      HStack {
        if let url = URL(string: "https://linear.app/settings/api") {
          Link(destination: url) {
            HStack(spacing: 4) {
              Text("Create a key")
              Image(systemName: "arrow.up.right")
            }
            .font(.footnote.weight(.semibold))
            .foregroundStyle(ADEColor.accentText)
            .frame(minHeight: 44)
          }
        }
        Spacer()
        Button {
          Task { await submitApiKey() }
        } label: {
          HStack(spacing: 6) {
            if submitting { ProgressView().controlSize(.small).tint(.white) }
            Text("Connect").fontWeight(.semibold)
          }
          .frame(minWidth: 72, minHeight: 44)
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true, brand: LinearBrand.primaryDeep))
        .disabled(apiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || busy)
      }
    }
    .transition(.opacity.combined(with: .move(edge: .top)))
  }

  private func runOAuth() async {
    errorMessage = nil
    let outcome = await runner.connect(using: syncService, for: .project(project))
    switch outcome {
    case let .connected(status):
      await store.restartAfterConnectionChange()
      onConnected(status)
    case .canceled:
      break
    case let .failed(message):
      ADEHaptics.warning()
      errorMessage = message
      // Graceful fallback: surface Linear's message and expose the API-key path.
      if supportsApiKey {
        withAnimation { showApiKey = true }
      }
    }
  }

  private func submitApiKey() async {
    let trimmed = apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    guard syncService.isSameProject(project, shared: syncService.projectConnectionsAreShared) else {
      ADEHaptics.warning()
      errorMessage = linearOtherProjectOpened
      return
    }
    errorMessage = nil
    submitting = true
    defer { submitting = false }
    apiKeyFocused = false
    do {
      let status = try await syncService.setLinearToken(trimmed)
      if status.connected {
        apiKey = ""
        await store.restartAfterConnectionChange()
        onConnected(status)
      } else {
        ADEHaptics.warning()
        errorMessage = status.message ?? "That API key didn\u{2019}t work. Check it and try again."
      }
    } catch {
      ADEHaptics.warning()
      errorMessage = SyncUserFacingError.message(for: error)
    }
  }
}

// MARK: - Connect card in a chat

/// An agent's connect card for Linear with Linear's own sign-in as its first
/// choice. The host asks a phone only for an API key, because the card runs a
/// sign-in itself: it then answers with the method alone, and the computer
/// checks that Linear is connected before the card closes.
struct WorkLinearConnectCard: View {
  /// The question card as the chat made it, with its own actions.
  let card: WorkStructuredQuestionCard
  let chatId: String
  /// Previews only: no computer to ask.
  static let previewChatId = "preview-linear-connect"

  @StateObject private var runner = LinearOAuthRunner()
  /// The way that is not a sign-in, once picked: its fields are asked next.
  @State private var keyMethod: String?
  @State private var problem: String?

  private var canSignIn: Bool {
    runner.isRunning || chatId == Self.previewChatId || SyncService.shared?.canSignInToLinear(forChat: chatId) == true
  }

  /// Where the connection is kept, naming the computer the chat runs on.
  private var savedWhere: String {
    guard card.question.connectCard?.staysOnComputer == true else { return "Saved for this project, on all your computers." }
    return "Saved only on \(SyncService.shared?.chatMachineName(sessionId: chatId) ?? "the chat's computer")."
  }

  var body: some View {
    Group {
      if canSignIn, let method = card.question.questions.first, !method.options.isEmpty {
        if let keyMethod { keyStep(method, keyMethod: keyMethod) } else { methodStep(method) }
      } else {
        // An older computer, or none that answers: the questions as they came.
        plainCard(card.question)
      }
    }
    // Each step has its own field: a typed key never reaches the other one.
    .id(keyMethod)
  }

  private func methodStep(_ method: WorkPendingQuestion) -> some View {
    let signIn = WorkPendingQuestionOption(
      label: runner.isRunning ? "Signing in\u{2026}" : "Sign in with Linear",
      value: "oauth",
      description: "Opens Linear in your browser. Approve \(Brand.name) and you are done."
    )
    var step = card.question
    step.questions = [WorkPendingQuestion(
      questionId: method.questionId,
      question: method.question,
      options: [signIn] + method.options.map { WorkPendingQuestionOption(label: $0.label, value: $0.value, description: $0.description) },
      allowsFreeform: false,
      impact: savedWhere
    )]
    var view = plainCard(step, busy: runner.isRunning, onPick: { option in
      problem = nil
      if option.value == signIn.value { return await runSignIn(method.questionId) }
      keyMethod = option.value
      return false
    })
    view.problem = problem
    view.clearsRefusedPick = true
    return view
  }

  private func keyStep(_ method: WorkPendingQuestion, keyMethod: String) -> some View {
    var step = card.question
    step.questions = Array(card.question.questions.dropFirst())
    let only = step.questions.count == 1 ? step.questions.first : nil
    var view = plainCard(step, onSubmitAll: { answers, freeform in
      var all = answers
      all[method.questionId] = .string(keyMethod)
      if let only, let freeform { all[only.questionId] = .string(freeform) }
      return await card.onSubmitAll(all, nil)
    })
    view.onBack = { self.keyMethod = nil }
    return view
  }

  private func plainCard(
    _ question: WorkPendingQuestionModel,
    busy: Bool = false,
    onPick: (@MainActor (WorkPendingQuestionOption) async -> Bool)? = nil,
    onSubmitAll: (@MainActor ([String: AgentChatInputAnswerValue], String?) async -> Bool)? = nil
  ) -> WorkStructuredQuestionCard {
    // With no `linearSignInChatId`: the plain question card.
    WorkStructuredQuestionCard(
      question: question,
      busy: card.busy || busy,
      onSelectOption: { option, freeform in
        if let onPick { return await onPick(option) }
        return await card.onSelectOption(option, freeform)
      },
      onSubmitAll: onSubmitAll ?? card.onSubmitAll,
      onDecline: card.onDecline,
      onDismiss: card.onDismiss,
      onFreeformFocusChange: card.onFreeformFocusChange,
      fallbackProvider: card.fallbackProvider,
      maxCardHeight: card.maxCardHeight
    )
  }

  private func runSignIn(_ methodQuestionId: String) async -> Bool {
    guard let sync = SyncService.shared else { return false }
    switch await runner.connect(using: sync, for: .chat(chatId)) {
    case .connected:
      return await card.onSubmitAll([methodQuestionId: .string("oauth")], nil)
    case .canceled:
      return false
    case let .failed(message):
      ADEHaptics.warning()
      problem = message
      return false
    }
  }
}

// MARK: - Org avatar

/// Workspace logo as a small rounded avatar, with a letter-monogram fallback
/// (first letter of the org name) when no logo URL is present, it fails to
/// load, or it loads for the first time. Used everywhere connection status is
/// shown.
struct LinearOrgAvatar: View {
  let logoUrl: String?
  let name: String
  var size: CGFloat = 40

  private var cornerRadius: CGFloat { size * 0.28 }

  var body: some View {
    ADEAvatarImage(url: logoUrl.flatMap(URL.init(string:))) { monogram }
    .frame(width: size, height: size)
    .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        .stroke(LinearBrand.border, lineWidth: 1)
    )
    .accessibilityHidden(true)
  }

  private var monogram: some View {
    ZStack {
      LinearBrand.surface
      Text(monogramLetter)
        .font(.system(size: size * 0.42, weight: .bold))
        .foregroundStyle(LinearBrand.primaryBright)
    }
  }

  private var monogramLetter: String {
    let first = name.trimmingCharacters(in: .whitespaces).first
    return String(first ?? "L").uppercased()
  }
}

// MARK: - Expiry helpers

/// "expires in N days" / "expires today" / "expired" for an OAuth token expiry
/// ISO timestamp; nil when there's no parseable expiry.
func linearTokenExpiryText(_ iso: String?) -> String? {
  guard let date = linearParseISODate(iso) else { return nil }
  let seconds = date.timeIntervalSinceNow
  if seconds <= 0 { return "expired" }
  let days = Int(seconds / 86_400)
  switch days {
  case 0: return "expires today"
  case 1: return "expires in 1 day"
  default: return "expires in \(days) days"
  }
}

func linearParseISODate(_ iso: String?) -> Date? {
  issueISODate(iso)
}
