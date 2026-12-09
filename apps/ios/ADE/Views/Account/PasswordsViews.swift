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
    .searchable(text: $query, prompt: "Search logins and secrets")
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
      PasswordsEmptyState(
        title: "Sign in to see them",
        message: "Your logins and secrets live on your \(Brand.name) account. Sign in on this \(UIDevice.current.model) to read them here."
      )
    } else {
      switch vault.phase {
      case .inactive:
        ADESettingsRows { ADESettingsLoadingRow(title: "Opening Passwords & Secrets…") }
      case .loading where vault.items.isEmpty:
        ADESettingsRows { ADESettingsLoadingRow(title: "Opening Passwords & Secrets…") }
      case .notSetUp:
        PasswordsEmptyState(
          title: "Nothing here yet",
          message: "Save logins and API secrets to your \(Brand.name) vault. They encrypt on this \(UIDevice.current.model) and sync to every computer.",
          actionTitle: "Add login",
          retry: { addDraft = .login }
        )
        vaultActivitySection
      case .failed(let message) where vault.items.isEmpty:
        PasswordsEmptyState(title: "Couldn't open Passwords & Secrets", message: message, retry: { Task { await vault.refresh() } })
      default:
        lists
      }
    }
  }

  @ViewBuilder
  private var lists: some View {
    let logins = vault.logins.filter { matches(login: $0.login) }
    let secrets = vault.secrets.filter { matches(secret: $0.secret) }
    if case .failed(let message) = vault.phase {
      ADESettingsNotice(message: message, tone: .warn)
    }
    if logins.isEmpty && secrets.isEmpty {
      PasswordsEmptyState(title: "No results", message: "Nothing saved matches “\(query)”.")
    }
    if !logins.isEmpty {
      ADESettingsSection("Logins", symbol: "person.badge.key", tint: .blue) {
        ADESettingsRows {
          ForEach(logins, id: \.id) { entry in
            NavigationLink {
              PasswordDetailPage(itemId: entry.id)
            } label: {
              ADESettingsRow(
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
    }
    if !secrets.isEmpty {
      ADESettingsSection("Secrets", symbol: "curlybraces", tint: .violet) {
        ADESettingsRows {
          ForEach(secrets, id: \.id) { entry in
            NavigationLink {
              PasswordDetailPage(itemId: entry.id)
            } label: {
              ADESettingsRow(
                title: entry.secret.name,
                hint: PasswordsDisplay.projectLabel(entry.secret.projectScope),
                symbol: "curlybraces",
                tint: .violet
              ) {
                ADESettingsChevron()
              }
            }
            .buttonStyle(ADEKitRowButtonStyle())
          }
        }
      }
    }
    if vault.unopenableCount > 0 {
      Text(vault.unopenableCount == 1
        ? "1 saved item couldn't be opened on this \(UIDevice.current.model)."
        : "\(vault.unopenableCount) saved items couldn't be opened on this \(UIDevice.current.model).")
        .font(.system(size: 12.5))
        .foregroundStyle(ADEColor.textMuted)
    }
    vaultActivitySection
  }

  private var vaultActivitySection: some View {
    ADESettingsSection("Vault", symbol: "lock.shield", tint: .slate) {
      ADESettingsRows {
        NavigationLink {
          PasswordsKeyActivityPage()
        } label: {
          ADESettingsRow(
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

  private func matches(login: PasswordItemSecret.PasswordLogin) -> Bool {
    let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !needle.isEmpty else { return true }
    return ([login.title, login.username] + login.origins.map(PasswordsDisplay.site))
      .contains { $0.localizedCaseInsensitiveContains(needle) }
  }

  private func matches(secret: PasswordItemSecret.PasswordSecret) -> Bool {
    let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !needle.isEmpty else { return true }
    return [secret.name, secret.projectScope ?? ""].contains { $0.localizedCaseInsensitiveContains(needle) }
  }
}

private struct PasswordsEmptyState: View {
  let title: String
  let message: String
  var actionTitle: String = "Try again"
  var retry: (() -> Void)?

  var body: some View {
    VStack(spacing: 10) {
      Image(systemName: "key")
        .font(.system(size: 24, weight: .medium))
        .foregroundStyle(ADEColor.textMuted)
        .frame(width: 56, height: 56)
        .background(ADEKit.track, in: Circle())
        .accessibilityHidden(true)
      Text(title)
        .font(.system(size: 17, weight: .semibold))
        .foregroundStyle(ADEColor.textPrimary)
      Text(message)
        .font(.system(size: 14))
        .foregroundStyle(ADEColor.textSecondary)
        .multilineTextAlignment(.center)
        .fixedSize(horizontal: false, vertical: true)
      if let retry {
        Button(actionTitle, action: retry)
          .buttonStyle(ADEKitButtonStyle())
          .padding(.top, 2)
      }
    }
    .padding(.horizontal, 22)
    .padding(.vertical, 24)
    .frame(maxWidth: .infinity)
    .adeKitCard(padding: nil)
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
          PasswordsEmptyState(title: "Not available", message: "This item is no longer on this \(UIDevice.current.model).")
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
      ADESettingsActionRow(title: "Edit", symbol: "pencil") {
        Task {
          guard await unlock() else { return }
          editingItem = current
        }
      }
      ADESettingsActionRow(
        title: deleting ? "Deleting…" : "Delete",
        symbol: "trash",
        destructive: true
      ) {
        let rev = current.revision
        Task {
          guard await unlock() else { return }
          deleteRevision = rev
          confirmDelete = true
        }
      }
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
        ADESettingsRow(title: "Username", hint: login.username.isEmpty ? "None saved" : nil, sizesControlFirst: false) {
          if !login.username.isEmpty {
            HStack(spacing: 10) {
              Text(login.username)
                .font(.system(size: 14))
                .foregroundStyle(ADEColor.textSecondary)
                .lineLimit(1)
                .truncationMode(.middle)
                .textSelection(.enabled)
              copyButton(field: "username", label: "Copy username", needsUnlock: false) { login.username }
            }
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
            ADESettingsRow(PasswordsDisplay.site(origin), hint: origin == "https://\(PasswordsDisplay.site(origin))" ? nil : origin)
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
        ADESettingsRow(title: "Name", sizesControlFirst: false) {
          HStack(spacing: 10) {
            Text(secret.name)
              .font(.adeMono(12.5))
              .foregroundStyle(ADEColor.textSecondary)
              .lineLimit(1)
              .truncationMode(.middle)
            copyButton(field: "name", label: "Copy name", needsUnlock: false) { secret.name }
          }
        }
        secretValueRow(title: "Value", field: "value", value: secret.value)
        ADESettingsValueRow(title: "Project", value: PasswordsDisplay.projectLabel(secret.projectScope))
      }
    }
    if let unlockProblem {
      ADESettingsNotice(message: unlockProblem, tone: .warn)
    }
    notesSection(secret.notes)
  }

  // MARK: Pieces

  /// A hidden value shows dots beside its title; revealed, it gets its own
  /// line under the row, so a long value never squeezes the title.
  private func secretValueRow(title: String, field: String, value: String) -> some View {
    let shown = revealed && unlocked
    return VStack(alignment: .leading, spacing: 0) {
      ADESettingsRow(title: title, hint: value.isEmpty ? "None saved" : nil, sizesControlFirst: false) {
        if !value.isEmpty {
          HStack(spacing: 10) {
            if !shown {
              Text(String(repeating: "•", count: 10))
                .font(.adeMono(13))
                .foregroundStyle(ADEColor.textSecondary)
                .lineLimit(1)
                .accessibilityLabel("\(title) hidden")
            }
            Button {
              if revealed {
                revealed = false
              } else {
                Task { if await unlock() { revealed = true } }
              }
            } label: {
              Image(systemName: shown ? "eye.slash" : "eye")
                .font(.system(size: 13, weight: .semibold))
                .frame(width: 28, height: 28)
                .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .accessibilityLabel(shown ? "Hide \(title.lowercased())" : "Reveal \(title.lowercased())")
            copyButton(field: field, label: "Copy \(title.lowercased())", needsUnlock: true) { value }
          }
        }
      }
      if shown {
        Text(value)
          .font(.adeMono(14))
          .foregroundStyle(ADEColor.textPrimary)
          .textSelection(.enabled)
          .fixedSize(horizontal: false, vertical: true)
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(.horizontal, ADEKit.inset)
          .padding(.bottom, 12)
      }
    }
  }

  @ViewBuilder
  private func authenticatorRow(_ params: PasswordTotpParams) -> some View {
    ADESettingsRow(title: "Authenticator code", sizesControlFirst: false) {
      HStack(spacing: 10) {
        if unlocked {
          // Ticks only while a code is on screen.
          TimelineView(.periodic(from: .now, by: 1)) { context in
            let current = PasswordTotp.code(params, at: context.date)
            HStack(spacing: 8) {
              Text(PasswordsDisplay.groupedCode(current.code))
                .font(.adeMono(16, weight: .semibold))
                .foregroundStyle(ADEColor.textPrimary)
                .monospacedDigit()
              Text("\(current.secondsLeft)s")
                .font(.system(size: 12, weight: .medium).monospacedDigit())
                .foregroundStyle(current.secondsLeft <= 5 ? ADEColor.warning : ADEColor.textMuted)
                .frame(minWidth: 26, alignment: .trailing)
                .accessibilityLabel("\(current.secondsLeft) seconds left")
            }
          }
        } else {
          Button {
            Task { _ = await unlock() }
          } label: {
            Text("Show")
          }
          .buttonStyle(ADEKitButtonStyle())
        }
        copyButton(field: "code", label: "Copy code", needsUnlock: true) {
          PasswordTotp.code(params).code
        }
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
            ADESettingsRow(title: "Hidden", hint: "Reveal the password or code to show notes.") {
              Button("Show") { Task { _ = await unlock() } }
                .buttonStyle(ADEKitButtonStyle())
            }
          }
        }
      }
    }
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
      Image(systemName: copied == field ? "checkmark" : "doc.on.doc")
        .font(.system(size: 13, weight: .semibold))
        .frame(width: 28, height: 28)
        .contentShape(Rectangle())
    }
    .buttonStyle(.borderless)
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
              .foregroundStyle(ADEColor.danger)
          }
        }
        if isSecret {
          Section("Secret") {
            TextField("Name (e.g. OPENAI_API_KEY)", text: $titleText)
              .textInputAutocapitalization(.never)
              .autocorrectionDisabled()
            SecureField("Value", text: $passwordText)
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
        ADESettingsNotice(message: error, tone: .warn)
      }
      if vault.isLoadingKeyReleases && vault.keyReleases.isEmpty {
        ADESettingsRows {
          ADESettingsLoadingRow(title: "Loading key activity…")
        }
      } else if vault.keyReleases.isEmpty {
        PasswordsEmptyState(
          title: "No key activity yet",
          message: "When a computer, phone, or \(Brand.cloudName) machine unlocks your vault, it appears here."
        )
      } else {
        ADESettingsSection("Recent key releases", symbol: "key.viewfinder", tint: .blue) {
          ADESettingsRows {
            ForEach(vault.keyReleases) { release in
              ADESettingsRow(
                title: Self.kindLabel(release.machineKind),
                hint: Self.deviceLabel(release.deviceId),
                symbol: Self.kindSymbol(release.machineKind),
                tint: .slate
              ) {
                Text(Self.relativeTime(release.at))
                  .font(.system(size: 13))
                  .foregroundStyle(ADEColor.textMuted)
              }
            }
          }
        }
      }
    }
    .refreshable { await vault.refreshKeyReleases() }
    .task { await vault.refreshKeyReleases() }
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
