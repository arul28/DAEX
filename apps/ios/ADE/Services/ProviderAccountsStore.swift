import AuthenticationServices
import Foundation

// MARK: - Wire models

/// One local Claude or Codex login on the connected machine. Mirrors the
/// desktop's `ProviderInstance`; additive fields decode as absent.
struct ProviderAccount: Codable, Equatable, Identifiable {
  struct Identity: Codable, Equatable {
    var email: String?
    var plan: String?
  }

  struct ReplacedLogin: Codable, Equatable {
    var email: String
    var plan: String?
    var replacedAt: String
  }

  /// ADE's own compaction overrides for this account (desktop
  /// `ProviderCompactionSettings`). Absent fields keep the provider's value.
  struct Compaction: Codable, Equatable {
    var atTokens: Int?
    /// The window is set to Auto (`atTokens: null`), which overrides a
    /// provider's token limit; an absent `atTokens` inherits it instead.
    var atTokensAuto = false
    var subagentAtTokens: Int?
    var subagentAtTokensAuto = false
    var reserveTokens: Int?
    var keepRecentTokens: Int?
    /// ask · always · never
    var idleMode: String?

    var wireValue: [String: Any] {
      var out: [String: Any] = [:]
      if let atTokens { out["atTokens"] = atTokens } else if atTokensAuto { out["atTokens"] = NSNull() }
      if let subagentAtTokens { out["subagentAtTokens"] = subagentAtTokens } else if subagentAtTokensAuto { out["subagentAtTokens"] = NSNull() }
      if let reserveTokens { out["reserveTokens"] = reserveTokens }
      if let keepRecentTokens { out["keepRecentTokens"] = keepRecentTokens }
      if let idleMode { out["idleMode"] = idleMode }
      return out
    }
  }

  var id: String
  var provider: String
  var label: String
  var configHome: String
  var isDefault: Bool
  var createdAt: String
  var account: Identity?
  var signedIn: Bool
  /// Key-only access on this computer (independent of OAuth `signedIn`).
  var apiKeyLogin: Bool? = nil
  /// Non-key environment access without a named account (e.g. `CLAUDE_CODE_OAUTH_TOKEN`).
  var environmentLogin: Bool? = nil
  /// This Cloud computer's account is signed in by the DAEX account
  /// (`CloudPlanProvider`). Its `label` is the name saved there.
  var cloudToken: Bool? = nil
  var loginBroken: Bool?
  var sameLoginAs: String?
  var replacedAccount: ReplacedLogin?
  /// Nil inherits the provider's compaction settings.
  var compaction: Compaction?
  /// Claude only. "1h", or nil for Claude Code's 5 minutes.
  var subagentPromptCacheTtl: String?
  /// Claude only. "5m" or "1h", or nil for automatic.
  var mainPromptCacheTtl: String?
  /// Claude only. "stop", or nil to keep going on extra usage.
  var onExtraUsage: String?

  var email: String? { nonEmpty(account?.email) }
  /// Key-only or environment-only login on this computer (no OAuth email).
  var isApiKeyOrEnvLogin: Bool { apiKeyLogin == true || environmentLogin == true }
  /// Authenticated via API key or environment variable rather than OAuth.
  var isApiKeyOnlyLogin: Bool { !signedIn && loginBroken != true && isApiKeyOrEnvLogin }
  /// What an account is called: its login's email, never its id (a storage key
  /// that two machines can give one email differently). Without an email, a
  /// working login still reads as signed in. Desktop `AccountCard`'s name, with
  /// the strings of `PROVIDER_ACCOUNT_SIGNED_IN_NO_EMAIL` / `_NOT_SIGNED_IN`.
  var displayName: String {
    if let email { return email }
    if apiKeyLogin == true { return "API key" }
    if cloudToken == true, let name = nonEmpty(label) { return name }
    if environmentLogin == true { return "Environment login" }
    return hasLogin ? "Signed in, no email" : "Not signed in"
  }
  /// `displayName` for a menu row: an email's name as the title and its
  /// `@domain` as the second line, so a long address does not wrap mid-word.
  var menuNameParts: (title: String, domain: String?) {
    let name = displayName
    guard let at = name.lastIndex(of: "@"),
          at != name.startIndex,
          name.index(after: at) != name.endIndex
    else { return (name, nil) }
    return (String(name[..<at]), String(name[at...]))
  }
  var plan: String? { nonEmpty(account?.plan) }
  /// The config home names a login, working or not.
  var hasLogin: Bool { signedIn || loginBroken == true }
  /// The machine's own login, signed in to an email: "Remove login" can take
  /// it out of DAEX there without signing it out (desktop `AccountCard`).
  /// A login the DAEX account put there is disconnected in Cloud sign-ins instead.
  var canRemoveLogin: Bool { isMachineLogin && email != nil && hasLogin && cloudToken != true }
  /// The host refuses sign-out on the default account and on a login the DAEX account put there.
  var canSignOut: Bool { !isDefault && hasLogin && cloudToken != true }
  /// The host refuses Remove on the default, on the machine's own login and on
  /// an account the DAEX account put here.
  var canRemove: Bool { !isDefault && !isMachineLogin && cloudToken != true }
  /// The machine's own login (the one the terminal's CLI uses). The host
  /// refuses to remove it. Desktop `isBaseProviderInstance`.
  var isMachineLogin: Bool { id == provider }
  /// A working login of its own, so new chats can start on it: signed in (or on
  /// a login from the DAEX account), not broken, and not a copy of another account's login.
  var canTakeChats: Bool { (signedIn || cloudToken == true) && loginBroken != true && sameLoginAs == nil }

  private func nonEmpty(_ value: String?) -> String? {
    let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return trimmed.isEmpty ? nil : trimmed
  }
}

/// Keeps an explicit `null` window (Auto) apart from an absent one (inherit).
extension ProviderAccount.Compaction {
  private enum CodingKeys: String, CodingKey {
    case atTokens, subagentAtTokens, reserveTokens, keepRecentTokens, idleMode
  }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    atTokens = try container.decodeIfPresent(Int.self, forKey: .atTokens)
    atTokensAuto = try container.contains(.atTokens) && container.decodeNil(forKey: .atTokens)
    subagentAtTokens = try container.decodeIfPresent(Int.self, forKey: .subagentAtTokens)
    subagentAtTokensAuto = try container.contains(.subagentAtTokens) && container.decodeNil(forKey: .subagentAtTokens)
    reserveTokens = try container.decodeIfPresent(Int.self, forKey: .reserveTokens)
    keepRecentTokens = try container.decodeIfPresent(Int.self, forKey: .keepRecentTokens)
    idleMode = try container.decodeIfPresent(String.self, forKey: .idleMode)
  }

  func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    if let atTokens { try container.encode(atTokens, forKey: .atTokens) } else if atTokensAuto { try container.encodeNil(forKey: .atTokens) }
    if let subagentAtTokens { try container.encode(subagentAtTokens, forKey: .subagentAtTokens) } else if subagentAtTokensAuto { try container.encodeNil(forKey: .subagentAtTokens) }
    try container.encodeIfPresent(reserveTokens, forKey: .reserveTokens)
    try container.encodeIfPresent(keepRecentTokens, forKey: .keepRecentTokens)
    try container.encodeIfPresent(idleMode, forKey: .idleMode)
  }
}

struct ProviderAccountSettings: Codable, Equatable {
  var smartBalance: Bool
  var autoStartWindows: Bool
  /// Machine-only default for new chats. Claude Smart Balance takes precedence.
  var preferApiKey: Bool? = nil
  /// The machine's own login is one the person removed from DAEX
  /// there ("Remove login"); the page offers "Use again". Read only.
  var ownLoginRemoved: Bool? = nil

  var prefersApiKey: Bool { preferApiKey == true }
}

/// One account setting the phone changes. Nil restores the default.
enum ProviderAccountSettingChange: Equatable {
  case mainPromptCache(String?)
  case subagentPromptCache(String?)
  case onExtraUsage(String?)
  case compaction(ProviderAccount.Compaction?)

  var key: String {
    switch self {
    case .mainPromptCache: return "mainPromptCacheTtl"
    case .subagentPromptCache: return "subagentPromptCacheTtl"
    case .onExtraUsage: return "onExtraUsage"
    case .compaction: return "compaction"
    }
  }

  var wireValue: Any {
    switch self {
    case .mainPromptCache(let value), .subagentPromptCache(let value), .onExtraUsage(let value):
      return value ?? NSNull()
    case .compaction(let value):
      return value?.wireValue ?? NSNull()
    }
  }

  /// The account, as read back, holds this change. An older ADE accepts a
  /// setting it does not know and saves nothing.
  func isSaved(in account: ProviderAccount?) -> Bool {
    guard let account else { return false }
    switch self {
    case .mainPromptCache(let value): return account.mainPromptCacheTtl == value
    case .subagentPromptCache(let value): return account.subagentPromptCacheTtl == value
    case .onExtraUsage(let value): return account.onExtraUsage == value
    // The host keeps accepted numbers as sent (`normalizeCompactionSettings`).
    case .compaction(let value): return account.compaction == value
    }
  }
}

private struct ProviderAccountListEnvelope: Decodable { var instances: [ProviderAccount] }
private struct ProviderAccountEnvelope: Decodable { var instance: ProviderAccount }
private struct ProviderAccountSettingsEnvelope: Decodable { var settings: ProviderAccountSettings }

enum ProviderAccountProvider: String, CaseIterable, Identifiable {
  case claude
  case codex

  var id: String { rawValue }
  var title: String { self == .claude ? "Claude" : "Codex" }
  var nativeApiKeyProvider: NativeApiKeyProvider { self == .claude ? .anthropic : .openai }
}

/// The four upgraded native providers that share the unified account-scoped
/// default API key / token contract (`ai.listAccountProviderApiKeys`,
/// `ai.saveAccountProviderApiKey`, `ai.setProviderApiKeyWhere`,
/// `ai.removeProviderApiKey`).
enum NativeApiKeyProvider: String, CaseIterable, Codable, Equatable, Hashable, Identifiable {
  case anthropic = "anthropic"
  case openai = "openai"
  case antigravityGemini = "antigravity-gemini"
  case copilot = "copilot"
  case xai = "xai"

  var id: String { rawValue }

  init?(settingsProviderId: String) {
    switch settingsProviderId.lowercased() {
    case "claude": self = .anthropic
    case "codex": self = .openai
    case "antigravity": self = .antigravityGemini
    case "copilot": self = .copilot
    case "grok", "xai": self = .xai
    default: return nil
    }
  }

  var settingsProviderId: String {
    switch self {
    case .anthropic: return "claude"
    case .openai: return "codex"
    case .antigravityGemini: return "antigravity"
    case .copilot: return "copilot"
    case .xai: return "grok"
    }
  }

  var defaultLabel: String {
    switch self {
    case .anthropic: return "Claude Code"
    case .openai: return "Codex"
    case .antigravityGemini: return "Antigravity"
    case .copilot: return "GitHub Copilot"
    case .xai: return "Grok Build"
    }
  }

  var keyName: String {
    switch self {
    case .anthropic: return "Anthropic API key"
    case .openai: return "OpenAI API key"
    case .antigravityGemini: return "Gemini API key"
    case .copilot: return "Copilot token"
    case .xai: return "xAI API key"
    }
  }

  /// "an Anthropic API key", "a Gemini API key", "a Copilot token".
  var keyNameWithArticle: String {
    let startsWithVowel = keyName.first.map { "AEIOUaeiou".contains($0) } ?? false
    return "\(startsWithVowel ? "an" : "a") \(keyName)"
  }

  var envVar: String {
    switch self {
    case .anthropic: return "ANTHROPIC_API_KEY"
    case .openai: return "OPENAI_API_KEY"
    case .antigravityGemini: return "GEMINI_API_KEY"
    case .copilot: return "COPILOT_GITHUB_TOKEN"
    case .xai: return "XAI_API_KEY"
    }
  }

  var billingNote: String {
    switch self {
    case .anthropic: return "Billed to your Anthropic API account."
    case .openai: return "Billed to your OpenAI API account."
    case .antigravityGemini: return "Billed to your Gemini API account."
    case .copilot: return "Fine-grained GitHub token (Copilot Requests permission only). Uses your GitHub Copilot plan."
    case .xai: return "Grok Build chats and terminals using this key bill your xAI API account."
    }
  }

  var keyUrl: URL {
    switch self {
    case .anthropic: return URL(string: "https://console.anthropic.com/settings/keys")!
    case .openai: return URL(string: "https://platform.openai.com/api-keys")!
    case .antigravityGemini: return URL(string: "https://aistudio.google.com/apikey")!
    case .copilot: return URL(string: "https://github.com/settings/personal-access-tokens/new")!
    case .xai: return URL(string: "https://console.x.ai")!
    }
  }
}

/// Wire summary returned by `ai.listAccountProviderApiKeys`,
/// `ai.saveAccountProviderApiKey`, and `ai.setProviderApiKeyWhere`.
struct AccountProviderKeySummary: Codable, Equatable, Identifiable {
  struct PersonalCloudAccess: Codable, Equatable {
    let id: String
    let allowed: Bool
  }

  var provider: String
  var credentialId: String
  var label: String
  var maskedTail: String?
  var whereScope: IntegrationWhereScope
  var availableHere: Bool
  var availableOnCloud: Bool
  /// Whether new chats may automatically use this key when no subscription is signed in.
  /// Defaults to `true` when omitted by older hosts.
  var useWhenSignedOut: Bool = true
  /// Whether new DAEX Cloud chats use this key instead of a subscription sign-in,
  /// even when signed in. Separate from `useWhenSignedOut`. Missing or older hosts: false.
  var useForCloudChats: Bool = false
  var keyVersion: String? = nil
  var settingsIssue: String? = nil
  var cloudReplacementId: String? = nil
  var personalCloudAccess: PersonalCloudAccess? = nil
  var cloudSlotExcluded: Bool? = nil
  var rejectedAt: String? = nil
  var rejectedReason: String? = nil
  /// The computer that answered uses a different key of its own.
  var localDiffers: Bool? = nil
  /// The masked end of that key, never the key.
  var localKeyHint: String? = nil
  /// The settings of that key. The account's settings are for the account's key.
  /// Read apart from this summary, so never on the wire.
  var localSettings: LocalProviderKeySettings? = nil
  /// This copy shows the account's key while the computer that answered uses a
  /// different one (`keyInUse(isCloud: true)`). Never on the wire.
  private(set) var hidesLocalKey = false

  /// A test runs on the key of the computer that answers, so it speaks for this
  /// key only when that computer has it and uses no other.
  var canTest: Bool { availableHere && !hidesLocalKey }

  /// The saved Cloud-chats setting holds: opted in and shared with Cloud.
  var cloudChatsSettingOn: Bool { useForCloudChats && whereScope.allowsCloud }

  /// New DAEX Cloud chats start on this key: the setting holds and the key isn't rejected.
  /// A rejected key never starts a chat; the Cloud card shows why.
  var startsCloudChats: Bool { cloudChatsSettingOn && !isRejected }

  var id: String { "\(provider):\(credentialId)" }
  var nativeProvider: NativeApiKeyProvider? { NativeApiKeyProvider(rawValue: provider) }
  var isRejected: Bool {
    guard let rejectedAt else { return false }
    return !rejectedAt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }
  var effectiveRejectedReason: String? {
    let trimmed = rejectedReason?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return trimmed.isEmpty ? nil : trimmed
  }
  /// Why the provider refused the key, in a sentence. A host may store only
  /// the provider's error code, which says nothing to a person.
  var rejectionText: String {
    guard let reason = effectiveRejectedReason, reason.contains(where: \.isWhitespace) else {
      return provider == "copilot" ? "GitHub rejected this token." : "The provider rejected this API key."
    }
    return ".!?".contains(reason.last ?? " ") ? reason : reason + "."
  }

  /// The key a place starts chats on. A computer with a different key of its
  /// own uses that one, with its own settings; `localDiffers` stays set, so
  /// the caller can say that the account has another key. DAEX Cloud
  /// always uses the account's key.
  func keyInUse(isCloud: Bool) -> AccountProviderKeySummary {
    var used = self
    guard localDiffers == true, !isCloud else {
      used.localDiffers = nil
      used.hidesLocalKey = hidesLocalKey || localDiffers == true
      return used
    }
    used.label = localSettings?.label ?? nativeProvider?.defaultLabel ?? label
    used.maskedTail = localKeyHint
    // A device-only key is a distinct payer. An older machine that does
    // not report its revision cannot borrow the account key's pin.
    used.keyVersion = localSettings?.keyVersion
    used.useWhenSignedOut = localSettings?.useWhenSignedOut ?? true
    used.rejectedAt = localSettings?.rejectedAt
    used.rejectedReason = localSettings?.rejectedReason
    return used
  }

  private enum CodingKeys: String, CodingKey {
    case provider, credentialId, label, maskedTail
    case whereScope = "where"
    case availableHere, availableOnCloud
    case useWhenSignedOut, useForCloudChats, keyVersion, rejectedAt, rejectedReason, settingsIssue, cloudReplacementId
    case personalCloudAccess, cloudSlotExcluded
    case localDiffers, localKeyHint
  }

  init(
    provider: String,
    credentialId: String,
    label: String,
    maskedTail: String?,
    whereScope: IntegrationWhereScope,
    availableHere: Bool,
    availableOnCloud: Bool,
    useWhenSignedOut: Bool = true,
    useForCloudChats: Bool = false,
    keyVersion: String? = nil,
    rejectedAt: String? = nil,
    rejectedReason: String? = nil,
    localDiffers: Bool? = nil,
    localKeyHint: String? = nil
  ) {
    self.provider = provider
    self.credentialId = credentialId
    self.label = label
    self.maskedTail = maskedTail
    self.whereScope = whereScope
    self.availableHere = availableHere
    self.availableOnCloud = availableOnCloud
    self.useWhenSignedOut = useWhenSignedOut
    self.useForCloudChats = useForCloudChats
    self.keyVersion = keyVersion
    self.rejectedAt = rejectedAt
    self.rejectedReason = rejectedReason
    self.localDiffers = localDiffers
    self.localKeyHint = localKeyHint
  }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    provider = try container.decode(String.self, forKey: .provider)
    credentialId = try container.decode(String.self, forKey: .credentialId)
    label = try container.decode(String.self, forKey: .label)
    maskedTail = try container.decodeIfPresent(String.self, forKey: .maskedTail)
    whereScope = try container.decode(IntegrationWhereScope.self, forKey: .whereScope)
    availableHere = try container.decode(Bool.self, forKey: .availableHere)
    availableOnCloud = try container.decode(Bool.self, forKey: .availableOnCloud)
    useWhenSignedOut = try container.decodeIfPresent(Bool.self, forKey: .useWhenSignedOut) ?? true
    // Missing from older hosts, which never turn Cloud chats on: off.
    useForCloudChats = try container.decodeIfPresent(Bool.self, forKey: .useForCloudChats) ?? false
    keyVersion = try container.decodeIfPresent(String.self, forKey: .keyVersion)
    settingsIssue = try container.decodeIfPresent(String.self, forKey: .settingsIssue)
    cloudReplacementId = try container.decodeIfPresent(String.self, forKey: .cloudReplacementId)
    personalCloudAccess = try container.decodeIfPresent(PersonalCloudAccess.self, forKey: .personalCloudAccess)
    cloudSlotExcluded = try container.decodeIfPresent(Bool.self, forKey: .cloudSlotExcluded)
    rejectedAt = try container.decodeIfPresent(String.self, forKey: .rejectedAt)
    rejectedReason = try container.decodeIfPresent(String.self, forKey: .rejectedReason)
    localDiffers = try container.decodeIfPresent(Bool.self, forKey: .localDiffers)
    localKeyHint = try container.decodeIfPresent(String.self, forKey: .localKeyHint)
  }
}

/// The part of an `ai.listProviderApiKeys` row that says how a computer's own
/// key is used.
struct LocalProviderKeySettings: Decodable, Equatable {
  var credentialId: String?
  /// What an older computer calls `credentialId`.
  var id: String?
  var source: String?
  var label: String?
  var keyVersion: String? = nil
  var useWhenSignedOut: Bool?
  var rejectedAt: String?
  var rejectedReason: String?

  /// The saved key chats use. A key from the environment is not one.
  var isSavedDefault: Bool { source == "store" && (credentialId ?? id) == "default" }
}

/// Wire reply returned by `ai.testProviderApiKey`.
struct ProviderKeyTestResult: Decodable, Equatable {
  enum Kind: String, Decodable, Equatable {
    case ok
    case invalid
    case quota
    case network
    case error
  }

  /// Why a computer that doesn't hold the key can't test it.
  static let needsComputerWithKey = "Only a computer that uses this key can test it."

  let ok: Bool
  let kind: Kind
  let message: String?
  let keyVersion: String?

  init(ok: Bool, kind: Kind, message: String? = nil, keyVersion: String? = nil) {
    self.ok = ok
    self.kind = kind
    self.message = message
    self.keyVersion = keyVersion
  }

  private enum CodingKeys: String, CodingKey {
    case ok, kind, message, keyVersion
  }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    ok = try container.decode(Bool.self, forKey: .ok)
    let rawKind = try container.decodeIfPresent(String.self, forKey: .kind) ?? (ok ? "ok" : "error")
    kind = Kind(rawValue: rawKind) ?? (ok ? .ok : .error)
    message = try container.decodeIfPresent(String.self, forKey: .message)
    keyVersion = try container.decodeIfPresent(String.self, forKey: .keyVersion)
  }

  var displayTone: ADEKitTone {
    switch kind {
    case .ok: return .ok
    case .invalid: return .crit
    case .quota, .network, .error: return .warn
    }
  }

  var displayMessage: String {
    if let trimmed = message?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty {
      return trimmed
    }
    switch kind {
    case .ok: return "Connected — API key is valid."
    case .invalid: return "Key rejected by the provider."
    case .quota: return "Key reached its provider quota or billing limit."
    case .network: return "Couldn't reach the provider right now. Try again."
    case .error: return "Couldn't verify this API key right now."
    }
  }
}

/// Outcome of `ai.addProviderApiKey` when replacing an Antigravity key.
enum ReplaceAntigravityKeyOutcome: Equatable {
  /// Confirmed saved to the `"default"` credential slot.
  case replacedDefault
  /// Legacy `<= v1.2.157` host returned `{ saved: true }` without `credentialId`.
  case legacyMissingId
  /// Host saved to a non-default credential id.
  case sideKey
}

// MARK: - Host calls

/// A machine the phone can manage accounts on: the project connection
/// (`SyncService`) or the light roster connection to another paired machine
/// (`MachineConnection`). The account commands are machine-wide (runtime
/// scope), so they need no project on either.
@MainActor
protocol ProviderAccountsHost: AnyObject {
  /// The machine advertises the account commands.
  var supportsProviderAccounts: Bool { get }
  /// The connected host understands direct presets and versioned payer
  /// choices. The existing chat and CLI command names predate those fields.
  var supportsConnectionRoutes: Bool { get }
  /// The phone may change accounts there now (connected, and a controller).
  var canChangeProviderAccounts: Bool { get }
  /// A dropped connection, as opposed to a host that answered with an error.
  var providerAccountsConnected: Bool { get }
  /// The machine advertises this one command (free models ask before they
  /// offer a download the machine cannot run).
  func supportsProviderAccountsAction(_ action: String) -> Bool
  func runProviderAccountsCommand(_ action: String, args: [String: Any]) async throws -> Any
}

extension ProviderAccountsHost {
  var supportsConnectionRoutes: Bool { false }

  /// Check on the actual sending socket, including a retry that reconnected
  /// to a different host version. Never drop the fields to make it work.
  func checkConnectionRouteSupport(action: String, args: [String: Any]) throws {
    guard !supportsConnectionRoutes else { return }
    let method = action == "bots.call" ? nonEmptyTrimmed(args["method"] as? String) : action
    let payload = action == "bots.call" ? (args["args"] as? [String: Any] ?? [:]) : args
    func refuse() -> NSError {
      NSError(domain: "ADE", code: 46, userInfo: [
        NSLocalizedDescriptionKey: "Update \(Brand.name) on this computer before using the selected account or key."
      ])
    }
    switch method {
    // A message can name an account or key only through a model chip. Plain
    // text and ordinary model chips still work on an older host.
    case "chat.send", "chat.steer", "chat.editSteer", "chat.queueLaunchMessage", "chat.typeIntoCli",
         "chat.startScout", "chat.createDraft", "chat.updateDraft",
         "personalChats.send", "personalChats.steer", "personalChats.editSteer":
      if hasBoundModelMention(payload["text"]) { throw refuse() }
      return
    case "chat.startLaunch", "chat.retryLaunch", "chat.startLaunchNow",
         "personalChats.startLaunch", "personalChats.retryLaunch", "personalChats.startLaunchNow",
         "chat.create", "chat.launch", "chat.launchCli", "chat.updateSession", "work.startCliSession",
         "personalChats.create", "personalChats.launch", "personalChats.launchCli", "personalChats.updateSession":
      break
    default: return
    }
    // A replay can carry the original launch inside an envelope. Check both
    // shapes, including CLI controls and the opening message.
    let cliCommand = method == "work.startCliSession" || method == "chat.launchCli" || method == "personalChats.launchCli"
    var envelopes = [payload]
    if let launch = payload["launch"] as? [String: Any] { envelopes.append(launch) }
    for envelope in envelopes {
      let chat = envelope["chat"] as? [String: Any]
      let cli = envelope["cli"] as? [String: Any]
      let provider = envelope["provider"] as? String ?? payload["provider"] as? String
      func needsRoutes(_ fields: [String: Any]?, cli: Bool = false) -> Bool {
        guard let fields else { return false }
        let owner = fields["provider"] as? String ?? provider
        // Antigravity chats could require the Google sign-in before this
        // feature. An older host starts its CLI without that check.
        let namesLogin = fields["disableAutomaticApiKey"] as? Bool == true
          && (owner == "copilot" || (cli && owner == "antigravity"))
        return ConnectionRoute.isConnectionRoute(fields["presetId"] as? String) || namesLogin
          || fields["connection"] != nil || fields["connectionKeyVersion"] != nil || fields["openCodeSelection"] != nil
          // Versioned Cloud chat predates this feature. CLI key support does not.
          || (cli && fields["cloudKeyVersion"] != nil)
      }
      let texts = [envelope["prompt"], envelope["kickoffText"], envelope["initialInput"],
                   (chat?["message"] as? [String: Any])?["text"]]
      guard needsRoutes(envelope, cli: cliCommand) || needsRoutes(chat?["create"] as? [String: Any])
        || needsRoutes(cli, cli: true) || texts.contains(where: { hasBoundModelMention($0) }) else { continue }
      throw refuse()
    }
  }

  /// `hasBoundModelMention` in shared/connectionRouteCapability.ts: a chip in
  /// this text names an account or key, by the grammar the host expands.
  private func hasBoundModelMention(_ text: Any?) -> Bool {
    guard let text = text as? String, text.contains("@model:pick.") else { return false }
    return WorkModelMentionDetector.mentions(in: text as NSString).contains { mention in
      // The detector keeps a bare "pick." that is still being typed. The host
      // reads its dot as the end of a sentence.
      WorkMentionConnection.reserved(mention.modelId)
        && (mention.token.contains("?") || mention.modelId.dropFirst(5).contains { !".:-".contains($0) })
    }
  }

  func createAuthTerminal(provider: String = "claude", instanceId: String?, cols: Int, rows: Int) async throws -> String {
    var args: [String: Any] = ["provider": provider, "authProvider": provider, "cols": cols, "rows": rows]
    if let instanceId { args["instanceId"] = instanceId }
    let result = try await runProviderAccountsCommand("pty.createAuthTerminal", args: args)
    guard let id = (result as? [String: Any])?["ptyId"] as? String else { throw URLError(.badServerResponse) }
    return id
  }

  @discardableResult
  func authTerminal(_ id: String, _ request: [String: Any]) async throws -> [String: Any] {
    var args = request
    args["ptyId"] = id
    let result = try await runProviderAccountsCommand("pty.authTerminal", args: args)
    guard let frame = result as? [String: Any] else { throw URLError(.badServerResponse) }
    return frame
  }

  /// Saves a key Antigravity runs on (`ai.addProviderApiKey`) over the one saved
  /// there and distinguishes a confirmed default replacement from a legacy
  /// `<= v1.2.157` reply that omitted `credentialId` or a non-default side key.
  func replaceAntigravityKeyOutcome(_ args: [String: Any]) async throws -> ReplaceAntigravityKeyOutcome {
    let reply = try await runProviderAccountsCommand("ai.addProviderApiKey", args: args) as? [String: Any]
    guard reply?["saved"] as? Bool == true else { throw URLError(.badServerResponse) }
    guard let credentialId = reply?["credentialId"] as? String else { return .legacyMissingId }
    return credentialId == "default" ? .replacedDefault : .sideKey
  }

  /// Saves a key Antigravity runs on (`ai.addProviderApiKey`) over the one saved
  /// there. Antigravity reads only the credential named "default". False: the
  /// computer didn't name that one, so its older app may have kept the old key and
  /// saved this one beside it, unused. Never delete first: `ai.deleteApiKey` also
  /// removes the key from the account, for every computer that shares it.
  func replaceAntigravityKey(_ args: [String: Any]) async throws -> Bool {
    try await replaceAntigravityKeyOutcome(args) == .replacedDefault
  }

  /// Lists the account-scoped native provider API keys (Claude, Codex, Antigravity).
  func listAccountProviderApiKeys() async throws -> [AccountProviderKeySummary] {
    let raw = try await runProviderAccountsCommand("ai.listAccountProviderApiKeys", args: [:])
    let data = try JSONSerialization.data(withJSONObject: raw)
    return try JSONDecoder().decode([AccountProviderKeySummary].self, from: data)
  }

  /// Saves or replaces the account-scoped default API key for a native provider.
  func saveAccountProviderApiKey(
    provider: NativeApiKeyProvider,
    key: String,
    label: String?,
    whereScope: IntegrationWhereScope,
    useWhenSignedOut: Bool? = nil,
    useForCloudChats: Bool? = nil
  ) async throws -> AccountProviderKeySummary {
    var args: [String: Any] = [
      "provider": provider.rawValue,
      "credentialId": "default",
      "key": key,
      "where": whereScope.json,
    ]
    if let trimmed = label?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty {
      args["label"] = trimmed
    }
    if let useWhenSignedOut {
      args["useWhenSignedOut"] = useWhenSignedOut
    }
    if let useForCloudChats {
      args["useForCloudChats"] = useForCloudChats
    }
    let raw = try await runProviderAccountsCommand("ai.saveAccountProviderApiKey", args: args)
    let data = try JSONSerialization.data(withJSONObject: raw)
    return try JSONDecoder().decode(AccountProviderKeySummary.self, from: data)
  }

  /// Updates which computers (including `DAEX Cloud`) can use a saved native API key
  /// and optionally whether it may be used automatically when signed out.
  func setProviderApiKeyWhere(
    provider: NativeApiKeyProvider,
    whereScope: IntegrationWhereScope,
    useWhenSignedOut: Bool? = nil,
    useForCloudChats: Bool? = nil,
    expectedKeyVersion: CloudKeyVersion? = nil
  ) async throws -> AccountProviderKeySummary {
    var args: [String: Any] = [
      "provider": provider.rawValue,
      "credentialId": "default",
      "where": whereScope.json,
    ]
    if let useWhenSignedOut {
      args["useWhenSignedOut"] = useWhenSignedOut
    }
    if let useForCloudChats {
      args["useForCloudChats"] = useForCloudChats
    }
    if useForCloudChats == true {
      guard let expectedKeyVersion else {
        throw NSError(domain: "ADE", code: 46, userInfo: [
          NSLocalizedDescriptionKey: "Reopen the saved key's settings to confirm this key before turning on Cloud chats."
        ])
      }
      args["expectedKeyVersion"] = expectedKeyVersion.value
    }
    let raw = try await runProviderAccountsCommand("ai.setProviderApiKeyWhere", args: args)
    let data = try JSONSerialization.data(withJSONObject: raw)
    return try JSONDecoder().decode(AccountProviderKeySummary.self, from: data)
  }

  /// Tests a saved native provider API key against the provider (`ai.testProviderApiKey`).
  func testProviderApiKey(
    provider: NativeApiKeyProvider,
    credentialId: String = "default"
  ) async throws -> ProviderKeyTestResult {
    let raw = try await runProviderAccountsCommand("ai.testProviderApiKey", args: [
      "provider": provider.rawValue,
      "credentialId": credentialId,
    ])
    let data = try JSONSerialization.data(withJSONObject: raw)
    return try JSONDecoder().decode(ProviderKeyTestResult.self, from: data)
  }

  /// Removes a saved default API key for a native provider. Decodes the
  /// host's `{ removed: Bool }` confirmation so callers never drop local UI
  /// state unless the host confirmed deletion. `accountOnly` keeps a different
  /// key that only the answering computer holds. It is always sent: the host
  /// keeps that key too when the field is missing, as older apps leave it out.
  @discardableResult
  func removeProviderApiKey(
    provider: NativeApiKeyProvider,
    credentialId: String = "default",
    accountOnly: Bool = false
  ) async throws -> Bool {
    let raw = try await runProviderAccountsCommand("ai.removeProviderApiKey", args: [
      "provider": provider.rawValue,
      "credentialId": credentialId,
      "accountOnly": accountOnly,
    ])
    if let dict = raw as? [String: Any], let removed = dict["removed"] as? Bool {
      return removed
    }
    let data = try JSONSerialization.data(withJSONObject: raw)
    return try JSONDecoder().decode(RemoveProviderApiKeyReply.self, from: data).removed == true
  }

  /// Checks whether this computer currently has a confirmed stored default API
  /// key for `provider`. Never counts `source == "env"` so Antigravity does not
  /// offer "Use the key already saved there" for an env-only key that cannot
  /// start `gemini-api-key`. Returns `nil` when unsupported or unreadable.
  func hasSavedDefaultApiKey(for provider: NativeApiKeyProvider) async -> Bool? {
    if supportsProviderAccountsAction("ai.listAccountProviderApiKeys") {
      do {
        if let match = try await listAccountProviderApiKeys().first(where: { $0.provider == provider.rawValue }) {
          return match.availableHere
        }
      } catch {
        reportProviderReadFailure(error, op: "list_account_keys")
      }
    }
    guard supportsProviderAccountsAction("ai.listProviderApiKeys") else { return nil }
    do {
      return try await listLocalProviderApiKeys(provider: provider).contains(where: \.isSavedDefault)
    } catch {
      reportProviderReadFailure(error, op: "list_computer_keys")
      return nil
    }
  }

  /// The keys this computer itself holds for `provider`, without their values.
  func listLocalProviderApiKeys(provider: NativeApiKeyProvider) async throws -> [LocalProviderKeySettings] {
    let raw = try await runProviderAccountsCommand("ai.listProviderApiKeys", args: ["provider": provider.rawValue])
    let data = try JSONSerialization.data(withJSONObject: raw, options: .fragmentsAllowed)
    return try JSONDecoder().decode([LocalProviderKeySettings].self, from: data)
  }

  /// A host that cannot say tries the command and reports its failure.
  func supportsProviderAccountsAction(_ action: String) -> Bool { true }
}

/// Reports a provider read that failed for a reason nobody expects. An older
/// computer, or one that is away, is not a bug. A computer's answer can name a
/// person or a folder, so only a decoding failure keeps its text.
func reportProviderReadFailure(_ error: Error, op: String) {
  guard !isUnsupportedProviderActionError(error), !isTransientSignInTransportError(error) else { return }
  CrashReporting.capture(error, context: ["area": "provider_settings", "op": op], withText: error is DecodingError)
}

private struct RemoveProviderApiKeyReply: Decodable { var removed: Bool? }

private let providerAccountsCommandTimeout: UInt64 = 30_000_000_000

extension SyncService: ProviderAccountsHost {
  var supportsProviderAccounts: Bool { supportsRemoteAction("providerAccounts.list") }
  var canChangeProviderAccounts: Bool { canInvokeRemoteAction("providerAccounts.setDefault") }
  var providerAccountsConnected: Bool { connectionState == .connected }
  func supportsProviderAccountsAction(_ action: String) -> Bool { supportsRemoteAction(action) }

  func runProviderAccountsCommand(_ action: String, args: [String: Any]) async throws -> Any {
    try requireInvokableRemoteAction(action)
    let response = try await sendCommand(
      action: action,
      args: args,
      disconnectOnTimeout: false,
      timeoutNanoseconds: providerAccountsCommandTimeout
    )
    if let payload = response as? [String: Any], payload["queued"] as? Bool == true {
      throw QueuedRemoteCommandError(action: action)
    }
    return response
  }
}

extension MachineConnection: ProviderAccountsHost {
  var supportsProviderAccounts: Bool { supportsAction("providerAccounts.list") }
  var canChangeProviderAccounts: Bool { presentedLink.showsLive && supportsAction("providerAccounts.setDefault") }
  var providerAccountsConnected: Bool { phase == .live }
  func supportsProviderAccountsAction(_ action: String) -> Bool { supportsAction(action) }

  func runProviderAccountsCommand(_ action: String, args: [String: Any]) async throws -> Any {
    guard presentedLink.showsLive else {
      throw NSError(
        domain: "ADE",
        code: 15,
        userInfo: [
          NSLocalizedDescriptionKey: "\(hostName ?? "This machine") is not connected right now.",
          "ADEErrorCode": "not_connected",
        ]
      )
    }
    guard supportsAction(action) else {
      throw NSError(
        domain: "ADE",
        code: 15,
        userInfo: [
          NSLocalizedDescriptionKey: "\(hostName ?? "This machine") runs a \(Brand.name) that cannot do this from the phone yet.",
          "ADEErrorCode": "unsupported_action",
        ]
      )
    }
    return try await sendCommand(
      action: action,
      args: args,
      projectId: nil,
      projectRootPath: nil,
      timeoutNanoseconds: providerAccountsCommandTimeout
    )
  }
}

/// Whether a failed sign-in command lost its phone↔machine transport rather
/// than receiving a real refusal from the host (for example, iOS backgrounded
/// the app into Safari, the WebSocket is reconnecting, a poll timed out while
/// suspended, or the host connection restarted).
///
/// Host-answered application rejections (`isRemoteCommandApplicationError`,
/// e.g. "no longer running" or an invalid code) and permanent capability errors
/// (`unsupported_action`, `unpaired`) always return `false`.
func isTransientSignInTransportError(_ error: Error) -> Bool {
  if error is CancellationError || error is QueuedRemoteCommandError { return true }
  if isSyncHostUnavailableError(error)
    || isSyncRequestTimeoutError(error)
    || isSyncWriteStillRunningError(error)
    || isSyncConnectionRetiredError(error) {
    return true
  }
  let nsError = error as NSError
  if nsError.domain == NSURLErrorDomain {
    switch nsError.code {
    case NSURLErrorNotConnectedToInternet,
         NSURLErrorNetworkConnectionLost,
         NSURLErrorTimedOut,
         NSURLErrorCannotConnectToHost,
         NSURLErrorCannotFindHost,
         NSURLErrorDNSLookupFailed,
         NSURLErrorInternationalRoamingOff,
         NSURLErrorDataNotAllowed,
         NSURLErrorCancelled:
      return true
    default:
      return false
    }
  }
  guard nsError.domain == "ADE" else { return false }
  if isRemoteCommandApplicationError(error) { return false }
  if let adeCode = nsError.userInfo["ADEErrorCode"] as? String {
    switch adeCode {
    case "not_connected": return true
    case "unsupported_action", "unpaired": return false
    default: break
    }
  }
  // MachineConnection teardown / unreachable (14), dial unreachable (19),
  // SyncService socket-close (24), and socket-open timeout (25).
  if nsError.code == 14 || nsError.code == 19 || nsError.code == 24 || nsError.code == 25 { return true }
  // Fallback for legacy code-15 offline errors without an ADEErrorCode tag.
  if nsError.code == 15 {
    let lower = nsError.localizedDescription.lowercased()
    return lower.contains("not connected") || lower.contains("live connection")
  }
  return false
}

/// Whether a failed sign-in write never executed on the host (socket was
/// offline, host restarting, dial failed, or queued locally), so retrying the
/// write cannot duplicate a pasted code or consume a one-time OAuth exchange.
func isPreDispatchSignInTransportError(_ error: Error) -> Bool {
  guard isTransientSignInTransportError(error) else { return false }
  if error is QueuedRemoteCommandError || isSyncHostUnavailableError(error) { return true }
  if error is CancellationError
    || isSyncRequestTimeoutError(error)
    || isSyncWriteStillRunningError(error)
    || isSyncConnectionRetiredError(error) {
    return false
  }
  let nsError = error as NSError
  if nsError.domain == NSURLErrorDomain {
    switch nsError.code {
    case NSURLErrorNotConnectedToInternet,
         NSURLErrorCannotConnectToHost,
         NSURLErrorCannotFindHost,
         NSURLErrorDNSLookupFailed,
         NSURLErrorInternationalRoamingOff,
         NSURLErrorDataNotAllowed:
      return true
    default:
      return false
    }
  }
  guard nsError.domain == "ADE" else { return false }
  if (nsError.userInfo["ADEErrorCode"] as? String) == "not_connected" { return true }
  if nsError.code == 19 || nsError.code == 25 { return true }
  if nsError.code == 15 {
    let lower = nsError.localizedDescription.lowercased()
    return lower.contains("not connected") || lower.contains("live connection")
  }
  return false
}

/// Waits between tries when submitting a pasted code or completing OAuth right
/// after returning from Safari while the phone↔machine socket reconnects.
let signInSubmitReconnectRetryNanoseconds: [UInt64] = [
  500_000_000, 1_000_000_000, 1_500_000_000, 2_000_000_000, 3_000_000_000, 4_000_000_000,
]

/// Legacy `<= v1.2.157` hosts reject non-Claude providers on
/// `ai.verifyProviderSignIn` / `ai.getProviderContextInventory` with these
/// exact plain English sentences (desktop `isLegacyProviderRefusalError`).
func isLegacyProviderRefusalMessage(_ raw: String) -> Bool {
  var message = raw.trimmingCharacters(in: .whitespacesAndNewlines)
  if message.hasPrefix("["), let close = message.firstIndex(of: "]") {
    let after = message.index(after: close)
    message = String(message[after...]).trimmingCharacters(in: .whitespacesAndNewlines)
  }
  switch message {
  case "Choose Claude Code.", "Choose Claude Code",
       "Choose Claude Code, Codex or Antigravity.", "Choose Claude Code, Codex or Antigravity":
    return true
  default:
    return false
  }
}

func isLegacyProviderRefusalError(_ error: Error) -> Bool {
  isLegacyProviderRefusalMessage(error.localizedDescription)
}

/// Whether an action failure indicates the connected host predates the action
/// (or refuses non-Claude providers with a legacy sentence), matching Desktop
/// `isUnsupportedAdeActionError`.
func isUnsupportedProviderActionError(_ error: Error) -> Bool {
  if isLegacyProviderRefusalError(error) { return true }
  let nsError = error as NSError
  if let code = nsError.userInfo["ADEErrorCode"] as? String {
    switch code {
    case "unsupported_action", "action_not_callable", "action_not_exposed":
      return true
    default:
      break
    }
  }
  let message = nsError.localizedDescription.trimmingCharacters(in: .whitespacesAndNewlines)
  if message.contains("not callable") || message.contains("not exposed through") || message.contains("Unknown DAEX action") || message.contains("Unknown ADE action") {
    return true
  }
  return false
}

/// User-facing failure copy for a sign-in RPC: legacy provider refusals map to
/// an update prompt, transport/wake failures get the plain sync sentence, and
/// host refusals keep the machine's own message.
func signInFailureMessage(_ error: Error, machineName: String? = nil) -> String {
  if isLegacyProviderRefusalError(error) {
    return SettingsPageCopy.updateADE(on: machineName ?? "This computer")
  }
  return isTransientSignInTransportError(error) ? SyncUserFacingError.message(for: error) : error.localizedDescription
}

/// Retries `body` across pre-dispatch transport / reconnect failures while
/// waiting for `host.providerAccountsConnected` to recover. Outcome-unknown
/// errors (mid-flight socket teardown or timeout) are NOT retried by default
/// so a write that may already have executed on the host is never repeated.
@MainActor
func retryTransientSignInTransport<T>(
  host: ProviderAccountsHost?,
  waits retryWaits: [UInt64] = signInSubmitReconnectRetryNanoseconds,
  shouldRetry: (Error) -> Bool = isPreDispatchSignInTransportError,
  isCancelled: () -> Bool = { false },
  onReconnecting: () -> Void = {},
  _ body: () async throws -> T
) async throws -> T {
  var waits = retryWaits[...]
  while true {
    if isCancelled() { throw CancellationError() }
    if let host, !host.providerAccountsConnected, !waits.isEmpty {
      onReconnecting()
      let wait = waits.removeFirst()
      if wait > 0 { try await Task.sleep(nanoseconds: wait) }
      if isCancelled() { throw CancellationError() }
      continue
    }
    do {
      return try await body()
    } catch let error where shouldRetry(error) && !waits.isEmpty && !isCancelled() {
      onReconnecting()
      let wait = waits.removeFirst()
      if wait > 0 { try await Task.sleep(nanoseconds: wait) }
      if isCancelled() { throw error }
    }
  }
}

/// Scene-aware status poll loop shared by iOS sign-in controllers. Pauses while
/// the app leaves the foreground (e.g. approving in Safari), resumes immediately
/// on return, and keeps polling through transient transport/reconnect errors
/// until the host reports a terminal state or a non-transient refusal.
@MainActor
final class SignInPollLoop {
  private let intervalNanoseconds: UInt64
  private let reconnectIntervalNanoseconds: UInt64
  private var task: Task<Void, Never>?
  private(set) var sceneActive = true

  init(
    intervalNanoseconds: UInt64 = 1_000_000_000,
    reconnectIntervalNanoseconds: UInt64 = 1_500_000_000
  ) {
    self.intervalNanoseconds = intervalNanoseconds
    self.reconnectIntervalNanoseconds = reconnectIntervalNanoseconds
  }

  func stop() {
    task?.cancel()
    task = nil
  }

  /// Updates foreground state. Returns `true` when transitioning back to active
  /// so the caller can restart polling immediately if its flow is still live.
  func setSceneActive(_ active: Bool) -> Bool {
    guard sceneActive != active else { return false }
    sceneActive = active
    if !active {
      stop()
      return false
    }
    return true
  }

  func start(
    immediate: Bool = false,
    host: ProviderAccountsHost?,
    isLive: @escaping () -> Bool,
    onReconnecting: @escaping (Bool) -> Void,
    poll: @escaping () async throws -> Void,
    onFatalError: @escaping (Error) -> Void
  ) {
    stop()
    guard sceneActive, isLive(), let host else { return }
    let interval = intervalNanoseconds
    let reconnectInterval = reconnectIntervalNanoseconds
    task = Task { [weak self] in
      var nextDelay: UInt64 = immediate ? 0 : interval
      while !Task.isCancelled {
        if nextDelay > 0 {
          try? await Task.sleep(nanoseconds: nextDelay)
        } else {
          await Task.yield()
        }
        guard let self, !Task.isCancelled, self.sceneActive, isLive() else { return }
        if !host.providerAccountsConnected {
          onReconnecting(true)
          nextDelay = reconnectInterval
          continue
        }
        do {
          try await poll()
          guard !Task.isCancelled else { return }
          onReconnecting(false)
          if !isLive() { return }
          nextDelay = interval
        } catch {
          guard !Task.isCancelled, isLive() else { return }
          guard self.sceneActive else { return }
          if isTransientSignInTransportError(error) || !host.providerAccountsConnected {
            onReconnecting(true)
            nextDelay = reconnectInterval
            continue
          }
          onReconnecting(false)
          onFatalError(error)
          return
        }
      }
    }
  }

  deinit {
    task?.cancel()
  }
}

/// The typed account commands, on whichever machine `host` is.
@MainActor
struct ProviderAccountsClient {
  let host: ProviderAccountsHost

  private func call<T: Decodable>(_ action: String, _ args: [String: Any], as type: T.Type) async throws -> T {
    let raw = try await host.runProviderAccountsCommand(action, args: args)
    let data = try JSONSerialization.data(withJSONObject: raw)
    return try JSONDecoder().decode(T.self, from: data)
  }

  private func accounts(_ method: String, _ args: [String: Any]) async throws -> [ProviderAccount] {
    try await call("providerAccounts.\(method)", args, as: ProviderAccountListEnvelope.self).instances
  }

  private func account(_ method: String, _ args: [String: Any]) async throws -> ProviderAccount {
    try await call("providerAccounts.\(method)", args, as: ProviderAccountEnvelope.self).instance
  }

  private func settings(_ method: String, _ args: [String: Any]) async throws -> ProviderAccountSettings {
    try await call("providerAccounts.\(method)", args, as: ProviderAccountSettingsEnvelope.self).settings
  }

  func list(_ provider: ProviderAccountProvider) async throws -> [ProviderAccount] {
    try await accounts("list", ["provider": provider.rawValue])
  }

  func refresh(_ provider: ProviderAccountProvider, instanceId: String? = nil) async throws -> [ProviderAccount] {
    var args: [String: Any] = ["provider": provider.rawValue]
    if let instanceId { args["instanceId"] = instanceId }
    return try await accounts("refresh", args)
  }

  func settings(_ provider: ProviderAccountProvider) async throws -> ProviderAccountSettings {
    try await settings("getSettings", ["provider": provider.rawValue])
  }

  /// Smart balance routing setting, for the whole provider on this machine.
  func setRouting(_ provider: ProviderAccountProvider, key: String, enabled: Bool) async throws -> ProviderAccountSettings {
    try await settings("setSettings", ["provider": provider.rawValue, "settings": [key: enabled]])
  }

  func setAccountSetting(_ provider: ProviderAccountProvider, id: String, change: ProviderAccountSettingChange) async throws {
    _ = try await settings("setSettings", [
      "provider": provider.rawValue,
      "instanceId": id,
      "settings": [change.key: change.wireValue],
    ])
  }

  /// Signs the login out and keeps the account, so Sign in can put one back.
  func signOut(id: String) async throws {
    struct SignedOut: Decodable { var instance: ProviderAccount? }
    _ = try await call("providerAccounts.signOut", ["id": id], as: SignedOut.self)
  }

  func create(_ provider: ProviderAccountProvider) async throws -> ProviderAccount {
    do {
      return try await account("create", ["provider": provider.rawValue])
    } catch where error.localizedDescription.contains("needs a label") {
      // A host older than nameless accounts still asks for one.
      return try await account("create", ["provider": provider.rawValue, "label": provider.title])
    }
  }

  func remove(id: String) async throws {
    struct Removed: Decodable { var removed: Bool }
    _ = try await call("providerAccounts.remove", ["id": id], as: Removed.self)
  }

  /// "Remove login": the machine stops listing and using its own login of
  /// `email`; the login itself stays signed in there.
  func removeOwnLogin(_ provider: ProviderAccountProvider, email: String) async throws {
    struct Removed: Decodable { var defaultId: String }
    _ = try await call("providerAccounts.removeOwnLogin", ["provider": provider.rawValue, "email": email], as: Removed.self)
  }

  /// "Use again": undoes every "Remove login" of the provider on the machine.
  func restoreOwnLogin(_ provider: ProviderAccountProvider) async throws {
    _ = try await accounts("restoreOwnLogin", ["provider": provider.rawValue])
  }

  func supports(_ action: String) -> Bool { host.supportsProviderAccountsAction(action) }

  func setDefault(id: String) async throws -> ProviderAccount {
    try await account("setDefault", ["id": id])
  }

  func dismissReplaced(id: String) async throws -> ProviderAccount {
    try await account("dismissReplaced", ["id": id])
  }

  /// The machine's own quota readings. Account ids repeat across machines
  /// (every machine's default is `claude`), so one machine's accounts are
  /// never matched against another machine's snapshot.
  func quotaSnapshot(refresh: Bool) async throws -> MobileUsageQuotaSnapshot {
    try await call(refresh ? "usage.refreshQuota" : "usage.getQuotaSnapshot", [:], as: MobileUsageQuotaSnapshot.self)
  }
}

// MARK: - Store

/// The connected machine's accounts for one provider, plus the actions the
/// Accounts page offers. Every change re-reads the list from the host, so the
/// page never shows a guess.
@MainActor
final class ProviderAccountsStore: ObservableObject {
  @Published private(set) var accounts: [ProviderAccount] = []
  @Published private(set) var settings: ProviderAccountSettings?
  @Published private(set) var loading = false
  @Published private(set) var loaded = false
  @Published var errorMessage: String?
  @Published private(set) var busyAccountId: String?

  let provider: ProviderAccountProvider
  private let client: ProviderAccountsClient?
  /// Fixture screens show every action a current host offers.
  private var fixture = false

  init(provider: ProviderAccountProvider, host: ProviderAccountsHost?) {
    self.provider = provider
    self.client = host.map(ProviderAccountsClient.init(host:))
  }

  #if DEBUG
  /// Fixture screens hand the store its data and never reach a host.
  init(provider: ProviderAccountProvider, accounts: [ProviderAccount], settings: ProviderAccountSettings) {
    self.provider = provider
    self.client = nil
    self.accounts = accounts
    self.settings = settings
    self.loaded = true
    self.fixture = true
  }
  #endif

  func load(refresh: Bool = false) async {
    guard let client else { return }
    loading = true
    defer { loading = false }
    do {
      async let list = refresh
        ? client.refresh(provider)
        : client.list(provider)
      async let readSettings = client.settings(provider)
      let (nextAccounts, nextSettings) = try await (list, readSettings)
      accounts = sortedAccounts(nextAccounts)
      settings = nextSettings
      errorMessage = nil
    } catch {
      errorMessage = error.localizedDescription
    }
    loaded = true
  }

  @discardableResult
  func remove(id: String) async -> Bool {
    await run(accountId: id) { try await $0.remove(id: id) } != nil
  }

  /// The machine knows "Remove login" (an older DAEX does not).
  var canRemoveOwnLogin: Bool { client?.supports("providerAccounts.removeOwnLogin") ?? fixture }

  @discardableResult
  func removeOwnLogin(_ account: ProviderAccount) async -> Bool {
    guard let email = account.email else { return false }
    return await run(accountId: account.id, rereadSettings: true) { try await $0.removeOwnLogin(self.provider, email: email) } != nil
  }

  @discardableResult
  func restoreOwnLogin() async -> Bool {
    await run(accountId: nil, rereadSettings: true) { try await $0.restoreOwnLogin(self.provider) } != nil
  }

  @discardableResult
  func makeDefault(id: String) async -> Bool {
    guard await run(accountId: id, { _ = try await $0.setDefault(id: id) }) != nil else { return false }
    // Host `providerAccounts.setDefault` clears `preferApiKey`.
    if settings?.preferApiKey == true {
      settings?.preferApiKey = nil
    }
    return true
  }

  @discardableResult
  func setPreferApiKey(_ enabled: Bool, machineName: String? = nil) async -> Bool {
    let previous = settings
    await setRouting(key: "preferApiKey", enabled: enabled) { $0.preferApiKey = enabled ? true : nil }
    guard errorMessage == nil else { return false }
    // An older host (<= v1.2.157) accepts providerAccounts.setSettings and
    // silently drops unknown keys like preferApiKey (Desktop ProviderAccountsPanel.tsx:424).
    guard (settings?.prefersApiKey ?? false) == enabled else {
      settings = previous
      let place = machineName.flatMap {
        let trimmed = $0.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
      } ?? "this computer"
      errorMessage = "Update \(Brand.name) on \(place) to use an API key for new chats."
      return false
    }
    return true
  }

  @discardableResult
  func dismissReplaced(id: String) async -> Bool {
    await run(accountId: id) { _ = try await $0.dismissReplaced(id: id) } != nil
  }

  /// Re-reads one account's saved login, right after a sign-in finished for it.
  func refreshAfterSignIn(id: String) async {
    await run(accountId: id) { _ = try await $0.refresh(self.provider, instanceId: id) }
  }

  func create() async -> ProviderAccount? {
    await run(accountId: nil) { try await $0.create(self.provider) }
  }

  func setSmartBalance(_ enabled: Bool) async {
    await setRouting(key: "smartBalance", enabled: enabled) { $0.smartBalance = enabled }
  }

  @discardableResult
  func signOut(id: String) async -> Bool {
    await run(accountId: id) { try await $0.signOut(id: id) } != nil
  }

  /// Changes one account setting, then checks the account read back holds it.
  @discardableResult
  func setAccountSetting(id: String, _ change: ProviderAccountSettingChange) async -> Bool {
    guard await run(accountId: id, { try await $0.setAccountSetting(self.provider, id: id, change: change) }) != nil else {
      return false
    }
    guard change.isSaved(in: account(id: id)) else {
      errorMessage = "That setting was not saved. Update \(Brand.name) on that computer and try again."
      return false
    }
    return true
  }

  /// "Use this account": new chats start on it. Smart balance would pick for
  /// them instead, so it turns off first (desktop `selectAccount`). Calling
  /// `setDefault` also clears `preferApiKey` on the host.
  @discardableResult
  func useForNewChats(id: String) async -> Bool {
    if settings?.smartBalance == true {
      await setSmartBalance(false)
      guard settings?.smartBalance == false else { return false }
    }
    guard settings?.prefersApiKey == true || account(id: id)?.isDefault != true else { return true }
    return await makeDefault(id: id)
  }

  /// Shows the new value at once and puts the old one back if the host refuses.
  private func setRouting(key: String, enabled: Bool, apply: (inout ProviderAccountSettings) -> Void) async {
    guard let client else {
      if settings != nil { apply(&settings!) }
      return
    }
    let previous = settings
    if settings != nil { apply(&settings!) }
    do {
      settings = try await client.setRouting(provider, key: key, enabled: enabled)
      errorMessage = nil
    } catch {
      settings = previous
      errorMessage = error.localizedDescription
    }
  }

  func account(id: String) -> ProviderAccount? {
    accounts.first { $0.id == id }
  }

  /// Runs one change, then re-reads the list. Nil when the change failed; the
  /// error is on `errorMessage`.
  @discardableResult
  /// Runs one change, then reads the list again (and the settings, when the
  /// change moves them: "Use again" shows from `ownLoginRemoved`).
  private func run<T>(accountId: String?, rereadSettings: Bool = false, _ change: (ProviderAccountsClient) async throws -> T) async -> T? {
    guard let client else { return nil }
    busyAccountId = accountId
    defer { busyAccountId = nil }
    do {
      let result = try await change(client)
      if rereadSettings {
        async let list = client.list(provider)
        async let readSettings = client.settings(provider)
        let (nextAccounts, nextSettings) = try await (list, readSettings)
        accounts = sortedAccounts(nextAccounts)
        settings = nextSettings
      } else {
        accounts = sortedAccounts(try await client.list(provider))
      }
      errorMessage = nil
      return result
    } catch {
      errorMessage = error.localizedDescription
      return nil
    }
  }

  /// Default first, then the order the accounts were added.
  private func sortedAccounts(_ list: [ProviderAccount]) -> [ProviderAccount] {
    list.sorted { lhs, rhs in
      if lhs.isDefault != rhs.isDefault { return lhs.isDefault }
      return lhs.createdAt < rhs.createdAt
    }
  }
}

// MARK: - Machines

/// One machine on the AI accounts page: where its commands go, a store per
/// provider, and that machine's own quota readings.
@MainActor
final class ProviderAccountsMachine: ObservableObject, Identifiable {
  let id: String
  /// Kept current by the directory while the page renders, so it is not
  /// published: a rename shows on the next render either way.
  var name: String
  let host: ProviderAccountsHost?
  let claude: ProviderAccountsStore
  let codex: ProviderAccountsStore
  @Published private(set) var quota: MobileUsageQuotaSnapshot?

  init(id: String, name: String, host: ProviderAccountsHost?) {
    self.id = id
    self.name = name
    self.host = host
    self.claude = ProviderAccountsStore(provider: .claude, host: host)
    self.codex = ProviderAccountsStore(provider: .codex, host: host)
  }

  #if DEBUG
  init(id: String, name: String, claude: ProviderAccountsStore, codex: ProviderAccountsStore, quota: MobileUsageQuotaSnapshot?) {
    self.id = id
    self.name = name
    self.host = nil
    self.claude = claude
    self.codex = codex
    self.quota = quota
  }
  #endif

  func store(for provider: ProviderAccountProvider) -> ProviderAccountsStore {
    provider == .claude ? claude : codex
  }

  /// Quota is best-effort: a machine that cannot answer simply shows no meters.
  func loadQuota(refresh: Bool = false) async {
    guard let host else { return }
    do {
      quota = try await ProviderAccountsClient(host: host).quotaSnapshot(refresh: refresh)
    } catch {
      reportProviderReadFailure(error, op: "quota")
    }
  }
}

/// Keeps one `ProviderAccountsMachine` per machine for the life of the page,
/// so switching machines and back keeps what was already loaded. A machine
/// whose connection object was replaced (a reconnect) gets a fresh one.
@MainActor
final class ProviderAccountsMachineDirectory: ObservableObject {
  private var machines: [String: ProviderAccountsMachine] = [:]

  func lastKnown(id: String) -> ProviderAccountsMachine? { machines[id] }

  func machine(id: String, name: String, host: ProviderAccountsHost) -> ProviderAccountsMachine {
    if let existing = machines[id], existing.host === host {
      if existing.name != name { existing.name = name }
      return existing
    }
    let created = ProviderAccountsMachine(id: id, name: name, host: host)
    machines[id] = created
    return created
  }
}

// MARK: - Unified account-scoped native provider API keys

/// Port of Desktop `keyChoice.ts`: whether new chats on a computer start on its
/// saved API key (Smart Balance first, then explicit `preferApiKey`, then
/// automatic when no subscription/account login is signed in on that computer
/// and `useWhenSignedOut` is enabled). Rejected keys are never eligible.
struct ProviderApiKeyChoice: Equatable {
  let smartBalance: Bool
  /// The computer has a non-rejected saved API key that new chats can use.
  let usable: Bool
  /// New chats start on the API key (explicitly chosen or automatic).
  let inUse: Bool
  /// `preferApiKey` is set, but no saved key is available on this computer.
  let missing: Bool
  /// A saved key is on this computer, but the provider rejected it.
  let rejected: Bool
  /// A healthy key is on this computer, `useWhenSignedOut == false`, and not explicitly chosen.
  let manualOnly: Bool
}

func providerApiKeyChoice(
  provider: ProviderAccountProvider,
  accounts: [ProviderAccount],
  settings: ProviderAccountSettings?,
  keyAvailableHere: Bool,
  keysLoading: Bool,
  keysError: String?,
  hasEnvironmentKeys: Bool = false,
  useWhenSignedOut: Bool = true,
  isRejected: Bool = false,
  isCloudComputer: Bool = false,
  useForCloudChats: Bool = false
) -> ProviderApiKeyChoice {
  let smartBalance = provider != .codex && settings?.smartBalance == true
  let usable = keyAvailableHere && !isRejected
  // A computer's local preference and fallback do not grant Cloud billing consent.
  if isCloudComputer {
    return ProviderApiKeyChoice(
      smartBalance: smartBalance, usable: usable, inUse: usable && useForCloudChats,
      missing: false, rejected: keyAvailableHere && isRejected, manualOnly: usable && !useForCloudChats
    )
  }
  let chosen = !smartBalance && settings?.prefersApiKey == true
  let base = accounts.first(where: \.isDefault)
  // A key login in Codex's own config is a saved login, so it goes first; one from the environment does not.
  let savedKeyLogin = base?.apiKeyLogin == true && !hasEnvironmentKeys
  let automatic = !smartBalance
    && !chosen
    && usable
    && useWhenSignedOut
    && !accounts.contains(where: { $0.signedIn || $0.environmentLogin == true || $0.loginBroken == true })
    && (base == nil || base?.isMachineLogin == true)
    && !savedKeyLogin
  let inUse = usable && (chosen || automatic)
  return ProviderApiKeyChoice(
    smartBalance: smartBalance,
    usable: usable,
    inUse: inUse,
    missing: chosen && !keyAvailableHere && !keysLoading && keysError == nil,
    rejected: keyAvailableHere && isRejected,
    manualOnly: usable && !useWhenSignedOut && !inUse
  )
}

/// Loads and mutates the account-scoped native API keys (`anthropic`, `openai`,
/// `antigravity-gemini`) over any live host that supports `ai.listAccountProviderApiKeys`.
@MainActor
final class AccountProviderKeysStore: ObservableObject {
  @Published private(set) var keys: [NativeApiKeyProvider: AccountProviderKeySummary] = [:]
  @Published private(set) var loaded = false
  @Published private(set) var loading = false
  @Published private(set) var unsupported = false
  @Published private(set) var busy = false
  @Published var errorMessage: String?

  /// Whose keys `keys` holds: the computer that answered and the DAEX account.
  private struct Target: Equatable {
    let hostId: ObjectIdentifier
    let userId: String?
  }

  private var target: Target?
  /// Goes up with every read and every write. An answer from before then is
  /// old, so it must not replace what is shown.
  private var loadGeneration = 0
  private let currentUserId: @MainActor () -> String?

  init(currentUserId: @escaping @MainActor () -> String? = { AccountService.shared.identity?.userId }) {
    self.currentUserId = currentUserId
  }

  private static let dismissedDefaultsKey = "ade.providerApiKeys.dismissedMutedCards.v1"
  @Published private(set) var dismissedTargets: Set<String> = {
    Set(UserDefaults.standard.stringArray(forKey: dismissedDefaultsKey) ?? [])
  }()

  func summary(for provider: NativeApiKeyProvider) -> AccountProviderKeySummary? {
    guard let row = keys[provider], row.settingsIssue == nil else { return nil }
    return row
  }

  /// Keep ambiguous rows in the list so Add never replaces an unseen key.
  func keyReadError(for provider: NativeApiKeyProvider) -> String? {
    guard let issue = keys[provider]?.settingsIssue else { return errorMessage }
    if issue == "separate_cloud_key" {
      if keys[provider]?.cloudSlotExcluded == true {
        return "The separate key excludes \(Brand.cloudName). Restore its access before replacing it."
      }
      if keys[provider]?.personalCloudAccess?.allowed == false {
        return "Your personal key excludes \(Brand.cloudName). This also blocks your separate Cloud key."
      }
      if keys[provider]?.cloudReplacementId != nil {
        return "Your account has a separate \(Brand.cloudName) key. You can replace it without changing your personal key."
      }
      return "Your account has a separate \(Brand.cloudName) key. To replace it, open Providers on an updated Cloud computer with access to the key."
    }
    return "Couldn't confirm which \(provider.keyName) is saved. Check again before changing it."
  }

  func changePersonalCloudAccess(provider: NativeApiKeyProvider, access: AccountProviderKeySummary.PersonalCloudAccess,
                                 using host: ProviderAccountsHost) async -> Bool {
    let wanted = Target(hostId: ObjectIdentifier(host), userId: currentUserId())
    guard !busy, loaded, target == wanted, host.providerAccountsConnected, host.canChangeProviderAccounts,
          host.supportsProviderAccountsAction("ai.setProviderApiKeyWhere"), !access.id.isEmpty,
          keys[provider]?.settingsIssue == "separate_cloud_key", keys[provider]?.personalCloudAccess == access,
          keys[provider]?.cloudSlotExcluded != true else { return false }
    busy = true
    defer { busy = false }
    do {
      let raw = try await host.runProviderAccountsCommand("ai.setProviderApiKeyWhere", args: [
        "provider": provider.rawValue, "credentialId": "personal-cloud-access",
        "expectedAccessId": access.id, "allowCloud": !access.allowed,
      ])
      let saved = try JSONDecoder().decode(AccountProviderKeySummary.self, from: JSONSerialization.data(withJSONObject: raw))
      guard target == wanted, currentUserId() == wanted.userId else { return false }
      await load(using: host)
      return saved.nativeProvider == provider && saved.settingsIssue == "separate_cloud_key"
        && saved.personalCloudAccess?.allowed == !access.allowed
    } catch {
      if target == wanted && currentUserId() == wanted.userId { await load(using: host) }
      return false
    }
  }

  /// A Cloud-only replacement never uses the default credential or a generic account write.
  func replaceCloudKey(provider: NativeApiKeyProvider, key: String, replacementId: String, using host: ProviderAccountsHost) async -> Bool {
    let wanted = Target(hostId: ObjectIdentifier(host), userId: currentUserId())
    guard !busy, loaded, target == wanted, host.providerAccountsConnected, host.canChangeProviderAccounts,
          host.supportsProviderAccountsAction("ai.saveAccountProviderApiKey"),
          keys[provider]?.settingsIssue == "separate_cloud_key", !replacementId.isEmpty,
          keys[provider]?.cloudSlotExcluded != true, keys[provider]?.personalCloudAccess?.allowed != false,
          keys[provider]?.cloudReplacementId == replacementId else { return false }
    busy = true
    defer { busy = false }
    do {
      let raw = try await host.runProviderAccountsCommand("ai.saveAccountProviderApiKey", args: [
        "provider": provider.rawValue, "credentialId": "cloud-only",
        "key": key, "expectedCloudReplacementId": replacementId,
      ])
      let saved = try JSONDecoder().decode(AccountProviderKeySummary.self, from: JSONSerialization.data(withJSONObject: raw))
      guard target == wanted, currentUserId() == wanted.userId,
            saved.nativeProvider == provider, saved.settingsIssue == "separate_cloud_key",
            saved.availableOnCloud, !saved.useForCloudChats,
            saved.whereScope == IntegrationWhereScope(whereMode: .only, machines: [IntegrationWhereScope.cloudKey])
        else { return false }
      if let user = wanted.userId, user == AccountService.shared.identity?.userId {
        AccountCloudLaunchStore.shared.confirmKeyVersion(saved.keyVersion, for: provider)
      }
      await load(using: host)
      return true
    } catch {
      if target == wanted && currentUserId() == wanted.userId { await load(using: host) }
      return false
    }
  }

  /// Only a successful list can confirm that adding a key won't replace one.
  /// A legacy computer without account writes can still add its local key.
  func canAddKey(_ provider: NativeApiKeyProvider, using host: ProviderAccountsHost?) -> Bool {
    guard let host, host.providerAccountsConnected, !loading, keys[provider] == nil,
          target == Target(hostId: ObjectIdentifier(host), userId: currentUserId()) else { return false }
    return loaded || (unsupported && !host.supportsProviderAccountsAction("ai.saveAccountProviderApiKey"))
  }

  /// A dismissal belongs to one DAEX account: the next person to sign in on
  /// this phone sees their own suggestions.
  private func dismissalPrefix(_ provider: NativeApiKeyProvider) -> String {
    "\(currentUserId() ?? "-")|\(provider.rawValue)|"
  }

  func isMutedDismissed(provider: NativeApiKeyProvider, targetId: String) -> Bool {
    dismissedTargets.contains(dismissalPrefix(provider) + targetId)
  }

  func dismissMuted(provider: NativeApiKeyProvider, targetId: String) {
    dismissedTargets.insert(dismissalPrefix(provider) + targetId)
    UserDefaults.standard.set(Array(dismissedTargets), forKey: Self.dismissedDefaultsKey)
  }

  func clearDismissals(for provider: NativeApiKeyProvider) {
    let prefix = dismissalPrefix(provider)
    let filtered = dismissedTargets.filter { !$0.hasPrefix(prefix) }
    guard filtered.count != dismissedTargets.count else { return }
    dismissedTargets = filtered
    UserDefaults.standard.set(Array(dismissedTargets), forKey: Self.dismissedDefaultsKey)
  }

  /// Drops the last target's keys, so one computer never shows another's.
  private func aim(at next: Target) {
    guard target != next else { return }
    target = next
    keys = [:]
    loaded = false
    unsupported = false
    errorMessage = nil
  }

  private func markUnsupported() {
    keys = [:]
    loaded = false
    unsupported = true
    errorMessage = nil
  }

  func load(using host: ProviderAccountsHost?) async {
    loadGeneration &+= 1
    let generation = loadGeneration
    guard let host else {
      loading = false
      loaded = false
      return
    }
    let wanted = Target(hostId: ObjectIdentifier(host), userId: currentUserId())
    aim(at: wanted)
    guard host.providerAccountsConnected else {
      loading = false
      loaded = false
      return
    }
    guard host.supportsProviderAccountsAction("ai.listAccountProviderApiKeys") else {
      loading = false
      markUnsupported()
      return
    }
    unsupported = false
    loaded = false
    loading = true
    let result: Result<[NativeApiKeyProvider: AccountProviderKeySummary], Error>
    do {
      result = .success(try await readKeys(using: host))
    } catch {
      result = .failure(error)
    }
    // A newer read or write owns the state now, and it ends `loading` itself.
    guard generation == loadGeneration else { return }
    loading = false
    guard wanted.userId == currentUserId() else {
      // Another person signed in during the read.
      aim(at: Target(hostId: wanted.hostId, userId: currentUserId()))
      return
    }
    switch result {
    case .success(let next):
      keys = next
      unsupported = false
      errorMessage = nil
      loaded = true
    case .failure(let error) where isUnsupportedProviderActionError(error):
      markUnsupported()
    case .failure where Task.isCancelled:
      // The page closed or asks again: not a failure to show.
      break
    case .failure(let error):
      reportProviderReadFailure(error, op: "list_account_keys")
      errorMessage = signInFailureMessage(error)
      loaded = false
    }
  }

  private func readKeys(using host: ProviderAccountsHost) async throws -> [NativeApiKeyProvider: AccountProviderKeySummary] {
    var next: [NativeApiKeyProvider: AccountProviderKeySummary] = [:]
    for row in try await host.listAccountProviderApiKeys() {
      guard let native = row.nativeProvider else { continue }
      next[native] = await withLocalSettings(row, native: native, using: host)
    }
    return next
  }

  /// The account's row can't say how a computer's own, different key is used.
  /// Without an answer that key counts as an ordinary one.
  private func withLocalSettings(
    _ row: AccountProviderKeySummary,
    native: NativeApiKeyProvider,
    using host: ProviderAccountsHost
  ) async -> AccountProviderKeySummary {
    guard row.localDiffers == true, host.supportsProviderAccountsAction("ai.listProviderApiKeys") else { return row }
    var row = row
    do {
      row.localSettings = try await host.listLocalProviderApiKeys(provider: native).first(where: \.isSavedDefault)
    } catch {
      reportProviderReadFailure(error, op: "list_computer_keys")
    }
    return row
  }

  /// Shows a write's result at once. A read that began before the write holds
  /// the old list, so it no longer counts and the list is read again.
  private func applyWrite(
    _ provider: NativeApiKeyProvider,
    _ summary: AccountProviderKeySummary?,
    writtenFor written: Target,
    using host: ProviderAccountsHost
  ) async {
    // The page shows another computer, or another person signed in, by now.
    guard target == nil || target == written, written.userId == currentUserId() else { return }
    target = written
    let readWasRunning = loading
    loadGeneration &+= 1
    loading = false
    keys[provider] = summary
    unsupported = false
    // A single write confirms this provider only. It cannot validate an unread list.
    if readWasRunning || summary?.localDiffers == true { await load(using: host) }
  }

  /// An older DAEX accepts "manual only", saves the key and drops the
  /// setting. New chats could then use a key that the person kept back.
  private func droppedManualOnly(_ wanted: Bool?, _ reply: AccountProviderKeySummary) -> Bool {
    guard wanted == false, reply.useWhenSignedOut else { return false }
    errorMessage = "The key is saved, but new chats can still use it by themselves. Update \(Brand.name) on the computer that saved it, then turn this off again."
    return true
  }

  /// The same for Cloud chats: an older host saves the key and ignores
  /// `useForCloudChats`, so the reply doesn't match what was asked. `wanted` is
  /// the effective value (Cloud is in Where and the flag is on). Nil: not sent.
  private func droppedCloudChats(_ wanted: Bool?, _ reply: AccountProviderKeySummary) -> Bool {
    guard let wanted, reply.cloudChatsSettingOn != wanted else { return false }
    errorMessage = wanted
      ? "The key is saved, but new \(Brand.cloudName) chats don't use it. Update \(Brand.name) on the computer that saved it to turn that on."
      : "The key is saved, but new \(Brand.cloudName) chats still use it. Try to turn that off again."
    return true
  }

  @discardableResult
  func save(
    provider: NativeApiKeyProvider,
    key: String,
    label: String?,
    whereScope: IntegrationWhereScope,
    useWhenSignedOut: Bool? = nil,
    useForCloudChats: Bool? = nil,
    using host: ProviderAccountsHost
  ) async -> AccountProviderKeySummary? {
    let written = Target(hostId: ObjectIdentifier(host), userId: currentUserId())
    busy = true
    errorMessage = nil
    defer { busy = false }
    do {
      let saved = try await host.saveAccountProviderApiKey(
        provider: provider,
        key: key,
        label: label,
        whereScope: whereScope,
        useWhenSignedOut: useWhenSignedOut,
        useForCloudChats: useForCloudChats
      )
      clearDismissals(for: provider)
      await applyWrite(provider, saved, writtenFor: written, using: host)
      let cloudDropped = droppedCloudChats(useForCloudChats.map { $0 && whereScope.allowsCloud }, saved)
      guard !droppedManualOnly(useWhenSignedOut, saved), !cloudDropped else { return nil }
      if saved.availableOnCloud, saved.nativeProvider == provider, let user = written.userId,
         user == currentUserId(), user == AccountService.shared.identity?.userId {
        AccountCloudLaunchStore.shared.confirmKeyVersion(saved.keyVersion, for: provider)
      }
      return saved
    } catch {
      errorMessage = signInFailureMessage(error)
      return nil
    }
  }

  @discardableResult
  func setWhere(
    provider: NativeApiKeyProvider,
    whereScope: IntegrationWhereScope,
    useWhenSignedOut: Bool? = nil,
    useForCloudChats: Bool? = nil,
    expectedKeyVersion: CloudKeyVersion? = nil,
    using host: ProviderAccountsHost
  ) async -> AccountProviderKeySummary? {
    let written = Target(hostId: ObjectIdentifier(host), userId: currentUserId())
    busy = true
    errorMessage = nil
    defer { busy = false }
    do {
      let updated = try await host.setProviderApiKeyWhere(
        provider: provider,
        whereScope: whereScope,
        useWhenSignedOut: useWhenSignedOut,
        useForCloudChats: useForCloudChats,
        expectedKeyVersion: expectedKeyVersion
      )
      await applyWrite(provider, updated, writtenFor: written, using: host)
      if useForCloudChats == true && updated.keyVersion != expectedKeyVersion?.value {
        errorMessage = "The saved key changed. Reopen its settings to check which key starts Cloud chats."
        return nil
      }
      let cloudDropped = droppedCloudChats(useForCloudChats.map { $0 && whereScope.allowsCloud }, updated)
      return droppedManualOnly(useWhenSignedOut, updated) || cloudDropped ? nil : updated
    } catch {
      errorMessage = signInFailureMessage(error)
      return nil
    }
  }

  /// Tests the saved default key via `ai.testProviderApiKey`, then reloads keys
  /// so persisted rejection or cleared rejection updates live across the UI.
  func testProviderApiKey(
    provider: NativeApiKeyProvider,
    credentialId: String = "default",
    using host: ProviderAccountsHost
  ) async -> ProviderKeyTestResult? {
    let tested = Target(hostId: ObjectIdentifier(host), userId: currentUserId())
    busy = true
    errorMessage = nil
    defer { busy = false }
    do {
      let result = try await host.testProviderApiKey(provider: provider, credentialId: credentialId)
      if credentialId == "default", let user = tested.userId, user == currentUserId(),
         user == AccountService.shared.identity?.userId {
        let version = result.ok && result.kind == .ok ? result.keyVersion : nil
        AccountCloudLaunchStore.shared.confirmKeyVersion(version, for: provider)
      }
      // The page may show another computer by now.
      if target == nil || target == tested { await load(using: host) }
      return result
    } catch {
      errorMessage = signInFailureMessage(error)
      return nil
    }
  }

  /// `fromCloud`: the person deletes the cloud's key, and `host` only answers
  /// for the account. A key that `host` holds for itself goes only when the
  /// person saw it: never from the cloud's page, nor where no key was available.
  @discardableResult
  func remove(provider: NativeApiKeyProvider, fromCloud: Bool = false, using host: ProviderAccountsHost) async -> Bool {
    let written = Target(hostId: ObjectIdentifier(host), userId: currentUserId())
    let accountOnly = keys[provider]?.keyInUse(isCloud: fromCloud).canTest != true
    busy = true
    errorMessage = nil
    defer { busy = false }
    do {
      let removed = try await host.removeProviderApiKey(provider: provider, accountOnly: accountOnly)
      guard removed else {
        errorMessage = "Couldn't remove \(provider.keyName). Try again."
        return false
      }
      clearDismissals(for: provider)
      await applyWrite(provider, nil, writtenFor: written, using: host)
      return true
    } catch {
      errorMessage = signInFailureMessage(error)
      return false
    }
  }
}

// MARK: - GitHub Copilot multi-account OAuth store (direct account-directory, zero-wake)

struct CopilotGithubAccountSummary: Codable, Equatable, Identifiable {
  let githubUserId: Int
  let login: String
  /// `"copilot_app"` or `"github_app"` (reused `DAEX for GitHub`).
  let source: String
  /// `"active"` or `"needs_reauth"`.
  let state: String
  let reason: String?
  let whereScope: IntegrationWhereScope
  var availableHere: Bool
  var availableOnCloud: Bool
  let createdAt: String
  let updatedAt: String

  var id: Int { githubUserId }
  var isReusedGithubApp: Bool { source == "github_app" }
  var needsReauth: Bool { state == "needs_reauth" }

  private enum CodingKeys: String, CodingKey {
    case githubUserId, login, source, state, reason
    case whereScope = "where"
    case availableHere, availableOnCloud, createdAt, updatedAt
  }
}

struct CopilotReusableGithubApp: Codable, Equatable {
  let githubUserId: Int
  let login: String
}

struct CopilotGithubAccountsResponse: Codable, Equatable {
  let accounts: [CopilotGithubAccountSummary]
  let reusableGithubApp: CopilotReusableGithubApp?
  let copilotAppConfigured: Bool
  /// The account's choice for new Cloud chats. A server from before this field leaves it out.
  let defaultCloudGithubUserId: Int?

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    accounts = try container.decode([CopilotGithubAccountSummary].self, forKey: .accounts)
    reusableGithubApp = try container.decodeIfPresent(CopilotReusableGithubApp.self, forKey: .reusableGithubApp)
    copilotAppConfigured = try container.decode(Bool.self, forKey: .copilotAppConfigured)
    defaultCloudGithubUserId = (try? container.decodeIfPresent(Int.self, forKey: .defaultCloudGithubUserId)) ?? nil
  }
}

extension IntegrationWhereScope {
  /// Turns one place on or off and leaves every other computer, offline and
  /// future ones too, as it is (`toggleCopilotWhereTarget` on the desktop).
  func settingTarget(_ targetKey: String, enabled: Bool, knownMachineKeys: [String] = []) -> IntegrationWhereScope {
    let key = targetKey.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !key.isEmpty else { return self }
    let only = whereMode == .only
    var listed = Set(machines)
    if only == enabled { listed.insert(key) } else { listed.remove(key) }
    var seen = Set<String>()
    let ordered = (knownMachineKeys + [Self.cloudKey] + machines + [key])
      .filter { listed.contains($0) && seen.insert($0).inserted }
    // An empty "all except" list becomes "all computers" in the initializer.
    return IntegrationWhereScope(whereMode: only ? .only : .except, machines: ordered)
  }
}

private struct CopilotSignInStartAnswer: Decodable {
  let signInId: String
  let authorizeUrl: String
}

private struct CopilotSignInReadAnswer: Decodable {
  let status: String
  let resultCode: String?
  let githubLogin: String?
}

/// Manages GitHub Copilot OAuth accounts directly against `account-directory`
/// (`/github/copilot/*`). Never wakes sleeping DAEX Cloud computers.
@MainActor
final class CopilotAccountsStore: ObservableObject {
  @Published private(set) var accounts: [CopilotGithubAccountSummary] = []
  @Published private(set) var reusableGithubApp: CopilotReusableGithubApp?
  @Published private(set) var copilotAppConfigured = true
  @Published private(set) var defaultCloudGithubUserId: Int?
  /// One computer's own default, from that computer. `machineDefaultKnown` is
  /// false while it is away or too old to answer.
  @Published private(set) var machineDefaultGithubUserId: Int?
  @Published private(set) var machineDefaultKnown = false
  @Published private(set) var loading = false
  @Published private(set) var loaded = false
  @Published private(set) var busy = false
  @Published var errorMessage: String?

  private var lastMachineKey: String?
  private var lastIsCloud = true
  private var loadGeneration = 0
  private var machineDefaultGeneration = 0
  private var webSession: ASWebAuthenticationSession?
  private let anchor = CopilotWebAuthAnchor()
  #if DEBUG
  private var previewing = false

  func seedPreview(
    accounts: [CopilotGithubAccountSummary],
    reusableGithubApp: CopilotReusableGithubApp? = nil,
    defaultCloudGithubUserId: Int? = nil,
    machineDefaultGithubUserId: Int? = nil,
    machineDefaultKnown: Bool = true,
    copilotAppConfigured: Bool = true
  ) {
    previewing = true
    self.accounts = accounts
    self.reusableGithubApp = reusableGithubApp
    self.defaultCloudGithubUserId = defaultCloudGithubUserId
    self.machineDefaultGithubUserId = machineDefaultGithubUserId
    self.machineDefaultKnown = machineDefaultKnown
    self.copilotAppConfigured = copilotAppConfigured
    self.loading = false
    self.loaded = true
    self.errorMessage = nil
  }
  #endif

  /// RFC 3986 unreserved characters so `+`, `&`, and `=` in machine keys never corrupt query parameters.
  private static let queryValueAllowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))

  func load(machineKey: String?, isCloud: Bool) async {
    #if DEBUG
    if previewing { return }
    #endif
    loadGeneration += 1
    let gen = loadGeneration
    let ownerId = AccountService.shared.identity?.userId
    lastMachineKey = machineKey
    lastIsCloud = isCloud
    loading = true
    errorMessage = nil
    defer {
      if gen == loadGeneration { loading = false }
    }

    var path = "github/copilot/accounts"
    if let machineKey, !machineKey.isEmpty {
      let encoded = machineKey.addingPercentEncoding(withAllowedCharacters: Self.queryValueAllowed) ?? machineKey
      path += "?machineKey=\(encoded)"
    } else if isCloud {
      path += "?isCloud=1"
    }

    do {
      let data = try await request("GET", path: path, body: nil)
      guard gen == loadGeneration, AccountService.shared.identity?.userId == ownerId else { return }
      let decoded = try JSONDecoder().decode(CopilotGithubAccountsResponse.self, from: data)
      apply(decoded, readHere: true)
      loaded = true
    } catch {
      guard gen == loadGeneration, AccountService.shared.identity?.userId == ownerId else { return }
      errorMessage = error.localizedDescription
    }
  }

  @discardableResult
  func reuseConnectedGithub() async -> Bool {
    guard !busy else { return false }
    busy = true
    errorMessage = nil
    defer { busy = false }
    do {
      let data = try await request("POST", path: "github/copilot/accounts/reuse-github", body: [:])
      let decoded = try JSONDecoder().decode(CopilotGithubAccountsResponse.self, from: data)
      apply(decoded)
      await load(machineKey: lastMachineKey, isCloud: lastIsCloud)
      return true
    } catch {
      errorMessage = error.localizedDescription
      return false
    }
  }

  @discardableResult
  func connect(ephemeralSession: Bool = false) async -> Bool {
    guard !busy else { return false }
    busy = true
    errorMessage = nil
    defer { busy = false }

    do {
      let scheme = GitHubAccountConnection.clientScheme
      let startData = try await request(
        "POST",
        path: "github/copilot/sign-in",
        body: ["client": "ios", "returnTo": "\(scheme)://github/copilot"]
      )
      let started = try JSONDecoder().decode(CopilotSignInStartAnswer.self, from: startData)
      guard let url = URL(string: started.authorizeUrl), url.scheme == "https" else {
        errorMessage = "\(Brand.name) could not start GitHub Copilot sign-in."
        return false
      }
      let opened = await presentWebSheet(url: url, scheme: scheme, ephemeralSession: ephemeralSession)
      guard opened else {
        errorMessage = "\(Brand.name) couldn't open GitHub. Try again."
        return false
      }
      let readData = try await request("GET", path: "github/copilot/sign-in/\(started.signInId)", body: nil)
      let status = try JSONDecoder().decode(CopilotSignInReadAnswer.self, from: readData)
      if status.status == "done" {
        await load(machineKey: lastMachineKey, isCloud: lastIsCloud)
        return true
      }
      if status.status == "expired" {
        errorMessage = "That GitHub sign-in expired. Try again."
      } else if status.status == "failed", status.resultCode != "denied" {
        errorMessage = "GitHub sign-in didn't finish. Try again."
      }
      await load(machineKey: lastMachineKey, isCloud: lastIsCloud)
      return false
    } catch {
      errorMessage = error.localizedDescription
      return false
    }
  }

  @discardableResult
  func setWhere(githubUserId: Int, whereScope: IntegrationWhereScope) async -> Bool {
    await updateWhere(githubUserId: githubUserId, body: ["where": whereScope.json])
  }

  private func updateWhere(githubUserId: Int, body: [String: Any]) async -> Bool {
    guard !busy else { return false }
    busy = true
    errorMessage = nil
    defer { busy = false }
    do {
      let data = try await request(
        "PUT",
        path: "github/copilot/accounts/\(githubUserId)/where",
        body: body
      )
      let decoded = try JSONDecoder().decode(CopilotGithubAccountsResponse.self, from: data)
      apply(decoded)
      await load(machineKey: lastMachineKey, isCloud: lastIsCloud)
      return true
    } catch {
      errorMessage = error.localizedDescription
      return false
    }
  }

  /// The switch for new chats on one place: a computer's key, or
  /// `IntegrationWhereScope.cloudKey`. Chats that run keep their account.
  @discardableResult
  func toggleTargetEnabled(
    account: CopilotGithubAccountSummary,
    targetKey: String,
    enabled: Bool,
    knownMachineKeys: [String]
  ) async -> Bool {
    guard !busy else { return false }
    // The switch moves at once, and moves back if the write fails.
    show(account.githubUserId, targetKey: targetKey, enabled: enabled)
    let saved = await updateWhere(githubUserId: account.githubUserId, body: [
      "targetKey": targetKey, "enabled": enabled, "knownMachineKeys": knownMachineKeys
    ])
    if !saved { show(account.githubUserId, targetKey: targetKey, enabled: !enabled) }
    return saved
  }

  private func show(_ githubUserId: Int, targetKey: String, enabled: Bool) {
    guard let index = accounts.firstIndex(where: { $0.githubUserId == githubUserId }) else { return }
    if targetKey == IntegrationWhereScope.cloudKey {
      accounts[index].availableOnCloud = enabled
    } else {
      accounts[index].availableHere = enabled
    }
  }

  /// The account new Cloud chats start on. Kept with the DAEX account, so it
  /// never wakes a cloud computer.
  @discardableResult
  func setCloudDefault(githubUserId: Int?) async -> Bool {
    guard !busy else { return false }
    busy = true
    errorMessage = nil
    defer { busy = false }
    do {
      let data = try await request(
        "PUT",
        path: "github/copilot/default-cloud",
        body: ["githubUserId": githubUserId ?? NSNull()]
      )
      apply(try JSONDecoder().decode(CopilotGithubAccountsResponse.self, from: data))
      return true
    } catch {
      errorMessage = error.localizedDescription
      return false
    }
  }

  static func supportsMachineDefault(_ host: ProviderAccountsHost?) -> Bool {
    guard let host, host.providerAccountsConnected, host.canChangeProviderAccounts else { return false }
    return host.supportsProviderAccountsAction("ai.copilotAccountsList")
      && host.supportsProviderAccountsAction("ai.copilotAccountsSetDefault")
  }

  /// Asks a connected computer for its default. `host` nil: no computer to ask.
  func loadMachineDefault(using host: ProviderAccountsHost?) async {
    #if DEBUG
    if previewing { return }
    #endif
    machineDefaultGeneration += 1
    let gen = machineDefaultGeneration
    let ownerId = AccountService.shared.identity?.userId
    guard let host, Self.supportsMachineDefault(host) else {
      machineDefaultKnown = false
      machineDefaultGithubUserId = nil
      return
    }
    let answer = try? await host.runProviderAccountsCommand("ai.copilotAccountsList", args: [:]) as? [String: Any]
    guard !Task.isCancelled, gen == machineDefaultGeneration, AccountService.shared.identity?.userId == ownerId else { return }
    machineDefaultKnown = answer != nil
    machineDefaultGithubUserId = (answer?["defaultGithubUserId"] as? NSNumber)?.intValue
  }

  @discardableResult
  func setMachineDefault(githubUserId: Int, using host: ProviderAccountsHost) async -> Bool {
    guard !busy else { return false }
    busy = true
    errorMessage = nil
    defer { busy = false }
    do {
      _ = try await host.runProviderAccountsCommand("ai.copilotAccountsSetDefault", args: ["githubUserId": githubUserId])
      machineDefaultKnown = true
      machineDefaultGithubUserId = githubUserId
      return true
    } catch {
      errorMessage = signInFailureMessage(error)
      return false
    }
  }

  @discardableResult
  func disconnect(githubUserId: Int) async -> Bool {
    guard !busy else { return false }
    busy = true
    errorMessage = nil
    defer { busy = false }
    do {
      let data = try await request("DELETE", path: "github/copilot/accounts/\(githubUserId)", body: nil)
      let decoded = try JSONDecoder().decode(CopilotGithubAccountsResponse.self, from: data)
      apply(decoded)
      await load(machineKey: lastMachineKey, isCloud: lastIsCloud)
      return true
    } catch {
      errorMessage = error.localizedDescription
      return false
    }
  }

  /// A write answers for the account, not for a computer, so its
  /// `availableHere` is not this page's. Keep the one on screen until the next read.
  private func apply(_ response: CopilotGithubAccountsResponse, readHere: Bool = false) {
    let here = readHere ? [:] : Dictionary(accounts.map { ($0.githubUserId, $0.availableHere) }, uniquingKeysWith: { first, _ in first })
    accounts = response.accounts.map { account in
      var account = account
      account.availableHere = here[account.githubUserId] ?? account.availableHere
      return account
    }
    reusableGithubApp = response.reusableGithubApp
    copilotAppConfigured = response.copilotAppConfigured
    defaultCloudGithubUserId = response.defaultCloudGithubUserId
  }

  private func request(_ method: String, path: String, body: [String: Any]?) async throws -> Data {
    guard let baseURL = AccountConfig.directoryBaseURL else {
      throw NSError(domain: "CopilotAccounts", code: 1, userInfo: [NSLocalizedDescriptionKey: "Account sign-in isn't configured."])
    }
    guard let session = await AccountService.shared.pairingSession() else {
      throw NSError(domain: "CopilotAccounts", code: 2, userInfo: [NSLocalizedDescriptionKey: "Sign in to your \(Brand.name) account first."])
    }
    let cleanBase = baseURL.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    guard let url = URL(string: "\(cleanBase)/\(path)") else {
      throw URLError(.badURL)
    }
    func send(token: String) async throws -> (Data, HTTPURLResponse) {
      var req = URLRequest(url: url)
      req.httpMethod = method
      req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
      req.setValue("application/json", forHTTPHeaderField: "Accept")
      if let body {
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
      }
      let (data, raw) = try await URLSession.shared.data(for: req)
      guard let http = raw as? HTTPURLResponse else { throw URLError(.badServerResponse) }
      return (data, http)
    }
    var (data, http) = try await send(token: session.token)
    if http.statusCode == 401,
       let refreshed = try? await AccountService.shared.freshRelaySession(expectedAuthorization: session.authorization) {
      (data, http) = try await send(token: refreshed.token)
    }
    guard (200..<300).contains(http.statusCode) else {
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let errObj = obj["error"] as? [String: Any],
         let message = errObj["message"] as? String, !message.isEmpty {
        throw NSError(domain: "CopilotAccounts", code: http.statusCode, userInfo: [NSLocalizedDescriptionKey: message])
      }
      throw NSError(domain: "CopilotAccounts", code: http.statusCode, userInfo: [NSLocalizedDescriptionKey: "Couldn't reach your \(Brand.name) account."])
    }
    return data
  }

  private func presentWebSheet(url: URL, scheme: String, ephemeralSession: Bool) async -> Bool {
    defer { webSession = nil }
    return await withCheckedContinuation { continuation in
      var resumed = false
      let session = ASWebAuthenticationSession(url: url, callbackURLScheme: scheme) { _, _ in
        guard !resumed else { return }
        resumed = true
        continuation.resume(returning: true)
      }
      session.prefersEphemeralWebBrowserSession = ephemeralSession
      session.presentationContextProvider = anchor
      webSession = session
      if !session.start() {
        webSession = nil
        if !resumed {
          resumed = true
          continuation.resume(returning: false)
        }
      }
    }
  }
}

private final class CopilotWebAuthAnchor: NSObject, ASWebAuthenticationPresentationContextProviding {
  func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
    MainActor.assumeIsolated { adeWebAuthPresentationAnchor() }
  }
}
