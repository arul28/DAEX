import LocalAuthentication
import SwiftUI
import UIKit
import UniformTypeIdentifiers

// Settings › Agents › Passwords & Secrets: the account's saved logins and
// secrets, to view, copy, add, edit, and delete with on-device encryption.
// It is a page of Settings' own list (the desktop keeps it under Agents too),
// so it wears the route's inline title rather than a heading of its own.

// MARK: - List

struct PasswordsListPage: View {
  enum AddDraft: Identifiable {
    case login
    case secret
    var id: String {
      switch self {
      case .login: return "login"
      case .secret: return "secret"
      }
    }
  }

  @ObservedObject private var vault = PasswordsVault.shared
  @ObservedObject private var account = AccountService.shared
  @State private var query = ""
  @State private var addDraft: AddDraft?

  var body: some View {
    ADESettingsPage(route: .passwords) {
      content
    }
    .searchable(text: $query, prompt: Text("Search logins and secrets").foregroundStyle(ADEColor.textSecondary))
    .refreshable { await vault.refresh() }
    .toolbar {
      if !needsSignIn {
        ToolbarItem(placement: .topBarTrailing) {
          ADEMenu {
            Button { addDraft = .login } label: {
              Label("New login", systemImage: "person.badge.key")
            }
            Button { addDraft = .secret } label: {
              Label("New secret", systemImage: "curlybraces")
            }
          } label: {
            Image(systemName: "plus")
              .accessibilityLabel("Add login or secret")
          }
        }
      }
    }
    .sheet(item: $addDraft) { draft in
      PasswordEditorSheet(mode: draft == .login ? .newLogin : .newSecret)
    }
    .task(id: account.identity?.userId) {
      if account.phase == .signedIn { await vault.refresh() }
    }
  }

  /// With no account there is nothing to open — the vault is the account's —
  /// so the page says so instead of spinning on a read that never starts. A
  /// fixture screen's seeded vault is exempt: it has items and no sign-in.
  private var needsSignIn: Bool {
    if account.phase == .signedIn { return false }
#if DEBUG
    if vault.isPreviewSeeded { return false }
#endif
    return true
  }

  @ViewBuilder
  private var content: some View {
    if needsSignIn {
      ADEEmptyStateView(
        symbol: "lock.shield",
        title: "Sign in to see them",
        message: "Your logins and secrets live on your \(Brand.name) account. Sign in on this \(UIDevice.current.model) to read them here."
      )
    } else {
      switch vault.phase {
      case .inactive:
        loadingVault
      case .loading where vault.items.isEmpty:
        loadingVault
      case .notSetUp:
        if vault.unopenableCount > 0 {
          vaultError(unopenableMessage)
        } else {
          ADEEmptyStateView(
            symbol: "key",
            title: "Nothing here yet",
            message: "Save logins and API secrets to your \(Brand.name) vault. They encrypt on this \(UIDevice.current.model) and sync to every computer."
          ) {
            HStack(spacing: 10) {
              Button("Add login") { addDraft = .login }
                .buttonStyle(ADEKitButtonStyle(prominent: true, brand: ADEColor.accentDeep))
              Button("Add secret") { addDraft = .secret }
                .buttonStyle(ADEKitButtonStyle())
            }
          }
        }
        vaultActivitySection
      case .failed(let message) where vault.items.isEmpty:
        vaultError(message)
      default:
        lists
      }
    }
  }

  private var loadingVault: some View {
    ADELoadingStateView(title: "Opening Passwords & Secrets…").adeKitCard(padding: nil)
  }

  private func vaultError(_ message: String) -> some View {
    SettingsReadErrorCard(title: "Couldn't open Passwords & Secrets", message: message, retryTitle: "Try again") {
      Task { await vault.refresh() }
    }
  }

  private var unopenableMessage: String {
    vault.unopenableCount == 1
      ? "1 saved item couldn't be opened on this \(UIDevice.current.model)."
      : "\(vault.unopenableCount) saved items couldn't be opened on this \(UIDevice.current.model)."
  }

  @ViewBuilder
  private var lists: some View {
    let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
    let logins = needle.isEmpty ? vault.logins : vault.logins.filter { matches(needle, login: $0.login) }
    let secrets = needle.isEmpty ? vault.secrets : vault.secrets.filter { matches(needle, secret: $0.secret) }
    if case .failed(let message) = vault.phase {
      SettingsReadErrorCard(title: "Couldn't refresh your vault", message: message) {
        Task { await vault.refresh() }
      }
    }
    if logins.isEmpty && secrets.isEmpty {
      ADEEmptyStateView(symbol: "magnifyingglass", title: "No results", message: "Nothing saved matches “\(query)”.") {
        Button("Clear search") { query = "" }
          .buttonStyle(ADEKitButtonStyle())
      }
    }
    if !logins.isEmpty {
      ADESettingsSection("Logins", symbol: "person.badge.key", tint: .blue) {
        SettingsLazyRows(items: logins, id: \.id) { entry in
          NavigationLink {
            PasswordDetailPage(itemId: entry.id)
          } label: {
            SettingsIconRow(
              title: PasswordsDisplay.title(entry.login),
              hint: PasswordsDisplay.loginHint(entry.login),
              symbol: "globe",
              tint: .blue
            ) {
              HStack(spacing: 6) {
                if entry.login.totpUri.flatMap(PasswordTotp.parse) != nil {
                  Image(systemName: "clock.badge.checkmark")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(ADEColor.textMuted)
                    .accessibilityLabel("Has authenticator codes")
                }
                ADESettingsChevron()
              }
            }
          }
          .buttonStyle(ADEKitRowButtonStyle())
        }
      }
    }
    if !secrets.isEmpty {
      ADESettingsSection("Secrets", symbol: "curlybraces", tint: .violet) {
        SettingsLazyRows(items: secrets, id: \.id) { entry in
          NavigationLink {
            PasswordDetailPage(itemId: entry.id)
          } label: {
            SettingsIconRow(
              title: entry.secret.name,
              hint: PasswordsDisplay.projectLabel(entry.secret.projectScope),
              symbol: "curlybraces",
              tint: .violet,
              titleFont: .system(.subheadline, design: .monospaced).weight(.medium)
            ) {
              ADESettingsChevron()
            }
          }
          .buttonStyle(ADEKitRowButtonStyle())
        }
      }
    }
    if vault.unopenableCount > 0 {
      ADESettingsNotice(message: unopenableMessage, tone: .warn, actionTitle: "Retry", action: {
        Task { await vault.refresh() }
      })
    }
    vaultActivitySection
  }

  private var vaultActivitySection: some View {
    ADESettingsSection("Vault", symbol: "lock.shield", tint: .slate) {
      ADESettingsRows {
        NavigationLink {
          PasswordsKeyActivityPage()
        } label: {
          SettingsIconRow(
            title: "Key access activity",
            hint: "Devices and computers that unlocked your vault",
            symbol: "clock.arrow.circlepath",
            tint: .slate
          ) {
            ADESettingsChevron()
          }
        }
        .buttonStyle(ADEKitRowButtonStyle())
      }
    }
  }

  private func matches(_ needle: String, login: PasswordItemSecret.PasswordLogin) -> Bool {
    login.title.localizedCaseInsensitiveContains(needle)
      || login.username.localizedCaseInsensitiveContains(needle)
      || login.origins.contains { PasswordsDisplay.site($0).localizedCaseInsensitiveContains(needle) }
  }

  private func matches(_ needle: String, secret: PasswordItemSecret.PasswordSecret) -> Bool {
    secret.name.localizedCaseInsensitiveContains(needle)
      || secret.projectScope?.localizedCaseInsensitiveContains(needle) == true
  }
}

enum PasswordsDisplay {
  /// `https://github.com` reads as `github.com`.
  static func site(_ origin: String) -> String {
    URL(string: origin)?.host ?? origin
  }

  static func title(_ login: PasswordItemSecret.PasswordLogin) -> String {
    if !login.title.isEmpty { return login.title }
    return login.origins.first.map(site) ?? "Login"
  }

  static func loginHint(_ login: PasswordItemSecret.PasswordLogin) -> String {
    let sites = login.origins.map(site)
    let shownSites = sites.prefix(2).joined(separator: ", ") + (sites.count > 2 ? " +\(sites.count - 2)" : "")
    return [login.username, shownSites].filter { !$0.isEmpty }.joined(separator: " · ")
  }

  /// "Every project", or a project's repository (owner/name) or folder name.
  static func projectLabel(_ scope: String?) -> String {
    guard let scope, !scope.isEmpty else { return "Every project" }
    if scope.hasPrefix("repo:") {
      let path = scope.dropFirst("repo:".count)
      if let slash = path.firstIndex(of: "/") { return String(path[path.index(after: slash)...]) }
      return String(path)
    }
    if scope.hasPrefix("path:") {
      return (String(scope.dropFirst("path:".count)) as NSString).lastPathComponent
    }
    return scope
  }
}

// MARK: - Detail

struct PasswordDetailPage: View {
  let itemId: String
  @ObservedObject private var vault = PasswordsVault.shared
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.dismiss) private var dismiss
  /// Face ID / passcode passed once for this appearance of the page.
  @State private var unlocked = false
  @State private var revealed = false
  @State private var copied: String?
  @State private var unlockProblem: String?
  @State private var editingItem: PasswordsVaultItem?
  @State private var confirmDelete = false
  @State private var deleteRevision: String?
  @State private var deleting = false
  @State private var deleteError: String?

  private var item: PasswordsVaultItem? { vault.items.first { $0.id == itemId } }

  var body: some View {
    Group {
      if let item {
        switch item.secret {
        case .login(let login):
          ADESettingsPage(title: PasswordsDisplay.title(login)) {
            loginContent(login)
            manageSection(item)
          }
        case .secret(let secret):
          ADESettingsPage(title: secret.name) {
            secretContent(secret)
            manageSection(item)
          }
        }
      } else {
        ADESettingsPage(title: "Passwords") {
          ADEEmptyStateView(symbol: "key.slash", title: "Not available", message: "This item is no longer on this \(UIDevice.current.model).")
        }
      }
    }
    .sheet(item: $editingItem) { editing in
      PasswordEditorSheet(mode: .edit(editing))
    }
    .confirmationDialog("Delete this saved item?", isPresented: $confirmDelete, titleVisibility: .visible) {
      Button("Delete", role: .destructive) { performDelete() }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text("It will be removed from your \(Brand.name) vault on every device.")
    }
    .onAppear { lock() }
    .onDisappear { lock() }
    // The app switcher's snapshot never shows a revealed value. Not on
    // `.inactive`: the Face ID sheet itself makes the scene inactive.
    .onChange(of: scenePhase) { _, phase in
      if phase == .background { lock() }
    }
  }

  @ViewBuilder
  private func manageSection(_ current: PasswordsVaultItem) -> some View {
    if let deleteError {
      ADESettingsNotice(message: deleteError, tone: .warn)
    }
    ADESettingsRows {
      Button {
        Task {
          guard await unlock() else { return }
          editingItem = current
        }
      } label: {
        SettingsIconRow("Edit", symbol: "pencil", tint: .accent, titleColor: ADEColor.accentText)
      }
      .buttonStyle(ADEKitRowButtonStyle())
      Button {
        let rev = current.revision
        Task {
          guard await unlock() else { return }
          deleteRevision = rev
          confirmDelete = true
        }
      } label: {
        SettingsIconRow(deleting ? "Deleting…" : "Delete", symbol: "trash", tint: .red, titleColor: ADEColor.dangerText)
      }
      .buttonStyle(ADEKitRowButtonStyle())
      .disabled(deleting)
    }
  }

  private func performDelete() {
    guard !deleting else { return }
    let expectedRev = deleteRevision
    deleting = true
    deleteError = nil
    Task {
      defer { deleting = false }
      do {
        try await vault.delete(id: itemId, expectedRevision: expectedRev)
        dismiss()
      } catch {
        deleteError = error.localizedDescription
      }
    }
  }

  private func lock() {
    unlocked = false
    revealed = false
    unlockProblem = nil
    editingItem = nil
    confirmDelete = false
    deleteRevision = nil
  }

  // MARK: Login

  @ViewBuilder
  private func loginContent(_ login: PasswordItemSecret.PasswordLogin) -> some View {
    ADESettingsSection("Sign-in", symbol: "person.badge.key", tint: .blue) {
      ADESettingsRows {
        credentialRow("Username", symbol: "person", tint: .blue) {
          if login.username.isEmpty {
            Text("None saved")
          } else {
            Text(login.username)
              .lineLimit(2)
              .truncationMode(.middle)
              .textSelection(.enabled)
          }
        } actions: {
          if !login.username.isEmpty {
            copyButton(field: "username", label: "Copy username", needsUnlock: false) { login.username }
          }
        }
        secretValueRow(title: "Password", field: "password", value: login.password)
        if let params = login.totpUri.flatMap(PasswordTotp.parse) {
          authenticatorRow(params)
        }
      }
    }
    if let unlockProblem {
      ADESettingsNotice(message: unlockProblem, tone: .warn)
    }
    if !login.origins.isEmpty {
      ADESettingsSection("Sites", symbol: "globe", tint: .slate) {
        ADESettingsRows {
          ForEach(login.origins, id: \.self) { origin in
            let site = PasswordsDisplay.site(origin)
            SettingsIconRow(site, hint: origin == "https://\(site)" ? nil : origin, symbol: "globe")
          }
        }
      }
    }
    notesSection(login.notes)
  }

  // MARK: Secret

  @ViewBuilder
  private func secretContent(_ secret: PasswordItemSecret.PasswordSecret) -> some View {
    ADESettingsSection("Secret", symbol: "curlybraces", tint: .violet) {
      ADESettingsRows {
        credentialRow("Name", symbol: "curlybraces", tint: .violet) {
          Text(secret.name)
            .font(.system(.subheadline, design: .monospaced).weight(.medium))
            .fixedSize(horizontal: false, vertical: true)
        } actions: {
          copyButton(field: "name", label: "Copy name", needsUnlock: false) { secret.name }
        }
        secretValueRow(title: "Value", field: "value", value: secret.value)
        SettingsIconRow("Project", hint: PasswordsDisplay.projectLabel(secret.projectScope), symbol: "folder")
          .accessibilityElement(children: .combine)
      }
    }
    if let unlockProblem {
      ADESettingsNotice(message: unlockProblem, tone: .warn)
    }
    notesSection(secret.notes)
  }

  // MARK: Pieces

  private func credentialRow<Value: View, Actions: View>(
    _ title: String, symbol: String, tint: ADESettingsTint,
    @ViewBuilder value: () -> Value, @ViewBuilder actions: () -> Actions
  ) -> some View {
    HStack(spacing: 12) {
      ADESettingsIconTile(symbol: symbol, tint: tint, size: 36)
      VStack(alignment: .leading, spacing: 3) {
        Text(title)
          .font(.subheadline.weight(.medium))
          .foregroundStyle(ADEColor.textPrimary)
        value()
          .font(.subheadline)
          .foregroundStyle(ADEColor.textSecondary)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      HStack(spacing: 2) { actions() }
        .fixedSize()
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 10)
  }

  /// Keep the revealed value on a full line so long keys wrap below both controls.
  private func secretValueRow(title: String, field: String, value: String) -> some View {
    let shown = revealed && unlocked
    return VStack(alignment: .leading, spacing: 0) {
      credentialRow(title, symbol: "key", tint: .accent) {
        if value.isEmpty {
          Text("None saved")
        } else if !shown {
          Text(String(repeating: "•", count: 10))
            .font(.adeMono(14))
            .lineLimit(1)
            .accessibilityLabel("\(title) hidden")
        }
      } actions: {
        if !value.isEmpty {
          Button {
            if revealed {
              revealed = false
            } else {
              Task { if await unlock() { revealed = true } }
            }
          } label: {
            actionGlyph(shown ? "eye.slash" : "eye")
          }
          .buttonStyle(.plain)
          .accessibilityLabel(shown ? "Hide \(title.lowercased())" : "Reveal \(title.lowercased())")
          copyButton(field: field, label: "Copy \(title.lowercased())", needsUnlock: true) { value }
        }
      }
      if shown {
        Text(value)
          .font(.system(.subheadline, design: .monospaced))
          .foregroundStyle(ADEColor.textPrimary)
          .textSelection(.enabled)
          .fixedSize(horizontal: false, vertical: true)
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(12)
          .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
          .padding(.horizontal, ADEKit.inset)
          .padding(.bottom, ADEKit.inset)
      }
    }
  }

  private func authenticatorRow(_ params: PasswordTotpParams) -> some View {
    credentialRow("Authenticator code", symbol: "clock.badge.checkmark", tint: .teal) {
      if unlocked {
        // Ticks only while a code is on screen.
        TimelineView(.periodic(from: .now, by: 1)) { context in
          let current = PasswordTotp.code(params, at: context.date)
          HStack(spacing: 8) {
            Text(PasswordsDisplay.groupedCode(current.code))
              .font(.adeMono(16, weight: .semibold))
              .foregroundStyle(ADEColor.textPrimary)
              .lineLimit(1)
              .minimumScaleFactor(0.8)
            Text("\(current.secondsLeft)s")
              .font(.system(size: 12, weight: .medium).monospacedDigit())
              .foregroundStyle(current.secondsLeft <= 5 ? ADEColor.warningText : ADEColor.textSecondary)
              .frame(minWidth: 26, alignment: .trailing)
              .accessibilityLabel("\(current.secondsLeft) seconds left")
          }
        }
      }
    } actions: {
      if !unlocked {
        Button("Show") { Task { _ = await unlock() } }
          .buttonStyle(ADEKitButtonStyle())
      }
      copyButton(field: "code", label: "Copy code", needsUnlock: true) {
        PasswordTotp.code(params).code
      }
    }
  }

  @ViewBuilder
  private func notesSection(_ notes: String) -> some View {
    let trimmed = notes.trimmingCharacters(in: .whitespacesAndNewlines)
    if !trimmed.isEmpty {
      ADESettingsSection("Notes", symbol: "note.text", tint: .slate) {
        ADESettingsRows {
          if unlocked {
            Text(trimmed)
              .font(.system(size: 14))
              .foregroundStyle(ADEColor.textSecondary)
              .textSelection(.enabled)
              .frame(maxWidth: .infinity, alignment: .leading)
              .padding(.horizontal, ADEKit.inset)
              .padding(.vertical, 12)
          } else {
            SettingsIconRow(title: "Hidden", hint: "Reveal the password or code to show notes.", symbol: "lock") {
              Button("Show") { Task { _ = await unlock() } }
                .buttonStyle(ADEKitButtonStyle())
            }
          }
        }
      }
    }
  }

  private func actionGlyph(_ symbol: String, tint: Color = ADEColor.accentText) -> some View {
    Image(systemName: symbol)
      .font(.system(size: 16, weight: .semibold))
      .foregroundStyle(tint)
      .frame(width: 36, height: 36)
      .background(tint.opacity(0.09), in: Circle())
      .frame(width: 44, height: 44)
      .contentShape(Rectangle())
  }

  private func copyButton(field: String, label: String, needsUnlock: Bool, value: @escaping () -> String) -> some View {
    Button {
      Task {
        if needsUnlock, !(await unlock()) { return }
        PasswordsPasteboard.copy(value())
        copied = field
        try? await Task.sleep(nanoseconds: 1_500_000_000)
        if copied == field { copied = nil }
      }
    } label: {
      actionGlyph(
        copied == field ? "checkmark" : "doc.on.doc",
        tint: copied == field ? ADEColor.successText : ADEColor.accentText
      )
    }
    .buttonStyle(.plain)
    .accessibilityLabel(copied == field ? "Copied. Clears in 90 seconds." : label)
  }

  /// Face ID, Touch ID or the passcode, once per appearance of the page.
  private func unlock() async -> Bool {
    if unlocked { return true }
    switch await PasswordsUnlock.authenticate(reason: "Show and copy your saved passwords.") {
    case .passed:
      unlocked = true
      unlockProblem = nil
      return true
    case .cancelled:
      return false
    case .unavailable:
      unlockProblem = "Set a passcode on this \(UIDevice.current.model) to reveal and copy passwords."
      return false
    }
  }
}

extension PasswordsDisplay {
  /// `123456` reads as `123 456`.
  static func groupedCode(_ code: String) -> String {
    guard code.count == 6 || code.count == 8 else { return code }
    let half = code.index(code.startIndex, offsetBy: code.count / 2)
    return "\(code[..<half]) \(code[half...])"
  }
}

// MARK: - Create / Edit sheet

private struct PasswordEditorSheet: View {
  enum Mode {
    case newLogin
    case newSecret
    case edit(PasswordsVaultItem)
  }

  let mode: Mode
  @ObservedObject private var vault = PasswordsVault.shared
  @ObservedObject private var accountProjects = AccountProjectStore.shared
  @Environment(\.dismiss) private var dismiss

  @State private var isSecret: Bool
  @State private var titleText: String
  @State private var siteText: String
  @State private var usernameText: String
  @State private var passwordText: String
  @State private var totpText: String
  @State private var scopeText: String
  @State private var notesText: String
  @State private var saving = false
  @State private var errorMessage: String?

  private var existingId: String? {
    if case .edit(let item) = mode { return item.id }
    return nil
  }

  private var existingRevision: String? {
    if case .edit(let item) = mode { return item.revision }
    return nil
  }

  /// Canonical project options for the secret scope picker, preserving any
  /// existing non-listed scope on edit so unrelated edits never wipe it.
  private var projectScopeOptions: [(key: String, label: String)] {
    var options: [(key: String, label: String)] = [("", "Every project")]
    var seen: Set<String> = [""]
    let sorted = accountProjects.liveProjects.sorted {
      $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending
    }
    for project in sorted {
      let key = project.repoKey
      if seen.insert(key).inserted {
        options.append((key, project.name))
      }
    }
    let current = scopeText.trimmingCharacters(in: .whitespacesAndNewlines)
    if !current.isEmpty, !seen.contains(current) {
      options.append((current, PasswordsDisplay.projectLabel(current)))
    }
    return options
  }

  private var sheetTitle: String {
    switch mode {
    case .newLogin: return "New login"
    case .newSecret: return "New secret"
    case .edit(let item):
      switch item.secret {
      case .login: return "Edit login"
      case .secret: return "Edit secret"
      }
    }
  }

  init(mode: Mode) {
    self.mode = mode
    var initialIsSecret = false
    var initialTitle = ""
    var initialSite = ""
    var initialUsername = ""
    var initialPassword = ""
    var initialTotp = ""
    var initialScope = ""
    var initialNotes = ""
    switch mode {
    case .newLogin:
      break
    case .newSecret:
      initialIsSecret = true
    case .edit(let item):
      switch item.secret {
      case .login(let login):
        initialTitle = login.title
        initialSite = login.origins.joined(separator: ", ")
        initialUsername = login.username
        initialPassword = login.password
        initialTotp = login.totpUri ?? ""
        initialNotes = login.notes
      case .secret(let secret):
        initialIsSecret = true
        initialTitle = secret.name
        initialPassword = secret.value
        initialScope = secret.projectScope ?? ""
        initialNotes = secret.notes
      }
    }
    _isSecret = State(initialValue: initialIsSecret)
    _titleText = State(initialValue: initialTitle)
    _siteText = State(initialValue: initialSite)
    _usernameText = State(initialValue: initialUsername)
    _passwordText = State(initialValue: initialPassword)
    _totpText = State(initialValue: initialTotp)
    _scopeText = State(initialValue: initialScope)
    _notesText = State(initialValue: initialNotes)
  }

  private var canSave: Bool {
    if saving { return false }
    if isSecret {
      return !titleText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        && !passwordText.isEmpty
    }
    return (!titleText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      || !siteText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      && !passwordText.isEmpty
  }

  var body: some View {
    NavigationStack {
      Form {
        if let errorMessage {
          Section {
            Text(errorMessage)
              .font(.system(size: 13))
              .foregroundStyle(ADEColor.dangerText)
          }
        }
        if isSecret {
          Section("Secret") {
            TextField("Name (e.g. OPENAI_API_KEY)", text: $titleText)
              .font(.system(.body, design: .monospaced))
              .textInputAutocapitalization(.never)
              .autocorrectionDisabled()
            SecureField("Value", text: $passwordText)
              .font(.system(.body, design: .monospaced))
              .textInputAutocapitalization(.never)
              .autocorrectionDisabled()
            Picker("Project", selection: $scopeText) {
              ForEach(projectScopeOptions, id: \.key) { option in
                Text(option.label).tag(option.key)
              }
            }
          }
        } else {
          Section("Login") {
            TextField("Title", text: $titleText)
            TextField("Website (e.g. https://github.com)", text: $siteText)
              .textInputAutocapitalization(.never)
              .autocorrectionDisabled()
              .keyboardType(.URL)
            TextField("Username or email", text: $usernameText)
              .textInputAutocapitalization(.never)
              .autocorrectionDisabled()
            SecureField("Password", text: $passwordText)
              .textInputAutocapitalization(.never)
              .autocorrectionDisabled()
            SecureField("Authenticator secret or otpauth:// (optional)", text: $totpText)
              .textInputAutocapitalization(.never)
              .autocorrectionDisabled()
          }
        }
        Section("Notes") {
          TextField("Optional notes", text: $notesText, axis: .vertical)
            .lineLimit(3...6)
        }
      }
      .scrollContentBackground(.hidden)
      .contentMargins(.bottom, 36, for: .scrollContent)
      .frame(maxWidth: ADESettingsPageLayout.readingWidth)
      .frame(maxWidth: .infinity)
      .adeAtmosphericBackground(.subtle)
      .navigationTitle(sheetTitle)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Cancel") { dismiss() }
            .disabled(saving)
        }
        ToolbarItem(placement: .confirmationAction) {
          Button(saving ? "Saving…" : "Save") { saveItem() }
            .disabled(!canSave)
        }
      }
    }
  }

  private func saveItem() {
    guard canSave else { return }
    errorMessage = nil
    let secret: PasswordItemSecret
    if isSecret {
      let cleanName = titleText.trimmingCharacters(in: .whitespacesAndNewlines)
      guard PasswordsNormalizer.isValidSecretName(cleanName) else {
        errorMessage = PasswordsNormalizer.secretNameRule
        return
      }
      let cleanScope = scopeText.trimmingCharacters(in: .whitespacesAndNewlines)
      secret = .secret(.init(
        name: cleanName,
        value: passwordText,
        projectScope: cleanScope.isEmpty ? nil : cleanScope,
        notes: notesText
      ))
    } else {
      let rawSites = siteText
        .split(separator: ",")
        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        .filter { !$0.isEmpty }
      var origins: [String] = []
      var seenOrigins: Set<String> = []
      for raw in rawSites {
        guard let normalized = PasswordsNormalizer.normalizeOrigin(raw) else {
          errorMessage = "Enter a valid website like https://github.com or github.com."
          return
        }
        if seenOrigins.insert(normalized).inserted {
          origins.append(normalized)
        }
      }
      let cleanTotp = totpText.trimmingCharacters(in: .whitespacesAndNewlines)
      secret = .login(.init(
        title: titleText.trimmingCharacters(in: .whitespacesAndNewlines),
        origins: origins,
        username: usernameText.trimmingCharacters(in: .whitespacesAndNewlines),
        password: passwordText,
        notes: notesText,
        totpUri: cleanTotp.isEmpty ? nil : cleanTotp
      ))
    }
    saving = true
    let expectedRev = existingRevision
    Task {
      defer { saving = false }
      do {
        _ = try await vault.save(id: existingId, expectedRevision: expectedRev, secret: secret)
        dismiss()
      } catch {
        errorMessage = error.localizedDescription
      }
    }
  }
}

// MARK: - Key access activity

private struct PasswordsKeyActivityPage: View {
  @ObservedObject private var vault = PasswordsVault.shared

  var body: some View {
    ADESettingsPage(title: "Key access activity") {
      if let error = vault.keyReleasesError {
        SettingsReadErrorCard(title: "Key access activity unavailable", message: error) {
          Task { await vault.refreshKeyReleases() }
        }
      }
      if !vault.keyReleases.isEmpty {
        activityRows
      } else if vault.isLoadingKeyReleases {
        ADELoadingStateView(title: "Loading key activity…").adeKitCard(padding: nil)
      } else if vault.keyReleasesError == nil {
        ADEEmptyStateView(
          symbol: "key.viewfinder",
          title: "No key activity yet",
          message: "When a computer, phone, or \(Brand.cloudName) machine unlocks your vault, it appears here."
        )
      }
    }
    .refreshable { await vault.refreshKeyReleases() }
    .task { await vault.refreshKeyReleases() }
  }

  private var activityRows: some View {
    ADESettingsSection("Recent key releases", symbol: "key.viewfinder", tint: .blue) {
      SettingsLazyRows(items: vault.keyReleases, id: \.id) { release in
        SettingsIconRow(
          title: Self.kindLabel(release.machineKind),
          hint: Self.deviceLabel(release.deviceId),
          symbol: Self.kindSymbol(release.machineKind),
          tint: .slate,
          hintFont: .system(.footnote, design: .monospaced)
        ) {
          Text(Self.relativeTime(release.at))
            .font(.footnote.monospacedDigit())
            .foregroundStyle(ADEColor.textSecondary)
        }
      }
    }
  }

  private static func kindLabel(_ kind: String) -> String {
    switch kind.lowercased() {
    case "desktop": return "Computer"
    case "phone": return "Phone"
    case "cloud": return Brand.cloudName
    case "web": return "Web"
    case "cli": return "CLI"
    default: return kind.capitalized
    }
  }

  private static func kindSymbol(_ kind: String) -> String {
    switch kind.lowercased() {
    case "desktop": return "desktopcomputer"
    case "phone": return "iphone"
    case "cloud": return "cloud"
    case "web": return "globe"
    case "cli": return "terminal"
    default: return "key"
    }
  }

  private static func deviceLabel(_ id: String) -> String {
    guard id.count > 16 else { return id }
    return "\(id.prefix(8))…\(id.suffix(6))"
  }

  private static let fractionalISOFormatter: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f
  }()

  private static let standardISOFormatter = ISO8601DateFormatter()

  private static let relativeDateFormatter: RelativeDateTimeFormatter = {
    let f = RelativeDateTimeFormatter()
    f.unitsStyle = .abbreviated
    return f
  }()

  private static func relativeTime(_ iso: String) -> String {
    let date = fractionalISOFormatter.date(from: iso) ?? standardISOFormatter.date(from: iso)
    guard let date else { return iso }
    return relativeDateFormatter.localizedString(for: date, relativeTo: Date())
  }
}

// MARK: - Device owner check and pasteboard

@MainActor
enum PasswordsUnlock {
  enum Outcome { case passed, cancelled, unavailable }

  static func authenticate(reason: String) async -> Outcome {
#if DEBUG
    if PasswordsVault.shared.isPreviewSeeded { return .passed }
#endif
    let context = LAContext()
    var error: NSError?
    guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else { return .unavailable }
    do {
      return try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) ? .passed : .cancelled
    } catch {
      return .cancelled
    }
  }
}

enum PasswordsPasteboard {
  /// This device only (never Handoff's universal clipboard), gone after 90 s.
  static func copy(_ value: String) {
    UIPasteboard.general.setItems(
      [[UTType.utf8PlainText.identifier: value]],
      options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(90)]
    )
  }
}

// MARK: - Fixture screens

#if DEBUG
/// `-adePreviewScreen passwords | password-detail`: the list and a login's
/// detail over made-up items. No relay, no Keychain; Reveal needs no Face ID.
struct PasswordsPreviewHost: View {
  let detail: Bool
  @State private var seeded = false

  var body: some View {
    NavigationStack {
      if seeded {
        if detail {
          PasswordDetailPage(itemId: "preview-github")
        } else {
          PasswordsListPage()
        }
      } else {
        ADEColor.pageBackground.ignoresSafeArea()
      }
    }
    .task {
      PasswordsVault.shared.seedPreview(PasswordsPreviewData.items)
      seeded = true
    }
  }
}

enum PasswordsPreviewData {
  static let items: [PasswordsVaultItem] = [
    PasswordsVaultItem(id: "preview-github", secret: .login(.init(
      title: "GitHub",
      origins: ["https://github.com"],
      username: "sam-rivera",
      password: "fixture-Pa55word-not-real",
      notes: "Recovery codes are in the safe.",
      totpUri: "otpauth://totp/GitHub:sam-rivera?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=GitHub" // gitleaks:allow (RFC 6238 test key)
    ))),
    PasswordsVaultItem(id: "preview-vercel", secret: .login(.init(
      title: "Vercel",
      origins: ["https://vercel.com", "https://vercel.app"],
      username: "sam.rivera@example.com",
      password: "fixture-vercel-not-real",
      notes: "",
      totpUri: nil
    ))),
    PasswordsVaultItem(id: "preview-staging", secret: .login(.init(
      title: "",
      origins: ["http://localhost:3000"],
      username: "admin",
      password: "fixture-local-not-real",
      notes: "",
      totpUri: nil
    ))),
    PasswordsVaultItem(id: "preview-openai", secret: .secret(.init(
      name: "OPENAI_API_KEY",
      value: "sk-fixture-not-a-real-key",
      projectScope: nil,
      notes: ""
    ))),
    PasswordsVaultItem(id: "preview-stripe", secret: .secret(.init(
      name: "STRIPE_SECRET_KEY",
      value: "sk_test_fixture_not_real",
      projectScope: "github.com/sam-rivera/storefront",
      notes: "Test mode only."
    ))),
  ]
}
#endif
