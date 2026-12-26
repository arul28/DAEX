import SwiftUI

/// Settings › Integrations › Jira: connects the open project to a Jira Cloud
/// site, shows the account that it uses, and disconnects it. As for Linear, a
/// computer makes the change: it checks the token with Jira and keeps it, and
/// the phone never gets it back. With no computer, the page only shows what
/// the account says (desktop `JiraSection.tsx`).
struct SettingsJiraConnectionPage: View {
  /// So that a computer that comes or goes changes what the page offers.
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  /// Each new answer, for the card on the page before this one.
  private let onStatus: (SettingsJiraStatus) -> Void
  /// Previews only: nothing is read or changed.
  private let isPreview: Bool

  private enum Change { case connect, disconnect }
  private enum Field { case site, email, token }

  @State private var status: SettingsJiraStatus?
  @State private var readFailed = false
  @State private var change: Change?
  @State private var actionError: String?
  /// Counts reads and changes, so that an answer from before the last one is dropped.
  @State private var turn = 0
  @State private var siteUrl = ""
  @State private var email = ""
  @State private var apiToken = ""
  @State private var confirmDisconnect = false
  @FocusState private var focused: Field?

  init(
    status: SettingsJiraStatus?,
    isPreview: Bool = false,
    onStatus: @escaping (SettingsJiraStatus) -> Void = { _ in }
  ) {
    self.onStatus = onStatus
    self.isPreview = isPreview
    _status = State(initialValue: status)
    _siteUrl = State(initialValue: status?.siteUrl ?? "")
    _email = State(initialValue: status?.email ?? "")
  }

  private var canConnect: Bool { canChange("jira.connect") }
  private var canDisconnect: Bool { canChange("jira.disconnect") }
  private var shared: Bool { syncService.connectionIsShared(status?.credentialStorage) }

  private func canChange(_ action: String) -> Bool {
    isPreview || (syncService.computerCanChangeConnections && syncService.supportsViewerRemoteAction(action))
  }

  var body: some View {
    ADESettingsPage(title: "Jira", maxWidth: 520) {
      if let status {
        header(status)
        if let problem = status.error {
          ADESettingsNotice(
            message: problem.message ?? "Jira doesn't accept the saved API token.",
            actionTitle: "Check again", action: { Task { await load() } }
          )
        }
        if !status.connected { form(again: status.error != nil) }
        if let actionError {
          ADESettingsNotice(message: actionError)
        }
        if status.connected || status.error != nil { disconnectButton }
      } else if readFailed {
        ADESettingsNotice(message: "Couldn't check Jira.", actionTitle: "Retry", action: { Task { await load() } })
      } else {
        ProgressView()
          .frame(maxWidth: .infinity, minHeight: 160)
      }
    }
    .scrollDismissesKeyboard(.interactively)
    .task(id: syncService.computerCanChangeConnections) { await load() }
    .alert("Disconnect Jira?", isPresented: $confirmDisconnect) {
      Button("Disconnect Jira", role: .destructive) { Task { await disconnect() } }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text("This disconnects Jira for this project\(shared ? " on all your computers" : ""), and removes the saved API token. You can connect again anytime.")
    }
  }

  // MARK: Pieces

  private func header(_ status: SettingsJiraStatus) -> some View {
    let summary = IntegrationSummary(jira: status)
    return VStack(alignment: .leading, spacing: 14) {
      HStack(spacing: 14) {
        ADEBrandTile(brand: .jira, size: 46)
        VStack(alignment: .leading, spacing: 3) {
          Text(status.connected || status.error != nil ? status.siteHost ?? "Jira" : "Connect Jira")
            .font(.headline)
            .foregroundStyle(ADEColor.textPrimary)
            .accessibilityAddTraits(.isHeader)
          if let person = status.account?.displayName ?? status.email {
            Text(person)
              .font(.subheadline)
              .foregroundStyle(ADEColor.textSecondary)
          }
        }
        Spacer(minLength: 0)
        if status.connected || status.error != nil {
          SettingsConnectionPill(text: status.connected ? "Connected" : summary.label, tone: summary.tone)
        }
      }
      if status.error == nil {
        Text(status.connected ? connectedText : introText)
          .font(.subheadline)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .adeKitCard(padding: 16)
  }

  private var introText: String {
    "Bring a Jira Cloud site's issues into \(Brand.name). Jira connects for this project\(shared ? ", on all your computers" : "")."
  }
  private var connectedText: String {
    "Connected for this project\(shared ? ", on all your computers" : ""). "
      + "To choose its Jira projects, open Settings › Integrations › Jira on your computer."
  }

  private func form(again: Bool) -> some View {
    VStack(alignment: .leading, spacing: 14) {
      field("Jira site", .site) {
        TextField("your-team.atlassian.net", text: $siteUrl)
          .keyboardType(.URL)
          .textContentType(.URL)
          .submitLabel(.next)
          .onSubmit { focused = .email }
      }
      field("Atlassian email", .email) {
        TextField("you@example.com", text: $email)
          .keyboardType(.emailAddress)
          .textContentType(.emailAddress)
          .submitLabel(.next)
          .onSubmit { focused = .token }
      }
      field("API token", .token) {
        SecureField("Paste the token", text: $apiToken)
          .submitLabel(.go)
          .onSubmit { Task { await connect() } }
      }
      if let url = URL(string: "https://id.atlassian.com/manage-profile/security/api-tokens") {
        Link(destination: url) {
          Label("Create an API token", systemImage: "arrow.up.right")
            .font(.footnote.weight(.semibold))
            .foregroundStyle(ADEColor.accentText)
            .frame(minHeight: 44)
        }
        .padding(.vertical, -8)
      }
      Button {
        Task { await connect() }
      } label: {
        HStack(spacing: 8) {
          if change == .connect { ProgressView().controlSize(.small).tint(.white) }
          Text(change == .connect ? "Checking with Jira…" : again ? "Connect again" : "Connect")
        }
      }
      .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true, brand: ADEColor.accentDeep))
      .disabled(!isComplete || !canConnect || change != nil)
      Text(canConnect
        ? "The token is stored encrypted and never shown to agents."
        : syncService.connectionChangeBlockedReason("Jira", to: "connect"))
        .font(.footnote)
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
    }
    .adeKitCard(padding: 16)
    .disabled(!canConnect || change != nil)
  }

  private func field(_ label: String, _ id: Field, @ViewBuilder input: () -> some View) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      Text(label)
        .font(.subheadline.weight(.medium))
        .foregroundStyle(ADEColor.textSecondary)
        .accessibilityHidden(true)
      input()
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        .focused($focused, equals: id)
        .accessibilityLabel(label)
        .padding(.horizontal, 12)
        .frame(minHeight: 44)
        .background(ADEColor.recessedBackground, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }
  }

  private var disconnectButton: some View {
    VStack(alignment: .leading, spacing: 8) {
      Button(role: .destructive) {
        confirmDisconnect = true
      } label: {
        HStack(spacing: 8) {
          if change == .disconnect { ProgressView().controlSize(.small) }
          Text("Disconnect").foregroundStyle(ADEColor.dangerText)
        }
      }
      .buttonStyle(ADEKitButtonStyle(tone: .crit, wide: true))
      .disabled(!canDisconnect || change != nil)
      if !canDisconnect {
        Text(syncService.connectionChangeBlockedReason("Jira", to: "disconnect"))
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
  }

  // MARK: Actions

  private var isComplete: Bool {
    [siteUrl, email, apiToken].allSatisfy { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
  }

  private func load() async {
    guard !isPreview, change == nil else { return }
    turn += 1
    let mine = turn
    readFailed = false
    do {
      let answer = try await syncService.jiraStatusOfOpenProject()
      guard turn == mine else { return }
      show(answer)
    } catch {
      guard turn == mine else { return }
      // The last answer stays; only a page that never had one says so.
      readFailed = status == nil
    }
  }

  private func show(_ answer: SettingsJiraStatus) {
    status = answer
    // Only into an empty field: a read also runs while the person types.
    if siteUrl.isEmpty { siteUrl = answer.siteUrl ?? "" }
    if email.isEmpty { email = answer.email ?? "" }
    onStatus(answer)
  }

  private func connect() async {
    guard isComplete, canConnect else { return }
    focused = nil
    await run(.connect) {
      let answer = try await syncService.connectJira(siteUrl: siteUrl, email: email, apiToken: apiToken)
      if answer.connected { apiToken = "" }
      return answer
    }
  }

  private func disconnect() async {
    await run(.disconnect) { try await syncService.disconnectJira() }
  }

  private func run(_ kind: Change, _ make: () async throws -> SettingsJiraStatus) async {
    guard !isPreview, change == nil else { return }
    change = kind
    actionError = nil
    // A read that still runs would put the old answer back.
    turn += 1
    do {
      show(try await make())
      change = nil
      ADEHaptics.success()
    } catch {
      change = nil
      actionError = jiraErrorSentence(error)
      ADEHaptics.warning()
      // A computer that answered too late can have done it.
      await load()
    }
  }
}

/// Jira's own sentence from a computer's error (`[jira:<reason>] <sentence>`,
/// desktop `shared/jiraErrors.ts`), else what the connection says.
func jiraErrorSentence(_ error: Error) -> String {
  let text = error.localizedDescription
  guard let tag = text.range(of: #"\[jira:[a-z-]+\]\s*"#, options: .regularExpression),
        tag.upperBound < text.endIndex
  else { return SyncUserFacingError.message(for: error) }
  return String(text[tag.upperBound...])
}
