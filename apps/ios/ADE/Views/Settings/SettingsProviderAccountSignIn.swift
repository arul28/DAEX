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
  @State private var problem: String?
  /// Antigravity runs on the saved key now.
  @State private var connected = false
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

  private var isAntigravity: Bool { provider == "antigravity" }

  var body: some View {
    NavigationStack {
      Form {
        if saved, isAntigravity {
          AntigravityConnectProgress(method: .geminiKey, host: host, connected: $connected) {
            saved = false
          }
        } else if saved {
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
            Text(isAntigravity
              ? "Antigravity uses one Gemini API key on each computer. This key replaces the one saved there. Google bills your Gemini API account."
              : "Saves a key for \(workProviderSignInLabel(provider)) on the selected computer.")
          }
          if isAntigravity {
            Section {
              Link("Get a key", destination: geminiApiKeyPage)
              Button("Use the key already saved there") { saved = true }.disabled(busy)
            }
          }
          if let problem { Text(problem).foregroundStyle(ADEColor.danger) }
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
          ToolbarItem(placement: .confirmationAction) {
            Button(isAntigravity && !connected ? "Close" : "Done") {
              dismiss()
              if !isAntigravity || connected { onSaved() }
            }
          }
        }
      }
    }
    .onAppear { keyFocused = true }
    .interactiveDismissDisabled(busy || saved)
  }

  private func save() async {
    guard !busy, let spec = Self.specs[provider], let value = nonEmptyTrimmed(key) else { return }
    busy = true
    problem = nil
    defer { busy = false }
    var args: [String: Any] = [
      "provider": provider == "opencode" ? providerId : spec.vendor,
      "label": nonEmptyTrimmed(name) ?? workProviderSignInLabel(provider),
      "key": value
    ]
    if let variable = spec.variable { args["envVar"] = variable }
    do {
      if isAntigravity {
        let replaced = try await host.replaceAntigravityKey(args)
        key = ""
        guard replaced else {
          problem = antigravityKeyNotReplaced(on: (host as? MachineConnection)?.hostName ?? (host as? SyncService)?.hostName)
          return
        }
      } else {
        let reply = try await host.runProviderAccountsCommand("ai.addProviderApiKey", args: args) as? [String: Any]
        guard reply?["saved"] as? Bool == true else { throw URLError(.badServerResponse) }
        key = ""
      }
      saved = true
    } catch { problem = "Couldn’t save this key. Check the connection and try again." }
  }
}

// MARK: - Antigravity on one computer

/// The computer took the key but didn't say that it replaced the one Antigravity uses.
private func antigravityKeyNotReplaced(on machine: String?) -> String {
  "\(machine ?? "This computer") runs an older \(Brand.name), so Antigravity may still use the key saved there before. Update \(Brand.name) on that computer, then enter this key again."
}

/// Makes a key method Antigravity's sign-in on a computer, and shows how it went.
private struct AntigravityConnectProgress: View {
  let method: AntigravitySignInMethod
  @Binding var connected: Bool
  /// Back to the fields, for another key or project.
  let onEdit: () -> Void
  @StateObject private var controller: WorkProviderSignInController
  @Environment(\.scenePhase) private var scenePhase

  init(method: AntigravitySignInMethod, host: ProviderAccountsHost, connected: Binding<Bool>, onEdit: @escaping () -> Void) {
    self.method = method
    _connected = connected
    self.onEdit = onEdit
    _controller = StateObject(wrappedValue: WorkProviderSignInController(provider: "antigravity", host: host, instanceId: nil))
  }

  var body: some View {
    // One row: a form gives each row of a section its own appear and disappear.
    VStack(alignment: .leading, spacing: 12) {
      switch controller.phase {
      case .done:
        Label("Antigravity is connected", systemImage: "checkmark.circle.fill").foregroundStyle(.green)
      case .failed, .idle:
        if let message = controller.message { Text(message).foregroundStyle(ADEColor.danger) }
        Button("Try again") { Task { await controller.start(method: method) } }
        Button("Change the details", action: onEdit)
      case .starting, .waiting, .verifying:
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          Text(controller.reconnecting ? "Reconnecting to the computer…" : "Checking with Google…")
        }
      }
    }
    .buttonStyle(.borderless)
    .task { if controller.phase == .idle { await controller.start(method: method) } }
    .onAppear { controller.setSceneActive(scenePhase == .active) }
    .onChange(of: scenePhase) { _, next in controller.setSceneActive(next == .active) }
    .onChange(of: controller.phase) { _, phase in connected = phase == .done }
    .onDisappear { controller.close() }
  }
}

/// Antigravity on Google Cloud's Agent Platform: an API key, or a project and
/// a location with that computer's own Google Cloud login.
private struct AntigravityAgentPlatformSheet: View {
  let host: ProviderAccountsHost
  let machineName: String
  @State var project: String
  @State var location: String
  @Environment(\.dismiss) private var dismiss
  @State private var key = ""
  @State private var busy = false
  @State private var saved = false
  @State private var connected = false
  @State private var problem: String?

  private var trimmedProject: String { project.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var trimmedLocation: String { location.trimmingCharacters(in: .whitespacesAndNewlines) }

  var body: some View {
    NavigationStack {
      Form {
        if saved {
          AntigravityConnectProgress(
            method: .agentPlatform(project: trimmedProject, location: trimmedLocation),
            host: host, connected: $connected
          ) { saved = false }
        } else {
          Section {
            TextField("Google Cloud project", text: $project)
            TextField("Location, such as us-central1", text: $location)
          } footer: {
            Text("Uses the Google Cloud login on \(machineName). An empty field clears the saved value.")
          }
          Section {
            SecureField("API key (optional)", text: $key)
          } footer: {
            Text("A key you enter replaces the one saved on \(machineName).")
          }
          if let problem { Text(problem).foregroundStyle(ADEColor.danger) }
        }
      }
      .textInputAutocapitalization(.never)
      .autocorrectionDisabled()
      .navigationTitle("Agent Platform")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        if saved {
          ToolbarItem(placement: .confirmationAction) { Button(connected ? "Done" : "Close") { dismiss() } }
        } else {
          ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(busy) }
          ToolbarItem(placement: .confirmationAction) {
            Button(busy ? "Saving…" : "Connect") { Task { await connect() } }.disabled(busy)
          }
        }
      }
    }
    .interactiveDismissDisabled(busy)
  }

  private func connect() async {
    guard !busy else { return }
    busy = true
    problem = nil
    defer { busy = false }
    if let value = nonEmptyTrimmed(key) {
      do {
        let replaced = try await host.replaceAntigravityKey([
          "provider": "antigravity-agent-platform", "label": "Antigravity Agent Platform", "key": value,
        ])
        key = ""
        guard replaced else {
          problem = antigravityKeyNotReplaced(on: machineName)
          return
        }
      } catch {
        problem = "Couldn’t save this key. Check the connection and try again."
        return
      }
    }
    saved = true
  }
}

/// One Antigravity sheet with the connection it started on. The provider's
/// page holds it, so a reconnect that redraws the computer's rows never closes
/// a sign-in that runs.
struct AntigravitySheetRoute: Identifiable {
  enum Step {
    case google
    case geminiKey
    case agentPlatform(project: String, location: String)
  }

  let id = UUID()
  let step: Step
  let host: ProviderAccountsHost
  let machineName: String
}

struct AntigravitySheet: View {
  let route: AntigravitySheetRoute

  var body: some View {
    switch route.step {
    case .google:
      ProviderSignInSheet(
        provider: "antigravity", machineName: route.machineName, host: route.host, expected: nil,
        readAccount: { [host = route.host] in
          let status = try? await host.runProviderAccountsCommand("ai.getStatus", args: [:]) as? [String: Any]
          let connection = (status?["providerConnections"] as? [String: Any])?["antigravity"] as? [String: Any]
          return (connection?["accountEmail"] as? String).flatMap { nonEmptyTrimmed($0) }
        },
        onDone: {}
      )
      .presentationDetents([.large])
    case .geminiKey:
      ProviderSignInKeySheet(provider: "antigravity", host: route.host, onSaved: {})
    case .agentPlatform(let project, let location):
      AntigravityAgentPlatformSheet(host: route.host, machineName: route.machineName, project: project, location: location)
    }
  }
}

/// What a computer says about its Antigravity sign-in (`ai.antigravitySignInStatus`).
struct AntigravityComputerState: Equatable {
  let signedIn: Bool
  /// The keychain there didn't answer: neither signed in nor signed out.
  let authUnknown: Bool
  let method: String?
  let project: String
  let location: String

  init?(_ raw: Any) {
    guard let dict = raw as? [String: Any], let signedIn = dict["signedIn"] as? Bool else { return nil }
    self.signedIn = signedIn
    authUnknown = dict["authUnknown"] as? Bool ?? false
    method = dict["recordedMethod"] as? String
    let platform = dict["agentPlatform"] as? [String: Any]
    project = platform?["project"] as? String ?? ""
    location = platform?["location"] as? String ?? ""
  }

  var usesKey: Bool { method == "gemini-api-key" || method == "agent-platform" }
}

/// Antigravity on the selected computer: one sign-in, its check, its sign-out
/// and its two key methods. It reads only over a live connection, so it never
/// wakes a DAEX Cloud computer.
struct AntigravityComputerSection: View {
  let machineName: String
  /// The computer's live connection; nil while it is away.
  let host: ProviderAccountsHost?
  @Binding var route: AntigravitySheetRoute?
  /// Something changed on the computer.
  let onChanged: () -> Void

  private enum Question: Equatable { case signOut, inUse(String) }
  private enum Answer { case signedIn, signedOut, unknown }

  @SavedSetting(StreamerMode.key) private var streamerMode = false
  @State private var state: AntigravityComputerState?
  /// The last Re-check's definite answer, until the sign-in changes or the
  /// computer reconnects.
  @State private var checked: Answer?
  /// Goes up when `checked` stops counting, so a Re-check still on its way
  /// from before then can't bring an old answer back.
  @State private var checkEpoch = 0
  @State private var account: String?
  @State private var readFailed = false
  @State private var checking = false
  @State private var signingOut = false
  @State private var question: Question?
  @State private var note: (text: String, tone: ADEKitTone)?
  @State private var refresh = 0

  private var answer: Answer {
    if let checked { return checked }
    guard let state, !state.authUnknown else { return .unknown }
    return state.signedIn ? .signedIn : .signedOut
  }

  private var title: String {
    switch answer {
    case .unknown: return "\(Brand.name) can't tell from here"
    case .signedOut: return "Not signed in"
    case .signedIn:
      switch state?.method {
      case "gemini-api-key": return "Connected with a Gemini API key"
      case "agent-platform": return "Connected with Agent Platform"
      default: return "Signed in with Google"
      }
    }
  }

  private var hint: String {
    switch answer {
    case .unknown: return "\(machineName) couldn't read its saved sign-ins. Unlock it, then re-check."
    case .signedOut: return "Sign in with Google, or use a key below."
    case .signedIn:
      if let account, !streamerMode { return account }
      return "This sign-in stays on \(machineName)."
    }
  }

  var body: some View {
    ADESettingsSection(
      "Sign-in on \(machineName)",
      trailing: {
        Button(checking ? "Checking…" : "Re-check") { recheck() }
          .buttonStyle(ADEKitButtonStyle())
          .disabled(checking || signingOut || host == nil)
          .accessibilityLabel("Re-check Antigravity on \(machineName)")
      }
    ) {
      if let note {
        ADESettingsNotice(message: note.text, tone: note.tone, dismiss: { self.note = nil })
      }
      if let state {
        ADESettingsRows {
          ADESettingsRow(title: title, hint: hint, symbol: "person.crop.circle", tint: answer == .signedIn ? .green : .slate) {
            Button(answer == .signedIn && !state.usesKey ? "Sign in again" : "Sign in") { open(.google) }
              .buttonStyle(ADEKitButtonStyle())
              .accessibilityLabel("Sign in to Antigravity with Google on \(machineName)")
          }
          ADESettingsRow(title: "Gemini API key", hint: "Billed to your Gemini API account.", symbol: "key.fill") {
            Button(state.method == "gemini-api-key" ? "Change" : "Use a key") { open(.geminiKey) }
              .buttonStyle(ADEKitButtonStyle())
          }
          ADESettingsRow(title: "Agent Platform", hint: platformHint(state), symbol: "building.2.fill") {
            Button(state.method == "agent-platform" ? "Change" : "Set up") {
              open(.agentPlatform(project: state.project, location: state.location))
            }
            .buttonStyle(ADEKitButtonStyle())
          }
          if answer == .signedIn, !state.usesKey, host?.supportsProviderAccountsAction("providerLogins.setOnComputer") != false {
            ADESettingsRow(title: "Google account", hint: "Other computers stay signed in.", symbol: "rectangle.portrait.and.arrow.right") {
              Button(signingOut ? "Signing out…" : "Sign out") { question = .signOut }
                .buttonStyle(ADEKitButtonStyle(tone: .crit))
            }
          }
        }
        .disabled(host == nil || signingOut)
      } else if readFailed {
        ADESettingsNotice(message: "Couldn't read Antigravity on \(machineName).", tone: .warn, actionTitle: "Retry", action: { refresh += 1 })
      } else if host != nil {
        ADESettingsRows { ADESettingsLoadingRow(title: "Checking Antigravity on \(machineName)…") }
      }
    }
    .task(id: "\(host != nil)|\(refresh)") { await load() }
    .onChange(of: host != nil) { _, connected in
      // The sign-in may have changed while the computer was away, so the last
      // Re-check no longer counts. Not in `load()`: a Re-check reruns that.
      guard connected else { return }
      checkEpoch += 1
      checked = nil
      account = nil
    }
    .onChange(of: route?.id) { _, id in
      // A sheet closed: it may have changed the sign-in here.
      guard id == nil else { return }
      changed()
    }
    .alert(
      question == .signOut ? "Sign out of Antigravity on \(machineName)?" : "Antigravity is in use",
      isPresented: Binding(get: { question != nil }, set: { if !$0 { question = nil } }),
      presenting: question
    ) { asked in
      Button(asked == .signOut ? "Sign out" : "Sign out anyway", role: .destructive) { signOut(evenIfInUse: asked != .signOut) }
      Button("Cancel", role: .cancel) {}
    } message: { asked in
      switch asked {
      case .signOut: Text("Antigravity chats there need a new sign-in. Your other computers don't change.")
      case .inUse(let message): Text(message)
      }
    }
  }

  private func platformHint(_ state: AntigravityComputerState) -> String {
    let saved = [state.project, state.location].filter { !$0.isEmpty }.joined(separator: " · ")
    return saved.isEmpty || streamerMode ? "Billed to a Google Cloud project." : saved
  }

  private func open(_ step: AntigravitySheetRoute.Step) {
    guard let host else { return }
    note = nil
    route = AntigravitySheetRoute(step: step, host: host, machineName: machineName)
  }

  private func changed() {
    checkEpoch += 1
    checked = nil
    account = nil
    refresh += 1
    onChanged()
  }

  private func load() async {
    guard let host else { return }
    readFailed = false
    let raw = try? await host.runProviderAccountsCommand("ai.antigravitySignInStatus", args: [:])
    guard !Task.isCancelled else { return }
    if let raw, let read = AntigravityComputerState(raw) { state = read } else { readFailed = state == nil }
  }

  private func recheck() {
    guard let host, !checking else { return }
    checking = true
    note = nil
    let epoch = checkEpoch
    Task {
      defer { checking = false }
      do {
        let result = try await host.runProviderAccountsCommand("ai.verifyProviderSignIn", args: ["provider": "antigravity"]) as? [String: Any]
        guard epoch == checkEpoch else { return }
        let reason = (result?["reason"] as? String).flatMap { nonEmptyTrimmed($0) }
        switch result?["state"] as? String {
        case "signed-in":
          checked = .signedIn
          account = (result?["account"] as? String).flatMap { nonEmptyTrimmed($0) }
        case "signed-out":
          checked = .signedOut
          if let reason { note = (reason, .warn) }
        default:
          // No verdict: what the computer has saved still stands.
          checked = nil
          note = (reason ?? "\(machineName) couldn't check Antigravity now.", .neutral)
        }
        refresh += 1
        onChanged()
      } catch {
        guard epoch == checkEpoch else { return }
        note = (signInFailureMessage(error), .crit)
      }
    }
  }

  private func signOut(evenIfInUse: Bool) {
    guard let host, !signingOut else { return }
    signingOut = true
    note = nil
    Task {
      defer { signingOut = false }
      do {
        var args: [String: Any] = ["provider": "antigravity", "on": false]
        if evenIfInUse { args["evenIfInUse"] = true }
        let reply = try await host.runProviderAccountsCommand("providerLogins.setOnComputer", args: args) as? [String: Any]
        let change = reply?["change"] as? [String: Any]
        // The computer writes about itself.
        let message = (change?["message"] as? String).flatMap { nonEmptyTrimmed($0) }?
          .replacingOccurrences(of: "this computer", with: machineName)
        switch change?["result"] as? String {
        case "done", "finishing":
          note = message.map { (text: $0, tone: .ok) }
          changed()
        case "in_use":
          question = .inUse(message ?? "A chat on \(machineName) uses this sign-in.")
        default:
          note = (message ?? "Antigravity couldn't sign out on \(machineName). Try again.", .crit)
        }
      } catch {
        note = (signInFailureMessage(error), .crit)
      }
    }
  }
}
