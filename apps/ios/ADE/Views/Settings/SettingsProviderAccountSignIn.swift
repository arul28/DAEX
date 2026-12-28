import SwiftUI

/// Signs in a Claude or Codex provider account on the selected computer via
/// the private sign-in terminal (`ClaudeTerminalSignInSheet`), with an
/// optional API-key save path.
struct ProviderAccountSignInSheet: View {
  let account: ProviderAccount
  private let authHost: ProviderAccountsHost?
  let expectedEmail: String?
  let onKeySaved: (() -> Void)?
  let onDone: (String?) -> Void

  init(
    account: ProviderAccount,
    host: ProviderAccountsHost?,
    expectedEmail: String? = nil,
    onKeySaved: (() -> Void)? = nil,
    onDone: @escaping (String?) -> Void
  ) {
    self.account = account
    authHost = host
    self.expectedEmail = expectedEmail
    self.onKeySaved = onKeySaved
    self.onDone = onDone
  }

  private var machineName: String? {
    (authHost as? MachineConnection)?.hostName ?? (authHost as? SyncService)?.hostName
  }

  private var resolvedExpectedEmail: String? {
    nonEmptyTrimmed(expectedEmail) ?? nonEmptyTrimmed(account.account?.email)
  }

  @ViewBuilder var body: some View {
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
