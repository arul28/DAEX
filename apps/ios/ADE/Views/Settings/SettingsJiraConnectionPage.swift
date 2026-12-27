import OSLog
import SwiftUI

private let settingsJiraLog = Logger(subsystem: "com.ade.ios", category: "SettingsJira")

/// Settings › Integrations › Jira: connects the open project to a Jira Cloud
/// site, shows the account that it uses, and disconnects it. As for Linear, a
/// computer makes the change: it checks the token with Jira and keeps it, and
/// the phone never gets it back. With no computer, the page only shows what
/// the account says (desktop `JiraSection.tsx`). It closes when another project
/// opens: its status and its buttons are about one project.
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

  /// The project that the page is about.
  @State private var project = SyncMenuSafePublisher.shared.service.openProject
  @State private var status: SettingsJiraStatus?
  @State private var reading = false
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
  private var isSameProject: Bool { syncService.isSameProject(project, shared: shared) }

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
            actionTitle: reading ? "Checking\u{2026}" : "Check again", action: { Task { await load() } }
          )
          .disabled(reading || change != nil)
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
    .task(id: [syncService.screenScope, "\(syncService.computerCanChangeConnections)"]) { await load() }
    .stays(with: $project, shared: shared, closes: true)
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
            .lineLimit(1)
            .minimumScaleFactor(0.75)
            .truncationMode(.middle)
            .accessibilityAddTraits(.isHeader)
          if let person = status.account?.displayName ?? status.email {
            Text(person)
              .font(.subheadline)
              .foregroundStyle(ADEColor.textSecondary)
              .lineLimit(1)
              .truncationMode(.middle)
          }
        }
        Spacer(minLength: 0)
      }
      // Under the name, so that a site's address keeps the whole line.
      if status.connected || status.error != nil {
        SettingsConnectionPill(text: status.connected ? "Connected" : summary.label, tone: summary.tone)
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
    "Used by this project\(shared ? " on all your computers" : ""). "
      + "To choose its Jira projects, open Settings › Integrations › Jira on your computer."
  }

  private func form(again: Bool) -> some View {
    VStack(alignment: .leading, spacing: 14) {
      field("Jira site", .site) {
        TextField("", text: $siteUrl, prompt: Text(verbatim: "your-team.atlassian.net"))
          .keyboardType(.URL)
          .textContentType(.URL)
          .submitLabel(.next)
          .onSubmit { focused = .email }
      }
      field("Atlassian email", .email) {
        // Verbatim: a plain string becomes a blue email link.
        TextField("", text: $email, prompt: Text(verbatim: "you@example.com"))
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
    guard !isPreview, change == nil, isSameProject else { return }
    turn += 1
    let mine = turn
    reading = true
    readFailed = false
    // A newer read or a change took over: it says when it ends.
    defer { if turn == mine { reading = false } }
    do {
      let answer = try await syncService.jiraStatusOfOpenProject()
      guard turn == mine, isSameProject else { return }
      show(answer)
    } catch {
      settingsJiraLog.warning("Jira status read failed: \(error.localizedDescription, privacy: .public)")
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
    guard !isPreview, change == nil, isSameProject else { return }
    change = kind
    actionError = nil
    // A read that still runs would put the old answer back.
    turn += 1
    reading = false
    let asked = syncService.openProject
    do {
      let answer = try await make()
      change = nil
      guard syncService.isSameProject(asked, shared: syncService.connectionIsShared(answer.credentialStorage)) else {
        // Another computer answers now, with a connection of its own.
        await load()
        return
      }
      show(answer)
      ADEHaptics.success()
    } catch {
      settingsJiraLog.warning("Jira change failed: \(error.localizedDescription, privacy: .private)")
      change = nil
      actionError = jiraErrorSentence(error)
      ADEHaptics.warning()
      // A computer that answered too late can have done it.
      await load()
      let done = kind == .connect ? status?.connected == true : status?.connected == false && status?.error == nil
      if done {
        actionError = nil
        if kind == .connect { apiToken = "" }
      }
    }
  }
}

extension View {
  /// For what is about one project's connection. When another computer answers
  /// for the project, or none, `project` follows it. When another project opens,
  /// for example from a link, `project` stays, so that nothing here changes the
  /// other one, and a page of its own `closes`. `shared`: the account keeps the
  /// connection (`isSameProject`).
  func stays(with project: Binding<SyncService.OpenProject>, shared: Bool, closes: Bool) -> some View {
    modifier(StaysWithProject(project: project, shared: shared, closes: closes))
  }
}

private struct StaysWithProject: ViewModifier {
  @Binding var project: SyncService.OpenProject
  let shared: Bool
  let closes: Bool
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @Environment(\.dismiss) private var dismiss

  func body(content: Content) -> some View {
    content.onChange(of: syncPublishes.service.screenScope) {
      let service = syncPublishes.service
      if service.isSameProject(project, shared: shared) {
        project = service.openProject
      } else if closes {
        dismiss()
      }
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
