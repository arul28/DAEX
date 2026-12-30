import SwiftUI
import UIKit

// Settings, Providers, OpenCode: its own plans, and the model provider
// accounts OpenCode keeps on one computer (desktop `providers/opencode/`).
// Each account stays on the computer it was made on. OpenCode uses one of them
// per provider, the one in use, and that one pays for every chat there.

// MARK: - What the computer sends

/// One saved login (`OpenCodeAccount`). It never holds a secret.
struct OpenCodeLogin: Decodable, Equatable, Identifiable {
  struct Cloud: Decodable, Equatable {
    struct Readiness: Decodable, Equatable {
      let state: String
      let detail: String?
      let command: String?
    }

    let methodId: String
    let details: [String: String]
    let readiness: Readiness

    /// The answers it was set up with, in an order that does not change.
    var detailValues: [String] { details.keys.sorted().compactMap { nonEmptyTrimmed(details[$0]) } }
  }

  let id: String
  let providerId: String
  let label: String
  let kind: String
  let active: Bool
  let cloud: Cloud?

  /// Labels OpenCode gives a login when nobody named it.
  private static let genericLabels: Set<String> = ["oauth", "api key", "manually enter api key", "credential"]

  /// The person's own name for it, else what it is.
  func name(providerName: String) -> String {
    if let label = nonEmptyTrimmed(label) {
      let lower = label.lowercased()
      if !Self.genericLabels.contains(lower), lower != providerId.lowercased(), lower != providerName.lowercased() {
        return label
      }
    }
    if let cloud { return cloud.detailValues.first ?? openCodeCloudMethodName(cloud.methodId) }
    return kind == "subscription" ? "\(providerName) subscription" : "\(providerName) key"
  }

  /// "Subscription", "API key", "Google Cloud login, my-project, global".
  var detail: String {
    if let cloud { return ([openCodeCloudMethodName(cloud.methodId)] + cloud.detailValues).joined(separator: ", ") }
    switch kind {
    case "subscription": return "Subscription"
    case "api_key": return "API key"
    default: return "Login"
    }
  }

  var symbol: String {
    if cloud != nil { return "checkmark.icloud" }
    return kind == "api_key" ? "key.fill" : "person.crop.circle"
  }
}

/// A chat or a terminal that runs on a provider now (`OpenCodeAccountBlocker`).
struct OpenCodeBlocker: Decodable, Equatable, Identifiable {
  let providerId: String
  let kind: String
  let sessionId: String
  let label: String
  let laneId: String?
  let projectId: String?

  var id: String { "\(kind)/\(sessionId)" }
}

private struct OpenCodeLoginsRead: Decodable, Equatable {
  private let saved: [OpenCodeLogin]
  let blockers: [OpenCodeBlocker]?
  let legacyHouseOAuthProviderIds: [String]?

  /// Zen and Go take a Console key from the API keys page. What OpenCode itself
  /// still holds for them pays for nothing here.
  var accounts: [OpenCodeLogin] { saved.filter { !openCodeHouseProviders.contains($0.providerId) } }

  private enum CodingKeys: String, CodingKey {
    case saved = "accounts"
    case blockers, legacyHouseOAuthProviderIds
  }
}

private struct OpenCodeLoginReply: Decodable {
  let ok: Bool
  let error: String?
  let blockers: [OpenCodeBlocker]?
}

/// A question OpenCode asks before a sign-in (`OpenCodeProviderAuthPrompt`).
struct OpenCodeSignInPrompt: Decodable, Equatable, Identifiable {
  struct Option: Decodable, Equatable {
    let label: String
    let value: String
    let hint: String?
  }

  struct Condition: Decodable, Equatable {
    let key: String
    let op: String
    let value: String
  }

  let type: String
  let key: String
  let message: String
  let description: String?
  let placeholder: String?
  let defaultValue: String?
  let options: [Option]?
  let required: Bool?
  let when: Condition?

  var id: String { key }

  func isShown(_ answers: [String: String]) -> Bool {
    guard let when else { return true }
    let current = answers[when.key] ?? ""
    return when.op == "eq" ? current == when.value : current != when.value
  }

  var startingAnswer: String { defaultValue ?? (type == "select" ? options?.first?.value ?? "" : "") }
}

/// One way to sign in to a provider (`OpenCodeProviderAuthMethod`).
struct OpenCodeSignInMethod: Decodable, Equatable {
  let type: String
  let label: String
  let methodId: String?
  let prompts: [OpenCodeSignInPrompt]?

  /// The page shows a code to type, in place of a page that comes back by itself.
  func showsCode(providerId: String) -> Bool {
    providerId == "xai" || providerId == "github-copilot" || label.range(of: #"\b(device|headless)\b"#, options: [.regularExpression, .caseInsensitive]) != nil
  }

  var isLegacy: Bool { label.range(of: #"\blegacy\b"#, options: [.regularExpression, .caseInsensitive]) != nil }

  /// Integrations whose browser sign-in comes back to a port on the computer
  /// that runs OpenCode (`shared/opencodeOAuth.ts`). A phone can't open it.
  private static let returnsToComputer: Set<String> = [
    "digitalocean", "gitlab", "google-ai-plan", "litellm", "openai", "poe", "snowflake-cortex",
  ]

  func finishesOnPhone(providerId: String) -> Bool {
    type != "oauth" || showsCode(providerId: providerId) || !Self.returnsToComputer.contains(providerId)
  }

  /// "Login with GitLab (OAuth)" reads "Sign in with GitLab".
  func plainLabel(providerName: String) -> String {
    let name = label
      .replacingOccurrences(of: "(headless)", with: "(device code)", options: .caseInsensitive)
      .replacingOccurrences(
        of: #"\s*\((legacy|oauth|browser|external browser)\)"#, with: "", options: [.regularExpression, .caseInsensitive]
      )
      .replacingOccurrences(of: #"^log ?in with\b"#, with: "Sign in with", options: [.regularExpression, .caseInsensitive])
      .trimmingCharacters(in: .whitespacesAndNewlines)
    return name.isEmpty || name.lowercased() == "oauth" ? "Sign in with \(providerName)" : name
  }
}

private struct OpenCodeSignInMethodsRead: Decodable {
  let methods: [String: [OpenCodeSignInMethod]]
}

private struct OpenCodeSignInStarted: Decodable {
  let url: String
  let instructions: String?
  let error: String?
  let blockers: [OpenCodeBlocker]?
}

private struct OpenCodeSignInStatus: Decodable {
  let state: String
  let error: String?
}

private func openCodeAnswer<T: Decodable>(_ type: T.Type, from raw: Any) throws -> T {
  guard JSONSerialization.isValidJSONObject(raw) else {
    throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "OpenCode's answer is not an object."))
  }
  return try JSONDecoder().decode(type, from: JSONSerialization.data(withJSONObject: raw))
}

private func openCodeCloudMethodName(_ methodId: String?) -> String {
  switch methodId {
  case "google-adc": return "Google Cloud login"
  case "aws-profile": return "AWS profile"
  case "azure-cli": return "Azure CLI login"
  case "claude-login": return "Claude Code login"
  default: return "Cloud login"
  }
}

/// OpenCode's own services. A Console key pays for them; they have no account here.
private let openCodeHouseProviders: Set<String> = ["opencode", "opencode-go"]

/// A model provider's name: the computer's word for it, else a readable id.
private func openCodeProviderName(_ id: String, names: [String: String]) -> String {
  if let name = nonEmptyTrimmed(names[id]) { return name }
  switch id {
  case "openai": return "OpenAI"
  case "xai": return "xAI"
  case "github-copilot": return "GitHub Copilot"
  case "gitlab": return "GitLab"
  case "digitalocean": return "DigitalOcean"
  case "litellm": return "LiteLLM"
  default: return id.split(separator: "-").map { $0.prefix(1).uppercased() + $0.dropFirst() }.joined(separator: " ")
  }
}

// MARK: - Sign-in

/// One OpenCode sign-in on one computer. OpenCode there runs it. The phone
/// shows the page or the code, and asks how it goes until it ends.
@MainActor
private final class OpenCodeSignInController: ObservableObject {
  enum Phase: Equatable { case choosing, starting, waiting, done, failed }

  @Published private(set) var phase: Phase = .choosing
  @Published private(set) var url: URL?
  @Published private(set) var code: String?
  @Published private(set) var instructions: String?
  @Published private(set) var message: String?
  @Published private(set) var blockers: [OpenCodeBlocker] = []
  @Published private(set) var reconnecting = false
  @Published private(set) var stopping = false

  private let host: ProviderAccountsHost
  private let machineName: String
  private let pollLoop = SignInPollLoop(intervalNanoseconds: 2_000_000_000)
  /// Names the try on screen: an answer for an earlier one is late.
  private var attempt = 0
  private var providerId = ""
  /// Status reads in a row where the computer knew no sign-in.
  private var lost = 0

  init(host: ProviderAccountsHost, machineName: String) {
    self.host = host
    self.machineName = machineName
  }

  var running: Bool { phase == .starting || phase == .waiting }

  /// Clears a failure, so its text does not stay under the next choice.
  func chooseAgain() {
    guard !running else { return }
    phase = .choosing
    message = nil
    blockers = []
  }

  func start(providerId: String, methodIndex: Int, inputs: [String: String]) async {
    guard !running else { return }
    let current = begin(providerId)
    do {
      var args: [String: Any] = ["providerId": providerId, "methodIndex": methodIndex]
      if !inputs.isEmpty { args["inputs"] = inputs }
      let raw = try await host.runProviderAccountsCommand("ai.opencodeOAuthStart", args: args)
      let started = try openCodeAnswer(OpenCodeSignInStarted.self, from: raw)
      let refused = started.error != nil || started.blockers?.isEmpty == false
      guard current == attempt else {
        // Stopped while it started: this sign-in is still open on the computer.
        if !refused { stopOnHost(providerId) }
        return
      }
      if refused {
        fail(started.error, blockers: started.blockers)
        return
      }
      let link = nonEmptyTrimmed(started.url)
      if let link, let problem = Self.problem(with: link) {
        stopOnHost(providerId)
        fail(problem)
        return
      }
      instructions = nonEmptyTrimmed(started.instructions)
      code = instructions.flatMap { text in
        text.range(of: "[A-Z0-9]{4,}-[A-Z0-9]{4,}", options: .regularExpression).map { String(text[$0]) }
      }
      url = link.flatMap(URL.init(string:))
      phase = .waiting
      poll()
      // With a code to copy first, the person opens the page.
      if code == nil, let url { UIApplication.shared.open(url, options: [:], completionHandler: nil) }
    } catch {
      guard current == attempt else { return }
      // The answer can be lost after the sign-in started there.
      if isTransientSignInTransportError(error) { stopOnHost(providerId) }
      fail(signInFailureMessage(error, machineName: machineName))
    }
  }

  /// Saves a login the computer already has (gcloud, AWS, Claude Code).
  func connectCloud(providerId: String, methodIndex: Int, inputs: [String: String], label: String?) async {
    guard !running else { return }
    let current = begin(providerId)
    do {
      var args: [String: Any] = ["providerId": providerId, "methodIndex": methodIndex, "inputs": inputs]
      if let label { args["label"] = label }
      let raw = try await host.runProviderAccountsCommand("ai.opencodeCloudConnect", args: args)
      let reply = try openCodeAnswer(OpenCodeLoginReply.self, from: raw)
      guard current == attempt else { return }
      if reply.ok { phase = .done } else { fail(reply.error, blockers: reply.blockers) }
    } catch {
      guard current == attempt else { return }
      fail(signInFailureMessage(error, machineName: machineName))
    }
  }

  func cancel() async {
    guard phase == .waiting, !stopping else {
      if phase == .starting {
        attempt += 1
        phase = .choosing
        stopOnHost(providerId)
      }
      return
    }
    stopping = true
    pollLoop.stop()
    let current = attempt
    defer { stopping = false }
    do {
      _ = try await host.runProviderAccountsCommand("ai.opencodeOAuthCancel", args: ["providerId": providerId])
      // The approval can be faster than the cancel.
      let last = try? await readStatus()
      guard current == attempt else { return }
      attempt += 1
      phase = last?.state == "connected" ? .done : .choosing
    } catch {
      guard current == attempt else { return }
      // It is still open there, so it can still finish.
      message = "Couldn't stop the sign-in. It ends by itself if nobody approves it."
      poll()
    }
  }

  /// The sheet went away: nothing may stay open on the computer.
  func close() {
    let wasRunning = running
    attempt += 1
    pollLoop.stop()
    guard wasRunning else { return }
    phase = .choosing
    stopOnHost(providerId)
  }

  func setSceneActive(_ active: Bool) {
    if pollLoop.setSceneActive(active), phase == .waiting, !stopping { poll(immediate: true) }
  }

  private func begin(_ providerId: String) -> Int {
    attempt += 1
    self.providerId = providerId
    lost = 0
    message = nil
    blockers = []
    url = nil
    code = nil
    instructions = nil
    phase = .starting
    return attempt
  }

  private func fail(_ message: String?, blockers: [OpenCodeBlocker]? = nil) {
    pollLoop.stop()
    self.blockers = blockers ?? []
    self.message = message ?? "The sign-in did not finish. Try again."
    phase = .failed
  }

  private func stopOnHost(_ providerId: String) {
    let host = host
    Task { _ = try? await host.runProviderAccountsCommand("ai.opencodeOAuthCancel", args: ["providerId": providerId]) }
  }

  /// Nil: the computer knows no sign-in of this phone.
  private func readStatus() async throws -> OpenCodeSignInStatus? {
    let raw = try await host.runProviderAccountsCommand("ai.opencodeOAuthStatus", args: ["providerId": providerId])
    guard let answer = raw as? [String: Any], answer["state"] is String else { return nil }
    return try openCodeAnswer(OpenCodeSignInStatus.self, from: answer)
  }

  private func poll(immediate: Bool = false) {
    let current = attempt
    pollLoop.start(
      immediate: immediate,
      host: host,
      isLive: { [weak self] in self?.attempt == current && self?.phase == .waiting },
      onReconnecting: { [weak self] value in
        if self?.attempt == current { self?.reconnecting = value }
      },
      poll: { [weak self] in
        guard let self else { return }
        let status = try await self.readStatus()
        guard self.attempt == current, self.phase == .waiting else { return }
        guard let status else {
          self.lost += 1
          if self.lost >= 3 {
            self.fail("\(self.machineName) lost track of this sign-in. Look at the accounts, then try again.")
          }
          return
        }
        self.lost = 0
        switch status.state {
        case "pending": break
        case "connected": self.phase = .done
        case "cancelled": self.fail("The sign-in was stopped.")
        case "timeout": self.fail("The sign-in ran out of time. Start it again when you are ready.")
        default: self.fail(status.error)
        }
      },
      onFatalError: { [weak self] error in
        guard let self, self.attempt == current else { return }
        // The sign-in can still run there. End it, so a new try is not refused.
        self.stopOnHost(self.providerId)
        self.fail(signInFailureMessage(error, machineName: self.machineName))
      }
    )
  }

  private static func isLoopback(_ host: String?) -> Bool {
    guard let host = host?.lowercased() else { return false }
    return host == "localhost" || host == "::1" || host == "[::1]" || host.hasPrefix("127.")
  }

  /// Why the phone does not open this link. Nil when it can.
  private static func problem(with link: String) -> String? {
    guard let parts = URLComponents(string: link), let scheme = parts.scheme?.lowercased() else {
      return "OpenCode returned an unsafe sign-in link."
    }
    let back = parts.queryItems?.first { $0.name == "redirect_uri" }?.value.flatMap { URLComponents(string: $0)?.host }
    if isLoopback(parts.host) || isLoopback(back) {
      return "A phone can't finish this sign-in. Use another way, or sign in from the \(Brand.name) desktop app."
    }
    return scheme == "https" ? nil : "OpenCode returned an unsafe sign-in link."
  }
}

/// The open sign-in sheet, with the connection it started on. The page holds
/// it, so a reconnect that redraws the computer's rows never closes it.
struct OpenCodeSignInRoute: Identifiable {
  let id = UUID()
  let host: ProviderAccountsHost
  let machineName: String
  let machineKey: String?
  let methods: [String: [OpenCodeSignInMethod]]
  let names: [String: String]
  /// The providers that have an account there now.
  let signedIn: Set<String>
  /// Nil: the person picks the provider first.
  var providerId: String?
}

struct OpenCodeSignInSheet: View {
  let route: OpenCodeSignInRoute
  let syncService: SyncService

  @Environment(\.dismiss) private var dismiss
  @Environment(\.scenePhase) private var scenePhase
  @StateObject private var signIn: OpenCodeSignInController
  @State private var providerId: String?
  @State private var methodIndex: Int?
  @State private var answers: [String: String] = [:]
  @State private var label = ""
  @State private var query = ""
  @State private var copied = false

  init(route: OpenCodeSignInRoute, syncService: SyncService) {
    self.route = route
    self.syncService = syncService
    _signIn = StateObject(wrappedValue: OpenCodeSignInController(host: route.host, machineName: route.machineName))
    _providerId = State(initialValue: route.providerId)
  }

  private var providerName: String { openCodeProviderName(providerId ?? "", names: route.names) }
  private var methods: [OpenCodeSignInMethod] { providerId.flatMap { route.methods[$0] } ?? [] }
  private var method: OpenCodeSignInMethod? {
    methodIndex.flatMap { methods.indices.contains($0) ? methods[$0] : nil }
  }
  /// The chosen way, while it has something to fill in. Others start at once.
  private var form: OpenCodeSignInMethod? {
    method.flatMap { $0.type == "cloud" || $0.prompts?.isEmpty == false ? $0 : nil }
  }
  private var prompts: [OpenCodeSignInPrompt] { (method?.prompts ?? []).filter { $0.isShown(answers) } }
  private var canSubmit: Bool {
    !prompts.contains { $0.required == true && nonEmptyTrimmed(answers[$0.key]) == nil }
  }

  var body: some View {
    NavigationStack {
      Form { content }
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { toolbar }
    }
    .interactiveDismissDisabled(signIn.running)
    .onChange(of: scenePhase) { _, phase in signIn.setSceneActive(phase == .active) }
    .onDisappear { signIn.close() }
  }

  private var title: String {
    if signIn.phase == .done { return "Signed in" }
    if form != nil { return providerName }
    return providerId == nil ? "Sign in to a provider" : "Sign in to \(providerName)"
  }

  @ViewBuilder
  private var content: some View {
    if signIn.phase == .done {
      Section {
        Label("\(providerName) is signed in", systemImage: "checkmark.circle.fill").foregroundStyle(ADEColor.success)
        Text("This account now pays for \(providerName) in OpenCode on \(route.machineName).")
      }
    } else if signIn.running {
      progress
    } else {
      if signIn.phase == .failed { failure }
      if let form {
        questions(form)
      } else if providerId != nil {
        ways
      } else {
        providers
      }
    }
  }

  @ToolbarContentBuilder
  private var toolbar: some ToolbarContent {
    if signIn.phase == .done {
      ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
    } else if signIn.running {
      ToolbarItem(placement: .cancellationAction) {
        Button(signIn.stopping ? "Stopping…" : "Cancel") { Task { await signIn.cancel() } }
          .disabled(signIn.stopping || (signIn.phase == .starting && method?.type == "cloud"))
      }
    } else {
      ToolbarItem(placement: .cancellationAction) {
        if form != nil {
          Button("Back") { back { methodIndex = nil } }
        } else if providerId != nil, route.providerId == nil {
          Button("Back") { back { providerId = nil } }
        } else {
          Button("Cancel") { dismiss() }
        }
      }
      if let form {
        ToolbarItem(placement: .confirmationAction) {
          Button(form.type == "cloud" ? "Add login" : "Continue") { submit() }.disabled(!canSubmit)
        }
      }
    }
  }

  private func back(_ change: () -> Void) {
    signIn.chooseAgain()
    change()
  }

  // MARK: Steps

  private var listedProviders: [(id: String, name: String)] {
    let query = query.trimmingCharacters(in: .whitespacesAndNewlines)
    return openCodeNativeSignInProviders(route.methods)
      .map { (id: $0, name: openCodeProviderName($0, names: route.names)) }
      .filter { query.isEmpty || $0.name.localizedCaseInsensitiveContains(query) || $0.id.localizedCaseInsensitiveContains(query) }
      .sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
  }

  @ViewBuilder
  private var providers: some View {
    Section {
      TextField("Search providers", text: $query).textInputAutocapitalization(.never).autocorrectionDisabled()
    }
    Section {
      ForEach(listedProviders, id: \.id) { provider in
        Button { back { providerId = provider.id } } label: {
          HStack(spacing: 12) {
            ADEBrandTile(brand: .provider(provider.id), size: 28)
            Text(provider.name).foregroundStyle(ADEColor.textPrimary)
            Spacer(minLength: 8)
            if route.signedIn.contains(provider.id) { ADEKitTag(text: "Signed in", tone: .ok, keepsCase: true) }
            ADESettingsChevron()
          }
        }
      }
    } footer: {
      Text("Providers that take only an API key are on the API keys page.")
    }
  }

  @ViewBuilder
  private var ways: some View {
    let entries = methods.enumerated().filter { $0.element.type == "oauth" || $0.element.type == "cloud" }
    let current = entries.filter { !$0.element.isLegacy }
    let older = entries.filter { $0.element.isLegacy }
    let works = { (entry: EnumeratedSequence<[OpenCodeSignInMethod]>.Element) in
      entry.element.finishesOnPhone(providerId: providerId ?? "")
    }
    Section {
      ForEach(current.filter(works) + current.filter { !works($0) }, id: \.offset) { wayRow($0.element, index: $0.offset) }
    } footer: {
      if route.signedIn.contains(providerId ?? "") {
        Text("The new account will pay for \(providerName) on \(route.machineName). You can switch back.")
      } else {
        Text("The account stays on \(route.machineName), and it pays for \(providerName) in OpenCode there.")
      }
    }
    if !older.isEmpty {
      Section("Older ways") {
        ForEach(older, id: \.offset) { wayRow($0.element, index: $0.offset) }
      }
    }
  }

  private func wayRow(_ method: OpenCodeSignInMethod, index: Int) -> some View {
    let works = method.finishesOnPhone(providerId: providerId ?? "")
    // Two ways that read the same keep OpenCode's own words.
    let name = method.plainLabel(providerName: providerName)
    let repeated = methods.filter { $0.plainLabel(providerName: providerName) == name }.count > 1
    let line = !works
      ? "Sign in from the \(Brand.name) desktop app."
      : method.type == "cloud"
        ? "Uses the \(openCodeCloudMethodName(method.methodId)) already on \(route.machineName). \(Brand.name) stores no key."
        : method.showsCode(providerId: providerId ?? "") ? "Gives you a code for the provider's page." : "Opens the provider's page in your browser."
    return Button { pick(index) } label: {
      VStack(alignment: .leading, spacing: 2) {
        Text(repeated ? method.label : name).foregroundStyle(ADEColor.textPrimary)
        Text(line).font(.system(size: 12.5)).foregroundStyle(ADEColor.textSecondary)
      }
      .opacity(works ? 1 : 0.55)
    }
    .disabled(!works)
  }

  @ViewBuilder
  private func questions(_ method: OpenCodeSignInMethod) -> some View {
    if method.type == "cloud" {
      Section {
        Text("OpenCode uses the \(openCodeCloudMethodName(method.methodId)) already on \(route.machineName), and \(Brand.name) stores no key.")
      }
    }
    ForEach(prompts) { prompt in
      Section {
        if prompt.type == "select" {
          Picker(prompt.message, selection: answer(prompt)) {
            ForEach(prompt.options ?? [], id: \.value) { Text($0.label).tag($0.value) }
          }
        } else {
          TextField(prompt.placeholder ?? prompt.message, text: answer(prompt))
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .accessibilityLabel(prompt.message)
        }
      } header: {
        if prompt.type != "select" { Text(prompt.required == true ? prompt.message : "\(prompt.message) (optional)") }
      } footer: {
        if let description = nonEmptyTrimmed(prompt.description) { Text(description) }
      }
    }
    if method.type == "cloud" {
      Section("Name (optional)") { TextField(openCodeCloudMethodName(method.methodId), text: $label) }
    }
  }

  @ViewBuilder
  private var progress: some View {
    Section {
      HStack(spacing: 10) {
        ProgressView()
        Text(progressText)
      }
      if let message = signIn.message { Text(message).foregroundStyle(ADEColor.warning) }
    }
    if signIn.phase == .waiting {
      if let code = signIn.code {
        Section("Enter this code on the page") {
          Text(code)
            .font(.adeMono(24))
            .textSelection(.enabled)
            .frame(maxWidth: .infinity)
            .accessibilityLabel("Code \(code)")
          Button(copied ? "Copied" : "Copy code") {
            UIPasteboard.general.string = code
            copied = true
          }
        }
      } else if let instructions = signIn.instructions {
        Section { Text(instructions).textSelection(.enabled) }
      }
      if let url = signIn.url {
        Section { Link("Open the sign-in page", destination: url) }
      }
    }
  }

  private var progressText: String {
    if signIn.reconnecting { return "Reconnecting to \(route.machineName)…" }
    if signIn.phase == .starting {
      return method?.type == "cloud" ? "Adding the login…" : "Starting on \(route.machineName)…"
    }
    return "Waiting for you to approve it…"
  }

  @ViewBuilder
  private var failure: some View {
    if signIn.blockers.isEmpty {
      if let message = signIn.message { Section { Text(message).foregroundStyle(ADEColor.danger) } }
    } else {
      Section {
        ForEach(signIn.blockers) { blocker in
          Button {
            dismiss()
            openOpenCodeBlocker(blocker, on: route.host, machineKey: route.machineKey, syncService: syncService)
          } label: {
            HStack {
              Text(blocker.label).lineLimit(1)
              Spacer(minLength: 8)
              Text("Open").foregroundStyle(ADEColor.accent)
            }
          }
        }
      } header: {
        Text("Stop these before you sign in")
      } footer: {
        Text("They use \(providerName) on \(route.machineName) now. The account that pays can't change while they run.")
      }
    }
  }

  // MARK: Actions

  private func answer(_ prompt: OpenCodeSignInPrompt) -> Binding<String> {
    Binding(get: { answers[prompt.key] ?? "" }, set: { answers[prompt.key] = $0 })
  }

  private func pick(_ index: Int) {
    signIn.chooseAgain()
    methodIndex = index
    label = ""
    copied = false
    let asks = methods[index].prompts ?? []
    answers = asks.reduce(into: [:]) { $0[$1.key] = $1.startingAnswer }
    if asks.isEmpty, methods[index].type != "cloud" {
      submit()
    }
  }

  private func submit() {
    guard let providerId, let index = methodIndex, let method, canSubmit else { return }
    copied = false
    let inputs = prompts.reduce(into: [String: String]()) {
      $0[$1.key] = (answers[$1.key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }
    Task {
      if method.type == "cloud" {
        await signIn.connectCloud(providerId: providerId, methodIndex: index, inputs: inputs, label: nonEmptyTrimmed(label))
      } else {
        await signIn.start(providerId: providerId, methodIndex: index, inputs: inputs)
      }
    }
  }
}

/// The providers with a browser or a machine sign-in. OpenCode's own services
/// take only a Console key.
private func openCodeNativeSignInProviders(_ methods: [String: [OpenCodeSignInMethod]]) -> [String] {
  methods.compactMap { id, ways in
    !openCodeHouseProviders.contains(id) && ways.contains { $0.type == "oauth" || $0.type == "cloud" } ? id : nil
  }
}

/// Opens the chat or terminal that holds an account, on the computer it runs on.
@MainActor
private func openOpenCodeBlocker(
  _ blocker: OpenCodeBlocker, on host: ProviderAccountsHost?, machineKey: String?, syncService: SyncService
) {
  let inOpenProject = host === syncService && blocker.projectId != nil && blocker.projectId == syncService.activeProjectId
  syncService.settingsPresented = false
  syncService.requestedWorkSessionNavigation = inOpenProject
    ? WorkSessionNavigationRequest(sessionId: blocker.sessionId, laneId: blocker.laneId)
    // Another project or computer: the request finds the chat's owner first.
    : WorkSessionNavigationRequest(sessionId: blocker.sessionId, accountMachineKey: machineKey, origin: .external)
}

// MARK: - Zen, Go and DAEX Free Models

/// Whether Zen or Go has a Console key on one computer (desktop `useConsoleKey.ts`).
private enum OpenCodeConsoleKeyUse {
  /// A key with models of this service works on this computer, and it is on for new chats.
  case ready
  /// Such a key is here, but it is off for new chats.
  case off
  /// Such a key is here, but the account did not say if it is on.
  case unchecked
  /// A key works here, but no model of this service is chosen on it.
  case noModels
  /// The account has a key, but not for this computer.
  case elsewhere
  /// The account has no key, or it could not be read.
  case none

  /// `off`: the connections that are off for new chats; nil when that is not known.
  init(_ rows: [OpenCodeConsoleKeyRow], off: [OpenCodeOffTarget]?, on machine: IntegrationMachineOption?, service: String) {
    // A computer missing from the account's list may be kept separate, so nothing is claimed for it.
    guard !rows.isEmpty, let machine else { self = .none; return }
    let here = rows.filter { $0.whereScope.allowsMachine(machine) }
    let useful = here.filter { $0.models.contains { openCodePaidService(of: $0) == service } }
    if here.isEmpty {
      self = .elsewhere
    } else if useful.isEmpty {
      self = .noModels
    } else if let off {
      let disabled = off.first { $0.machineKey == machine.key && $0.harness == "opencode" }?.disabled ?? []
      self = useful.allSatisfy { disabled.contains("api:\($0.id)") } ? .off : .ready
    } else {
      self = .unchecked
    }
  }
}

/// An account API connection, only what says if it is a Console key and where
/// it works. The name and the address of a connection say nothing about that.
struct OpenCodeConsoleKeyRow: Decodable, Equatable, Identifiable {
  let id: String
  let name: String?
  let keyTail: String?
  /// Changes with each edit of the connection. A chat holds on to one revision.
  let revision: String?
  let openCodeConsole: Bool?
  let harnesses: [String]?
  let models: [String]
  let whereScope: IntegrationWhereScope

  private enum CodingKeys: String, CodingKey {
    case id, name, keyTail, revision, openCodeConsole, harnesses, models
    case whereScope = "where"
  }

  var isConsoleKey: Bool { openCodeConsole == true && harnesses == ["opencode"] }
}

private struct OpenCodeConsoleKeyList: Decodable { let connections: [OpenCodeConsoleKeyRow] }

/// The connections that are off for new chats, for one computer and one harness.
struct OpenCodeOffTarget: Decodable, Equatable {
  let machineKey: String
  let harness: String
  let disabled: [String]
}

private struct OpenCodeConnectionPreferences: Decodable {
  struct Document: Decodable { let targets: [OpenCodeOffTarget] }
  let preferences: Document
}

/// The keys that can pay for one exact model in one chat, or why there are none
/// (desktop `consoleKeysForModel`).
struct OpenCodeKeyChoices: Equatable {
  enum Empty { case noKey, elsewhere, noModel, off }

  let usable: [OpenCodeConsoleKeyRow]
  let empty: Empty?

  init(keys: [OpenCodeConsoleKeyRow], off: [OpenCodeOffTarget], on machine: IntegrationMachineOption, modelId: String) {
    let here = keys.filter { nonEmptyTrimmed($0.revision) != nil && $0.whereScope.allowsMachine(machine) }
    let useful = here.filter { $0.models.contains(modelId) }
    let disabled = off.first { $0.machineKey == machine.key && $0.harness == "opencode" }?.disabled ?? []
    usable = useful.filter { !disabled.contains("api:\($0.id)") }
    empty = !usable.isEmpty ? nil : keys.isEmpty ? .noKey : here.isEmpty ? .elsewhere : useful.isEmpty ? .noModel : .off
  }

  /// Reads the account now. Nil when any part could not be read: an old list is
  /// no base for a choice that decides who pays.
  @MainActor
  static func read(_ syncService: SyncService, on machine: IntegrationMachineOption, modelId: String) async -> Self? {
    guard let owner = nonEmptyTrimmed(AccountService.shared.identity?.userId),
          let client = await syncService.cloudServerClient() else { return nil }
    async let listData = client.send("GET", "cloud/api-connections", timeout: 15)
    async let offData = client.send("GET", "cloud/api-connections/preferences", timeout: 15)
    guard let list = try? client.decode(OpenCodeConsoleKeyList.self, from: await listData),
          let off = try? client.decode(OpenCodeConnectionPreferences.self, from: await offData),
          !Task.isCancelled, AccountService.shared.identity?.userId == owner else { return nil }
    return Self(keys: list.connections.filter(\.isConsoleKey), off: off.preferences.targets, on: machine, modelId: modelId)
  }
}

/// The account's Console keys, for the plans on OpenCode's page.
@MainActor
private final class OpenCodeConsoleKeys: ObservableObject {
  static let shared = OpenCodeConsoleKeys()

  /// `rows` is nil when the list could not be read.
  @Published private var answer: (owner: String, rows: [OpenCodeConsoleKeyRow]?, off: [OpenCodeOffTarget]?)?

  private var current: (owner: String, rows: [OpenCodeConsoleKeyRow]?, off: [OpenCodeOffTarget]?)? {
    answer.flatMap { $0.owner == AccountService.shared.identity?.userId ? $0 : nil }
  }

  private func use(_ service: String, on machine: IntegrationMachineOption?) -> OpenCodeConsoleKeyUse {
    OpenCodeConsoleKeyUse(current?.rows ?? [], off: current?.off, on: machine, service: service)
  }

  /// The account has a Console key, for any computer.
  var connected: Bool { current?.rows?.isEmpty == false }

  /// The list could not be read, so the account may have a key.
  var failed: Bool { current.map { $0.rows == nil } ?? false }

  /// The key may not be used on this computer. The other notes are facts, not faults.
  func isBlocked(on machine: IntegrationMachineOption?) -> Bool {
    use("opencode", on: machine) == .elsewhere || use("opencode-go", on: machine) == .elsewhere
  }

  /// What keeps a connected key from working in one place (desktop
  /// `consoleKeyNote`). Nil when nothing does. A key whose switch could not be
  /// read is not a problem to show.
  func note(on machine: IntegrationMachineOption?, placeName: String) -> String? {
    let services = [("Zen", use("opencode", on: machine)), ("Go", use("opencode-go", on: machine))]
    if services.contains(where: { $0.1 == .elsewhere }) {
      return "Your key isn't allowed on \(placeName). Tap Manage connection to change that."
    }
    let off = services.filter { $0.1 == .off }.map(\.0)
    if !off.isEmpty { return "\(off.joined(separator: " and ")) \(off.count == 1 ? "is" : "are") off for new chats on \(placeName)." }
    let empty = services.filter { $0.1 == .noModels }.map(\.0)
    return empty.isEmpty ? nil : "No \(empty.joined(separator: " or ")) models chosen yet."
  }

  /// The reads finished, with an answer or without one.
  var settled: Bool { current != nil }

  /// The last list stays when a read fails. Old preferences do not: they are no proof that a key is on now.
  func load(_ syncService: SyncService) async {
    guard let owner = nonEmptyTrimmed(AccountService.shared.identity?.userId) else { return }
    let client = await syncService.cloudServerClient()
    async let listData = try? client?.send("GET", "cloud/api-connections", timeout: 15)
    // An older server has no such path, and then nothing is known.
    async let offData = try? client?.send("GET", "cloud/api-connections/preferences", timeout: 15)
    let list = await listData.flatMap { try? client?.decode(OpenCodeConsoleKeyList.self, from: $0) }
    let off = await offData.flatMap { try? client?.decode(OpenCodeConnectionPreferences.self, from: $0) }
    guard !Task.isCancelled, AccountService.shared.identity?.userId == owner else { return }
    answer = (owner, list?.connections.filter(\.isConsoleKey) ?? current?.rows, off?.preferences.targets)
  }
}

/// What `encodeURIComponent` leaves as it is.
private let openCodeModelCharacters = CharacterSet(
  charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()"
)

/// The paid service a chosen model (`opencode/<service>/<model>`) belongs to.
/// Zen's free models need no key, so they count for none.
private func openCodePaidService(of modelId: String) -> String? {
  let parts = modelId.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
  guard parts.count == 3, parts[0] == "opencode", openCodeHouseProviders.contains(parts[1]),
        let model = parts[2].removingPercentEncoding, ApiConnectionValidation.isValidModelId(model),
        model.addingPercentEncoding(withAllowedCharacters: openCodeModelCharacters) == parts[2],
        model.lowercased() != "big-pickle", !model.lowercased().hasSuffix("-free") else { return nil }
  return parts[1]
}

/// The page's top: one icon of a normal size and the name. The computers come right after it.
struct OpenCodePageHeader: View {
  var body: some View {
    HStack(spacing: 10) {
      ADEBrandTile(brand: .provider("opencode"), size: 32)
      Text("OpenCode")
        .font(.title2.weight(.semibold))
        .foregroundStyle(ADEColor.textPrimary)
        .accessibilityAddTraits(.isHeader)
    }
  }
}

/// OpenCode's own three plans, and the one button that connects the paid ones.
/// The key is the account's; `machine` is the computer the page shows.
struct OpenCodePlansSection: View {
  let syncService: SyncService
  /// The place in a sentence. Nil while no computer is chosen.
  let placeName: String?
  /// Nil when the account does not list the computer, so nothing is said about its key.
  let machine: IntegrationMachineOption?
  /// A sign-in from before API keys is still saved on the computer.
  var oldSignIn = false

  @ObservedObject private var account = AccountService.shared
  /// A change to the account's API connections is a reason to read again.
  @ObservedObject private var connections = ApiConnectionsStore.shared
  @ObservedObject private var keys = OpenCodeConsoleKeys.shared
  @State private var connecting = false
  @State private var addsKey = false
  @State private var showsKeys = false

  var body: some View {
    ADESettingsSection("Plans") {
      ADESettingsRows {
        plan("Zen Free", "No sign-in")
        plan("Zen", "Pay as you go")
        plan("Go", "Subscription")
        action
      }
      if let note { ADESettingsNotice(message: note, tone: keys.connected && !keys.isBlocked(on: machine) ? .neutral : .warn) }
      Text("\(Brand.name) Free Models are separate and need no sign-in.")
        .font(.footnote)
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.horizontal, ADEKit.inset)
    }
    // Toggling a connection leaves its key revision unchanged. Reload on return too.
    .task(id: showsKeys ? [] : [account.identity?.userId] + connections.connections.map(\.revision)) {
      if !showsKeys { await keys.load(syncService) }
    }
    .navigationDestination(isPresented: $showsKeys) { SettingsApiKeysPage(syncService: syncService) }
    .sheet(isPresented: $connecting, onDismiss: {
      // The page opens after the sheet is gone, so the two do not move at once.
      if addsKey { showsKeys = true }
      addsKey = false
    }) {
      OpenCodeConnectSheet {
        addsKey = true
        connecting = false
      }
    }
  }

  private var note: String? {
    if keys.connected { return placeName.flatMap { keys.note(on: machine, placeName: $0) } }
    if keys.failed { return "Couldn't check if OpenCode is connected." }
    return oldSignIn && keys.settled ? "Your old OpenCode sign-in stopped working. Connect again to use Zen or Go." : nil
  }

  /// The last row of the plans, at the full width of a row, so it lines up with them at every text size.
  @ViewBuilder
  private var action: some View {
    if keys.connected || keys.failed {
      Button { showsKeys = true } label: {
        ADESettingsRow(title: keys.connected ? "Manage connection" : "Open API keys", titleColor: ADEColor.accent) {
          HStack(spacing: 8) {
            if keys.connected { Text("Connected").font(.subheadline).foregroundStyle(ADEColor.textSecondary) }
            ADESettingsChevron()
          }
        }
      }
      .buttonStyle(ADEKitRowButtonStyle())
    } else if keys.settled || account.identity == nil {
      ADESettingsActionRow(title: "Connect OpenCode") { connecting = true }
    } else {
      ADESettingsLoadingRow(title: "Checking…")
    }
  }

  private func plan(_ name: String, _ line: String) -> some View {
    // The line goes under the name when a large text size leaves no room beside it.
    ViewThatFits(in: .horizontal) {
      HStack(spacing: 12) {
        planName(name)
        Spacer(minLength: 12)
        planLine(line)
      }
      VStack(alignment: .leading, spacing: 2) {
        planName(name)
        planLine(line)
      }
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 11)
    .frame(maxWidth: .infinity, minHeight: 46, alignment: .leading)
    .accessibilityElement(children: .combine)
    .modifier(SettingsLinkTarget(title: name))
  }

  private func planName(_ text: String) -> some View {
    Text(text).font(.subheadline).foregroundStyle(ADEColor.textPrimary)
  }

  private func planLine(_ text: String) -> some View {
    Text(text).font(.subheadline).foregroundStyle(ADEColor.textSecondary)
  }
}

/// The short step before the API keys page.
private struct OpenCodeConnectSheet: View {
  let onAddKey: () -> Void
  @Environment(\.dismiss) private var dismiss
  @Environment(\.openURL) private var openURL
  /// Where the person makes the key.
  private static let consoleURL = URL(string: "https://opencode.ai/auth")!

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 14) {
          step(1, "Get a key from the OpenCode Console.")
          step(2, "Add it to \(Brand.name) and choose your models.")
          Text("Zen uses your OpenCode balance. Go needs a subscription.")
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
          Button("Add API key", action: onAddKey)
            .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true))
            .padding(.top, 6)
          Button("Get a key") { openURL(Self.consoleURL) }
            .buttonStyle(ADEKitButtonStyle(wide: true))
        }
        .font(.subheadline)
        .foregroundStyle(ADEColor.textPrimary)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(20)
      }
      .navigationTitle("Connect OpenCode")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
      }
    }
    .presentationDetents([.medium, .large])
  }

  /// A second line of text starts under the first one, not under the number.
  private func step(_ number: Int, _ text: String) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 8) {
      Text("\(number).").monospacedDigit().foregroundStyle(ADEColor.textSecondary)
      Text(text)
    }
    .accessibilityElement(children: .combine)
  }
}

/// The way to every provider that takes an API key.
struct OpenCodeApiKeysRow: View {
  let syncService: SyncService

  var body: some View {
    NavigationLink {
      SettingsApiKeysPage(syncService: syncService)
    } label: {
      ADESettingsRow(title: "API keys", hint: "OpenAI, Anthropic, OpenRouter and more", symbol: "key") { ADESettingsChevron() }
    }
    .buttonStyle(ADEKitRowButtonStyle())
  }
}

// MARK: - One computer's accounts

/// The model provider accounts OpenCode keeps on one computer. Reads only over
/// a live connection, so it never wakes a DAEX Cloud computer.
struct OpenCodeComputerSection: View {
  let syncService: SyncService
  let machineName: String
  /// The computer's account key, for a chat that is on it.
  var machineKey: String?
  /// The computer's live connection; nil while it is away.
  let host: ProviderAccountsHost?
  /// The computer menu's line for this computer; nil while it isn't known.
  var onSummaryChange: ((String?) -> Void)? = nil
  /// The computer still holds a sign-in from before API keys.
  var onOldSignInChange: ((Bool) -> Void)? = nil
  /// One of several cloud computers: the page shows the other providers above them.
  var isCloudComputer = false
  @Binding var route: OpenCodeSignInRoute?
  /// Something changed on the computer.
  let onChanged: () -> Void

  private enum Question {
    case use(OpenCodeLogin)
    case signOut(OpenCodeLogin)
  }

  @SavedSetting(StreamerMode.key) private var streamerMode = false
  @State private var read: OpenCodeLoginsRead?
  @State private var methods: [String: [OpenCodeSignInMethod]]?
  @State private var methodsProblem: String?
  @State private var names: [String: String] = [:]
  /// Why the last read failed. The accounts before it stay.
  @State private var readProblem: String?
  @State private var note: (text: String, tone: ADEKitTone)?
  @State private var busy = false
  @State private var question: Question?
  @State private var renaming: OpenCodeLogin?
  @State private var newName = ""
  @State private var refresh = 0
  @Environment(\.scenePhase) private var scenePhase

  private var hostTaskToken: String {
    guard let host else { return "nil" }
    return "\(AccountService.shared.identity?.userId ?? "-")|\(ObjectIdentifier(host))|\(host.providerAccountsConnected)"
  }

  private var canChange: Bool { host?.canChangeProviderAccounts == true && !busy }

  private var summaryLine: String? {
    guard let count = read?.accounts.count else { return nil }
    return count == 0 ? "No accounts" : count == 1 ? "1 account" : "\(count) accounts"
  }

  private var providerIds: [String] {
    Set((read?.accounts ?? []).map(\.providerId)).sorted {
      name(of: $0).localizedCaseInsensitiveCompare(name(of: $1)) == .orderedAscending
    }
  }

  private func name(of providerId: String) -> String { openCodeProviderName(providerId, names: names) }

  private func blockers(_ providerId: String) -> [OpenCodeBlocker] {
    (read?.blockers ?? []).filter { $0.providerId == providerId }
  }

  var body: some View {
    ADESettingsSection(
      isCloudComputer ? "Accounts on \(machineName)" : "Other providers",
      trailing: {
        Button { refresh += 1 } label: { Image(systemName: "arrow.clockwise") }
          .buttonStyle(ADEKitButtonStyle())
          .disabled(host == nil || busy)
          .accessibilityLabel("Check the OpenCode accounts on \(machineName) again")
      }
    ) {
      if let note { ADESettingsNotice(message: note.text, tone: note.tone, dismiss: { self.note = nil }) }
      if host == nil {
        ADESettingsNotice(message: "\(machineName) is offline. Its accounts show when it reconnects.", tone: .neutral)
      } else {
        if let readProblem {
          ADESettingsNotice(message: readProblem, tone: .warn, actionTitle: "Try again", action: { refresh += 1 })
        }
        if read != nil {
          ForEach(providerIds, id: \.self) { providerCard($0) }
        } else if readProblem == nil {
          ADESettingsRows { ADESettingsLoadingRow(title: "Checking OpenCode on \(machineName)…") }
        }
      }
      if read != nil || !isCloudComputer { addCard }
    }
    .task(id: "\(hostTaskToken)|\(refresh)") { await load() }
    .onAppear { onSummaryChange?(summaryLine) }
    .onChange(of: summaryLine) { _, line in onSummaryChange?(line) }
    .onChange(of: read?.legacyHouseOAuthProviderIds?.isEmpty == false, initial: true) { _, old in onOldSignInChange?(old) }
    .onDisappear {
      onSummaryChange?(nil)
      onOldSignInChange?(false)
    }
    .onChange(of: host != nil) { _, connected in
      // A computer that left never looks live.
      if !connected {
        read = nil
        readProblem = nil
      }
    }
    .onChange(of: route?.id) { _, id in
      // The sign-in sheet closed: it may have added an account.
      if id == nil { changed() }
    }
    .onChange(of: scenePhase) { _, phase in
      // The person may have stopped a listed session in the meantime.
      if phase == .active, read?.blockers?.isEmpty == false { refresh += 1 }
    }
    .alert(questionTitle, isPresented: Binding(get: { question != nil }, set: { if !$0 { question = nil } }), presenting: question) { asked in
      switch asked {
      case .use(let login):
        Button("Use this account") { run(login, "ai.opencodeAccountActivate", done: "\(name(of: login.providerId)) now uses \(shownName(login)).") }
      case .signOut(let login):
        Button("Sign out", role: .destructive) { run(login, "ai.opencodeAccountRemove") }
      }
      Button("Cancel", role: .cancel) {}
    } message: { asked in
      Text(questionMessage(asked))
    }
    .alert("Rename account", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } }), presenting: renaming) { login in
      TextField("Name", text: $newName)
      Button("Rename") {
        if let label = nonEmptyTrimmed(newName) {
          run(login, "ai.opencodeAccountRename", extra: ["label": String(label.prefix(80))])
        }
      }
      Button("Cancel", role: .cancel) {}
    }
  }

  // MARK: Rows

  @ViewBuilder
  private func providerCard(_ providerId: String) -> some View {
    let logins = (read?.accounts ?? []).filter { $0.providerId == providerId }
    let holding = blockers(providerId)
    let label = name(of: providerId)
    if !holding.isEmpty {
      ADESettingsNotice(
        message: "\(holding.count == 1 ? "A session uses" : "\(holding.count) sessions use") \(label) on \(machineName). Stop \(holding.count == 1 ? "it" : "them") before you change the account that pays.",
        tone: .warn, actionTitle: "Check again", action: { refresh += 1 }
      )
      ADESettingsRows {
        ForEach(holding) { blocker in
          ADESettingsRow(
            title: blocker.label, hint: blocker.kind == "cli" ? "Terminal" : "Chat",
            symbol: blocker.kind == "cli" ? "terminal" : "bubble.left"
          ) {
            Button("Open") { openOpenCodeBlocker(blocker, on: host, machineKey: machineKey, syncService: syncService) }
              .buttonStyle(ADEKitButtonStyle())
              .accessibilityLabel("Open \(blocker.label)")
          }
        }
      }
    }
    ADESettingsRows {
      HStack(spacing: 12) {
        ADEBrandTile(brand: .provider(providerId), size: 28)
        Text(label)
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(2)
          .fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 8)
        if openCodeNativeSignInProviders(methods ?? [:]).contains(providerId) {
          Button("Add account") { openSignIn(providerId) }
            .buttonStyle(ADEKitButtonStyle())
            .disabled(!canChange || !holding.isEmpty)
            .accessibilityLabel(holding.isEmpty ? "Add account for \(label)" : "Add account for \(label). Stop the running sessions first.")
        }
      }
      .padding(.horizontal, ADEKit.inset)
      .padding(.vertical, 10)
      ForEach(logins) { login in
        loginRow(login, alone: logins.count == 1, held: !holding.isEmpty)
      }
    }
  }

  private func loginRow(_ login: OpenCodeLogin, alone: Bool, held: Bool) -> some View {
    let title = shownName(login)
    return ADESettingsRow(
      title: title, hint: loginHint(login), symbol: login.symbol, tint: login.active ? .green : .slate,
      titleLineLimit: nil, hintLineLimit: nil
    ) {
      HStack(spacing: 8) {
        if login.active {
          ADEKitTag(text: "In use", tone: .ok, keepsCase: true)
        } else {
          Button("Use") { question = .use(login) }
            .buttonStyle(ADEKitButtonStyle())
            .disabled(!canChange || held)
            .accessibilityLabel(held ? "Use \(title). Stop the running sessions first." : "Use \(title)")
        }
        ADEMenu {
          Button {
            newName = title
            renaming = login
          } label: {
            Label("Rename", systemImage: "pencil")
          }
          // Nothing else may start to pay because a person signed out.
          let reason: String? = !login.active ? nil : held ? "Stop the running sessions first" : alone ? nil : "Use another account first"
          Button(role: .destructive) { question = .signOut(login) } label: {
            Label("Sign out", systemImage: "rectangle.portrait.and.arrow.right")
            if let reason { Text(reason) }
          }
          .disabled(reason != nil)
        } label: {
          Image(systemName: "ellipsis")
            .font(.system(size: 14, weight: .semibold))
            .foregroundStyle(ADEColor.textSecondary)
            .frame(width: 32, height: 32)
            .contentShape(Rectangle())
        }
        .disabled(!canChange)
        .accessibilityLabel("More for \(title)")
      }
    }
  }

  private func loginHint(_ login: OpenCodeLogin) -> String {
    let detail = streamerMode && login.cloud != nil ? openCodeCloudMethodName(login.cloud?.methodId) : login.detail
    guard let readiness = login.cloud?.readiness, readiness.state == "needs_login" else { return detail }
    let problem = (readiness.detail ?? "Its login is missing.")
      .replacingOccurrences(of: "this computer", with: machineName, options: .caseInsensitive)
    return [detail, problem, readiness.command.map { "Run \($0) there." }].compactMap { $0 }.joined(separator: "\n")
  }

  private var addCard: some View {
    ADESettingsRows {
      if !isCloudComputer { OpenCodeApiKeysRow(syncService: syncService) }
      if read != nil {
        // The same row as "API keys", so the two icons and names line up.
        Button { openSignIn(nil) } label: {
          ADESettingsRow(title: "Sign in to a provider", symbol: "person.crop.circle") { ADESettingsChevron() }
            .modifier(ADEKitDisabledDim())
        }
        .buttonStyle(ADEKitRowButtonStyle())
        .disabled(!canChange || openCodeNativeSignInProviders(methods ?? [:]).isEmpty)
      }
      if let methodsProblem {
        ADESettingsRow("Couldn't load the ways to sign in.", hint: methodsProblem)
      }
    }
  }

  // MARK: Words

  /// Streamer mode hides who the account is.
  private func shownName(_ login: OpenCodeLogin) -> String {
    let label = name(of: login.providerId)
    guard streamerMode else { return login.name(providerName: label) }
    return login.kind == "subscription" ? "\(label) subscription" : "\(label) account"
  }

  private var questionTitle: String {
    switch question {
    case .use(let login): return "Use \(shownName(login)) for \(name(of: login.providerId))?"
    case .signOut(let login): return "Sign out \(shownName(login))?"
    case nil: return ""
    }
  }

  private func questionMessage(_ asked: Question) -> String {
    switch asked {
    case .use(let login):
      let current = read?.accounts.first { $0.providerId == login.providerId && $0.active }
      let use = "OpenCode on \(machineName) will use \(shownName(login)) for \(name(of: login.providerId))"
      guard let current else { return "\(use)." }
      // Two logins that nobody named, or streamer mode, read the same.
      let old = shownName(current) == shownName(login) ? "the current account" : shownName(current)
      // A chat is tied to a sign-in, never to a key.
      let tied = current.kind == "api_key" ? "" : " Chats tied to \(old) need that account in use to resume."
      return "\(use) instead of \(old).\(tied)"
    case .signOut(let login):
      return login.active
        ? "OpenCode on \(machineName) stops using it."
        : "It is removed from \(machineName). The account in use stays the same."
    }
  }

  // MARK: Actions

  private func openSignIn(_ providerId: String?) {
    guard let host, let methods else { return }
    note = nil
    route = OpenCodeSignInRoute(
      host: host, machineName: machineName, machineKey: machineKey, methods: methods, names: names,
      signedIn: Set((read?.accounts ?? []).map(\.providerId)), providerId: providerId
    )
  }

  private func changed() {
    refresh += 1
    onChanged()
  }

  private func run(_ login: OpenCodeLogin, _ action: String, extra: [String: Any] = [:], done: String? = nil) {
    guard let host, !busy else { return }
    busy = true
    note = nil
    Task {
      defer { busy = false }
      do {
        let raw = try await host.runProviderAccountsCommand(action, args: ["id": login.id].merging(extra) { first, _ in first })
        let reply = try openCodeAnswer(OpenCodeLoginReply.self, from: raw)
        if reply.ok {
          note = done.map { (text: $0, tone: .ok) }
          changed()
        } else {
          // A session started since the last read: the list names it.
          if reply.blockers?.isEmpty != false { note = (reply.error ?? "That account change didn't go through.", .crit) }
          refresh += 1
        }
      } catch {
        note = (signInFailureMessage(error, machineName: machineName), .crit)
        refresh += 1
      }
    }
  }

  private func load() async {
    guard let host else { return }
    async let providerNames: Void = loadNames(host)
    await loadAccounts(host)
    await loadMethods(host)
    await providerNames
  }

  private func loadAccounts(_ host: ProviderAccountsHost) async {
    do {
      let raw = try await host.runProviderAccountsCommand("ai.opencodeAccounts", args: [:])
      let answer = try openCodeAnswer(OpenCodeLoginsRead.self, from: raw)
      guard !Task.isCancelled else { return }
      read = answer
      readProblem = nil
    } catch {
      guard !Task.isCancelled else { return }
      reportProviderReadFailure(error, op: "opencode_accounts")
      readProblem = isUnsupportedProviderActionError(error)
        ? SettingsPageCopy.updateADE(on: machineName)
        : "Couldn't read the OpenCode accounts on \(machineName). \(signInFailureMessage(error, machineName: machineName))"
    }
  }

  private func loadMethods(_ host: ProviderAccountsHost) async {
    guard !Task.isCancelled else { return }
    do {
      let raw = try await host.runProviderAccountsCommand("ai.opencodeAuthMethods", args: [:])
      let answer = try openCodeAnswer(OpenCodeSignInMethodsRead.self, from: raw)
      guard !Task.isCancelled else { return }
      methods = answer.methods
      methodsProblem = nil
    } catch {
      guard !Task.isCancelled else { return }
      reportProviderReadFailure(error, op: "opencode_methods")
      if methods == nil { methodsProblem = signInFailureMessage(error, machineName: machineName) }
    }
  }

  /// Best effort: without the computer's names, a provider shows its id's words.
  private func loadNames(_ host: ProviderAccountsHost) async {
    guard names.isEmpty, let status = try? await host.runProviderAccountsCommand("ai.getStatus", args: [:]) as? [String: Any],
          let providers = status["opencodeProviders"] as? [[String: Any]], !Task.isCancelled else { return }
    names = providers.reduce(into: [:]) { result, provider in
      if let id = provider["id"] as? String, let name = provider["name"] as? String { result[id] = name }
    }
  }
}
