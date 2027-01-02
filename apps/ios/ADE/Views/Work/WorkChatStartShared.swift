import Combine
import SwiftUI

// What Work's new chat and the Hub's composer share when Send starts
// something: the request they build, the calls a start makes (the phone-run
// machine's and the start in one go's, when a machine's link is down), and
// DAEX Cloud's checks before a start through the account.
// Each screen maps the answers to its own page, toast and draft.

/// A model picked with a stored key keeps that route on both launch surfaces.
func workLaunchCredential(_ modelId: String, option: WorkModelOption?, catalog: CloudCatalogProvider?) -> String? {
  (option?.id == modelId ? option?.credentialId : nil) ?? catalog?.models.first { $0.id == modelId }?.credentialId
}

/// Used by the picker, both composers and the final Send check. A person who
/// picked a particular key never starts a subscription session by accident.
enum WorkCloudChatRoute: Equatable {
  case ready, cliOnly, chooseKey, rejected, missing, unknown

  /// A named account and a one-chat key are mutually exclusive. A catalog
  /// default cannot override the account the person just picked.
  static func credential(
    onCloud: Bool, provider: String, cli: Bool, modelCredential: String?,
    accountId: String? = nil, choseKey: Bool, choseGoogle: Bool
  ) -> String? {
    // A catalog credential is never a request to select the Copilot token.
    if provider == "copilot" { return nil }
    guard onCloud, ["claude", "codex", "antigravity", "grok"].contains(provider) else { return modelCredential }
    if cli || accountId != nil || ((provider == "antigravity" || provider == "grok") && choseGoogle) {
      return modelCredential == "default" ? nil : modelCredential
    }
    // A catalog row cannot grant one-chat billing consent.
    if choseKey { return "default" }
    return modelCredential == "default" ? nil : modelCredential
  }

  @MainActor static func resolve(
    onCloud: Bool, provider: String, credentialId: String?, presetId: String? = nil,
    keyState: CloudSignInKeyState, cli: Bool = false, accountId: String? = nil
  ) -> Self {
    guard onCloud, presetId == nil else { return .ready }
    // Google and Grok Build sign-ins remain available independently of any saved API key.
    if provider == "antigravity" || provider == "grok" {
      guard credentialId == "default" else { return .ready }
      return picked(keyState)
    }
    guard provider == "codex" || provider == "claude" else { return .ready }
    if let credentialId {
      guard credentialId == "default" else { return .ready }
      return picked(keyState)
    }
    // The CLI runs on the subscription whatever the saved key's state.
    if cli { return .ready }
    // While a Cloud subscription plan is on, an explicit account choice skips automatic API key billing;
    // with no account picked yet, block when the API key check is unknown so an automatic Cloud key is never billed silently.
    if CloudPlan.isOn(provider) {
      return accountId == nil && keyState == .unknown ? .unknown : .ready
    }
    switch keyState {
    case .automatic: return accountId == nil ? .ready : .chooseKey
    case .explicit: return .chooseKey
    case .rejected: return .rejected
    case .absent: return .cliOnly
    case .unknown: return .unknown
    }
  }

  /// A key the person picked for this start: it runs only if it is usable now.
  private static func picked(_ keyState: CloudSignInKeyState) -> Self {
    switch keyState {
    case .automatic, .explicit: return .ready
    case .rejected: return .rejected
    case .absent: return .missing
    case .unknown: return .unknown
    }
  }

  var issue: String? {
    switch self {
    case .rejected: return "This API key was rejected. Test or replace it in Provider settings."
    case .missing: return "This API key isn’t enabled for \(Brand.cloudName). Check Provider settings."
    case .unknown: return "Couldn’t check this sign-in. Check the connection and try again."
    default: return nil
    }
  }

  var badge: String? {
    switch self {
    case .ready, .unknown: return nil
    case .chooseKey: return "CLI or API key"
    case .cliOnly: return "CLI on Cloud"
    case .rejected: return "Key rejected"
    case .missing: return "Check key"
    }
  }
}

/// Shared single-line Cloud CLI notice strip + info popover used by both
/// `WorkNewChatScreen` and `HubComposerDrawer` for Claude and Codex on DAEX Cloud,
/// while the account server's switch for that subscription is off.
struct WorkCloudCliNoteView: View {
  let provider: String
  let paused: Bool
  let onSwitchToCli: () -> Void
  var onUseKey: (() -> Void)? = nil
  var onRunLocallyAndCloud: (() -> Void)? = nil
  let onSwitchModel: () -> Void
  @State private var showDetails = false

  private var isCodex: Bool { provider == "codex" }
  private var label: String { isCodex ? "ChatGPT" : "Claude" }
  private var tint: Color { providerTint(isCodex ? "codex" : "claude") }

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      HStack(spacing: 5) {
        WorkProviderBareLogo(provider: isCodex ? "codex" : "claude", fallbackSymbol: "terminal", tint: tint, size: 13)
        ViewThatFits(in: .horizontal) {
          Text("\(label) sign-in uses the CLI on \(Brand.cloudName)").fixedSize()
          Text("\(label) sign-in uses the CLI on Cloud")
        }
        .foregroundStyle(ADEColor.textPrimary)
        Button { showDetails = true } label: {
          Image(systemName: "questionmark.circle").frame(width: 24, height: 24)
        }
        .foregroundStyle(ADEColor.textSecondary)
        .accessibilityLabel("Why does \(label) run as CLI on Cloud?")
        .popover(isPresented: $showDetails) {
          VStack(alignment: .leading, spacing: 10) {
            Text(isCodex
              ? "On \(Brand.cloudName), your ChatGPT subscription works in Codex CLI. You can also use Chat on a computer of your own."
              : "On \(Brand.cloudName), your Claude subscription works in Claude Code. You can also use Chat on a computer of your own.")
            if paused { Text("Switch to CLI or pick another model to use Chat.").foregroundStyle(ADEColor.textSecondary) }
            if !isCodex {
              Link("Anthropic Legal & Compliance ↗", destination: URL(string: "https://code.claude.com/docs/en/legal-and-compliance")!)
            }
          }
          .font(.subheadline)
          .lineLimit(nil)
          .tint(ADEColor.accent)
          .padding()
          .frame(width: 288, alignment: .leading)
          .fixedSize(horizontal: false, vertical: true)
          .presentationBackground(ADEColor.surfaceBackground)
          .presentationCompactAdaptation(.popover)
        }
        Spacer(minLength: 0)
      }
      .font(.caption.weight(.medium))
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 12) { actions(showIcons: true) }.fixedSize()
        HStack(spacing: 8) { actions(showIcons: true) }.fixedSize()
        HStack(spacing: 4) { actions(showIcons: false) }.fixedSize()
        VStack(alignment: .leading, spacing: 4) { actions(showIcons: true) }
      }
    }
    .padding(.horizontal, 8).padding(.vertical, 6)
    .background(ADEColor.surfaceBackground.opacity(0.72), in: UnevenRoundedRectangle(topLeadingRadius: 12, topTrailingRadius: 12))
    .modifier(WorkComposerTabSurface(tint: tint))
  }

  @ViewBuilder private func actions(showIcons: Bool) -> some View {
    if paused {
      actionButton("Switch to CLI", symbol: showIcons ? "terminal" : nil, primary: true, action: onSwitchToCli)
    }
    if let onUseKey {
      actionButton("Use API key · Billed separately", symbol: showIcons ? "key" : nil, action: onUseKey)
    }
    if let onRunLocallyAndCloud {
      actionButton("Run locally + Cloud", symbol: showIcons ? "laptopcomputer" : nil, action: onRunLocallyAndCloud)
    }
    actionButton("Switch model", symbol: showIcons ? "arrow.left.arrow.right" : nil, action: onSwitchModel)
  }

  private func actionButton(_ title: String, symbol: String?, primary: Bool = false, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      HStack(spacing: 4) {
        if let symbol { Image(systemName: symbol) }
        Text(title)
      }
      .font(.caption2.weight(.semibold))
      .foregroundStyle(primary ? tint : ADEColor.textSecondary)
      .frame(minHeight: 32)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }
}

/// Reviewed DAEX Cloud billing choice for a Grok Build chat draft.
/// Freezes the xAI key version when shown or chosen so a later rotation,
/// removal, rejection, or default toggle fails closed before Send.
enum WorkGrokCloudDraftPayer: Equatable {
  /// User explicitly chose the saved xAI API key; carries the version reviewed at tap time.
  case explicitKey(CloudKeyVersion)
  /// Draft displayed automatic xAI API key billing (`useForCloudChats`); carries the version shown.
  case automaticKey(CloudKeyVersion)
  /// User explicitly chose Grok Build sign-in (`disableAutomaticApiKey: true`).
  case account

  /// Project-, computer-, Cloud-, provider-, and mode-scoped consent key.
  /// Mirrors `WorkPayerSync`: a one-chat Cloud xAI key consent does not carry
  /// across project switches, machine switches, or Chat/CLI switches.
  static func consentScopeKey(
    provider: String,
    machineKey: String?,
    isCloud: Bool,
    isCli: Bool,
    projectId: String?
  ) -> String {
    [
      provider.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
      machineKey?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "",
      isCloud ? "cloud" : "machine",
      isCli ? "cli" : "chat",
      projectId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "",
    ].joined(separator: "|")
  }

  /// Credential id shown in the Cloud billing bar (`"default"` when an xAI key
  /// will bill this chat, `nil` when Grok Build sign-in will).
  static func credentialId(
    selected: Self?,
    liveState: CloudSignInKeyState
  ) -> String? {
    switch selected {
    case .explicitKey, .automaticKey: return "default"
    case .account: return nil
    case nil: return liveState == .automatic ? "default" : nil
    }
  }

  /// Pinned xAI key version to send on the wire. Always returns the reviewed
  /// frozen version once captured — never silently re-reads a newer live key.
  static func pinnedCloudKeyVersion(
    selected: Self?,
    liveState: CloudSignInKeyState,
    liveVersion: CloudKeyVersion?
  ) -> CloudKeyVersion? {
    switch selected {
    case .explicitKey(let version), .automaticKey(let version): return version
    case .account: return nil
    case nil: return liveState == .automatic ? liveVersion : nil
    }
  }

  /// Wire fields for a Cloud Grok chat start from this reviewed billing state.
  static func fields(
    selected: Self?,
    liveState: CloudSignInKeyState,
    liveVersion: CloudKeyVersion?
  ) -> WorkPayerFields {
    switch selected {
    case .explicitKey(let version):
      return WorkPayerFields(credentialId: "default", cloudKeyVersion: version, disableAutomaticApiKey: false)
    case .automaticKey(let version):
      return WorkPayerFields(credentialId: nil, cloudKeyVersion: version, disableAutomaticApiKey: false)
    case .account:
      return WorkPayerFields(credentialId: nil, cloudKeyVersion: nil, disableAutomaticApiKey: true)
    case nil:
      if liveState == .automatic, let liveVersion {
        return WorkPayerFields(credentialId: nil, cloudKeyVersion: liveVersion, disableAutomaticApiKey: false)
      }
      return WorkPayerFields(credentialId: nil, cloudKeyVersion: nil, disableAutomaticApiKey: true)
    }
  }

  /// Fail-closed stale check against live account sign-in state. Returns a
  /// blocking problem whenever the reviewed xAI key rotated, was rejected or
  /// removed, or its automatic default turned off before Send.
  static func staleProblem(
    selected: Self?,
    liveState: CloudSignInKeyState,
    liveVersion: CloudKeyVersion?
  ) -> WorkPayerProblem? {
    switch selected {
    case .explicitKey(let pinned):
      if liveState == .rejected {
        return WorkPayerProblem(
          message: "Your xAI API key was rejected. Check or replace it in Settings, or check again to use Grok Build sign-in.",
          fix: .retry
        )
      }
      if liveState == .absent {
        return WorkPayerProblem(
          message: "Your xAI API key is no longer available on \(Brand.cloudName). Check again before starting.",
          fix: .retry
        )
      }
      if liveVersion != pinned {
        return WorkPayerProblem(
          message: "Your xAI API key changed after you chose it. Check again to review the new key before starting.",
          fix: .retry
        )
      }
      return nil
    case .automaticKey(let pinned):
      if liveState == .rejected {
        return WorkPayerProblem(
          message: "Your xAI API key was rejected. Check or replace it in Settings, or check again before starting.",
          fix: .retry
        )
      }
      if liveState == .absent {
        return WorkPayerProblem(
          message: "Your xAI API key is no longer available on \(Brand.cloudName). Check again before starting.",
          fix: .retry
        )
      }
      if liveState != .automatic {
        return WorkPayerProblem(
          message: "Your xAI API key billing setting changed. Check again before starting.",
          fix: .retry
        )
      }
      if liveVersion != pinned {
        return WorkPayerProblem(
          message: "Your xAI API key changed after this draft opened. Check again to review the new key before starting.",
          fix: .retry
        )
      }
      return nil
    case .account:
      return nil
    case nil:
      if liveState == .automatic, liveVersion == nil {
        return WorkPayerProblem(
          message: "Couldn’t confirm your xAI API key version for \(Brand.cloudName). Check again before starting.",
          fix: .retry
        )
      }
      return nil
    }
  }
}

/// Keep billing visible for a one-time choice and for a provider default.
struct WorkCloudChatBillingNote: View {
  let provider: String
  let keyPicked: Bool
  var onUseKey: (() -> Void)? = nil
  var onUsePlan: (() -> Void)? = nil

  private var vendor: String {
    switch provider {
    case "antigravity": return "Gemini"
    case "claude": return "Anthropic"
    case "grok": return "xAI"
    default: return "OpenAI"
    }
  }
  private var tint: Color { providerTint(provider) }

  var body: some View {
    HStack(spacing: 8) {
      WorkProviderBareLogo(provider: provider, fallbackSymbol: "key", tint: tint, size: 13)
      Text(keyPicked
        ? "\(vendor) API key · Billed separately"
        : provider == "grok"
          ? "Chat uses Grok Build sign-in on \(Brand.cloudName)"
          : "Chat uses Google sign-in on \(Brand.cloudName)")
        .font(.caption.weight(.medium))
        .foregroundStyle(ADEColor.textPrimary)
        .fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 4)
      if keyPicked, let onUsePlan {
        actionButton(
          provider == "antigravity" ? "Use Google sign-in" : provider == "grok" ? "Use Grok Build sign-in"
            : CloudPlan.isOn(provider) ? "Use subscription" : "Switch to CLI",
          action: onUsePlan
        )
      } else if !keyPicked, let onUseKey {
        actionButton("Use \(vendor) API key · Billed separately", action: onUseKey)
      }
    }
    .padding(.horizontal, 8).padding(.vertical, 6)
    .background(ADEColor.surfaceBackground.opacity(0.72), in: UnevenRoundedRectangle(topLeadingRadius: 12, topTrailingRadius: 12))
    .modifier(WorkComposerTabSurface(tint: tint))
  }

  private func actionButton(_ title: String, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Text(title)
        .font(.caption2.weight(.semibold))
        .foregroundStyle(keyPicked ? ADEColor.textSecondary : tint)
        .frame(minHeight: 32)
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }
}

/// A failed key is a different problem from a subscription-only Chat.
struct WorkCloudKeyIssue: View {
  let message: String
  let onSwitchModel: () -> Void
  /// Back to the subscription: in Chat while its plan is on, else in the CLI.
  var onUseSubscription: (() -> Void)? = nil
  var subscriptionInChat = false
  let onRetry: () -> Void

  var body: some View {
    HStack(spacing: 8) {
      Image(systemName: "exclamationmark.triangle.fill")
        .font(.caption)
        .foregroundStyle(ADEColor.warning)
      Text(message)
        .font(.caption.weight(.medium))
        .foregroundStyle(ADEColor.textPrimary)
        .fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 4)
      VStack(alignment: .trailing, spacing: 8) {
        Button("Check again", action: onRetry)
        if let onUseSubscription { Button(subscriptionInChat ? "Use subscription" : "Switch to CLI", action: onUseSubscription) }
        Button("Switch model", action: onSwitchModel)
      }
      .font(.caption.weight(.semibold))
      .foregroundStyle(ADEColor.accent)
      .buttonStyle(.plain)
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 7)
    .background(ADEColor.surfaceBackground.opacity(0.72), in: UnevenRoundedRectangle(topLeadingRadius: 12, topTrailingRadius: 12))
    .modifier(WorkComposerTabSurface(tint: ADEColor.warning))
  }
}

// MARK: - Who pays for a new chat

/// Why an account or key can't start a new chat here. Its tab and rows stay
/// tappable and say this; nothing moves to another account or key by itself.
struct WorkPayerBlock: Hashable {
  enum Kind { case off, rejected, machine, mode, cliOnly, missing, signedOut, checking, unsupported }
  let kind: Kind
  let reason: String
  /// The button that opens the place to fix it. Nil: nothing to fix there.
  var actionLabel: String? = nil
  /// True when the action retries reading account machine metadata (`keptSeparate`) in place.
  var retriesMachineMetadata = false

  static let addApiKey = "Add API key"

  /// The short form, for a row. The reason stands above the list.
  var note: String {
    switch kind {
    case .off: return "Off for new chats"
    case .rejected: return "Key rejected"
    case .machine: return "Not available here"
    case .mode, .cliOnly: return "Works in the CLI"
    case .missing: return "No key or account"
    case .signedOut: return "Signed out"
    case .checking: return "Not checked yet"
    case .unsupported: return "Can’t run here"
    }
  }
}

/// The host checks /^gemini-/i on Antigravity's provider model ID. The
/// picker and bound mentions carry its registry ID, including the harness.
func workGeminiKeySupports(_ modelId: String, providerModelId: String? = nil) -> Bool {
  func matches(_ id: String) -> Bool {
    let prefix = "antigravity/"
    let raw = id.hasPrefix(prefix) ? id.dropFirst(prefix.count) : id[...]
    return raw.prefix(7).lowercased() == "gemini-"
  }
  return matches(modelId) && (providerModelId.map(matches) ?? true)
}

private struct WorkGeminiKeyModelError: LocalizedError {
  static let message = "Choose a Gemini model for this key or use Google sign-in."
  var errorDescription: String? { Self.message }
}

/// One account or key a harness can start a new chat on.
struct WorkPayerOption: Identifiable, Hashable {
  enum Kind { case account, key, api }
  let harness: ConnectionHarness
  let kind: Kind
  /// The version the person sees now. A replaced key has another one.
  let selection: ConnectionSelection
  let sourceLabel: String
  let label: String
  /// The plan, or the end of the key.
  var detail: String? = nil
  var isDefaultAccount = false
  /// Saved for DAEX Cloud, but never used there without a pick by hand.
  var manualOnly = false
  var api: ApiConnectionItem? = nil
  var block: WorkPayerBlock? = nil

  var id: String { "\(harness.rawValue)|\(selection.source)|\(selection.id)" }

  /// A block that stops a pick. A plan on DAEX Cloud can still be picked: the
  /// composer then offers the CLI or the separately billed key.
  var stop: WorkPayerBlock? { block?.kind == .mode ? nil : block }

  func supports(_ model: WorkModelOption) -> Bool {
    if harness == .copilot, kind == .account { return model.credentialId == nil }
    if harness == .opencode, kind == .account {
      return model.apiConnectionName == nil && model.credentialId == nil
        && !workIsFreeModel(model.id) && selection.acceptsOpenCodeModel(model.id)
    }
    return harness != .antigravity || kind != .key
      || workGeminiKeySupports(model.id, providerModelId: model.runtimeModelId)
  }

  /// The models this connection saves for the harness: the exact id each one
  /// starts on, and the id the connection keeps. Empty for a sign-in and a
  /// provider's own key, which use the harness's list.
  func models(cli: Bool) -> [(id: String, raw: String)] {
    guard let api else { return [] }
    if api.openCodeConsole == true {
      return api.models
        .filter { ApiConnectionValidation.openCodeConsoleModelSource($0) == selection.source }
        .map { ($0, $0) }
    }
    let mode = cli ? "cli" : "chat"
    // When the whole connection can't run here, the notice says why and the rows stay.
    let perModel = api.directConnectionReason(harness, mode: mode) == nil
    return api.models
      .filter { !perModel || api.directConnectionReason(harness, mode: mode, model: $0) == nil }
      .map { (harness == .opencode ? openCodeRegistryId(source: "daex-\(api.id)", modelId: $0) : $0, $0) }
  }
}

/// One tab of a harness: a sign-in, a provider's own key, or saved API connections of one provider.
struct WorkPayerSource: Identifiable, Hashable {
  let id: String
  let label: String
  let kind: WorkPayerOption.Kind
  var options: [WorkPayerOption]
  /// Only for a sign-in whose accounts were not read.
  var block: WorkPayerBlock? = nil

  /// Nothing in it can start a chat: the tab is dimmed, and still opens.
  var isBlocked: Bool {
    options.isEmpty ? block != nil : options.allSatisfy { $0.block != nil }
  }
}

struct WorkPayerHarness {
  let harness: ConnectionHarness
  let sources: [WorkPayerSource]
  /// What new chats start with here, if the person saved one in Settings.
  let defaultSelection: ConnectionSelection?
  let preferred: [String: ConnectionSelection]
  /// The harness's own API key, when the account has none. Its tab is left out unless a choice still names it.
  var addKey: NativeApiKeyProvider? = nil

  func source(_ id: String?) -> WorkPayerSource? { sources.first { $0.id == id } }

  func option(_ selection: ConnectionSelection?) -> WorkPayerOption? {
    guard let selection else { return nil }
    return source(selection.source)?.options.first { $0.selection.id == selection.id }
  }

  /// What a tab opens on. A saved choice stays selected when it can't run, so
  /// the tab explains it and never moves to another payer.
  func opening(_ source: WorkPayerSource, active: ConnectionSelection?) -> WorkPayerOption? {
    func find(_ selection: ConnectionSelection?) -> WorkPayerOption? {
      guard let selection, selection.source == source.id else { return nil }
      return source.options.first { $0.selection.id == selection.id }.map { checked(selection, $0) }
    }
    return find(active) ?? find(preferred[source.id]) ?? find(defaultSelection)
      ?? source.options.first { $0.isDefaultAccount }
      ?? source.options.first { $0.block == nil }
      ?? source.options.first
  }

  /// The payer of one of the harness's own models on a page that mixes
  /// providers. Never a saved API connection: those list their own models.
  func mixed(active: ConnectionSelection?) -> WorkPayerOption? {
    if let own = option(active), own.kind != .api { return checked(active, own) }
    if let saved = option(defaultSelection), saved.kind != .api { return checked(defaultSelection, saved) }
    return sources.first { $0.kind == .account }.flatMap { opening($0, active: nil) }
  }

  /// A changed key needs a fresh choice, even when it is the only key on the tab.
  func checked(_ choice: ConnectionSelection?, _ option: WorkPayerOption) -> WorkPayerOption {
    guard let choice, choice.keyVersion != nil, option.block == nil, !choice.matches(option.selection) else { return option }
    return WorkPayerOption(
      harness: harness, kind: option.kind, selection: choice, sourceLabel: option.sourceLabel, label: option.label,
      block: WorkPayerBlock(
        kind: .missing,
        reason: "\(option.label) changed after you chose it. Choose it again to use it."
      )
    )
  }

  /// "OpenAI API", or "OpenRouter · Work" when the tab has more than one.
  func routeLabel(_ option: WorkPayerOption) -> String {
    if option.block?.kind == .missing, option.kind == .api, option.api == nil {
      return "\(option.sourceLabel) · \(option.label)"
    }
    let several = (source(option.selection.source)?.options.count ?? 0) > 1
    return several && option.label != option.sourceLabel ? "\(option.sourceLabel) · \(option.label)" : option.sourceLabel
  }
}

/// Whether a personal computer is kept separate from `"everywhere"` / `"except"`
/// API key scopes, matching desktop `PickerKeptSeparateState`.
enum WorkPayerKeptSeparate: Equatable {
  case known(Bool)
  case loading
  case unknown

  /// Explicit `"only"` scopes work regardless; `"everywhere"` and `"except"`
  /// require confirmed `false` on a personal computer.
  var blocksSharedScopes: Bool { self != .known(false) }

  var cacheKey: String {
    switch self {
    case .known(true): return "true"
    case .known(false): return "false"
    case .loading: return "loading"
    case .unknown: return "unknown"
    }
  }
}

/// The computer a new chat starts on, named as the account's saved choices name it.
struct WorkPayerPlace: Equatable {
  /// The account's machine key, or the one key of every DAEX Cloud computer.
  let machineKey: String?
  /// The connection its accounts are read on. Nil for a new DAEX Cloud computer.
  let fleetKey: String?
  let name: String
  let keptSeparate: WorkPayerKeptSeparate
  let signedIn: Bool
  /// The account's list of computers still loads, so which one this is isn't known.
  let waiting: Bool

  /// A directory refresh changes availability, not the selected destination.
  func sameDestination(as other: Self) -> Bool {
    fleetKey == other.fleetKey && machineKey == other.machineKey
      && signedIn == other.signedIn && isCloud == other.isCloud
  }

  var isCloud: Bool { machineKey == IntegrationWhereScope.cloudKey }
  /// "on DAEX Cloud", "on MacBook".
  var here: String { "on \(isCloud ? Brand.cloudName : name)" }

  @MainActor
  static func current(fleetKey: String?, newCloudComputer: Bool, name: String, sync: SyncService) -> Self {
    let account = AccountService.shared
    let signedIn = account.identity != nil
    if newCloudComputer || sync.isCloudFleetKey(fleetKey) {
      return Self(machineKey: IntegrationWhereScope.cloudKey, fleetKey: newCloudComputer ? nil : fleetKey,
                  name: Brand.cloudName, keptSeparate: .known(false), signedIn: signedIn, waiting: false)
    }
    let known = account.accountMachineKey(forFleetKey: fleetKey)
    let loading = account.machinesState == .idle || account.machinesState == .loading || account.machinesRefreshing
    let keptSeparate: WorkPayerKeptSeparate
    if !signedIn || fleetKey == nil {
      keptSeparate = .known(false)
    } else if let machine = account.verifiedMachine(forFleetKey: fleetKey) {
      keptSeparate = .known(machine.keptSeparate == true)
    } else if loading || account.hasStaleLoadedMachine(forFleetKey: fleetKey) {
      keptSeparate = .loading
    } else {
      keptSeparate = .unknown
    }
    return Self(
      machineKey: known ?? fleetKey, fleetKey: fleetKey, name: name,
      keptSeparate: keptSeparate,
      signedIn: signedIn, waiting: signedIn && fleetKey != nil && known == nil && loading
    )
  }
}

/// The exact account or key one draft starts on.
struct WorkDraftPayer: Equatable {
  let harness: ConnectionHarness
  let selection: ConnectionSelection
  /// The computer it was chosen for. A choice never pays on another one unseen.
  let machineKey: String?
  /// The connection, its version and its model together, for a harness other than OpenCode.
  var presetId: String? = nil
  /// False: the default for new chats, from Settings.
  var byPerson: Bool
  /// The composer's model before an API connection brought its own.
  var baseProvider: String
  var baseModelId: String
  /// Normalized email of the chosen provider account, used to rematch cleanly
  /// if the draft switches to another computer with the same login.
  var accountEmail: String? = nil

  var isApi: Bool { selection.id.hasPrefix("api:") }
  var isKey: Bool { selection.id.hasPrefix("key:") }
  var isAccount: Bool { selection.id.hasPrefix("account:") }
  /// The model id is the provider's own, not one of DAEX's: no rule that reads an id applies.
  var isDirect: Bool { presetId != nil }
  var accountId: String? {
    guard isAccount, harness == .claude || harness == .codex else { return nil }
    return String(selection.id.dropFirst("account:".count))
  }
}

/// The payer fields of one start, fixed at Send.
struct WorkPayerFields: Equatable {
  var presetId: String? = nil
  var instanceId: String? = nil
  var credentialId: String? = nil
  var cloudKeyVersion: CloudKeyVersion? = nil
  var disableAutomaticApiKey = false
  var connectionChoice: NewChatConnectionChoice? = nil
}

/// What an open chat runs on now. The switches and defaults in Settings are
/// for new chats: this one keeps its own until the person picks another.
struct WorkOpenChatPayer: Equatable {
  let provider: String
  let modelId: String
  let presetId: String?
  /// Nil: the computer named none, so the chat runs on its default account.
  let selection: ConnectionSelection?
  var antigravityGoogle: Bool = false
  /// Grok Build billing state (`credentialId == "default"` + pinned revision when on xAI API key).
  var grokCredentialId: String? = nil
  var grokKeyVersion: String? = nil

  var onApiConnection: Bool { ConnectionRoute.isConnectionRoute(presetId) }
  var grokUsingKey: Bool { provider == "grok" && presetId == nil && grokCredentialId == "default" }
}

/// Live xAI API key availability for an existing chat's computer (local or DAEX Cloud).
enum WorkGrokKeyStatus: Equatable {
  case available(keyVersion: String, tail: String?)
  case rejected
  case checking
  case unversioned
  case elsewhere
  case failed(String)
  case unavailable
}

/// Resolved state of a staged Grok Build billing pick in `WorkModelPickerSheet`
/// while switching from a non-Grok chat. Invalidates rotated/rejected/removed
/// keys immediately without silently falling back to Grok Build sign-in.
enum WorkGrokStagedBillingState: Equatable {
  case none
  case account(ChatSessionConnection)
  case key(ChatSessionConnection)
  case staleKey(String)
}

/// Billing state shown on the Grok Build page of an open chat's model picker.
struct WorkGrokBillingState: Equatable {
  let activeKey: Bool
  let keyStatus: WorkGrokKeyStatus
  let isCloud: Bool

  func resolveStaged(_ staged: ChatSessionConnection?) -> WorkGrokStagedBillingState {
    guard let staged else { return .none }
    if staged.id == "account:grok", staged.keyVersion == nil {
      return .account(staged)
    }
    if staged.id == "key:\(NativeApiKeyProvider.xai.rawValue):default" {
      switch keyStatus {
      case .available(let liveVersion, _) where staged.keyVersion == liveVersion:
        return .key(staged)
      case .available:
        return .staleKey("Your xAI API key changed. Choose xAI API key again or switch to Grok Build.")
      case .rejected:
        return .staleKey("Your xAI API key was rejected. Check it in Settings or choose Grok Build.")
      case .checking:
        return .staleKey("Checking your xAI API key. Choose again once ready.")
      case .unversioned, .elsewhere, .failed, .unavailable:
        return .staleKey("Your xAI API key is no longer available here. Choose Grok Build or check Settings.")
      }
    }
    return .staleKey("Your billing selection is no longer valid. Choose again.")
  }
}

enum WorkGrokBillingSwitchValidation: Equatable {
  case apply(WorkPayerChange)
  case unchanged
  case rejected(String)
}

/// How a pick in an open chat changes who pays, sent together with its model.
enum WorkPayerChange: Equatable {
  /// The same account or key: only the model changes.
  case model
  /// A saved API connection, its version and its model.
  case preset(String)
  /// The registry model ID identifies the saved OpenCode key, but not its revision.
  case openCodeKey(version: String)
  /// A native model ID identifies the integration, but not which account or Console key pays.
  case openCodeSelection(ConnectionSelection)
  /// From a saved API connection back to the agent's own sign-in.
  case leavesPreset
  case connection(ChatSessionConnection, target: ConnectionHarness)
  /// Explicit Grok Build billing switch (`account:grok` or `key:xai:default` + pinned `keyVersion`).
  case grokConnection(ChatSessionConnection)

  var usesSavedAPI: Bool {
    switch self {
    case .preset, .openCodeKey, .openCodeSelection: return true
    default: return false
    }
  }
}

/// Why Send is off for the account or key the draft names.
struct WorkPayerProblem: Equatable {
  enum Fix: Equatable { case wait, retry, pick, settings(String) }
  let message: String
  let fix: Fix
}

/// Reconciles a person-chosen draft payer after switching destination computers.
/// - Never alters API keys (`key:` / `api:`): moving a local key to DAEX Cloud
///   or another computer always keeps its explicit billing consent check intact.
/// - Never alters generic cross-machine sign-ins (`account:claude`, `account:google`, etc.).
/// - For a machine-local account (`account:<instanceId>` or OpenCode account)
///   chosen on another computer:
///   1. Rematches by email to a signed-in, unblocked account on `targetPlace`
///      when one exists.
///   2. Otherwise clears to `nil` ONLY on a non-Cloud computer whose harness
///      default is absent or an `account:` — NEVER silently clearing into an
///      automatic DAEX Cloud API key or a paid Settings API-key default.
func workReconcileMovedDraftAccountPayer(
  _ current: WorkDraftPayer,
  to targetPlace: WorkPayerPlace,
  targetAccounts: [ProviderAccount]?,
  targetHarnessView: WorkPayerHarness?,
  targetSettled: Bool = true
) -> WorkDraftPayer? {
  guard current.byPerson, current.isAccount, current.machineKey != targetPlace.machineKey else {
    return current
  }
  guard targetSettled else { return current }
  let harness = current.harness
  let everywhere = current.selection.id == "account:\(harness.accountSource)"
    || current.selection.id == "account:\(harness.rawValue)"
  if harness != .opencode, everywhere { return current }

  if let email = nonEmptyTrimmed(current.accountEmail)?.lowercased(),
     (harness == .claude || harness == .codex),
     let targetAccounts,
     let targetHarnessView {
    if let match = targetAccounts.first(where: { account in
      guard account.signedIn, account.sameLoginAs == nil, account.loginBroken != true,
            nonEmptyTrimmed(account.email)?.lowercased() == email else { return false }
      guard let option = targetHarnessView.option(.account(harness, instanceId: account.id)),
            option.stop == nil else { return false }
      return true
    }) {
      return WorkDraftPayer(
        harness: harness,
        selection: .account(harness, instanceId: match.id),
        machineKey: targetPlace.machineKey,
        presetId: nil,
        byPerson: true,
        baseProvider: current.baseProvider,
        baseModelId: current.baseModelId,
        accountEmail: email
      )
    }
  }
  // Never silently clear a subscription account into an automatic Cloud API key.
  if targetPlace.isCloud { return current }
  // Fail closed when signed in but the destination harness view couldn't be inspected.
  if targetPlace.signedIn, targetHarnessView == nil { return current }
  // Never silently clear an account into a paid Settings API-key default.
  if let defaultSelection = targetHarnessView?.defaultSelection,
     !defaultSelection.id.hasPrefix("account:") {
    return current
  }
  return nil
}

/// The accounts and keys of the computer one composer starts on, and the one
/// its draft uses. A choice that can't run stops Send and says why. It never
/// turns into another account, key or model.
@MainActor
final class WorkPayerModel: ObservableObject {
  /// For a picker that starts nothing new: it lists no payers.
  static let inactive = WorkPayerModel(live: false)

  @Published private(set) var payer: WorkDraftPayer?
  /// Set for an open chat's picker, which starts nothing new.
  @Published private(set) var openChat: WorkOpenChatPayer?
  /// The person picked a model that names no payer: the default for new chats
  /// does not come back over it by itself.
  private(set) var leftDefault = false
  @Published private(set) var place: WorkPayerPlace?
  @Published private(set) var reading = false
  @Published private var accounts: [ConnectionHarness: [ProviderAccount]] = [:]
  @Published private var accountsRead = false
  @Published private var openCodeLogins: [OpenCodeLogin] = []
  @Published private(set) var openCodeReadFailed = false
  /// The computer the last read used. The API keys page reads the agents' own keys through it.
  private(set) var keyHost: ProviderAccountsHost?

  private let localKeys = AccountProviderKeysStore()
  private let saved = ApiConnectionsStore.shared
  private let cloud = AccountCloudLaunchStore.shared
  private var generation = 0
  private var accountsGeneration: Int?
  private var changes: Set<AnyCancellable> = []

  init(live: Bool = true) {
    guard live else { return }
    for change in [localKeys.objectWillChange, saved.objectWillChange, cloud.objectWillChange] {
      change.sink { [weak self] _ in self?.objectWillChange.send() }.store(in: &changes)
    }
  }

  /// The pickers show source tabs only for a signed-in person: the saved
  /// connections and choices belong to the account.
  var listsPayers: Bool { place?.signedIn == true }

  // MARK: Reads

  /// Keeps the current destination's metadata (such as `keptSeparate`) in step
  /// with `AccountService` without discarding account reads for the same computer.
  func updatePlace(_ next: WorkPayerPlace) {
    guard let current = place,
          current.fleetKey == next.fleetKey,
          current.signedIn == next.signedIn,
          current.isCloud == next.isCloud else { return }
    if current != next {
      place = next
    }

    // A draft can outlive the 15 s directory TTL. Recheck a previously listed
    // computer in the background without flashing `.loading` while within the
    // 120 s grace window, or recover once past it. Failed and missing entries
    // stay unknown until the person retries.
    let account = AccountService.shared
    guard next.signedIn, !next.isCloud, let fleetKey = next.fleetKey,
          !account.machinesRefreshing,
          !account.hasFreshMachineMetadata(forFleetKey: fleetKey),
          let owner = account.identity?.userId else { return }
    let shouldRevalidate = account.verifiedMachine(forFleetKey: fleetKey) != nil
      || (next.keptSeparate == .loading && account.hasStaleLoadedMachine(forFleetKey: fleetKey))
    guard shouldRevalidate else { return }
    Task { [weak self] in
      guard self?.place?.sameDestination(as: next) == true, account.identity?.userId == owner,
            !account.hasFreshMachineMetadata(forFleetKey: fleetKey) else { return }
      await account.refreshMachineMetadata(forFleetKey: fleetKey, force: false)
    }
  }

  /// Refreshes account machine metadata (`keptSeparate`) for a personal computer
  /// without discarding host account reads or ever waking DAEX Cloud.
  func refreshMachineMetadata(using sync: SyncService, force: Bool = true) async {
    guard let current = place, current.signedIn, !current.isCloud, let fleetKey = current.fleetKey else { return }
    let account = AccountService.shared
    let owner = account.identity?.userId
    let read = generation
    await account.refreshMachineMetadata(forFleetKey: fleetKey, force: force)
    guard read == generation, !Task.isCancelled, owner == account.identity?.userId,
          place?.fleetKey == fleetKey else { return }
    place = .current(fleetKey: fleetKey, newCloudComputer: false, name: current.name, sync: sync)
  }

  /// Reads what `next` can use. A read for an earlier computer never answers for this one.
  func refresh(_ next: WorkPayerPlace, host: ProviderAccountsHost?, using sync: SyncService, cli: Bool = false, force: Bool = false) async {
    if place?.fleetKey != next.fleetKey || place?.machineKey != next.machineKey {
      if var current = payer, current.accountEmail == nil, current.machineKey == place?.machineKey {
        current.accountEmail = normalizedAccountEmail(for: current.harness, selection: current.selection)
        payer = current
      }
      accounts = [:]
      accountsRead = false
    }
    openCodeLogins = []
    openCodeReadFailed = next.signedIn && !next.isCloud
    keyHost = host
    let owner = AccountService.shared.identity?.userId
    place = next
    generation &+= 1
    let read = generation
    reading = true
    defer {
      if read == generation {
        reading = false
        if !Task.isCancelled {
          reconcileMovedAccountPayer(cli: cli)
        }
      }
    }
    if next.signedIn {
      await refreshMachineMetadata(using: sync, force: force)
      guard read == generation, !Task.isCancelled, owner == AccountService.shared.identity?.userId else { return }
      if force || !saved.loaded { await saved.load(using: sync, force: force) }
      if next.isCloud {
        if force { cloud.signInsMayHaveChanged() }
        await cloud.loadCatalogIfNeeded(using: sync)
      }
    }
    guard read == generation, !Task.isCancelled, owner == AccountService.shared.identity?.userId else { return }
    // Cloud sign-ins say whether Cloud can use a key. The account list says
    // whether the key exists but is scoped off Cloud. A missing host leaves
    // that list unread, so the picker does not call the key absent.
    if next.isCloud {
      let keyHost = host?.providerAccountsConnected == true
        && host?.supportsProviderAccountsAction("ai.listAccountProviderApiKeys") == true ? host : nil
      await localKeys.load(using: keyHost)
    }
    guard let host, host.providerAccountsConnected else { return }
    if !next.isCloud { await localKeys.load(using: host) }
    // OpenCode's provider logins belong to this computer alone. Never let
    // another machine, a Cloud connection or a stale read supply them.
    func boundPersonalHost() -> Bool {
      guard read == generation, !Task.isCancelled, next.signedIn, !next.isCloud,
            owner != nil, owner == AccountService.shared.identity?.userId,
            let fleetKey = next.fleetKey, !sync.isCloudFleetKey(fleetKey),
            host.providerAccountsConnected else { return false }
      if host === sync { return fleetKey == sync.workspaceMachineKey }
      return sync.machineFleet?.connection(for: fleetKey) === host
    }
    if boundPersonalHost(), host.supportsConnectionRoutes, host.supportsProviderAccountsAction("ai.opencodeAccounts") {
      do {
        let raw = try await host.runProviderAccountsCommand("ai.opencodeAccounts", args: [:])
        let response = try openCodeAnswer(OpenCodeLoginsRead.self, from: raw)
        guard boundPersonalHost() else { return }
        openCodeLogins = response.accounts.filter {
          ($0.kind == "subscription" || $0.kind == "cloud")
            && !["opencode", "opencode-go", "ade-free"].contains($0.providerId.lowercased())
            && !$0.providerId.lowercased().hasPrefix("daex-")
        }
        openCodeReadFailed = false
      } catch {
        reportProviderReadFailure(error, op: "opencode_accounts")
      }
    }
    guard read == generation, !Task.isCancelled, host.supportsProviderAccounts else { return }
    let client = ProviderAccountsClient(host: host)
    guard let claude = try? await client.list(.claude), let codex = try? await client.list(.codex),
          read == generation, !Task.isCancelled, owner == AccountService.shared.identity?.userId else { return }
    accounts = [.claude: claude, .codex: codex]
    accountsGeneration = read
    accountsRead = true
  }

  private var savedLoading: Bool {
    saved.loading || saved.changingPreference
      || (!saved.hasLoaded && saved.loadError == nil && !saved.unsupported)
      || (!saved.preferencesLoaded && saved.preferencesError == nil && !saved.unsupported)
  }

  private var savedFailure: String? {
    guard !saved.loaded, !savedLoading else { return nil }
    return saved.loadError ?? saved.preferencesError ?? "Couldn’t check your accounts and keys."
  }

  // MARK: What a harness can use

  private enum NativeKey {
    case checking, failed(String), absent, elsewhere, rejected, unversioned
    case saved(ConnectionSelection, label: String?, tail: String?, manual: Bool)
  }

  private func nativeKey(_ provider: NativeApiKeyProvider, in place: WorkPayerPlace) -> NativeKey {
    if place.isCloud {
      guard cloud.hasCurrentAccountSignIns, let signIns = cloud.accountSignIns else {
        return reading ? .checking : .failed("Couldn’t check the \(provider.keyName).")
      }
      let state = signIns.launchKeyState(provider.settingsProviderId)
      switch state {
      case .automatic, .explicit:
        guard let version = signIns.launchKeyVersion(provider.settingsProviderId) else { return .unversioned }
        return .saved(.key(provider, keyVersion: version.value), label: nil, tail: nil, manual: state == .explicit)
      case .rejected: return .rejected
      case .absent:
        // A key kept off Cloud is withheld from the sign-in list, so it looks unsaved.
        guard localKeys.loaded else {
          return reading || localKeys.loading ? .checking : .failed("Couldn’t check the \(provider.keyName).")
        }
        if localKeys.unsupported { return .failed("Couldn’t check the \(provider.keyName).") }
        // summary(for:) hides a key the host could not read as one editable key.
        if localKeys.keys[provider]?.settingsIssue != nil || localKeys.keyReadError(for: provider) != nil {
          return .failed("Couldn’t check the \(provider.keyName).")
        }
        if let key = localKeys.summary(for: provider)?.keyInUse(isCloud: true) {
          if !key.availableOnCloud { return .elsewhere }
          return .failed("Couldn’t check the \(provider.keyName).")
        }
        return .absent
      case .unknown: return .failed("Couldn’t check the \(provider.keyName).")
      }
    }
    guard localKeys.loaded else {
      return reading || localKeys.loading ? .checking : .failed("Couldn’t check the \(provider.keyName) \(place.here).")
    }
    if localKeys.keyReadError(for: provider) != nil, localKeys.summary(for: provider) == nil {
      return .failed("Couldn’t check the \(provider.keyName) \(place.here).")
    }
    guard let key = localKeys.summary(for: provider)?.keyInUse(isCloud: false) else { return .absent }
    if key.isRejected { return .rejected }
    guard key.availableHere else { return .elsewhere }
    guard let version = nonEmptyTrimmed(key.keyVersion) else { return .unversioned }
    return .saved(.key(provider, keyVersion: version), label: nonEmptyTrimmed(key.label),
                  tail: nonEmptyTrimmed(key.maskedTail), manual: false)
  }

  private func shortTail(_ tail: String) -> String {
    tail.first.map { "•…*.".contains($0) } == true ? tail : "…\(tail)"
  }

  /// Grok Build billing status for an open chat on its own computer (local or Cloud).
  /// Mirrors desktop `grokBillingControl`: shown when the chat already uses an
  /// xAI API key (even if rejected/removed so the user can switch back to Grok Build)
  /// or when an xAI API key state is known on this computer.
  func grokBillingState() -> WorkGrokBillingState? {
    guard let openChat, let place else { return nil }
    let keyStatus: WorkGrokKeyStatus
    switch nativeKey(.xai, in: place) {
    case .saved(let selection, _, let tail, _):
      if let version = selection.keyVersion {
        keyStatus = .available(keyVersion: version, tail: tail.map(shortTail))
      } else {
        keyStatus = .unversioned
      }
    case .rejected:
      keyStatus = .rejected
    case .checking:
      keyStatus = .checking
    case .unversioned:
      keyStatus = .unversioned
    case .elsewhere:
      keyStatus = .elsewhere
    case .failed(let message):
      keyStatus = .failed(message)
    case .absent:
      keyStatus = .unavailable
    }
    let activeKey = openChat.grokUsingKey
    guard activeKey || keyStatus != .unavailable else { return nil }
    return WorkGrokBillingState(activeKey: activeKey, keyStatus: keyStatus, isCloud: place.isCloud)
  }

  /// Validates an existing-chat Grok Build billing switch against the live host,
  /// current chat summary, and pinned xAI key version. Never wakes a sleeping
  /// computer and fails closed on version drift or unavailable/rejected keys.
  static func validateGrokBillingSwitch(
    connection: ChatSessionConnection,
    modelId: String,
    openChat: WorkOpenChatPayer?,
    state: WorkGrokBillingState?,
    isLiveHost: Bool
  ) -> WorkGrokBillingSwitchValidation {
    guard isLiveHost else {
      return .rejected("Wake or reconnect this chat’s computer before changing billing.")
    }
    let trimmedModel = modelId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let openChat, let state, connection.isValid, !trimmedModel.isEmpty else {
      return .rejected("Couldn’t verify this billing option. Choose again.")
    }
    let sameModel = openChat.provider == "grok"
      && openChat.presetId == nil
      && workModelIdsEquivalent(openChat.modelId, trimmedModel)
    if connection.id == "account:grok" {
      guard connection.keyVersion == nil else {
        return .rejected("Couldn’t verify Grok Build sign-in. Choose again.")
      }
      if sameModel && !openChat.grokUsingKey {
        return .unchanged
      }
      return .apply(.grokConnection(connection))
    }
    if connection.id == "key:\(NativeApiKeyProvider.xai.rawValue):default" {
      guard case .available(let liveVersion, _) = state.keyStatus,
            let pinnedVersion = connection.keyVersion,
            pinnedVersion == liveVersion else {
        return .rejected("xAI API key changed or isn’t available here. Choose again.")
      }
      if sameModel && openChat.grokUsingKey && openChat.grokKeyVersion == liveVersion {
        return .unchanged
      }
      return .apply(.grokConnection(connection))
    }
    return .rejected("Couldn’t verify this billing option. Choose again.")
  }

  /// The tabs of one harness, in the desktop's order (`pickerConnections.ts`).
  func harness(_ harness: ConnectionHarness, cli: Bool) -> WorkPayerHarness? {
    guard let place, place.signedIn else { return nil }
    let target = ConnectionTarget(machineKey: place.machineKey ?? "", harness: harness)
    let preferences = saved.preferences
    let active: ConnectionSelection? = openChat != nil
      ? (openChat?.provider == harness.rawValue ? openChat?.selection : nil)
      : (payer?.harness == harness && (payer?.machineKey == place.machineKey || payer?.isAccount != true) ? payer?.selection : nil)
    let defaultChoice = openChat == nil ? preferences.preferred(target) : nil
    let waiting = place.waiting || savedLoading
      ? WorkPayerBlock(kind: .checking, reason: "Checking which accounts and keys this chat can use…")
      : savedFailure.map { WorkPayerBlock(kind: .checking, reason: $0) }
    func off(_ selection: ConnectionSelection, _ name: String) -> WorkPayerBlock? {
      guard !preferences.isEnabled(target, id: selection.id) else { return nil }
      // A disabled key can continue only on the same plan and revision.
      if openChat?.provider == harness.rawValue, openChat?.selection?.matches(selection) == true { return nil }
      return WorkPayerBlock(
        kind: .off,
        reason: "\(name) is off for new \(harness.label) chats \(place.here). Chats that use it keep running.",
        actionLabel: "Turn on in Settings"
      )
    }
    var sources: [WorkPayerSource] = []

    if harness == .opencode, !place.isCloud {
      if openCodeReadFailed {
        let reason = reading ? "Checking OpenCode accounts…" : "Couldn’t verify OpenCode accounts \(place.here). Reconnect or update this computer and try again."
        sources.append(WorkPayerSource(id: "unavailable:opencode", label: "Accounts", kind: .account, options: [],
          block: WorkPayerBlock(kind: .checking, reason: reason)))
      }
      let masked = UserDefaults.standard.bool(forKey: StreamerMode.key)
      for login in openCodeLogins {
        let source = login.providerId
        let selection = ConnectionSelection(source: source, id: "account:\(login.id)")
        guard selection.isOpenCodeSelection else { continue }
        let name = providerLabel(source)
        let label = masked ? "\(name) account" : login.name(providerName: name)
        let block: WorkPayerBlock?
        if !login.active {
          block = WorkPayerBlock(kind: .signedOut, reason: "Switch to this OpenCode account in Settings on \(place.name).", actionLabel: "Open settings")
        } else if login.cloud?.readiness.state == "needs_login" || (login.kind == "cloud" && login.cloud == nil) {
          block = WorkPayerBlock(kind: .signedOut, reason: "Sign in to \(name) again in OpenCode Settings \(place.here).", actionLabel: "Open settings")
        } else {
          block = waiting ?? off(selection, label)
        }
        let option = WorkPayerOption(harness: .opencode, kind: .account, selection: selection,
          sourceLabel: name, label: label, detail: masked ? nil : login.detail, isDefaultAccount: login.active, block: block)
        if let i = sources.firstIndex(where: { $0.id == source }) {
          sources[i].options.append(option)
        } else {
          sources.append(WorkPayerSource(id: source, label: name, kind: .account, options: [option]))
        }
      }
    }

    let signIn: (label: String, plan: String)? = switch harness {
    case .claude: ("Claude", "Claude plans")
    case .codex: ("ChatGPT", "ChatGPT plans")
    case .antigravity: ("Google", "Google sign-in")
    case .copilot: ("GitHub", "GitHub sign-in")
    case .opencode: nil
    }
    if let signIn {
      let planBlock = place.isCloud && !cli && (harness == .claude || harness == .codex) && !CloudPlan.isOn(harness.rawValue)
        ? WorkPayerBlock(kind: openChat == nil ? .mode : .cliOnly,
                         reason: "On \(Brand.cloudName), \(signIn.plan) work in the CLI. Chat needs an API key, billed separately.")
        : nil
      func account(_ id: String, _ label: String, detail: String? = nil, isDefault: Bool = false, signedOut: Bool = false) -> WorkPayerOption {
        let selection = ConnectionSelection.account(harness, instanceId: id)
        return WorkPayerOption(
          harness: harness, kind: .account, selection: selection, sourceLabel: signIn.label, label: label,
          detail: detail, isDefaultAccount: isDefault,
          block: waiting ?? off(selection, label) ?? (signedOut ? WorkPayerBlock(
            kind: .signedOut, reason: "\(label) is signed out \(place.here). Sign in again or choose another account.",
            actionLabel: "Open settings"
          ) : planBlock)
        )
      }
      var options: [WorkPayerOption] = []
      if harness == .copilot || harness == .antigravity {
        options = [account(harness.accountSource, signIn.label, isDefault: true)]
      } else if accountsRead {
        let masked = UserDefaults.standard.bool(forKey: StreamerMode.key)
        options = (accounts[harness] ?? [])
          .filter { $0.sameLoginAs == nil && ($0.hasLogin || $0.isApiKeyOrEnvLogin) }
          .map {
            account($0.id, $0.displayName(masked: masked), detail: $0.plan, isDefault: $0.isDefault,
                    signedOut: $0.loginBroken == true)
          }
      } else if place.isCloud, place.fleetKey == nil {
        // A new DAEX Cloud computer has one account for each provider, and the accounts added to all of them.
        let plan = CloudPlanProvider(rawValue: harness.rawValue)
        let planRow = plan.flatMap { AccountCloudLaunchStore.shared.planSignIns?.planRow($0) }
        let planOn = plan.map { CloudPlan.isOn($0.rawValue) } == true
        let masked = UserDefaults.standard.bool(forKey: StreamerMode.key)
        let mainName = planOn ? (planRow?.name.flatMap { $0.isEmpty ? nil : (masked ? "Account 1" : $0) }) : nil
        options = [account(harness.rawValue, mainName ?? signIn.label, isDefault: true, signedOut: planOn && planRow?.needsSignIn == true)]
        if let plan, planOn {
          options += CloudPlan.accounts(plan).enumerated().map { index, added in
            account(added.id, masked ? "Account \(index + 2)" : added.name, signedOut: added.needsSignIn)
          }
        }
      }
      // Without its accounts, a pick names none and the computer uses its default
      // one. With a saved, disabled or active account choice, that pick would not be the person's.
      let needsAccounts = preferences.preferred(target) != nil
        || preferences.preferred(target, source: harness.accountSource) != nil
        || active?.id.hasPrefix("account:") == true
        || preferences.targets.contains { $0.target == target && $0.disabled.contains { $0.hasPrefix("account:") } }
      let unread = options.isEmpty && !accountsRead && needsAccounts
        ? WorkPayerBlock(kind: .checking, reason: reading ? "Checking the accounts \(place.here)…" : "Couldn’t check the accounts \(place.here).")
        : nil
      sources.append(WorkPayerSource(
        id: harness.accountSource, label: signIn.label, kind: .account, options: options, block: waiting ?? unread ?? planBlock
      ))
    }

    // The harness's own API key: one saved key, billed apart from a plan.
    var addKey: NativeApiKeyProvider?
    if let (provider, label) = harness.nativeKey {
      var option = WorkPayerOption(harness: harness, kind: .key, selection: .key(provider, keyVersion: nil),
                                   sourceLabel: label, label: "\(label) key")
      let check = "Check \(label.replacingOccurrences(of: " API", with: "")) key"
      switch nativeKey(provider, in: place) {
      case .checking:
        option.block = WorkPayerBlock(kind: .checking, reason: "Checking for a saved \(label) key…")
      case .failed(let reason):
        option.block = WorkPayerBlock(kind: .checking, reason: reason, actionLabel: "Open settings")
      case .absent:
        if waiting == nil { addKey = provider }
        option.block = WorkPayerBlock(kind: .missing, reason: "No \(label) key is saved.", actionLabel: WorkPayerBlock.addApiKey)
      case .elsewhere:
        option.block = WorkPayerBlock(
          kind: .machine,
          reason: "This \(label) key isn’t available \(place.here).",
          actionLabel: place.isCloud ? "Allow on \(Brand.cloudName)" : "Allow on this computer"
        )
      case .rejected:
        option.block = WorkPayerBlock(kind: .rejected, reason: "The provider rejected this \(label) key. Check or replace it.", actionLabel: check)
      case .unversioned:
        option.block = WorkPayerBlock(
          kind: .unsupported,
          reason: "\(place.isCloud ? Brand.cloudName : place.name) can’t confirm the version of this \(label) key. Update \(Brand.name) there and save the key again.",
          actionLabel: check
        )
      case .saved(let selection, let name, let tail, let manual):
        option = WorkPayerOption(
          harness: harness, kind: .key, selection: selection, sourceLabel: label, label: name ?? "\(label) key",
          detail: tail.map(shortTail), manualOnly: manual, block: off(selection, "Your \(label) key")
        )
      }
      if let waiting { option.block = waiting }
      sources.append(WorkPayerSource(id: provider.rawValue, label: label, kind: .key, options: [option]))
    }

    for item in saved.connections where item.effectiveHarnesses.contains(harness) && item.nativeKeyRef?.nativeHarness != harness {
      // One Console key can fund two plans. Each keeps its own tab and models.
      let plans: [(id: String, label: String)] = item.openCodeConsole == true
        ? [("opencode", "Zen pay-as-you-go"), ("opencode-go", "Go")].filter { plan in
          item.models.contains { ApiConnectionValidation.openCodeConsoleModelSource($0) == plan.0 }
        }
        : [(item.sourceId, item.sourceLabel)]
      let block: WorkPayerBlock?
      if let waiting {
        block = waiting
      } else if item.nativeKeyRef != nil, item.whereScope.whereMode == .only, item.whereScope.machines.isEmpty {
        block = WorkPayerBlock(
          kind: .rejected,
          reason: "The saved key behind \(item.name) changed or was removed. Remove this link in Settings, then add it again.",
          actionLabel: "Open settings"
        )
      } else if let scopeBlock = machineScopeBlock(for: item, target: target, place: place) {
        block = scopeBlock
      } else if place.isCloud, ApiConnectionValidation.parseBaseURL(item.baseUrl)?.canCheckOnServer != true {
        block = WorkPayerBlock(kind: .machine, reason: "\(Brand.cloudName) can’t reach the address of \(item.name).", actionLabel: "Open settings")
      } else if let reason = item.directConnectionReason(harness, mode: cli ? "cli" : "chat") {
        block = WorkPayerBlock(kind: .unsupported, reason: reason)
      } else if item.revision == nil {
        block = WorkPayerBlock(kind: .checking, reason: "Refresh \(item.name) before you use it.", actionLabel: "Open settings")
      } else {
        block = nil
      }
      for plan in plans {
        let selection = ConnectionSelection(source: plan.id, id: item.connectionId, keyVersion: item.revision)
        let option = WorkPayerOption(
          harness: harness, kind: .api, selection: selection,
          sourceLabel: plan.label, label: item.name,
          detail: item.nativeKeyRef == nil ? item.keyTail.map(shortTail) : nil, api: item, block: block ?? off(selection, item.name)
        )
        if let at = sources.firstIndex(where: { $0.id == plan.id }) {
          sources[at].options.append(option)
        } else {
          sources.append(WorkPayerSource(id: plan.id, label: plan.label, kind: .api, options: [option]))
        }
      }
    }

    let accountsUnread: Bool = switch harness {
    case .opencode: openCodeReadFailed
    case .claude, .codex: !accountsRead && !(place.isCloud && place.fleetKey == nil)
    case .antigravity, .copilot: false
    }
    var preferred: [String: ConnectionSelection] = [:]
    var unneeded: Set<String> = []
    for at in sources.indices {
      let source = sources[at]
      let savedChoice = preferences.preferred(target, source: source.id)
        .flatMap { (source.kind == .account) == $0.id.hasPrefix("account:") ? $0 : nil }
      if let savedChoice { preferred[source.id] = savedChoice }
      let activeChoice = active.flatMap {
        $0.source == source.id && (source.kind == .account) == $0.id.hasPrefix("account:") ? $0 : nil
      }
      let defaultForSource = defaultChoice.flatMap {
        $0.source == source.id && (source.kind == .account) == $0.id.hasPrefix("account:") ? $0 : nil
      }
      let keepIds = Set([savedChoice?.id, activeChoice?.id, defaultForSource?.id].compactMap { $0 })
      // Keep a missing native key visible if it was the saved or active choice.
      // Otherwise another key on its tab could appear selected.
      let others = source.options.filter { $0.block?.kind != .missing || keepIds.contains($0.selection.id) }
      if !others.isEmpty { sources[at].options = others }
      // No key and no choice names it: "Add API key" says what an empty tab would.
      // A key a chat, the default or a saved choice still names keeps its tab and its reason.
      if source.kind == .key, source.id == addKey?.rawValue, keepIds.isEmpty,
         sources[at].options.allSatisfy({ $0.kind == .key }) {
        unneeded.insert(source.id)
        continue
      }
      let unread = waiting != nil || reading || (source.kind == .account && accountsUnread)
      guard !unread else { continue }
      for choice in [activeChoice, savedChoice, defaultForSource].compactMap({ $0 })
      where !sources[at].options.contains(where: { $0.selection.id == choice.id }) {
        let optionKind: WorkPayerOption.Kind = choice.id.hasPrefix("account:") ? .account : choice.id.hasPrefix("api:") ? .api : .key
        let noun = optionKind == .account ? "account" : "key"
        let missingBlock = WorkPayerBlock(
          kind: .missing,
          reason: "The \(noun) you chose for \(source.label) is no longer here. Choose another one."
        )
        sources[at].options.append(WorkPayerOption(
          harness: harness, kind: optionKind, selection: choice, sourceLabel: source.label, label: "Removed \(noun)",
          block: (source.block?.kind == .checking ? source.block : nil) ?? missingBlock
        ))
      }
    }
    sources.removeAll { $0.kind == .key && unneeded.contains($0.id) }
    if waiting == nil, !reading {
      let existingSourceIds = Set(sources.map(\.id))
      for choice in [active, defaultChoice].compactMap({ $0 })
      where !existingSourceIds.contains(choice.source) && !choice.id.hasPrefix("key:") {
        let isAccount = choice.id.hasPrefix("account:")
        if isAccount, accountsUnread { continue }
        let sourceLabel: String = switch choice.source {
        case "opencode": "Zen pay-as-you-go"
        case "opencode-go": "Go"
        case let value where value.hasPrefix("custom:"): "Custom API"
        default: providerLabel(choice.source)
        }
        let noun = isAccount ? "account" : "key"
        let option = WorkPayerOption(
          harness: harness, kind: isAccount ? .account : .api, selection: choice,
          sourceLabel: sourceLabel, label: "Removed \(noun)",
          block: WorkPayerBlock(
            kind: .missing,
            reason: "The \(noun) you chose for \(sourceLabel) is no longer here. Choose another one."
          )
        )
        if let at = sources.firstIndex(where: { $0.id == choice.source && ($0.kind == .account) == isAccount }) {
          if !sources[at].options.contains(where: { $0.selection.id == choice.id }) {
            sources[at].options.append(option)
          }
        } else {
          sources.append(WorkPayerSource(id: choice.source, label: sourceLabel, kind: option.kind, options: [option]))
        }
      }
    }
    // Desktop `missingPlans`: a paid OpenCode plan with no Console key still
    // has a tab, so the person can add the key instead of finding nothing.
    if harness == .opencode {
      for (id, label) in [("opencode", "Zen pay-as-you-go"), ("opencode-go", "Go")]
      where !sources.contains(where: { $0.id == id }) {
        let block = waiting ?? (savedLoading
          ? WorkPayerBlock(kind: .checking, reason: "Checking your saved keys…")
          : savedFailure.map { WorkPayerBlock(kind: .checking, reason: $0, actionLabel: "Open settings") }
            ?? WorkPayerBlock(kind: .missing, reason: "New chats on \(label) need an OpenCode Console key.", actionLabel: WorkPayerBlock.addApiKey))
        sources.append(WorkPayerSource(id: id, label: label, kind: .api, options: [], block: block))
      }
    }
    return WorkPayerHarness(
      harness: harness, sources: sources, defaultSelection: defaultChoice,
      preferred: preferred, addKey: addKey
    )
  }

  /// Mirrors desktop `machineScopeBlock` (`pickerConnections.ts`): explicit `.only`
  /// scopes and DAEX Cloud stay unaffected, while `"everywhere"` / `"except"`
  /// scopes on a personal computer wait for confirmed `keptSeparate == false`.
  private func machineScopeBlock(
    for item: ApiConnectionItem, target: ConnectionTarget, place: WorkPayerPlace
  ) -> WorkPayerBlock? {
    func allowed(keptSeparate: Bool) -> Bool {
      guard item.whereScope.allowsMachine(target.machineKey, keptSeparate: keptSeparate) else { return false }
      guard let ref = item.nativeKeyRef else { return true }
      return saved.nativeKeys.contains {
        $0.nativeKeyRef == ref && $0.whereScope.allowsMachine(target.machineKey, keptSeparate: keptSeparate)
      }
    }
    if !allowed(keptSeparate: false) {
      return WorkPayerBlock(kind: .machine, reason: "\(item.name) isn’t available \(place.here).", actionLabel: "Open settings")
    }
    if place.isCloud { return nil }
    if allowed(keptSeparate: true) { return nil }
    switch place.keptSeparate {
    case .known(false):
      return nil
    case .known(true):
      return WorkPayerBlock(kind: .machine, reason: "\(item.name) isn’t available \(place.here).", actionLabel: "Open settings")
    case .loading:
      return WorkPayerBlock(kind: .checking, reason: "Checking whether this computer is kept separate…")
    case .unknown:
      return WorkPayerBlock(
        kind: .checking,
        reason: "Couldn’t confirm whether this computer is kept separate.",
        actionLabel: "Try again",
        retriesMachineMetadata: true
      )
    }
  }

  // MARK: An open chat

  /// Follows the chat's own account or key, as its computer reports it.
  func follow(_ chat: WorkOpenChatPayer) {
    guard openChat != chat else { return }
    openChat = chat
    payer = ConnectionHarness(rawValue: chat.provider).flatMap { harness in
      chat.selection.map {
        WorkDraftPayer(harness: harness, selection: $0, machineKey: place?.machineKey,
                       presetId: chat.onApiConnection ? chat.presetId : nil, byPerson: true,
                       baseProvider: chat.provider, baseModelId: chat.modelId)
      }
    }
  }

  /// What a pick in the open chat sends beside its model. Nil: that account or
  /// key can't be confirmed, so nothing changes.
  func change(to option: WorkPayerOption?, modelId: String) -> WorkPayerChange? {
    if option?.harness == .antigravity, option?.kind == .key, !workGeminiKeySupports(modelId) { return nil }
    if option == nil, WorkConsoleInventory.requiresPayer(modelId) || needsOpenCodeLogin(modelId) { return nil }
    guard let openChat else {
      return option?.harness == .opencode || option?.harness == .copilot ? nil : .model
    }
    guard let option else { return openChat.onApiConnection ? .leavesPreset : .model }
    guard option.stop == nil else { return nil }
    if option.kind == .api {
      guard let picked = route(option, modelId: modelId),
            picked.modelId.utf8.elementsEqual(modelId.utf8),
            option.selection.id == "api:\(picked.id)", option.selection.keyVersion == picked.revision else { return nil }
      if option.harness == .opencode {
        if option.api?.openCodeConsole == true {
          // Even another model on the same plan needs the exact payer on the wire.
          guard option.selection.acceptsOpenCodeModel(modelId),
                WorkConsoleInventory.current.row(modelId, for: option) != nil else { return nil }
          return .openCodeSelection(option.selection)
        }
        return .openCodeKey(version: picked.revision)
      }
      guard let presetId = picked.presetId else { return nil }
      return presetId == openChat.presetId ? .model : .preset(presetId)
    }
    if option.harness == .opencode {
      guard option.kind == .account, option.selection.id.hasPrefix("account:"),
            let current = harness(.opencode, cli: false)?.option(option.selection),
            current.kind == .account, current.stop == nil, current.selection == option.selection,
            option.selection.acceptsOpenCodeModel(modelId) else { return nil }
      return .openCodeSelection(option.selection)
    }
    // A bare Copilot chat can still be using its token fallback, even if
    // the host named no credential yet. Always request GitHub explicitly.
    if option.harness == .copilot {
      guard option.kind == .account, option.selection == .account(.copilot, instanceId: "github") else { return nil }
      return .connection(ChatSessionConnection(id: option.selection.id), target: .copilot)
    }
    // An Antigravity chat without `antigravityGoogle == true` may still run on
    // Agent Platform, so selecting Google must send the explicit connection.
    if option.harness == .antigravity, option.kind == .account, !openChat.antigravityGoogle {
      let connection = ChatSessionConnection(id: option.selection.id)
      return connection.isValid ? .connection(connection, target: .antigravity) : nil
    }
    // A default account on another agent is still an explicit payer choice.
    let same = openChat.selection.map {
      // A computer that names the chat's key without its version checks that key itself:
      // a model pick there chooses no key again.
      $0.matches(option.selection) || ($0.keyVersion == nil && $0.id == option.selection.id && $0.source == option.selection.source)
    } ?? (option.kind == .account && option.isDefaultAccount)
    if same, openChat.provider == option.harness.rawValue, openChat.presetId == nil { return .model }
    let connection = ChatSessionConnection(id: option.selection.id, keyVersion: option.selection.keyVersion)
    return connection.isValid ? .connection(connection, target: option.harness) : nil
  }

  private func route(_ option: WorkPayerOption, modelId: String) -> ConnectionRoute? {
    guard let item = option.api, let revision = item.revision,
          let raw = option.models(cli: false).first(where: { $0.id == modelId })?.raw else { return nil }
    return ConnectionRoute(harness: option.harness, id: item.id, revision: revision, model: raw,
                           openCodeConsole: item.openCodeConsole == true)
  }

  // MARK: The draft's payer

  /// How the draft's payer is named beside the composer.
  func shown(provider: String, modelId: String, cli: Bool) -> (label: String, option: WorkPayerOption?)? {
    guard let payer = current(provider: provider, modelId: modelId) else { return nil }
    let view = harness(payer.harness, cli: cli)
    guard let option = view?.option(payer.selection) else {
      guard let account = payer.accountId.flatMap({ id in accounts[payer.harness]?.first { $0.id == id } }) else {
        return (payer.isAccount ? "Account" : "API key", nil)
      }
      return (account.displayName(masked: UserDefaults.standard.bool(forKey: StreamerMode.key)), nil)
    }
    return (option.kind == .account ? option.label : view?.routeLabel(option) ?? option.label, option)
  }

  /// The draft's payer, when it belongs to `provider` and `modelId` needs one.
  func current(provider: String, modelId: String) -> WorkDraftPayer? {
    guard let payer, payer.harness.rawValue == provider else { return nil }
    return payer.isDirect || !workIsFreeModel(modelId) ? payer : nil
  }

  /// A model row the person pressed. `modelId` is exactly what starts.
  func pick(_ option: WorkPayerOption?, modelId: String, from composer: (provider: String, modelId: String)) {
    // An open chat's payer changes on its computer (`change`), then comes back here.
    guard openChat == nil else { return }
    guard let option else {
      // Signed out, the model list names no payer: an account picked by name stays.
      guard listsPayers else { return }
      leftDefault = true
      payer = nil
      return
    }
    leftDefault = false
    let route = self.route(option, modelId: modelId)
    // An API model never becomes the model a later choice falls back to.
    let base = payer.flatMap { $0.isApi ? ($0.baseProvider, $0.baseModelId) : nil } ?? (composer.provider, composer.modelId)
    payer = WorkDraftPayer(
      harness: option.harness, selection: option.selection, machineKey: place?.machineKey,
      presetId: route?.presetId, byPerson: true,
      baseProvider: option.kind == .api ? base.0 : option.harness.rawValue,
      baseModelId: option.kind == .api ? base.1 : modelId,
      accountEmail: normalizedAccountEmail(for: option.harness, selection: option.selection)
    )
  }

  private func normalizedAccountEmail(for harness: ConnectionHarness, selection: ConnectionSelection) -> String? {
    guard selection.id.hasPrefix("account:"), harness == .claude || harness == .codex else { return nil }
    let id = String(selection.id.dropFirst("account:".count))
    return nonEmptyTrimmed(accounts[harness]?.first(where: { $0.id == id })?.email)?.lowercased()
  }

  private func reconcileMovedAccountPayer(cli: Bool) {
    guard openChat == nil, let current = payer, let currentPlace = place,
          current.byPerson, current.isAccount, current.machineKey != currentPlace.machineKey else { return }
    let savedSettled = !currentPlace.signedIn
      || (!currentPlace.waiting && saved.loaded && !savedLoading && savedFailure == nil)
    let harnessSettled: Bool = switch current.harness {
    case .claude, .codex:
      accountsRead || (currentPlace.isCloud && currentPlace.fleetKey == nil)
    case .opencode:
      !openCodeReadFailed
    case .antigravity, .copilot:
      true
    }
    let reconciled = workReconcileMovedDraftAccountPayer(
      current,
      to: currentPlace,
      targetAccounts: accountsRead ? accounts[current.harness] : nil,
      targetHarnessView: self.harness(current.harness, cli: cli),
      targetSettled: savedSettled && harnessSettled
    )
    if reconciled == nil {
      leftDefault = false
    }
    if reconciled != payer {
      payer = reconciled
    }
  }

  /// A separate CLI draft can only offer the chat's subscription on its
  /// actual computer. An unnamed chat requires the host's verified default.
  func cloudCliAccount(provider: String, instanceId: String?, fleetKey: String) -> WorkPayerOption? {
    guard let harness = ConnectionHarness(rawValue: provider), harness == .claude || harness == .codex,
          place?.isCloud == true, place?.fleetKey == fleetKey, accountsRead,
          accountsGeneration == generation, !reading else { return nil }
    let matches = accounts[harness]?.filter { account in
      instanceId.map { account.id == $0 } ?? account.isDefault
    } ?? []
    guard matches.count == 1, let account = matches.first, account.signedIn || account.cloudToken == true,
          account.provider == provider, nonEmptyTrimmed(account.id) == account.id,
          account.cloudToken == true || !account.isApiKeyOrEnvLogin, account.sameLoginAs == nil, account.loginBroken != true else { return nil }
    return self.harness(harness, cli: true)?.option(.account(harness, instanceId: account.id))
  }

  /// The harness's own sign-in, picked by name (a menu row or "Use Google sign-in").
  func pickAccount(_ id: String, provider: String, modelId: String, email: String? = nil) {
    guard let harness = ConnectionHarness(rawValue: provider), harness != .opencode else { return }
    leftDefault = false
    let selection = ConnectionSelection.account(harness, instanceId: id)
    let resolvedEmail = nonEmptyTrimmed(email)?.lowercased()
      ?? normalizedAccountEmail(for: harness, selection: selection)
    payer = WorkDraftPayer(
      harness: harness, selection: selection, machineKey: place?.machineKey,
      byPerson: true, baseProvider: provider, baseModelId: modelId,
      accountEmail: resolvedEmail
    )
  }

  /// "Use API key · Billed separately": this one chat, on the key as it is now.
  func pickNativeKey(provider: String, modelId: String, cli: Bool) {
    guard let harness = ConnectionHarness(rawValue: provider), let native = harness.nativeKeyProvider,
          let option = self.harness(harness, cli: cli)?.source(native.rawValue)?.options.first(where: { $0.kind == .key }),
          option.stop == nil, option.selection.keyVersion != nil else { return }
    pick(option, modelId: modelId, from: (provider, modelId))
  }

  /// Puts back a choice kept across a layout change of the same page.
  func restore(_ kept: WorkDraftPayer?, leftDefault left: Bool) {
    leftDefault = left
    if let kept { payer = kept }
  }

  // MARK: The composer's own model changes

  /// The account's saved choices for `place` can be read now, or never will be by themselves.
  func defaultsKnown(at place: WorkPayerPlace) -> Bool {
    !place.signedIn || (!place.waiting && !savedLoading)
  }

  /// New chats with this agent start on an API key there, by the person's own default.
  func paidDefault(provider: String, at place: WorkPayerPlace) -> Bool {
    guard place.signedIn, saved.loaded, let harness = ConnectionHarness(rawValue: provider),
          let pin = saved.preferences.preferred(ConnectionTarget(machineKey: place.machineKey ?? "", harness: harness)) else { return false }
    return !pin.id.hasPrefix("account:")
  }

  /// No missing sign-in moves this draft to another model or agent: the person
  /// chose who pays, or an API key does.
  func keepsModel(provider: String, modelId: String, at place: WorkPayerPlace) -> Bool {
    guard !modelId.isEmpty else { return false }
    if let payer = current(provider: provider, modelId: modelId),
       payer.byPerson || (!payer.isAccount && payer.machineKey == place.machineKey) { return true }
    return paidDefault(provider: provider, at: place)
  }

  /// Ends the choice made for one chat. Answers the model the composer goes
  /// back to when that choice had brought its own.
  @discardableResult
  func clear() -> (provider: String, modelId: String)? {
    defer { payer = nil }
    leftDefault = false
    guard let payer, payer.isApi else { return nil }
    return (payer.baseProvider, payer.baseModelId)
  }

  /// Leaves the saved default for this one draft so `seed()` does not put it
  /// back (for example, switching to Cloud CLI while the Cloud default is an
  /// API key). Answers the model the composer goes back to when clearing an API
  /// connection.
  @discardableResult
  func leaveDefault() -> (provider: String, modelId: String)? {
    defer { payer = nil }
    leftDefault = true
    guard let payer, payer.isApi else { return nil }
    return (payer.baseProvider, payer.baseModelId)
  }

  /// Everything the default for new chats depends on, for `onChange`.
  func seedKey(provider: String, modelId: String) -> String {
    guard let place, place.signedIn, !place.waiting, saved.loaded, let harness = ConnectionHarness(rawValue: provider) else { return "" }
    let pin = saved.preferences.preferred(ConnectionTarget(machineKey: place.machineKey ?? "", harness: harness))
    return [place.machineKey ?? "", provider, pin?.source ?? "", pin?.id ?? "", pin?.keyVersion ?? "",
            payer == nil ? "" : payer?.byPerson == true ? "person" : "settings", modelId].joined(separator: "\n")
  }

  /// Starts the draft on the account's default for this computer and harness.
  /// Only `defaultSelection` does this, never a tab's preferred key, and never
  /// over a person's choice. Answers the model to show when it changes.
  func seed(provider: String, modelId: String, cli: Bool) -> String? {
    guard !leftDefault, payer?.byPerson != true, let place, place.signedIn, !place.waiting, saved.loaded, !modelId.isEmpty else { return nil }
    let own = payer?.harness.rawValue == provider ? payer : nil
    guard let harness = ConnectionHarness(rawValue: provider), own?.isDirect == true || !workIsFreeModel(modelId) else {
      if payer != nil { payer = nil }
      return nil
    }
    let base = own?.isApi == true ? own?.baseModelId ?? modelId : modelId
    let view = self.harness(harness, cli: cli)
    guard let pin = view?.defaultSelection else {
      if payer != nil { payer = nil }
      return base == modelId ? nil : base
    }
    if let own, own.selection == pin, own.machineKey == place.machineKey { return nil }
    let option = view?.option(pin)
    // A newer version never stands in for the saved one.
    let start = option.flatMap { $0.selection == pin ? startModel($0, current: base, cli: cli) : nil }
    payer = WorkDraftPayer(
      harness: harness, selection: pin, machineKey: place.machineKey,
      presetId: start?.presetId, byPerson: false, baseProvider: provider, baseModelId: base
    )
    let next = start?.modelId ?? base
    return next == modelId ? nil : next
  }

  /// The model a default API connection starts on: the composer's own, the one
  /// that was tested, or the only one. Nil: the person picks.
  private func startModel(_ option: WorkPayerOption, current: String, cli: Bool) -> (modelId: String, presetId: String?)? {
    guard let item = option.api, let revision = item.revision else { return nil }
    let models = option.models(cli: cli)
    let raw = openCodeRegistryParts(current)?.modelId
    let picked: (id: String, raw: String)?
    if item.openCodeConsole == true {
      picked = models.first { $0.id == current } ?? (models.count == 1 ? models.first : nil)
    } else {
      picked = models.first { $0.raw == current } ?? models.first { $0.raw == raw }
        ?? models.first { $0.raw == item.testedModel } ?? (models.count == 1 ? models.first : nil)
    }
    guard let picked, let route = ConnectionRoute(
      harness: option.harness, id: item.id, revision: revision, model: picked.raw, openCodeConsole: item.openCodeConsole == true
    ) else { return nil }
    return (picked.id, route.presetId)
  }

  /// Never leave an unbound copy of a login's model in the picker or @ menu.
  func needsOpenCodeLogin(_ modelId: String) -> Bool {
    guard let place, place.signedIn, !place.isCloud, !workIsFreeModel(modelId),
          let parts = openCodeRegistryParts(modelId), !parts.source.hasPrefix("daex-"),
          !["opencode", "opencode-go", "ollama", "lmstudio"].contains(parts.source) else { return false }
    return openCodeReadFailed || openCodeLogins.contains { $0.providerId == parts.source }
      || (payer?.harness == .opencode && payer?.isAccount == true && payer?.selection.source == parts.source)
  }

  /// Why this draft can't start on the account or key it names, or nil.
  /// `automaticKey`: with no payer named, the start uses the account's DAEX Cloud key.
  func problem(provider: String, modelId: String, cli: Bool, automaticKey: Bool = false) -> WorkPayerProblem? {
    guard !modelId.isEmpty else { return nil }
    let again = "Choose the account or key and model again in the model picker."
    let payer = current(provider: provider, modelId: modelId)
    if provider == "copilot", let payer, payer.isKey || place?.signedIn != true || place?.machineKey == nil {
      return WorkPayerProblem(message: again, fix: .pick)
    }
    if provider == "antigravity", automaticKey || payer?.isKey == true, !workGeminiKeySupports(modelId) {
      return WorkPayerProblem(message: WorkGeminiKeyModelError.message, fix: .pick)
    }
    if payer == nil, workIsFreeModel(modelId) { return nil }
    // The composer moved to another agent by itself: the person's choice does not move with it.
    if listsPayers, let chosen = self.payer, chosen.byPerson, chosen.harness.rawValue != provider {
      return WorkPayerProblem(message: again, fix: .pick)
    }
    guard let harness = ConnectionHarness(rawValue: provider), let place else { return nil }
    guard place.signedIn else {
      // Signed out of the account, only this computer's own accounts and keys are left.
      return payer?.isApi == true || (harness == .opencode && payer?.isAccount == true)
        ? WorkPayerProblem(message: again, fix: .pick) : nil
    }
    if place.waiting || savedLoading { return WorkPayerProblem(message: "Checking accounts and keys…", fix: .wait) }
    if let savedFailure { return WorkPayerProblem(message: savedFailure, fix: .retry) }
    guard let view = self.harness(harness, cli: cli) else { return nil }

    guard let payer else {
      if harness == .opencode, needsOpenCodeLogin(modelId) {
        return openCodeReadFailed
          ? WorkPayerProblem(message: "Couldn’t check OpenCode accounts \(place.here).", fix: reading ? .wait : .retry)
          : WorkPayerProblem(message: again, fix: .pick)
      }
      if modelId.hasPrefix("opencode/daex-") || (harness == .opencode && view.defaultSelection != nil) { return WorkPayerProblem(message: again, fix: .pick) }
      // The computer picks its default account. One that is off never starts a new chat,
      // and with one off, the list of accounts must say which one that is.
      if harness == .claude || harness == .codex, !accountsRead, !(place.isCloud && place.fleetKey == nil),
         saved.preferences.targets.contains(where: { row in
           row.target == ConnectionTarget(machineKey: place.machineKey ?? "", harness: harness)
             && row.disabled.contains { $0.hasPrefix("account:") }
         }) {
        return reading
          ? WorkPayerProblem(message: "Checking accounts and keys…", fix: .wait)
          : WorkPayerProblem(message: "Couldn’t check the accounts \(place.here).", fix: .retry)
      }
      let implicit = automaticKey
        ? view.sources.first { $0.kind == .key }?.options.first { $0.kind == .key }
        : view.sources.first { $0.kind == .account }?.options.first { $0.isDefaultAccount }
      return implicit?.block.flatMap { $0.kind == .off ? stopped($0) : nil }
    }

    if payer.machineKey != place.machineKey {
      if !payer.byPerson { return WorkPayerProblem(message: "Checking accounts and keys…", fix: .wait) }
      if payer.isAccount {
        let everywhere = payer.selection.id == "account:\(harness.accountSource)" || payer.selection.id == "account:\(harness.rawValue)"
        if harness == .opencode || !everywhere {
          if reading { return WorkPayerProblem(message: "Checking accounts and keys…", fix: .wait) }
          return WorkPayerProblem(message: "You chose this account on another computer. Choose an account for this one in the model picker.", fix: .pick)
        }
      } else if place.isCloud {
        return WorkPayerProblem(message: "You chose this key for your own computer. To bill it on \(Brand.cloudName), choose it again in the model picker.", fix: .pick)
      } else if payer.isKey {
        return WorkPayerProblem(message: "Choose this computer’s key again in the model picker.", fix: .pick)
      }
    }
    guard let option = view.option(payer.selection) else {
      let unread = payer.isAccount && (harness == .opencode ? openCodeReadFailed : !accountsRead)
      if reading { return WorkPayerProblem(message: "Checking the account or key you chose…", fix: .wait) }
      if unread { return WorkPayerProblem(message: "Couldn’t check the accounts \(place.here).", fix: .retry) }
      return WorkPayerProblem(message: "The account or key you chose is no longer available for \(harness.label) here. Choose another one in the model picker.", fix: .pick)
    }
    // The composer's own Cloud note offers the CLI for a plan.
    if let stop = option.stop { return stopped(stop) }
    if harness == .opencode, payer.isAccount,
       place.isCloud || !payer.selection.acceptsOpenCodeModel(modelId) || option.selection != payer.selection {
      return WorkPayerProblem(message: again, fix: .pick)
    }
    if payer.isAccount { return nil }
    if payer.isKey, place.isCloud, harness == .antigravity, cli {
      return WorkPayerProblem(message: "Use a Gemini API key in chat on \(Brand.cloudName).", fix: .pick)
    }
    // A saved default is no agreement to bill this one Cloud start.
    if !payer.byPerson, payer.isKey, place.isCloud, cli || option.manualOnly {
      return WorkPayerProblem(message: "Choose the API key in the model picker to confirm Cloud billing.", fix: .pick)
    }
    guard payer.selection.matches(option.selection) else {
      return WorkPayerProblem(message: "\(option.label) changed after you chose it. Choose it again to use it.", fix: .pick)
    }
    guard let item = option.api else { return nil }
    guard let model = option.models(cli: cli).first(where: { $0.id == modelId }) else {
      let listed = item.models.contains(modelId) || payer.presetId != nil
      return WorkPayerProblem(
        message: item.openCodeConsole == true ? "Choose a model for the selected OpenCode plan."
          : listed ? "This key no longer lists that model. Choose another model." : "Choose a model for \(option.label).",
        fix: .pick
      )
    }
    let route = item.route(
      for: ConnectionTarget(machineKey: place.machineKey ?? "", harness: harness), model: model.raw,
      mode: cli ? "cli" : "chat", keptSeparate: place.keptSeparate.blocksSharedScopes, nativeKeys: saved.nativeKeys
    )
    guard let route, route.presetId == payer.presetId, route.modelId == modelId else {
      return WorkPayerProblem(message: again, fix: .pick)
    }
    return nil
  }

  private func stopped(_ block: WorkPayerBlock) -> WorkPayerProblem {
    if block.retriesMachineMetadata {
      return WorkPayerProblem(message: block.reason, fix: .retry)
    }
    return WorkPayerProblem(message: block.reason, fix: block.actionLabel.map { .settings($0) } ?? (block.kind == .checking ? .wait : .pick))
  }

  /// The key the composer displays. Only a deliberate pick becomes a Cloud
  /// credential override on the wire.
  func credentialId(
    provider: String, modelId: String, cli: Bool, onCloud: Bool, modelCredential: String?, keyState: CloudSignInKeyState
  ) -> String? {
    let payer = current(provider: provider, modelId: modelId)
    if payer?.isApi == true { return nil }
    let named = WorkCloudChatRoute.credential(
      onCloud: onCloud, provider: provider, cli: cli, modelCredential: modelCredential,
      accountId: payer?.accountId, choseKey: payer?.isKey == true, choseGoogle: payer?.isAccount == true
    )
    guard named == nil, payer == nil, onCloud, !cli, keyState == .automatic,
          ConnectionHarness(rawValue: provider)?.nativeKeyProvider != nil || provider == "grok" else { return named }
    return "default"
  }

  /// The fields of a start, for exactly the payer the composer shows.
  /// `credentialId` and `cloudKeyVersion` carry the Cloud choice made without
  /// the picker, or a stored key a model row brought.
  func fields(
    provider: String, modelId: String, presetId: String?, credentialId: String?,
    cloudKeyVersion: CloudKeyVersion?, disableAutomaticApiKey: Bool
  ) -> WorkPayerFields {
    // A Custom harness keeps its own sign-in.
    if let presetId { return WorkPayerFields(presetId: presetId) }
    let harness = ConnectionHarness(rawValue: provider)
    let machineKey = place?.signedIn == true ? place?.machineKey : nil
    func choice(_ selection: ConnectionSelection) -> NewChatConnectionChoice? {
      guard let harness, let machineKey else { return nil }
      return NewChatConnectionChoice(target: ConnectionTarget(machineKey: machineKey, harness: harness), selection: selection)
    }
    if let payer = current(provider: provider, modelId: modelId) {
      if payer.harness == .opencode, payer.isAccount { return WorkPayerFields(connectionChoice: choice(payer.selection)) }
      if payer.isApi { return WorkPayerFields(presetId: payer.presetId, connectionChoice: choice(payer.selection)) }
      if payer.isKey {
        return WorkPayerFields(
          credentialId: place?.isCloud == true && !payer.byPerson ? nil : "default",
          cloudKeyVersion: place?.isCloud == true ? CloudKeyVersion(payer.selection.keyVersion) : nil,
          connectionChoice: choice(payer.selection)
        )
      }
      return WorkPayerFields(instanceId: payer.accountId, disableAutomaticApiKey: true, connectionChoice: choice(payer.selection))
    }
    if credentialId == "default", let cloudKeyVersion {
      if let native = harness?.nativeKeyProvider {
        // The bare Cloud start pins the key shown at Send. Only a deliberate
        // picker choice above can send the one-chat credential override.
        return WorkPayerFields(
          cloudKeyVersion: cloudKeyVersion, disableAutomaticApiKey: disableAutomaticApiKey,
          connectionChoice: choice(.key(native, keyVersion: cloudKeyVersion.value))
        )
      }
      if provider == "grok" {
        return WorkPayerFields(cloudKeyVersion: cloudKeyVersion, disableAutomaticApiKey: disableAutomaticApiKey)
      }
    }
    return WorkPayerFields(credentialId: credentialId, cloudKeyVersion: cloudKeyVersion, disableAutomaticApiKey: disableAutomaticApiKey)
  }
}

extension WorkPayerModel {
  /// `fields` for a start form without its own DAEX Cloud controls.
  func fields(provider: String, modelId: String, cli: Bool, option: WorkModelOption?) -> WorkPayerFields {
    let onCloud = place?.isCloud == true
    let cloud = AccountCloudLaunchStore.shared
    let state = cloud.hasCurrentAccountSignIns ? cloud.accountSignIns?.launchKeyState(provider) ?? .unknown : .unknown
    let credential = credentialId(
      provider: provider, modelId: modelId, cli: cli, onCloud: onCloud,
      modelCredential: workLaunchCredential(modelId, option: option, catalog: nil), keyState: state
    )
    return fields(
      provider: provider, modelId: modelId, presetId: nil, credentialId: credential,
      cloudKeyVersion: onCloud && !cli && credential == "default" ? cloud.launchKeyVersion(provider) : nil,
      disableAutomaticApiKey: onCloud && !cli && (provider == "antigravity" || provider == "grok") && credential == nil
    )
  }
}

/// Validates an open-chat bare model pick (`option.payer == nil`, e.g. Grok Build)
/// on initial tap and on inline Retry. Mirrors the paid-payer branch: if the
/// model update already succeeded and moved `currentChat` onto `targetModelId`
/// (with no preset/payer drift), a Retry can still finish applying a failed
/// effort/tier setting instead of failing with "Chat changed."
func workCanRetryBareModelPick(
  pickedChat: WorkOpenChatPayer?,
  currentChat: WorkOpenChatPayer?,
  pickedChange: WorkPayerChange,
  freshChange: WorkPayerChange,
  targetModelId: String,
  targetProvider: String
) -> Bool {
  if pickedChat == currentChat, freshChange == pickedChange {
    return true
  }
  guard freshChange == .model,
        let currentChat,
        currentChat.provider == targetProvider,
        currentChat.presetId == nil,
        currentChat.selection == nil,
        workModelIdsEquivalent(currentChat.modelId, targetModelId) else {
    return false
  }
  return true
}

/// Gives an open chat's model picker the accounts and keys of that chat's computer.
struct WorkOpenChatPayers<Content: View>: View {
  /// Nil: the picker shows no accounts or keys (a side chat, a resting computer).
  let sync: SyncService?
  let sessionId: String
  let machineKey: String?
  let machineName: String
  let host: ProviderAccountsHost?
  private let content: (WorkPayerModel) -> Content

  @StateObject private var payers = WorkPayerModel()
  @ObservedObject private var saved = ApiConnectionsStore.shared
  @ObservedObject private var account = AccountService.shared

  init(
    sync: SyncService?, sessionId: String, machineKey: String?, machineName: String,
    host: ProviderAccountsHost?, @ViewBuilder content: @escaping (WorkPayerModel) -> Content
  ) {
    self.sync = sync
    self.sessionId = sessionId
    self.machineKey = machineKey
    self.machineName = machineName
    self.host = host
    self.content = content
  }

  var body: some View {
    let place = currentPlace
    content(openChat == nil ? .inactive : payers)
      .onChange(of: openChat, initial: true) { _, chat in
        if let chat { payers.follow(chat) }
      }
      .onChange(of: place) { _, next in
        if let next { payers.updatePlace(next) }
      }
      .task(id: "\(machineKey ?? "")|\(account.identity?.userId ?? "")|\(host?.providerAccountsConnected == true)|\(openChat != nil)") {
        guard let sync, let place else { return }
        await payers.refresh(place, host: host, using: sync)
      }
  }

  private var currentPlace: WorkPayerPlace? {
    guard let sync, openChat != nil else { return nil }
    return .current(fleetKey: machineKey, newCloudComputer: false, name: machineName, sync: sync)
  }

  private var openChat: WorkOpenChatPayer? {
    guard let summary = sync?.chatSummaryCache[sessionId],
          (summary.sideChatParentSessionId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true),
          (summary.identityKey?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true),
          (summary.automationId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true),
          (summary.automationRunId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true),
          (summary.surface ?? "work") == "work"
    else { return nil }
    return WorkOpenChatPayer(
      provider: summary.provider, modelId: summary.modelId ?? summary.model, presetId: summary.presetId,
      selection: summary.connectionSelection(in: saved.connections),
      antigravityGoogle: summary.antigravityGoogle == true,
      grokCredentialId: summary.provider == "grok" && nonEmptyTrimmed(summary.presetId) == nil ? summary.credentialId : nil,
      grokKeyVersion: summary.provider == "grok" && nonEmptyTrimmed(summary.presetId) == nil ? summary.connectionKeyVersion : nil
    )
  }
}

/// Keeps a composer's payer in step with its computer and the account's default for new chats.
struct WorkPayerSync: ViewModifier {
  @ObservedObject var payers: WorkPayerModel
  @ObservedObject private var account = AccountService.shared
  let place: WorkPayerPlace
  let host: ProviderAccountsHost?
  let sync: SyncService
  let provider: String
  let modelId: String
  let cli: Bool
  let projectId: String?
  /// A start reads the composer, a Custom harness has its own sign-in, and a
  /// free model needs none: nothing moves then.
  let holds: Bool
  /// The provider and model the composer shows next.
  let onModel: (String, String) -> Void
  /// The saved choices are here: a missing sign-in may move the model now.
  let onDefaultsKnown: () -> Void

  init(
    payers: WorkPayerModel, place: WorkPayerPlace, host: ProviderAccountsHost?, sync: SyncService,
    provider: String, modelId: String, cli: Bool, projectId: String?, holds: Bool,
    onModel: @escaping (String, String) -> Void, onDefaultsKnown: @escaping () -> Void
  ) {
    self.payers = payers
    self.place = place
    self.host = host
    self.sync = sync
    self.provider = provider
    self.modelId = modelId
    self.cli = cli
    self.projectId = projectId
    self.holds = holds
    self.onModel = onModel
    self.onDefaultsKnown = onDefaultsKnown
  }

  func body(content: Content) -> some View {
    let current = livePlace
    content
      .task(id: readKey(for: current)) { await payers.refresh(current, host: host, using: sync, cli: cli) }
      .onChange(of: current) { _, next in payers.updatePlace(next) }
      .onChange(of: "\(holds)|\(payers.seedKey(provider: provider, modelId: modelId))", initial: true) { _, _ in
        guard !holds, let next = payers.seed(provider: provider, modelId: modelId, cli: cli) else { return }
        onModel(provider, next)
      }
      .onChange(of: payers.defaultsKnown(at: current)) { _, known in
        if known { onDefaultsKnown() }
      }
      // Another person's account never keeps this one's choice.
      .onChange(of: account.identity?.userId) { _, _ in end() }
      // A key chosen to bill DAEX Cloud was chosen for this project's chat.
      .onChange(of: projectId) { _, _ in
        guard !holds, let payer = payers.payer, payer.byPerson, !payer.isAccount,
              payer.machineKey == IntegrationWhereScope.cloudKey else { return }
        end()
      }
  }

  /// A start in progress already read its payer, and makes its own project.
  private func end() {
    if let base = payers.clear() { onModel(base.provider, base.modelId) }
  }

  private var livePlace: WorkPayerPlace {
    .current(
      fleetKey: place.fleetKey,
      newCloudComputer: place.isCloud && place.fleetKey == nil,
      name: place.name,
      sync: sync
    )
  }

  private func readKey(for current: WorkPayerPlace) -> String {
    [current.machineKey ?? "", current.fleetKey ?? "", String(current.isCloud),
     account.identity?.userId ?? "", String(host?.providerAccountsConnected == true)].joined(separator: "|")
  }
}

/// The account or key the draft runs on, beside its composer.
struct WorkPayerPill: View {
  let label: String
  let isAccount: Bool
  let onTap: () -> Void

  var body: some View {
    Button(action: onTap) {
      HStack(spacing: 5) {
        Image(systemName: isAccount ? "person.crop.circle" : "key")
          .font(.system(size: 11, weight: .semibold))
        Text(label)
          .font(.system(size: 12, weight: .semibold))
          .lineLimit(1)
      }
      .foregroundStyle(ADEColor.textSecondary)
      .padding(.horizontal, 11)
      .frame(minHeight: 30)
      .adeKitPill()
    }
    .buttonStyle(.plain)
    .accessibilityLabel("Runs on \(label)")
    .accessibilityHint("Opens the models and the accounts and keys they can run on.")
    .accessibilityIdentifier("Work.NewChat.Account")
  }
}

/// A model id without the saved API connection OpenCode runs it on: that part names no model.
func workConnectionModelName(_ modelId: String) -> String {
  guard modelId.hasPrefix("opencode/daex-") else { return modelId }
  return openCodeRegistryParts(modelId)?.modelId ?? modelId
}

/// Why Send is off for the draft's account or key, with the way out.
struct WorkPayerNote: View {
  let problem: WorkPayerProblem
  let onPick: () -> Void
  let onRetry: () -> Void
  let onSettings: () -> Void

  var body: some View {
    HStack(spacing: 8) {
      if problem.fix == .wait {
        ProgressView().controlSize(.mini)
      } else {
        Image(systemName: "exclamationmark.triangle.fill")
          .font(.caption)
          .foregroundStyle(ADEColor.warning)
          .accessibilityHidden(true)
      }
      Text(problem.message)
        .font(.caption.weight(.medium))
        .foregroundStyle(ADEColor.textPrimary)
        .fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 4)
      switch problem.fix {
      case .wait: EmptyView()
      case .retry: button("Check again", onRetry)
      case .pick: button("Choose", onPick)
      case .settings(let label): button(label, onSettings)
      }
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 7)
    .background(ADEColor.surfaceBackground.opacity(0.72), in: UnevenRoundedRectangle(topLeadingRadius: 12, topTrailingRadius: 12))
    .modifier(WorkComposerTabSurface(tint: problem.fix == .wait ? ADEColor.textMuted : ADEColor.warning))
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("Work.NewChat.PayerProblem")
  }

  private func button(_ title: String, _ action: @escaping () -> Void) -> some View {
    Button(title, action: action)
      .font(.caption.weight(.semibold))
      .foregroundStyle(ADEColor.accent)
      .buttonStyle(.plain)
      .frame(minHeight: 32)
  }
}

// MARK: - The request

extension WorkChatStartRequest {
  /// A start's request from a new-chat composer, fixed at Send. Throws when
  /// a CLI start has no launch profile for the model.
  @MainActor
  static func composer(
    provider: String,
    modelId: String,
    reasoningEffort: String,
    codexFastMode: Bool,
    fastModeSupported: Bool,
    runtimeMode: String,
    copilotContextTier: String?,
    copilotAutoTier: String?,
    modelOption: WorkModelOption?,
    presetId: String?,
    credentialId: String?,
    cloudKeyVersion: CloudKeyVersion? = nil,
    disableAutomaticApiKey: Bool = false,
    accountId: String?,
    connectionChoice: NewChatConnectionChoice? = nil,
    issues: [WorkLaunchIssue],
    rawText: String,
    opener: String,
    cli: Bool,
    lead: Bool,
    namingSurface: WorkAutoLaneNamingSurface
  ) throws -> WorkChatStartRequest {
    if provider == "antigravity", presetId == nil,
       credentialId == "default" || connectionChoice?.selection.id.hasPrefix("key:") == true,
       !workGeminiKeySupports(modelId, providerModelId: modelOption?.id == modelId ? modelOption?.runtimeModelId : nil) {
      throw WorkGeminiKeyModelError()
    }
    let cliProvider: String? = try cli
      // A saved API connection names its agent. Its model id is the provider's own and says nothing about one.
      ? (ConnectionRoute.isConnectionRoute(presetId) ? provider : workCliProviderForStart(modelId: modelId, provider: provider))
      : nil
    return WorkChatStartRequest(
      provider: provider,
      modelId: modelId,
      reasoning: reasoningEffort.trimmingCharacters(in: .whitespacesAndNewlines),
      codexFastMode: codexFastMode,
      cliFastMode: fastModeSupported ? codexFastMode : nil,
      runtimeMode: runtimeMode,
      wire: workRuntimeWireFields(
        provider: provider,
        mode: runtimeMode,
        copilotContextTier: copilotContextTier,
        copilotAutoTier: copilotAutoTier
      ),
      piMetadata: ConnectionRoute.isConnectionRoute(presetId) ? nil : workResolvedPiModelMetadata(
        modelId: modelId,
        profileId: modelOption?.piProfileId,
        providerId: modelOption?.piProviderId,
        piModelId: modelOption?.piModelId
      ),
      presetId: presetId,
      // The composer already resolved the route. Nil can be an explicit switch
      // back to subscription CLI or Google sign-in on a key-capable model.
      credentialId: presetId == nil ? credentialId : nil,
      cloudKeyVersion: cloudKeyVersion,
      disableAutomaticApiKey: disableAutomaticApiKey,
      accountId: credentialId == nil ? accountId : nil,
      connectionChoice: connectionChoice,
      issues: issues,
      rawText: rawText,
      opener: opener,
      cliProvider: cliProvider,
      namingSurface: namingSurface,
      lead: lead && !cli ? newLeadStartConfig() : nil
    )
  }
}

// MARK: - The calls

/// The calls of one start: the phone-run machine below and the offline
/// starts of Work and the Hub make the same ones, each to its `target`.
@MainActor
struct WorkChatStartCalls {
  let sync: SyncService
  let request: WorkChatStartRequest

  /// `commandId`: the start's id for this create, sent again on its Retry
  /// (`WorkPhoneLaunchRun.laneCommandId`); nil makes a new one.
  func createLane(name: String, target: WorkChatStartTarget, commandId: String? = nil, queueWhenOffline: Bool = true) async throws -> LaneSummary {
    let scope = target.commandScope
    return try await sync.createLane(
      name: name,
      description: request.opener.isEmpty ? "" : String(request.opener.prefix(280)),
      autoNamedBranch: true,
      targetProjectId: scope.projectId,
      targetProjectRootPath: scope.projectRootPath,
      setUpLane: true,
      commandId: commandId,
      queueWhenOffline: queueWhenOffline
    )
  }

  func deleteLane(_ laneId: String, target: WorkChatStartTarget) async throws {
    let scope = target.commandScope
    try await sync.deleteLane(laneId, targetProjectId: scope.projectId, targetProjectRootPath: scope.projectRootPath)
  }

  func deleteLaneIfUnused(_ laneId: String, target: WorkChatStartTarget) async throws -> Bool {
    let scope = target.commandScope
    return try await sync.deleteLaneIfUnused(laneId: laneId, targetProjectId: scope.projectId, targetProjectRootPath: scope.projectRootPath)
  }

  func saveFiles(_ files: [WorkChatInputAttachment], target: WorkChatStartTarget) async throws -> [AgentChatFileRef] {
    let scope = target.commandScope
    return try await workChatSaveInputAttachments(
      files,
      syncService: sync,
      targetProjectId: scope.projectId,
      targetProjectRootPath: scope.projectRootPath
    )
  }

  func createChat(laneId: String, target: WorkChatStartTarget, commandId: String? = nil) async throws -> AgentChatSessionSummary {
    let scope = target.commandScope
    let wire = request.wire
    let summary = try await sync.createChatSession(
      laneId: laneId,
      provider: request.provider,
      model: request.modelId,
      reasoningEffort: request.reasoning.isEmpty ? nil : request.reasoning,
      // The independent preference; capability checks belong to the host.
      codexFastMode: request.codexFastMode,
      piProfileId: request.piMetadata?.profileId,
      piProviderId: request.piMetadata?.providerId,
      piModelId: request.piMetadata?.modelId,
      permissionMode: wire.permissionWord,
      interactionMode: wire.interactionMode,
      claudePermissionMode: wire.claudePermissionMode,
      codexApprovalPolicy: wire.codexApprovalPolicy,
      codexSandbox: wire.codexSandbox,
      codexConfigSource: wire.codexConfigSource,
      opencodePermissionMode: wire.opencodePermissionMode,
      droidPermissionMode: wire.droidPermissionMode,
      musePermissionMode: wire.musePermissionMode,
      copilotPermissionMode: wire.copilotPermissionMode,
      copilotContextTier: wire.copilotContextTier,
      copilotAutoTier: wire.copilotAutoTier,
      devinPermissionMode: wire.devinPermissionMode,
      targetProjectId: scope.projectId,
      targetProjectRootPath: scope.projectRootPath,
      pendingDisplayName: request.opener,
      presetId: request.presetId,
      instanceId: request.accountId,
      credentialId: request.credentialId,
      cloudKeyVersion: request.cloudKeyVersion,
      disableAutomaticApiKey: request.disableAutomaticApiKey,
      connectionChoice: request.connectionChoice,
      lead: request.lead,
      commandId: commandId
    )
    noteChat(summary.sessionId, target: target)
    // A host may take `work.setLead` but not `lead` on a create. Setting it
    // again changes nothing on one that took both, and a miss never costs the chat.
    if let lead = request.lead, sync.currentLead(sessionId: summary.sessionId) == nil {
      try? await sync.setSessionLead(sessionId: summary.sessionId, lead: lead, projectKey: scope.projectId)
    }
    return summary
  }

  /// Keep reads, sends and streams on the computer that owns the chat.
  /// Only chats outside the open checkout need an explicit route.
  func noteChat(_ sessionId: String, target: WorkChatStartTarget) {
    guard let machineKey = target.machineKey, let projectId = target.projectId else { return }
    sync.setRemoteMachineChatScope(
      sessionId: sessionId,
      machineKey: machineKey,
      projectId: projectId,
      projectRootPath: target.projectRootPath
    )
  }

  /// Whether the start's machine lists `action` (`ctoHomeSupportsAction`'s
  /// rule): another machine's own commands, else the workspace owner's. Nil while
  /// that machine is offline: unknown, not "no", so the read still runs.
  func machineSupports(_ action: String, target: WorkChatStartTarget) -> Bool? {
    guard let machineKey = target.machineKey, machineKey != sync.workspaceMachineKey else {
      return sync.supportsRemoteAction(action)
    }
    guard let connection = sync.machineFleet?.connection(for: machineKey), connection.presentedLink.showsLive else { return nil }
    return connection.supportsAction(action)
  }

  /// Records the picked issues on the chat (and its lane). A failed link
  /// never costs the chat; false makes the step warn.
  func linkIssues(sessionId: String, target: WorkChatStartTarget) async -> Bool {
    let scope = target.commandScope
    return await workLinkLaunchIssues(
      request.issues,
      sessionId: sessionId,
      syncService: sync,
      targetProjectId: scope.projectId,
      targetProjectRootPath: scope.projectRootPath
    )
  }

  /// The first message. Answers the state the chat's echo shows ("queued",
  /// or nil once sent).
  func sendOpener(
    sessionId: String,
    text: String,
    refs: [AgentChatFileRef],
    clientSendId: String,
    target: WorkChatStartTarget,
    laneId: String? = nil
  ) async throws -> String? {
    let scope = target.commandScope
    let delivery = try await sync.sendChatMessage(
      sessionId: sessionId,
      text: text,
      attachments: refs.isEmpty ? nil : refs,
      targetProjectId: scope.projectId,
      targetProjectRootPath: scope.projectRootPath,
      cloudKeyVersion: request.cloudKeyVersion,
      clientSendId: clientSendId
    )
    noteOpenerSent(sessionId: sessionId, target: target, laneId: laneId)
    if case .queued = delivery { return "queued" }
    return nil
  }

  /// Pricing v3: the opener is that chat's proof on a DAEX Cloud computer or a
  /// shared runner of its lane. An account call (no pin), under the chat's fixed
  /// `<chat>:opening` message id, which the server counts once.
  func noteOpenerSent(sessionId: String, target: WorkChatStartTarget, laneId: String? = nil) {
    cloudNoteOpeningMessageSent(machineKey: target.machineKey, chatId: sessionId, laneId: laneId, sync: sync)
  }

  /// Whether the chat holds the first message sent under `clientSendId`. A
  /// message with no send id (an older host keeps none) can't be told from
  /// someone else's: unclear, never delivered. Throws when the chat can't be
  /// read.
  func openerCheck(sessionId: String, clientSendId: String, target: WorkChatStartTarget) async throws -> WorkOpenerCheck {
    guard machineSupports(workChatHistoryReadAction, target: target) != false else { return .unclear(workChatHistoryReadMissing) }
    let scope = target.commandScope
    let sendIds = try await sync.fetchUserMessageSendIds(
      sessionId: sessionId,
      targetProjectId: scope.projectId,
      targetProjectRootPath: scope.projectRootPath
    )
    if sendIds.contains(where: { $0 == clientSendId }) { return .delivered }
    if sendIds.contains(where: { $0 == nil }) { return .unclear("a message has no send id") }
    return .notDelivered
  }

  func startCli(laneId: String, laneName: String, refs: [AgentChatFileRef], target: WorkChatStartTarget, commandId: String? = nil) async throws -> TerminalSessionSummary {
    let scope = target.commandScope
    let cliProvider = request.cliProvider ?? request.provider
    // The CLI's own launch profile reads the access pick, not the chat's.
    let wire = workRuntimeWireFields(provider: cliProvider, mode: request.runtimeMode)
    let title = workCliInitialSessionTitle(provider: cliProvider, opener: request.opener)
    let result = try await sync.startCliSession(
      laneId: laneId,
      provider: cliProvider,
      permissionMode: wire.cliPermissionWord,
      droidPermissionMode: wire.droidPermissionMode,
      musePermissionMode: wire.musePermissionMode,
      devinPermissionMode: wire.devinCliPermissionMode,
      title: title,
      initialInput: workLaunchCliInitialInput(text: request.rawText, attachments: refs, issues: request.issues),
      modelId: request.modelId,
      reasoningEffort: workCliSupportsReasoningSelection(provider: cliProvider) && !request.reasoning.isEmpty ? request.reasoning : nil,
      fastMode: request.cliFastMode,
      presetId: request.presetId,
      instanceId: request.accountId,
      credentialId: request.credentialId,
      cloudKeyVersion: request.cloudKeyVersion,
      connectionChoice: request.connectionChoice,
      linearIssues: request.issues.compactMap(\.linearIssue),
      cols: 48,
      rows: 24,
      targetProjectId: scope.projectId,
      targetProjectRootPath: scope.projectRootPath,
      commandId: commandId
    )
    return result.session ?? TerminalSessionSummary(
      id: result.sessionId,
      laneId: laneId,
      laneName: laneName,
      ptyId: result.ptyId,
      tracked: true,
      pinned: false,
      manuallyNamed: nil,
      goal: request.opener.isEmpty ? nil : request.opener,
      toolType: workCliToolType(provider: cliProvider),
      title: title,
      status: "running",
      startedAt: workDateFormatter.string(from: Date()),
      endedAt: nil,
      exitCode: nil,
      transcriptPath: "",
      headShaStart: nil,
      headShaEnd: nil,
      lastOutputPreview: nil,
      summary: nil,
      runtimeState: "running",
      resumeCommand: nil,
      resumeMetadata: nil,
      chatIdleSinceAt: nil
    )
  }

  /// Desktop-parity naming of a lane the start made: the fallback name now,
  /// the machine's model's name later. Runs on its own; never blocks.
  func nameLane(_ lane: LaneSummary, fallbackName: String, refs: [AgentChatFileRef], target: WorkChatStartTarget, refreshLanes: @escaping @MainActor () async -> Void) {
    let scope = target.commandScope
    let sync = sync
    let request = request
    Task {
      await workRunAutoLaneAiRename(
        laneId: lane.id,
        opener: request.opener,
        fallbackName: fallbackName,
        modelId: request.modelId,
        temporaryBranch: lane.branchRef,
        attachments: refs,
        syncService: sync,
        surface: request.namingSurface,
        targetProjectId: scope.projectId,
        targetProjectRootPath: scope.projectRootPath,
        refreshLanes: refreshLanes
      )
    }
  }
}

/// The read behind the opener check (`fetchUserMessageSendIds`). A
/// host older than it can never answer the check, so the start reads as
/// unclear (Retry off), never as a read that fails on every Retry.
let workChatHistoryReadAction = "chat.getChatEventHistoryPage"
let workChatHistoryReadMissing = "the machine can't list a chat's messages"

// MARK: - In one go

/// What a start that ran in one go ended with.
enum WorkChatStartOutcome {
  /// The chat runs with its first message.
  case chat(AgentChatSessionSummary, lane: LaneSummary, sentText: String, deliveryState: String?, refs: [AgentChatFileRef])
  case cli(TerminalSessionSummary, lane: LaneSummary)
  /// The sync queue holds a step until the link is back. `consumesDraft`: a
  /// queued CLI start carries the first input itself, so the draft goes.
  case queued(QueuedRemoteCommandError, consumesDraft: Bool)
  /// The chat's create answer was lost, so it may exist: its lane and the
  /// draft stay until the list shows it.
  case maybeCreated(AmbiguousChatCreationError)
  /// The chat exists but a later step failed: it opens with the message
  /// marked failed and the words back in the composer, never sent again.
  case chatSendFailed(AgentChatSessionSummary, lane: LaneSummary, refs: [AgentChatFileRef], error: Error)
  /// Nothing started; a lane this start made is gone again.
  case failed(Error)
}

extension WorkChatStartCalls {
  /// A start on the workspace owner while its link is down: every call
  /// goes in one go to `target`, and the sync queue keeps what it can't
  /// send yet. A lane this start made is named once something runs in it,
  /// and deleted when nothing does (its create answered here).
  func runInOneGo(
    files: [WorkChatInputAttachment],
    existingLane: LaneSummary?,
    laneName: String,
    target: WorkChatStartTarget,
    area: String,
    refreshLanes: @escaping @MainActor () async -> Void
  ) async -> WorkChatStartOutcome {
    var createdLane: LaneSummary?
    var refs: [AgentChatFileRef] = []
    var started: (chat: AgentChatSessionSummary, lane: LaneSummary)?
    func nameCreatedLane() {
      guard let createdLane else { return }
      nameLane(createdLane, fallbackName: laneName, refs: refs, target: target, refreshLanes: refreshLanes)
    }
    do {
      let lane: LaneSummary
      if let existingLane {
        lane = existingLane
      } else {
        lane = try await createLane(name: laneName, target: target)
        createdLane = lane
        await refreshLanes()
      }
      refs = try await saveFiles(files, target: target)
      if request.cliProvider != nil {
        let terminal = try await startCli(laneId: lane.id, laneName: lane.name, refs: refs, target: target)
        nameCreatedLane()
        return .cli(terminal, lane: lane)
      }
      let chat = try await createChat(laneId: lane.id, target: target)
      started = (chat, lane)
      if !request.issues.isEmpty, !(await linkIssues(sessionId: chat.sessionId, target: target)) {
        CrashReporting.breadcrumb(area, message: "issue link failed", data: ["chat": chat.sessionId])
      }
      let sentText = workLaunchChatOpener(request.opener, issues: request.issues)
      let state = try await sendOpener(
        sessionId: chat.sessionId,
        text: sentText,
        refs: refs,
        clientSendId: UUID().uuidString.lowercased(),
        target: target,
        laneId: lane.id
      )
      nameCreatedLane()
      return .chat(chat, lane: lane, sentText: sentText, deliveryState: state, refs: refs)
    } catch let error as QueuedRemoteCommandError {
      let consumesDraft = request.cliProvider != nil
      if consumesDraft { nameCreatedLane() }
      return .queued(error, consumesDraft: consumesDraft)
    } catch let error as AmbiguousChatCreationError {
      return .maybeCreated(error)
    } catch {
      CrashReporting.breadcrumb(area, message: "start failed", data: ["error": CrashReporting.redactedErrorDescription(error)])
      if let started {
        nameCreatedLane()
        return .chatSendFailed(started.chat, lane: started.lane, refs: refs, error: error)
      }
      if let createdLane {
        do {
          try await deleteLane(createdLane.id, target: target)
        } catch {
          CrashReporting.capture(error, context: ["area": "\(area).lane_cleanup"])
        }
        await refreshLanes()
      }
      return .failed(error)
    }
  }
}

// MARK: - DAEX Cloud

/// One file a start through the DAEX Cloud account uploads.
typealias CloudLaunchUploadFile = (name: String, contentType: String, data: Data, intent: String?)

extension NewChatCloudPick {
  /// Why a start through the account can't begin, before anything runs: no
  /// time left at its size, a CLI or a sign-in only the desktop can make,
  /// or a prompt the account refuses.
  func refusal(opener: String, cloudStore: AccountCloudStore) -> String? {
    cloudStore.startRefusal(startSize) ?? sendRefusal ?? cloudLaunchPromptRefusal(opener)
  }

  /// The files a start through the account uploads, from the bytes on this
  /// phone, or the sentence for one that lives only on the machine that
  /// saved its draft.
  static func uploadFiles(_ attachments: [WorkChatInputAttachment]) -> Result<[CloudLaunchUploadFile], CloudLaunchFileRefusal> {
    var files: [CloudLaunchUploadFile] = []
    for attachment in attachments {
      guard let data = attachment.uploadData ?? attachment.image?.jpegData(compressionQuality: 0.85) else {
        return .failure(CloudLaunchFileRefusal(
          message: "\(attachment.filename) is on the machine that saved this draft. Remove it and attach it again to send it to \(Brand.cloudName)."
        ))
      }
      files.append((
        name: attachment.filename,
        contentType: attachment.uploadData == nil ? "image/jpeg" : attachment.mimeType,
        data: data,
        intent: workChatAttachmentIntent(attachment)
      ))
    }
    return .success(files)
  }
}

struct CloudLaunchFileRefusal: Error {
  let message: String
}
