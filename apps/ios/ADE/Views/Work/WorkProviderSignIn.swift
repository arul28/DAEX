import SwiftUI
import UIKit

/// The phone's sign-in card: the twin of desktop `ProviderSignInCard.tsx`.
///
/// A chat's last turn stopped because its agent is signed out on the chat's
/// machine (`errorInfo.agentCli`, read into `WorkChatEnvelope.signedOutAgent`).
/// The card takes the composer's place and runs that provider's own sign-in on
/// the chat's machine: Claude and Codex open the private sign-in terminal
/// (`ClaudeTerminalSignInSheet` over `pty.authTerminal`), while the other CLIs
/// use `ai.cliLogin*` and `ai.antigravitySignIn*` routed to that machine's
/// connection. The phone only opens the link, shows the code, and passes back
/// a pasted code; the login lands on the machine. Once the machine reads it
/// back, the turn that stopped is sent again.

/// The name a provider's card and transcript line use.
func workProviderSignInLabel(_ provider: String) -> String {
  switch provider.lowercased() {
  case "claude": return "Claude Code"
  case "codex": return "Codex"
  case "copilot": return "GitHub Copilot"
  case "grok": return "Grok Build"
  case "kimi": return "Kimi Code"
  case "droid": return "Droid"
  case "muse": return "Muse Code"
  case "devin": return "Devin"
  case "antigravity": return "Antigravity"
  case "qwen": return "Qwen Code"
  case "opencode": return "OpenCode"
  case "pi": return "Pi"
  default: return provider
  }
}

/// Who the person signs in with: "Continue with Claude". Nil when the sign-in
/// belongs to the agent itself: "Sign in to Codex" runs `codex login`, and
/// "Continue with ChatGPT" is the label of OpenAI's separate app program.
private func workProviderSignInVia(_ provider: String) -> String? {
  switch provider.lowercased() {
  case "claude": return "Claude"
  case "codex": return nil
  case "copilot": return "GitHub"
  case "grok": return "Grok Build"
  case "kimi": return "Kimi"
  case "droid": return "Factory"
  case "muse": return "Meta"
  case "devin": return "Devin"
  case "antigravity": return "Google"
  default: return workProviderSignInLabel(provider)
  }
}

enum WorkProviderSignInKind: Equatable {
  /// Claude or Codex on the machine: signed in via `ClaudeTerminalSignInSheet` (`pty.authTerminal`).
  case terminal
  /// An agent CLI ADE signs in headlessly there.
  case cli
  case antigravity
  /// Signed in by a key or a sub-provider, from Settings on that machine.
  case settings
}

func workProviderSignInKind(_ provider: String) -> WorkProviderSignInKind {
  let id = provider.lowercased()
  if ProviderAccountProvider(rawValue: id) != nil { return .terminal }
  switch id {
  case "copilot", "grok", "kimi", "droid", "muse", "devin": return .cli
  case "antigravity": return .antigravity
  default: return .settings
  }
}

/// The signed-out lines a later turn got past (an answer or a completed turn
/// after them), so the transcript reads "signed in" there. Empty unless
/// the chat was ever signed out.
func workSignInRecoveredIds(_ transcript: [WorkChatEnvelope]) -> Set<String> {
  guard transcript.contains(where: { $0.signedOutAgent != nil }) else { return [] }
  var recovered = Set<String>()
  var workedAfter = false
  for envelope in transcript.reversed() {
    if envelope.signedOutAgent != nil {
      if workedAfter { recovered.insert(envelope.id) }
      continue
    }
    switch envelope.event {
    case .assistantText(let text, _, _) where !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty:
      workedAfter = true
    case .done(let status, _, _, _, _, _, _) where status == "completed":
      workedAfter = true
    default:
      break
    }
  }
  return recovered
}

/// A route refusal isn't resolved by a fresh OAuth login. Keep the draft
/// editable, but gate Retry, the keyboard and queued sends on the same receipt.
struct WorkCloudBillingHold: Equatable {
  let sessionId: String
  let provider: String
  let failureId: String
  let reason: WorkBillingFailure
  let onKey: Bool

  var message: String {
    if reason == .subscription {
      let cli = provider == "codex" ? "Codex CLI" : "Claude Code CLI"
      return "On \(Brand.cloudName), this subscription needs \(cli). Start a CLI session or switch models."
    }
    if reason == .missingKey {
      if provider == "grok", onKey {
        return "This xAI API key isn’t available on \(Brand.cloudName). Check Provider settings, use Grok Build sign-in, or switch models."
      }
      return "This API key isn’t available on \(Brand.cloudName). Check Provider settings or switch models."
    }
    if onKey {
      if provider == "grok" {
        return "xAI API key rejected. Test or replace it in Provider settings, use Grok Build sign-in, or switch models."
      }
      return "API key rejected. Test or replace it in Provider settings, or switch models."
    }
    return "API key rejected. Choose a different model or use a subscription in a CLI session."
  }

  /// Only trust an error from the current provider, up to the last successful
  /// turn or model change. Assistant and tool text can't set a billing hold.
  static func latest(
    in transcript: [WorkChatEnvelope], sessionId: String, provider: String, onKey: Bool
  ) -> Self? {
    guard provider == "codex" || provider == "claude" || ((provider == "antigravity" || provider == "grok") && onKey) else { return nil }
    for envelope in transcript.suffix(80).reversed() where envelope.sessionId == sessionId {
      if envelope.event.startsNewProviderContext { return nil }
      switch envelope.event {
      case .error(_, _, let category, _, _, _):
        guard let reason = WorkBillingFailure(rawValue: category) else { return nil }
        if reason == .subscription && (onKey || provider == "antigravity" || provider == "grok") { return nil }
        return Self(sessionId: sessionId, provider: provider, failureId: envelope.id, reason: reason, onKey: onKey)
      case .assistantText, .userMessage, .toolCall, .toolResult, .command:
        return nil
      case .done(let status, _, _, _, _, _, _) where status != "failed":
        return nil
      case .status(let status, _, _) where status == "started":
        return nil
      default:
        continue
      }
    }
    return nil
  }
}

/// The chat's last turn stopped because its own agent is signed out, and
/// nothing has worked since: the error's envelope id (it keys the card, so a
/// dismissed card comes back for the next failure), or nil.
func workLatestSignInFailure(_ transcript: [WorkChatEnvelope], provider: String?) -> String? {
  guard let provider = provider?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !provider.isEmpty else {
    return nil
  }
  for envelope in transcript.suffix(80).reversed() {
    if let agent = envelope.signedOutAgent {
      // A tool's own CLI being signed out is not the chat's agent.
      return agent.lowercased() == provider ? envelope.id : nil
    }
    switch envelope.event {
    case .assistantText(let text, _, _) where !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty:
      return nil
    case .toolCall, .toolResult, .command, .error:
      return nil
    case .done(let status, _, _, _, _, _, _) where status == "completed":
      return nil
    case .status(let turnStatus, _, _) where turnStatus == "started":
      return nil
    default:
      continue
    }
  }
  return nil
}

/// Why the card shows: a turn stopped on the sign-in, or the machine already
/// says the agent has no login (before anything is sent).
enum WorkProviderSignInReason: Equatable {
  case failedTurn
  case noLogin
}

/// Before a send: the chat machine's `ai.getStatus` answer says this
/// provider's agent is there but has no login and no other way to run, the
/// same test as desktop's "no-login" card. Keys and sub-providers never
/// count; their status is not a login ADE can read.
func workProviderSignedOutBeforeSend(_ status: Any, provider: String) -> Bool {
  let id = provider.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  guard workProviderSignInKind(id) != .settings,
        let connections = (status as? [String: Any])?["providerConnections"] as? [String: Any],
        let connection = connections[id] as? [String: Any] else { return false }
  return connection["runtimeDetected"] as? Bool == true
    && connection["authAvailable"] as? Bool == false
    // A keychain the machine can't read is not a missing login.
    && connection["signInState"] as? String != "unknown"
    // A login ADE cannot see but the machine still runs with is not a missing one.
    && connection["runtimeAvailable"] as? Bool == false
}

/// A computer's answer on whether a chat's agent has a login there.
struct WorkProviderLoginAnswer: Equatable {
  /// `providerSignInCardKey`: the computer and the provider it is about.
  let cardKey: String
  let signedOut: Bool
}

/// The agents each computer last said have no login, kept between launches: a
/// chat left with the sign-in card on it comes back with the card, not with a
/// prompt box the card then replaces. The computer's next answer decides.
@MainActor
enum WorkSignedOutAgents {
  private static let defaultsKey = "ade.work.signedOutAgents.v1"
  private static var known = Set(UserDefaults.standard.stringArray(forKey: defaultsKey) ?? [])

  /// Names a computer: hashed.
  private static func entry(_ provider: String, on host: ProviderAccountsHost) -> String? {
    let machine = (host as? SyncService)?.workspaceMachineKey ?? (host as? MachineConnection)?.machineKey
    guard let machine else { return nil }
    return DpopKeyService.sha256Hex("\(machine)|\(provider.lowercased())")
  }

  /// Only while the computer is there, or on its way: with it away the answer
  /// may be old, and the chat must stay writable.
  static func remembers(_ provider: String, on host: ProviderAccountsHost) -> Bool {
    guard !known.isEmpty, let entry = entry(provider, on: host), known.contains(entry) else { return false }
    let link = (host as? SyncService)?.presentedLink ?? (host as? MachineConnection)?.presentedLink
    return link?.showsLive == true
  }

  static func record(_ provider: String, signedOut: Bool, on host: ProviderAccountsHost) {
    guard let entry = entry(provider, on: host), known.contains(entry) != signedOut else { return }
    if signedOut { known.insert(entry) } else { known.remove(entry) }
    UserDefaults.standard.set(known.sorted(), forKey: defaultsKey)
  }

  static func removeAll() {
    known = []
    UserDefaults.standard.removeObject(forKey: defaultsKey)
  }
}

/// A failed sign-in command in words. Transport and wake failures get the
/// plain sync sentence; host refusals keep the machine's own message.
func workSignInFailureMessage(_ error: Error) -> String {
  signInFailureMessage(error)
}

/// A sign-in page link the card may open: http(s) only, whatever a CLI printed.
func workSignInPageURL(_ url: String?) -> URL? {
  guard let url, let link = URL(string: url), let scheme = link.scheme?.lowercased(),
        scheme == "https" || scheme == "http" else { return nil }
  return link
}

/// How Antigravity signs in on a machine (`ai.antigravitySignInStart`).
enum AntigravitySignInMethod: Equatable {
  /// Google's page, with its code pasted back.
  case google
  /// The Gemini API key saved on that machine.
  case geminiKey
  /// Google Cloud's Agent Platform. An empty project or location clears the saved one.
  case agentPlatform(project: String, location: String)

  /// The phone is never the machine, so Google's code always comes back by paste.
  var startArgs: [String: Any] {
    switch self {
    case .google:
      return ["method": "oauth-personal", "transport": "paste"]
    case .geminiKey:
      return ["method": "gemini-api-key", "transport": "paste"]
    case .agentPlatform(let project, let location):
      return [
        "method": "agent-platform", "transport": "paste",
        "agentPlatform": ["project": project, "location": location],
      ]
    }
  }
}

/// One sign-in on the chat's machine, whichever host flow the provider uses.
@MainActor
final class WorkProviderSignInController: ObservableObject {
  enum Phase: Equatable { case idle, starting, waiting, verifying, done, failed }

  @Published private(set) var phase: Phase = .idle
  @Published private(set) var url: String?
  @Published private(set) var deviceCode: String?
  @Published private(set) var awaitingCode = false
  @Published private(set) var submitting = false
  @Published private(set) var reconnecting = false
  @Published var message: String?

  let provider: String
  let kind: WorkProviderSignInKind
  /// Antigravity's method of the current try.
  private var method: AntigravitySignInMethod = .google
  private(set) var host: ProviderAccountsHost?
  private let pollLoop: SignInPollLoop
  private let startRetryWaitsNanoseconds: [UInt64]
  private let submitRetryWaitsNanoseconds: [UInt64]
  private let openURLHandler: (URL) -> Void
  private var loginId: String?
  private var openedLoginId: String?
  /// The Antigravity sign-in that asked for a code. Once it stops asking, it has the code.
  private var askedForCodeLoginId: String?
  private var attempt = 0

  init(
    provider: String,
    host: ProviderAccountsHost?,
    instanceId: String?,
    pollIntervalNanoseconds: UInt64 = 1_000_000_000,
    reconnectPollIntervalNanoseconds: UInt64 = 1_500_000_000,
    startRetryWaitsNanoseconds: [UInt64] = WorkProviderSignInController.hostWakeRetrySeconds.map { $0 * 1_000_000_000 },
    submitRetryWaitsNanoseconds: [UInt64] = signInSubmitReconnectRetryNanoseconds,
    openURLHandler: @escaping (URL) -> Void = { UIApplication.shared.open($0) }
  ) {
    self.provider = provider.lowercased()
    self.kind = workProviderSignInKind(provider)
    self.host = host
    self.pollLoop = SignInPollLoop(
      intervalNanoseconds: pollIntervalNanoseconds,
      reconnectIntervalNanoseconds: reconnectPollIntervalNanoseconds
    )
    self.startRetryWaitsNanoseconds = startRetryWaitsNanoseconds
    self.submitRetryWaitsNanoseconds = submitRetryWaitsNanoseconds
    self.openURLHandler = openURLHandler
  }

  #if DEBUG
  /// Fixture screens: a sign-in frozen at one phase, with nothing to reach.
  convenience init(fixtureProvider provider: String, phase: Phase, url: String?, deviceCode: String?, awaitingCode: Bool = false) {
    self.init(provider: provider, host: nil, instanceId: nil)
    self.phase = phase
    self.url = url
    self.deviceCode = deviceCode
    self.awaitingCode = awaitingCode
  }
  #endif

  /// Changes with every start, cancel and close: work that ends later compares it.
  var attemptToken: Int { attempt }
  var signingIn: Bool { phase == .starting || phase == .waiting || phase == .verifying }
  /// The phone has a connection to the chat's machine to sign in on.
  var canReachMachine: Bool { host != nil }

  /// `newHost`: the live connection of a computer this tap just woke.
  func start(
    kimiRegion: String = "global",
    method: AntigravitySignInMethod = .google,
    on newHost: ProviderAccountsHost? = nil
  ) async {
    guard let host = newHost ?? host, !signingIn else { return }
    await stopOnHost()
    self.host = host
    self.method = method
    askedForCodeLoginId = nil
    attempt += 1
    let current = attempt
    phase = .starting
    reconnecting = false
    message = nil
    url = nil
    deviceCode = nil
    awaitingCode = false
    do {
      let started = try await retryTransientSignInTransport(
        host: host,
        waits: startRetryWaitsNanoseconds,
        shouldRetry: isPreDispatchSignInTransportError,
        isCancelled: { [weak self] in self?.attempt != current },
        onReconnecting: { [weak self] in
          if self?.attempt == current { self?.reconnecting = true }
        }
      ) {
        try await self.begin(on: host, kimiRegion: kimiRegion, attempt: current)
      }
      reconnecting = false
      if started { schedulePoll(attempt: current) }
    } catch {
      guard current == attempt else { return }
      reconnecting = false
      phase = .failed
      message = signInFailureMessage(error)
    }
  }

  /// Starts the provider's sign-in on the machine. False when there is
  /// nothing to wait for (a newer attempt took over, or no flow here).
  private func begin(on host: ProviderAccountsHost, kimiRegion: String, attempt current: Int) async throws -> Bool {
    switch kind {
    case .cli:
      var args: [String: Any] = ["provider": provider]
      if provider == "kimi" { args["kimiRegion"] = kimiRegion }
      if provider == "grok" { args["deviceAuth"] = true }
      let raw = try await host.runProviderAccountsCommand("ai.cliLoginStart", args: args)
      guard current == attempt else { return false }
      applyCli(raw)
    case .antigravity:
      let raw = try await host.runProviderAccountsCommand("ai.antigravitySignInStart", args: method.startArgs)
      guard current == attempt else { return false }
      applyAntigravity(raw)
    case .terminal, .settings:
      phase = .idle
      return false
    }
    return true
  }

  /// Waits between tries when the machine is waking or reconnecting before a
  /// sign-in has started on the host.
  static let hostWakeRetrySeconds: [UInt64] = [2, 3, 5]

  /// Pauses status polling while the app leaves the foreground (for example,
  /// while approving in Safari) and resumes immediately on return so a
  /// suspended background socket never collapses an active sign-in. Only
  /// resumes once `.waiting` or `.verifying` (never during `.starting`, while
  /// `begin()` is still in flight).
  func setSceneActive(_ active: Bool) {
    guard pollLoop.setSceneActive(active) else { return }
    if phase == .waiting || phase == .verifying {
      schedulePoll(attempt: attempt, immediate: true)
    }
  }

  func submit(code: String) async {
    let trimmed = code.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let host, let loginId, !trimmed.isEmpty, !submitting else { return }
    let current = attempt
    submitting = true
    message = nil
    defer { submitting = false }
    let kind = self.kind
    do {
      try await retryTransientSignInTransport(
        host: host,
        waits: submitRetryWaitsNanoseconds,
        isCancelled: { [weak self] in self?.attempt != current },
        onReconnecting: { [weak self] in
          if self?.attempt == current { self?.reconnecting = true }
        }
      ) {
        switch kind {
        case .cli:
          let raw = try await host.runProviderAccountsCommand("ai.cliLoginSubmitCode", args: ["loginId": loginId, "code": trimmed])
          guard current == self.attempt else { return }
          self.applyCli(raw)
        case .antigravity:
          let raw = try await host.runProviderAccountsCommand("ai.antigravitySignInComplete", args: ["flowId": loginId, "callbackUrl": trimmed])
          guard current == self.attempt else { return }
          self.applyAntigravity(raw)
        case .terminal, .settings:
          return
        }
      }
      if current == attempt { reconnecting = false }
    } catch {
      guard current == attempt else { return }
      reconnecting = false
      // The first send arrived and only its answer was lost: the check is on.
      guard phase != .verifying, phase != .done else { return }
      message = signInFailureMessage(error)
    }
  }

  func cancel() async {
    attempt += 1
    await stopOnHost()
    reconnecting = false
    phase = .idle
    url = nil
    deviceCode = nil
    awaitingCode = false
  }

  /// Stops the machine's sign-in when the card goes away mid-flow, so its CLI
  /// does not hold on until its timeout, and leaves the card ready to start
  /// again if SwiftUI shows this same card later.
  func close() {
    attempt += 1
    let wasSigningIn = signingIn
    let stop = detachLogin()
    reconnecting = false
    phase = .idle
    url = nil
    deviceCode = nil
    awaitingCode = false
    guard wasSigningIn, let stop else { return }
    Task { await stop() }
  }

  private func stopOnHost() async {
    guard signingIn, let stop = detachLogin() else {
      pollLoop.stop()
      return
    }
    await stop()
  }

  /// Takes the running login off the card and returns the call that stops it
  /// on the machine. Bound to that login's id, so it cannot stop a sign-in
  /// started after it.
  private func detachLogin() -> (() async -> Void)? {
    pollLoop.stop()
    guard let host, let loginId else { return nil }
    self.loginId = nil
    let kind = self.kind
    return {
      switch kind {
      case .cli:
        _ = try? await host.runProviderAccountsCommand("ai.cliLoginCancel", args: ["loginId": loginId])
      case .antigravity:
        _ = try? await host.runProviderAccountsCommand("ai.antigravitySignInCancel", args: ["flowId": loginId])
      case .terminal, .settings:
        break
      }
    }
  }

  private func schedulePoll(attempt current: Int, immediate: Bool = false) {
    guard let host, phase == .waiting || phase == .verifying else { return }
    pollLoop.start(
      immediate: immediate,
      host: host,
      isLive: { [weak self] in
        guard let self else { return false }
        return current == self.attempt && (self.phase == .waiting || self.phase == .verifying)
      },
      onReconnecting: { [weak self] value in
        if self?.attempt == current { self?.reconnecting = value }
      },
      poll: { [weak self] in
        guard let self, current == self.attempt else { return }
        switch self.kind {
        case .cli:
          guard let loginId = self.loginId else { return }
          let raw = try await host.runProviderAccountsCommand("ai.cliLoginStatus", args: ["loginId": loginId])
          guard current == self.attempt else { return }
          self.applyCli(raw)
        case .antigravity:
          let raw = try await host.runProviderAccountsCommand("ai.antigravitySignInStatus", args: [:])
          guard current == self.attempt else { return }
          // The status is the machine's newest sign-in: never follow one that another client started.
          if let loginId = self.loginId, !loginId.isEmpty,
             let running = (raw as? [String: Any])?["flowId"] as? String, running != loginId {
            self.phase = .failed
            self.message = "Another Antigravity sign-in started on that computer. Try again."
            return
          }
          self.applyAntigravity(raw)
        case .terminal, .settings:
          return
        }
      },
      onFatalError: { [weak self] error in
        guard let self, current == self.attempt else { return }
        self.phase = .failed
        self.message = signInFailureMessage(error)
      }
    )
  }

  private func apply(state: String, loginId: String, url: String?, deviceCode: String?, awaitingCode: Bool, message: String?) {
    self.loginId = loginId
    // A stopped sign-in sends no link; the steps still show it stopped after the page opened.
    self.url = url ?? (state == "failed" ? self.url : nil)
    self.deviceCode = deviceCode
    self.awaitingCode = awaitingCode
    switch state {
    case "succeeded":
      // The machine has a sign-in now: its free-models answer is out of date.
      if let host { WorkFreeModelsStatusStore.shared.invalidate(for: host) }
      phase = .done
      self.message = nil
    case "verifying":
      phase = .verifying
      self.message = nil
    case "running":
      phase = .waiting
      openOnce(loginId: loginId, url: url)
    case "cancelled":
      phase = .idle
    default:
      phase = .failed
      self.message = message ?? "The sign-in did not finish. Try again."
    }
  }

  private func applyCli(_ raw: Any) {
    guard let dict = raw as? [String: Any], let loginId = dict["loginId"] as? String else { return }
    apply(
      state: dict["state"] as? String ?? "failed",
      loginId: loginId,
      url: dict["url"] as? String,
      deviceCode: dict["deviceCode"] as? String,
      awaitingCode: dict["awaitingCode"] as? Bool ?? false,
      message: dict["message"] as? String
    )
  }

  private func applyAntigravity(_ raw: Any) {
    guard let dict = raw as? [String: Any] else { return }
    let flowId = dict["flowId"] as? String ?? loginId ?? ""
    let phaseText = dict["phase"] as? String ?? "failed"
    let asksForCode = dict["acceptsCallbackUrl"] as? Bool ?? false
    if asksForCode { askedForCodeLoginId = flowId }
    let state: String
    switch phaseText {
    case "succeeded": state = "succeeded"
    case "verifying": state = "verifying"
    // The code arrived there and Google still checks it.
    case "waiting" where !asksForCode && askedForCodeLoginId == flowId: state = "verifying"
    // A key has no page to approve: the machine only checks it.
    case "starting" where method != .google, "waiting" where method != .google: state = "verifying"
    case "starting", "waiting": state = "running"
    case "cancelled", "idle": state = "cancelled"
    default: state = "failed"
    }
    apply(
      state: state,
      loginId: flowId,
      url: dict["authorizationUrl"] as? String,
      deviceCode: nil,
      awaitingCode: asksForCode,
      message: dict["message"] as? String
    )
  }

  /// The sign-in page opens in Safari once per sign-in.
  private func openOnce(loginId: String, url: String?) {
    guard let link = workSignInPageURL(url), openedLoginId != loginId else { return }
    openedLoginId = loginId
    openURLHandler(link)
  }
}

/// The card in the composer's place.
struct WorkProviderSignInCard: View {
  let provider: String
  let machineName: String
  let reason: WorkProviderSignInReason
  let onSignedIn: () -> Void
  let onDismiss: () -> Void
  /// A brand-new person on a machine with free models: switch the chat to the
  /// machine's free default instead of signing in. Nil hides the offer.
  let onUseFreeModel: (() -> Void)?
  private let authHost: ProviderAccountsHost?
  private let authInstanceId: String?
  /// The DAEX Cloud computer of a chat with no connection of its own (it
  /// sleeps): only a tap wakes it.
  private let cloudInstanceId: String?
  @State private var showTerminal = false
  @State private var activeTerminalHost: ProviderAccountsHost?
  @State private var wakingCloud = false
  @State private var wakeFailed = false
  @State private var savedClaudeKey = false
  @State private var savedGrokKey = false
  @State private var addingKey = false
  @StateObject private var accountKeys = AccountProviderKeysStore()
  private let keyPlace: AccountProviderApiKeySheet.Place
  @StateObject private var controller: WorkProviderSignInController
  @Environment(\.scenePhase) private var scenePhase
  @State private var code = ""
  @State private var copied = false
  @State private var kimiRegion = "global"

  init(
    provider: String,
    machineName: String,
    host: ProviderAccountsHost?,
    instanceId: String?,
    cloudInstanceId: String? = nil,
    keyPlace: AccountProviderApiKeySheet.Place,
    reason: WorkProviderSignInReason = .failedTurn,
    onSignedIn: @escaping () -> Void,
    onDismiss: @escaping () -> Void,
    onUseFreeModel: (() -> Void)? = nil
  ) {
    self.provider = provider
    self.machineName = machineName
    self.reason = reason
    self.onSignedIn = onSignedIn
    self.onDismiss = onDismiss
    self.onUseFreeModel = onUseFreeModel
    authHost = host
    authInstanceId = instanceId
    self.cloudInstanceId = cloudInstanceId
    self.keyPlace = keyPlace
    _controller = StateObject(wrappedValue: WorkProviderSignInController(provider: provider, host: host, instanceId: instanceId))
  }

  private var label: String { workProviderSignInLabel(provider) }
  private var tint: Color { providerTint(provider) }
  private var linkHost: String? { controller.url.flatMap { URL(string: $0)?.host }.map { $0.replacingOccurrences(of: "www.", with: "") } }

  /// The connection to sign in on: the one a wake brought, else the chat's own.
  private var signInHost: ProviderAccountsHost? { activeTerminalHost ?? authHost }

  /// The DAEX Cloud computer a tap has to wake first. A read, never a wake.
  private var sleepingCloudId: String? {
    guard signInHost?.providerAccountsConnected != true else { return nil }
    return SyncMenuSafePublisher.shared.service.sleepingCloudInstanceId(for: authHost) ?? cloudInstanceId
  }

  var body: some View {
    if provider == "claude" || provider == "codex" {
      let shortLabel = provider == "codex" ? "Codex" : "Claude"
      let connected = signInHost?.providerAccountsConnected == true
      let sleepingCloudId = self.sleepingCloudId
      let safeInstanceId: String? = {
        guard let raw = authInstanceId?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
        if raw.hasPrefix("claude-pass-") { return nil }
        return raw
      }()
      ClaudeSignInCard(provider: provider, machineName: machineName, onClose: {
        controller.close()
        onDismiss()
      }) {
        if savedClaudeKey {
          Text("API key saved. Select it in the model picker or sign in to continue with this subscription.")
            .font(.caption)
        }
        let cloudPlan = (keyPlace.isCloud || cloudInstanceId != nil) ? CloudPlan.offered(provider, instanceId: safeInstanceId) : nil
        if cloudPlan != nil { Text("Where should \(shortLabel) stay signed in?").font(.subheadline.weight(.semibold)) }
        Button(wakingCloud ? "Waking \(Brand.cloudName)…" : cloudPlan != nil ? "Only this computer" : "Sign in to \(shortLabel)") {
          if let sleepingCloudId {
            wakeFailed = false
            wakingCloud = true
            Task {
              let liveHost = await SyncMenuSafePublisher.shared.service.claudeAuthHost(instanceId: sleepingCloudId, wake: true)
              wakingCloud = false
              if let liveHost {
                activeTerminalHost = liveHost
                showTerminal = true
              } else {
                wakeFailed = true
              }
            }
          } else if let signInHost, connected {
            activeTerminalHost = signInHost
            showTerminal = true
          }
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true))
        .disabled(wakingCloud || (!connected && sleepingCloudId == nil))
        .sheet(isPresented: $showTerminal) {
          if let host = signInHost {
            ClaudeTerminalSignInSheet(
              provider: provider,
              host: host,
              machineName: machineName,
              instanceId: safeInstanceId,
              fallbackToDefaultAccount: true,
              onKeySaved: { savedClaudeKey = true }
            ) { _ in onSignedIn() }
          }
        }
        if let cloudPlan {
          CloudPlanConnection(plan: cloudPlan, syncService: SyncMenuSafePublisher.shared.service, inChat: true, instanceId: safeInstanceId) {
            if let host = signInHost, host.providerAccountsConnected,
               let accountProvider = ProviderAccountProvider(rawValue: provider) {
              _ = try? await ProviderAccountsClient(host: host).refresh(accountProvider, instanceId: safeInstanceId)
            }
            onSignedIn()
          }
        }
        if wakeFailed {
          Text("Couldn’t wake \(Brand.cloudName). Try again.")
            .font(.caption)
            .foregroundStyle(ADEColor.dangerText)
        } else if !connected && sleepingCloudId == nil {
          Text("\(machineName) is offline. Reconnect it to sign in.")
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
        }
        if let onUseFreeModel { freeModelOffer(onUseFreeModel) }
      }
      .onDisappear { controller.close() }
    } else {
      standardCard
    }
  }

  private var standardCard: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 10) {
        WorkProviderLogo(provider: provider, tint: tint, size: 30)
        VStack(alignment: .leading, spacing: 2) {
          // Not "again": a computer that was never signed in stops a turn the same way.
          Text("Sign in to \(label)")
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
          Text("on \(machineName)")
            .font(.caption)
            .foregroundStyle(ADEColor.textMuted)
        }
        Spacer(minLength: 0)
        Button {
          controller.close()
          onDismiss()
        } label: {
          Image(systemName: "xmark")
            .font(.system(size: 12, weight: .bold))
            .foregroundStyle(ADEColor.textMuted)
            .frame(width: 28, height: 28)
        }
        .accessibilityLabel("Not now")
      }

      Text(savedGrokKey && provider == "grok"
        ? "xAI key saved. Choose it for a new chat, or sign in to continue this one."
        : reason == .noLogin
        ? "\(label) isn't signed in on \(machineName) yet."
        : controller.kind == .settings
          ? "\(label) isn't signed in on \(machineName). Sign it in from Settings › Providers on that computer, then send."
          : "\(label) isn't signed in on \(machineName). Your message sends as soon as you sign in.")
        .font(.footnote)
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)

      if controller.kind != .settings {
        if controller.signingIn || controller.phase == .done {
          // A dropped link mid-flow keeps the steps: the page stays open in Safari.
          actionRow
        } else if wakingCloud || sleepingCloudId != nil {
          wakeRow
        } else if controller.canReachMachine {
          actionRow
        } else {
          Text("The phone can't reach \(machineName) right now. Reconnect to it to sign in.")
            .font(.caption)
            .foregroundStyle(ADEColor.textMuted)
            .fixedSize(horizontal: false, vertical: true)
        }
      }

      if signInHost != nil, provider == "grok" || ProviderSignInKeySheet.supports(provider), controller.phase != .done, !wakingCloud, sleepingCloudId == nil {
        Button(provider == "grok"
          ? (accountKeys.summary(for: .xai) == nil ? "Add API key" : "Manage API key")
          : "Use API key instead") { addingKey = true }
          .font(.footnote.weight(.medium))
          .foregroundStyle(ADEColor.textSecondary)
          .padding(.vertical, 6)
          .contentShape(Rectangle())
      }

      if let onUseFreeModel, !controller.signingIn, controller.phase != .done {
        freeModelOffer(onUseFreeModel)
      }

      if let message = controller.message, !message.isEmpty {
        Text(message)
          .font(.caption)
          .foregroundStyle(ADEColor.danger)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .padding(14)
    .background(tint.opacity(0.08), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(tint.opacity(0.35), lineWidth: 1))
    .task(id: provider == "grok" ? signInHost.map { "\(ObjectIdentifier($0))|\($0.providerAccountsConnected)" } : nil) {
      guard provider == "grok", let signInHost else { return }
      await accountKeys.load(using: signInHost)
    }
    // On the card, not on its button: a dropped link must not close it.
    .sheet(isPresented: $addingKey) {
      if let signInHost, provider == "grok" {
        if !accountKeys.loaded && !accountKeys.unsupported && accountKeys.errorMessage == nil {
          NavigationStack {
            ADELoadingStateView(title: "Checking saved xAI API key…")
              .navigationTitle("xAI API key")
              .navigationBarTitleDisplayMode(.inline)
              .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                  Button("Cancel") { addingKey = false }
                }
              }
          }
          .task { await accountKeys.load(using: signInHost) }
        } else {
          AccountProviderApiKeySheet(
            provider: .xai,
            host: signInHost,
            place: keyPlace,
            machineOptions: integrationMachineOptions(account: AccountService.shared, syncService: SyncMenuSafePublisher.shared.service),
            store: accountKeys,
            existing: accountKeys.summary(for: .xai),
            onSaved: { _ in
              // Saving a key does not authorize replaying a subscription turn.
              savedGrokKey = true
            }
          )
        }
      } else if let signInHost {
        ProviderSignInKeySheet(provider: provider, host: signInHost, onSaved: {
          controller.close()
          // Antigravity's sheet also connects it with the key, so it can run now.
          if controller.kind == .antigravity { onSignedIn() } else { onDismiss() }
        })
      }
    }
    .onAppear { controller.setSceneActive(scenePhase == .active) }
    .onChange(of: scenePhase) { _, next in
      controller.setSceneActive(next == .active)
    }
    .onChange(of: controller.phase) { _, phase in
      if phase == .done { onSignedIn() }
    }
    .onDisappear { controller.close() }
    .accessibilityElement(children: .contain)
  }

  /// The chat's DAEX Cloud computer sleeps: the tap wakes it, then the sign-in starts there.
  private var wakeRow: some View {
    let awake = SyncMenuSafePublisher.shared.service.cloudServerInstances.first { $0.id == sleepingCloudId }?.isAwake == true
    return VStack(alignment: .leading, spacing: 8) {
      Button {
        guard let sleepingCloudId, !wakingCloud else { return }
        wakeFailed = false
        wakingCloud = true
        let token = controller.attemptToken
        Task {
          let liveHost = await SyncMenuSafePublisher.shared.service.claudeAuthHost(instanceId: sleepingCloudId, wake: true)
          // The card closed during the wake: no sign-in page opens on another screen.
          guard token == controller.attemptToken else { return }
          wakingCloud = false
          guard let liveHost else {
            wakeFailed = true
            return
          }
          activeTerminalHost = liveHost
          await controller.start(kimiRegion: kimiRegion, on: liveHost)
        }
      } label: {
        HStack(spacing: 6) {
          if wakingCloud { ProgressView().controlSize(.small).tint(.white) }
          Text(wakingCloud
            ? (awake ? "Connecting to \(Brand.cloudName)…" : "Waking \(Brand.cloudName)…")
            : (awake ? "Connect and sign in" : "Wake and sign in"))
            .font(.subheadline.weight(.semibold))
        }
        .frame(maxWidth: .infinity)
        .frame(height: 40)
      }
      .buttonStyle(.borderedProminent)
      .tint(tint)
      .disabled(wakingCloud)
      if wakeFailed {
        Text(awake ? "Couldn’t connect to \(Brand.cloudName). Try again." : "Couldn’t wake \(Brand.cloudName). Try again.")
          .font(.caption)
          .foregroundStyle(ADEColor.dangerText)
      } else {
        Text(awake
          ? "This phone isn't connected to \(machineName) right now."
          : "\(machineName) is asleep. \(CloudBalanceWords(AccountCloudStore.shared.account).wakingUses)")
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
  }

  @ViewBuilder
  private var actionRow: some View {
    if controller.phase == .waiting || controller.phase == .verifying {
      // The same parts as the Settings sheet: the account note, then the steps
      // with the code, its QR and Open sign-in page.
      VStack(alignment: .leading, spacing: 10) {
        Text(providerSignInAccountNote(provider: provider, expected: nil))
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
        ProviderSignInStepList(controller: controller, code: $code, compact: true)
        cancelButton
      }
    } else {
      if provider.lowercased() == "kimi" && !controller.signingIn {
        Picker("Kimi account region", selection: $kimiRegion) {
          Text("kimi.ai").tag("global")
          Text("kimi.com (China)").tag("mainland-cn")
        }
        .pickerStyle(.segmented)
      }
      HStack(spacing: 12) {
        Button {
          copied = false
          Task { await controller.start(kimiRegion: kimiRegion) }
        } label: {
          HStack(spacing: 6) {
            if controller.signingIn || controller.phase == .done {
              ProgressView().controlSize(.small).tint(.white)
            }
            Text(primaryTitle)
              .font(.subheadline.weight(.semibold))
          }
          .frame(maxWidth: .infinity)
          .frame(height: 40)
        }
        .buttonStyle(.borderedProminent)
        .tint(tint)
        .disabled(controller.signingIn || controller.phase == .done)
        if controller.signingIn {
          cancelButton
        }
      }
    }
  }

  /// The other way in for a new person: chat now on a free model.
  private func freeModelOffer(_ action: @escaping () -> Void) -> some View {
    HStack(spacing: 8) {
      Text("No account yet?")
        .font(.footnote)
        .foregroundStyle(ADEColor.textSecondary)
      Button(action: action) {
        Label("Use a free model", systemImage: "gift")
          .font(.footnote.weight(.semibold))
      }
      .buttonStyle(.plain)
      .foregroundStyle(ADEColor.success)
      .accessibilityIdentifier("Work.SignIn.UseFreeModel")
      .accessibilityHint("Switches this chat to a free model. No account or key needed.")
      Spacer(minLength: 0)
    }
  }

  private var primaryTitle: String {
    switch controller.phase {
    case .starting: return "Starting…"
    case .verifying, .done: return "Checking…"
    case .waiting: return linkHost.map { "Waiting for \($0)…" } ?? "Waiting for the browser…"
    case .failed: return "Try again"
    case .idle:
      return workProviderSignInVia(provider).map { "Continue with \($0)" }
        ?? "Sign in to \(workProviderSignInLabel(provider))"
    }
  }

  private var cancelButton: some View {
    Button("Cancel") {
      Task { await controller.cancel() }
    }
    .font(.footnote)
    .foregroundStyle(ADEColor.textMuted)
  }
}
