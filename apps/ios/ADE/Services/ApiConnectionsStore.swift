import Combine
import Foundation

// MARK: - New-chat choices (shared/connectionPreferences.ts)

enum ConnectionHarness: String, CaseIterable, Codable, Hashable, Identifiable, Sendable {
  case claude, codex, antigravity, copilot, opencode

  var id: String { rawValue }
  var label: String {
    switch self {
    case .claude: return "Claude Code"
    case .codex: return "Codex"
    case .antigravity: return "Antigravity"
    case .copilot: return "Copilot"
    case .opencode: return "OpenCode"
    }
  }

  var accountSource: String {
    switch self {
    case .claude: return "claude"
    case .codex: return "chatgpt"
    case .antigravity: return "google"
    case .copilot: return "github"
    case .opencode: return "opencode"
    }
  }

  /// A selectable native billing key. Copilot's token is a sign-in fallback
  /// only. External keys use their own versioned API connections.
  var nativeKey: (provider: NativeApiKeyProvider, label: String)? {
    switch self {
    case .claude: return (.anthropic, "Anthropic API")
    case .codex: return (.openai, "OpenAI API")
    case .antigravity: return (.antigravityGemini, "Gemini API")
    case .copilot, .opencode: return nil
    }
  }

  var nativeKeyProvider: NativeApiKeyProvider? { nativeKey?.provider }
  static let nativeKeyProviders = allCases.compactMap(\.nativeKeyProvider)
}

struct ConnectionTarget: Codable, Hashable, Sendable {
  let machineKey: String
  let harness: ConnectionHarness

  var isCloud: Bool { machineKey == IntegrationWhereScope.cloudKey }
}

/// Portable draft identity. Never use the key, endpoint, name or masked tail.
struct ConnectionSelection: Codable, Hashable, Sendable {
  let source: String
  let id: String
  var keyVersion: String? = nil

  static func account(_ harness: ConnectionHarness, instanceId: String) -> Self {
    Self(source: harness.accountSource, id: "account:\(instanceId)")
  }

  static func key(_ provider: NativeApiKeyProvider, credentialId: String = "default", keyVersion: String?) -> Self {
    Self(source: provider.rawValue, id: "key:\(provider.rawValue):\(credentialId)", keyVersion: keyVersion)
  }

  /// Decode only the payer the host actually returned. A registry model or
  /// native key ID without a pin can identify an existing chat for display,
  /// but cannot authorize a new one using today's revision.
  static func restored(
    provider: String, modelId: String?, presetId: String?, instanceId: String?, credentialId: String?,
    connections: [ApiConnectionItem], openCodeSelection: ConnectionSelection? = nil, connectionKeyVersion: String? = nil
  ) -> Self? {
    guard let harness = ConnectionHarness(rawValue: provider) else { return nil }
    if let openCodeSelection {
      guard harness == .opencode, presetId == nil, instanceId == nil, credentialId == nil,
            connectionKeyVersion == openCodeSelection.keyVersion,
            let modelId, openCodeSelection.acceptsOpenCodeModel(modelId) else { return nil }
      return openCodeSelection
    }
    func api(_ id: String, revision: String? = nil) -> Self {
      let source = connections.first { $0.id == id }?.sourceId ?? "custom:\(id)"
      return Self(source: source, id: "api:\(id)", keyVersion: revision)
    }
    if nonEmptyTrimmed(presetId) != nil {
      // A direct preset is the sole version pin, even if a second one agrees.
      guard let route = ConnectionRoute(presetId: presetId), route.harness == harness,
            instanceId == nil, credentialId == nil, connectionKeyVersion == nil,
            modelId == nil || modelId?.utf8.elementsEqual(route.model.utf8) == true else { return nil }
      return api(route.id, revision: route.revision)
    }
    if harness == .opencode {
      guard presetId == nil, instanceId == nil, credentialId == nil,
            let modelId, let parts = openCodeRegistryParts(modelId), parts.source.hasPrefix("daex-") else { return nil }
      let id = String(parts.source.dropFirst(5))
      return ConnectionRoute.validId(id) ? api(id, revision: connectionKeyVersion) : nil
    }
    if harness == .copilot {
      guard credentialId == nil, instanceId == nil, connectionKeyVersion == nil else { return nil }
      return .account(.copilot, instanceId: harness.accountSource)
    }
    if let credentialId = nonEmptyTrimmed(credentialId) {
      guard let native = harness.nativeKeyProvider else { return nil }
      return .key(native, credentialId: credentialId, keyVersion: connectionKeyVersion)
    }
    if harness == .antigravity {
      return .account(harness, instanceId: harness.accountSource)
    }
    return nonEmptyTrimmed(instanceId).map { .account(harness, instanceId: $0) }
  }

  /// Missing versions are still displayable on an older draft. Two missing
  /// revisions never establish that a paid choice is still the same key.
  func matches(_ current: ConnectionSelection) -> Bool {
    guard source == current.source, id == current.id else { return false }
    if id.hasPrefix("account:") { return keyVersion == nil && current.keyVersion == nil }
    guard id.hasPrefix("api:") || id.hasPrefix("key:"), let keyVersion,
          nonEmptyTrimmed(keyVersion) == keyVersion else { return false }
    return keyVersion == current.keyVersion
  }

  fileprivate func valid(for harness: ConnectionHarness) -> Bool {
    guard Self.validId(id), Self.identifier(source) else { return false }
    if let keyVersion, !Self.validKeyVersion(keyVersion) { return false }
    if id.hasPrefix("account:") { return harness == .opencode || source == harness.accountSource }
    if id.hasPrefix("key:") { return source == id.split(separator: ":")[1] }
    if source == "opencode" || source == "opencode-go" { return harness == .opencode && keyVersion != nil }
    return !ConnectionHarness.allCases.contains(where: { $0.accountSource == source })
  }

  /// Same boundary as parseOpenCodeSelection in shared/connectionPreferences.ts.
  /// Ordinary registry connections carry only a model ID and a revision.
  var isOpenCodeSelection: Bool {
    guard valid(for: .opencode) else { return false }
    if id.hasPrefix("account:") { return keyVersion == nil }
    return id.hasPrefix("api:") && keyVersion != nil && (source == "opencode" || source == "opencode-go")
  }

  var wireFields: [String: String] {
    var fields = ["id": id, "source": source]
    fields["keyVersion"] = keyVersion
    return fields
  }

  /// Only canonical native registry IDs identify a plan. The same raw model
  /// offered by both plans is still two distinct choices.
  func acceptsOpenCodeModel(_ modelId: String) -> Bool {
    guard isOpenCodeSelection, let parts = openCodeRegistryParts(modelId),
          source == parts.source, source != "ade-free", !source.hasPrefix("daex-"),
          ApiConnectionValidation.isValidModelId(parts.modelId) else { return false }
    if source == "opencode" || source == "opencode-go" {
      return id.hasPrefix("api:") && ApiConnectionValidation.openCodeConsoleModelSource(modelId) == source
    }
    return true
  }

  fileprivate static func validKeyVersion(_ value: String) -> Bool {
    value.range(of: #"\A[a-zA-Z0-9._:+/=~-]{1,256}\z"#, options: .regularExpression) != nil
  }

  fileprivate static func identifier(_ value: String) -> Bool {
    !["__proto__", "constructor", "prototype"].contains(value)
      && value.range(of: #"\A[a-zA-Z0-9_][a-zA-Z0-9._:#-]{0,191}\z"#, options: .regularExpression) != nil
  }

  fileprivate static func validId(_ value: String) -> Bool {
    guard identifier(value) else { return false }
    if value.hasPrefix("api:") { return ConnectionRoute.validId(String(value.dropFirst(4))) }
    if value.hasPrefix("account:") { return identifier(String(value.dropFirst(8))) }
    let parts = value.split(separator: ":", maxSplits: 2, omittingEmptySubsequences: false)
    return parts.count == 3 && parts[0] == "key" && identifier(String(parts[1])) && identifier(String(parts[2]))
  }
}

extension ConnectionSelection {
  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    source = try c.decode(String.self, forKey: .source)
    id = try c.decode(String.self, forKey: .id)
    // null is malformed. Only an absent field denotes an unversioned login.
    keyVersion = c.contains(.keyVersion) ? try c.decode(String.self, forKey: .keyVersion) : nil
  }
}

/// The host resolves the target harness from the model. A direct API
/// connection uses presetId instead of this account or native key.
struct ChatSessionConnection: Codable, Equatable, Sendable {
  let id: String
  var keyVersion: String? = nil

  var isValid: Bool {
    guard ConnectionSelection.validId(id) else { return false }
    if id.hasPrefix("account:") { return keyVersion == nil }
    guard let keyVersion, ConnectionSelection.validKeyVersion(keyVersion) else { return false }
    return id == "key:\(NativeApiKeyProvider.xai.rawValue):default"
      || ConnectionHarness.nativeKeyProviders.contains { id == "key:\($0.rawValue):default" }
  }
}

extension AgentChatUpdateSessionRequest {
  /// Generic OpenCode keys are identified by the provider in the registry ID.
  /// A model-only edit can retain the same chat's confirmed key, never a
  /// revision from a refreshed catalog or another chat.
  func registryKeyVersion(current: AgentChatSessionSummary?) throws -> String? {
    // Native plans and integrations validate their own model and payer together.
    guard openCodeSelection == nil else { return nil }
    let invalid = NSError(domain: "ADE", code: 46, userInfo: [
      NSLocalizedDescriptionKey: "Choose the OpenCode model and its saved API key again."
    ])
    guard (presetId ?? nil) == nil, let modelId, modelId.hasPrefix("opencode/daex-") else {
      if connectionKeyVersion != nil { throw invalid }
      return nil
    }
    guard connection == nil, cloudApiKey == nil, cloudKeyVersion == nil,
          let parts = openCodeRegistryParts(modelId), parts.source.hasPrefix("daex-"),
          ConnectionRoute.validId(String(parts.source.dropFirst(5))),
          ApiConnectionValidation.isValidModelId(parts.modelId) else { throw invalid }
    if let connectionKeyVersion {
      guard presetId == nil, ApiConnectionValidation.isRowRevision(connectionKeyVersion),
            ConnectionSelection.validKeyVersion(connectionKeyVersion) else { throw invalid }
      return connectionKeyVersion
    }
    guard let current, current.sessionId == sessionId, current.provider == "opencode",
          current.presetId == nil, current.credentialId == nil, current.instanceId == nil,
          current.openCodeSelection == nil,
          openCodeRegistryParts(current.modelId ?? current.model)?.source == parts.source,
          let version = current.connectionKeyVersion, ApiConnectionValidation.isRowRevision(version),
          ConnectionSelection.validKeyVersion(version) else { throw invalid }
    return version
  }

  /// A host that ignored the pin may still echo the same model and key ID.
  /// Require the version on paid switches before allowing the next message.
  func confirmAppliedConnection(in session: AgentChatSession, registryVersion: String?, target: ConnectionHarness?) throws {
    let mismatch = NSError(domain: "ADE", code: 46, userInfo: [
      NSLocalizedDescriptionKey: "This computer couldn’t confirm the selected model and key. Your message wasn’t sent."
    ])
    // A mid-turn switch queued with `queueIfBusy: true` keeps the active turn's
    // current payer until the turn settles, so validate the queued receipt here
    // (session ID, provider, and `pendingAccountSwitch.targetId`) before running
    // immediate-payer and revision guards.
    if try confirmQueuedConnection(in: session, target: target, mismatch: mismatch) { return }
    // An Antigravity reply without a key can also mean Agent Platform.
    // Only an explicit Google receipt confirms a switch to that sign-in.
    if connection?.id == "account:google" {
      guard session.provider == "antigravity", session.antigravityGoogle == true else { throw mismatch }
    } else if session.antigravityGoogle == true,
              connection != nil || cloudKeyVersion != nil || registryVersion != nil || ConnectionRoute.isConnectionRoute(session.presetId) {
      throw mismatch
    }
    if let registryVersion {
      guard session.sessionId == sessionId, session.provider == "opencode",
            session.openCodeSelection == nil, session.presetId == nil,
            session.instanceId == nil, session.credentialId == nil,
            session.connectionKeyVersion == registryVersion, let modelId,
            (session.modelId ?? session.model).utf8.elementsEqual(modelId.utf8) else { throw mismatch }
      return
    }
    if let connection {
      let expectedProvider = target?.rawValue
        ?? (connection.id == "key:xai:default" || connection.id == "account:grok" ? "grok" : nil)
      guard expectedProvider == session.provider else { throw mismatch }
    }
    try confirmConnection(in: session)
    if ConnectionRoute.isConnectionRoute(session.presetId), session.connectionKeyVersion != nil { throw mismatch }
    if let version = connection?.keyVersion ?? cloudKeyVersion {
      guard session.credentialId == "default", session.connectionKeyVersion == version else { throw mismatch }
    }
    if let connection, connection.id.hasPrefix("account:") {
      guard session.credentialId == nil, session.connectionKeyVersion == nil else { throw mismatch }
      if connection.id == "account:github" && session.provider != "copilot" { throw mismatch }
      if let instanceId = session.instanceId, connection.id != "account:\(instanceId)" { throw mismatch }
    }
  }
}

struct ConnectionTargetPreferences: Codable, Equatable, Sendable {
  let machineKey: String
  let harness: ConnectionHarness
  let disabled: [String]
  let defaultSelection: ConnectionSelection?
  let preferred: [ConnectionSelection]

  var target: ConnectionTarget { ConnectionTarget(machineKey: machineKey, harness: harness) }
}

extension ConnectionTargetPreferences {
  private enum LegacyKeys: CodingKey { case defaultSource }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    machineKey = try c.decode(String.self, forKey: .machineKey)
    harness = try c.decode(ConnectionHarness.self, forKey: .harness)
    disabled = try c.decode([String].self, forKey: .disabled)
    preferred = try c.decode([ConnectionSelection].self, forKey: .preferred)
    let legacy = try decoder.container(keyedBy: LegacyKeys.self)
    if c.contains(.defaultSelection) {
      defaultSelection = try c.decode(ConnectionSelection.self, forKey: .defaultSelection)
    } else if legacy.contains(.defaultSource) {
      // Capture the old document's exact choice once. Never infer a version
      // from today's vault row or look up the tab again after the next edit.
      let source = try legacy.decode(String.self, forKey: .defaultSource)
      guard let choice = preferred.first(where: { $0.source == source }) else {
        throw DecodingError.dataCorruptedError(forKey: .defaultSource, in: legacy, debugDescription: "Missing saved default")
      }
      defaultSelection = choice
    } else {
      defaultSelection = nil
    }
  }
}

struct ConnectionPreferences: Codable, Equatable, Sendable {
  var version = 1
  var targets: [ConnectionTargetPreferences] = []

  func isEnabled(_ target: ConnectionTarget, id: String) -> Bool {
    targets.first { $0.target == target }?.disabled.contains(id) != true
  }

  /// An unavailable or disabled preference must stay visible until changed.
  func preferred(_ target: ConnectionTarget, source: String? = nil) -> ConnectionSelection? {
    guard let row = targets.first(where: { $0.target == target }) else { return nil }
    guard let source else { return row.defaultSelection }
    return row.preferred.first { $0.source == source }
  }

  /// Reject ambiguous documents as a unit instead of losing disabled rows.
  fileprivate var isValid: Bool {
    guard version == 1, targets.count <= 512, Set(targets.map(\.target)).count == targets.count else { return false }
    return targets.allSatisfy { row in
      let sources = Set(row.preferred.map(\.source))
      return ConnectionSelection.identifier(row.machineKey)
        && row.disabled.count <= 256 && Set(row.disabled).count == row.disabled.count
        && row.disabled.allSatisfy(ConnectionSelection.validId)
        && row.preferred.count <= 256 && sources.count == row.preferred.count
        && row.preferred.allSatisfy { $0.valid(for: row.harness) }
        && row.defaultSelection?.valid(for: row.harness) != false
    }
  }
}

enum ConnectionChange: Encodable, Equatable, Sendable {
  case enabled(target: ConnectionTarget, id: String, enabled: Bool)
  case `default`(target: ConnectionTarget, selection: ConnectionSelection, forNewChats: Bool)
  case clearDefault(target: ConnectionTarget, source: String)

  private enum CodingKeys: String, CodingKey {
    case kind, machineKey, harness, id, enabled, selection, forNewChats, source
  }

  func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    let target: ConnectionTarget
    switch self {
    case let .enabled(place, id, enabled):
      guard !id.hasPrefix("key:copilot:") else {
        throw CloudServerClient.Failure.server(400, message: "Manage the Copilot token under Accounts.")
      }
      target = place
      try c.encode("enabled", forKey: .kind)
      try c.encode(id, forKey: .id)
      try c.encode(enabled, forKey: .enabled)
    case let .default(place, selection, forNewChats):
      let needsPin = selection.id.hasPrefix("api:") || (forNewChats && selection.id.hasPrefix("key:"))
      guard !selection.id.hasPrefix("key:copilot:"), selection.valid(for: place.harness),
            !needsPin || selection.keyVersion != nil else {
        throw CloudServerClient.Failure.server(409, message: "Refresh the connection and choose it again.")
      }
      target = place
      try c.encode("default", forKey: .kind)
      try c.encode(selection, forKey: .selection)
      try c.encode(forNewChats, forKey: .forNewChats)
    case let .clearDefault(place, source):
      target = place
      try c.encode("clearDefault", forKey: .kind)
      try c.encode(source, forKey: .source)
    }
    try c.encode(target.machineKey, forKey: .machineKey)
    try c.encode(target.harness, forKey: .harness)
  }
}

// MARK: - API connection formats & wire models

/// Supported API wire formats matching `API_FORMATS` in
/// `apps/desktop/src/shared/apiConnections.ts` / `apiConnection.ts`.
enum ApiConnectionFormat: String, CaseIterable, Identifiable, Codable, Hashable, Sendable {
  case chat = "chat"
  case responses = "responses"
  case anthropic = "anthropic"
  case gemini = "gemini"
  case azureChat = "azure-chat"
  case azureResponses = "azure-responses"
  case ollama = "ollama"
  case lmstudio = "lmstudio"

  var id: String { rawValue }

  var label: String {
    switch self {
    case .chat: return "OpenAI-compatible · Chat Completions"
    case .responses: return "OpenAI · Responses"
    case .anthropic: return "Anthropic · Messages"
    case .gemini: return "Google Gemini"
    case .azureChat: return "Azure OpenAI · Chat Completions"
    case .azureResponses: return "Azure OpenAI · Responses"
    case .ollama: return "Ollama"
    case .lmstudio: return "LM Studio"
    }
  }

  var shortLabel: String {
    switch self {
    case .chat: return "OpenAI Chat"
    case .responses: return "OpenAI Responses"
    case .anthropic: return "Anthropic"
    case .gemini: return "Gemini"
    case .azureChat: return "Azure Chat"
    case .azureResponses: return "Azure Responses"
    case .ollama: return "Ollama"
    case .lmstudio: return "LM Studio"
    }
  }

  var exampleBaseUrl: String {
    switch self {
    case .chat: return "https://api.example.com/v1"
    case .responses: return "https://api.openai.com/v1"
    case .anthropic: return "https://api.anthropic.com/v1"
    case .gemini: return "https://generativelanguage.googleapis.com/v1beta"
    case .azureChat, .azureResponses: return "https://your-resource.openai.azure.com/openai/v1"
    case .ollama: return "http://localhost:11434/v1"
    case .lmstudio: return "http://localhost:1234/v1"
    }
  }

  /// Auto-filled base URL when switching formats if the field is empty or still
  /// holds the previous format's example URL. Placeholder templates stay blank.
  var prefillBaseUrl: String {
    let example = exampleBaseUrl
    if example.contains("example.com") || example.contains("your-resource") {
      return ""
    }
    return example
  }

  var isAzure: Bool {
    self == .azureChat || self == .azureResponses
  }

  var isLocalDefault: Bool {
    self == .ollama || self == .lmstudio
  }

  var symbol: String {
    switch self {
    case .chat, .responses: return "sparkles"
    case .anthropic: return "waveform.path.ecg"
    case .gemini: return "diamond.fill"
    case .azureChat, .azureResponses: return "cloud.fill"
    case .ollama, .lmstudio: return "laptopcomputer"
    }
  }

  var accentHex: UInt32 {
    switch self {
    case .chat: return 0x10A37F
    case .responses: return 0x5866F5
    case .anthropic: return 0xD97757
    case .gemini: return 0x4285F4
    case .azureChat, .azureResponses: return 0x0EA5E9
    case .ollama, .lmstudio: return 0x2BC2B2
    }
  }
}

/// A relay-issued reference to one generation of an account key. It may be
/// used only at the provider's fixed address (shared/nativeKeyLink.ts).
struct NativeKeyRef: Codable, Hashable, Sendable {
  let provider: String
  let credentialId: String
  let revision: String

  var nativeHarness: ConnectionHarness? {
    NativeApiKeyProvider(rawValue: provider).flatMap { ConnectionHarness(rawValue: $0.settingsProviderId) }
  }

  private var endpoint: (format: String, baseUrl: String)? {
    switch provider {
    case "openai": return ("responses", "https://api.openai.com/v1")
    case "anthropic": return ("anthropic", "https://api.anthropic.com/v1")
    case "antigravity-gemini": return ("gemini", "https://generativelanguage.googleapis.com/v1beta")
    case "openrouter": return ("chat", "https://openrouter.ai/api/v1")
    default: return nil
    }
  }

  var format: String { endpoint?.format ?? "" }
  var baseUrl: String { endpoint?.baseUrl ?? "" }
  var isValid: Bool {
    guard endpoint != nil, revision.range(of: #"\A[a-f0-9]{64}\z"#, options: .regularExpression) != nil else { return false }
    if credentialId == "default" { return true }
    return provider == "openrouter" && ![".", "..", "default", "ade-cloud"].contains(credentialId.lowercased())
      && credentialId.range(of: #"\A[A-Za-z0-9._-]{1,128}\z"#, options: .regularExpression) != nil
  }
}

struct NativeKeySource: Codable, Hashable, Identifiable {
  let nativeKeyRef: NativeKeyRef
  let whereScope: IntegrationWhereScope
  var id: String { "key:\(nativeKeyRef.provider):\(nativeKeyRef.credentialId)" }

  private enum CodingKeys: String, CodingKey {
    case nativeKeyRef
    case whereScope = "where"
  }

  func draft(id: String, name: String, harnesses: [ConnectionHarness]) -> ApiConnectionDraft {
    ApiConnectionDraft(id: id, name: name, format: nativeKeyRef.format, baseUrl: nativeKeyRef.baseUrl,
                       whereScope: whereScope, key: "", headers: [], harnesses: harnesses, nativeKeyRef: nativeKeyRef)
  }
}

/// JSON object keyed by "claude" and "codex". A missing list is unknown.
/// An empty list means the provider returned no models for that harness.
typealias ModelsByHarness = [String: [String]]

struct ApiConnectionModelCatalog: Decodable, Equatable, Sendable {
  let models: [String]
  let modelsByHarness: ModelsByHarness?

  /// Each client list independently narrows the models saved by the person.
  /// An explicitly empty result must survive even when every ID is removed.
  static func selected(_ hints: ModelsByHarness?, models: [String]) -> ModelsByHarness? {
    guard let hints else { return nil }
    let selected = Set(models.map { Data($0.utf8) })
    let filtered = hints.filter { $0.key == "claude" || $0.key == "codex" }.mapValues { ids in
      var remaining = selected
      return ids.filter { remaining.remove(Data($0.utf8)) != nil }
    }
    return filtered.isEmpty ? nil : filtered
  }

  /// The relay combines the authenticated OpenRouter catalogs. Never replace
  /// a missing client lookup with the unfiltered list or a previous draft.
  func discovered(for draft: ApiConnectionDraft) throws -> Self {
    let harnesses = draft.harnesses ?? [.opencode]
    let openRouter = ApiConnectionItem.isOpenRouter(
      ApiConnectionItem.normalizedBase(draft.baseUrl, format: draft.format), format: draft.format
    )
    let clients = harnesses.filter { $0 == .claude || $0 == .codex }.map(\.rawValue)
    if openRouter && clients.contains(where: { modelsByHarness?[$0] == nil }) {
      throw CloudServerClient.Failure.server(502, message: "OpenRouter didn’t return the model list for each selected agent. Refresh the list.")
    }
    let hints = modelsByHarness?.filter { clients.contains($0.key) }
    let includesGeneral = !openRouter || harnesses.contains(.opencode) || harnesses.contains(.copilot)
    var seen = Set<Data>()
    var union: [String] = []
    // Retain the relay's order, even if the same model occurs in both lists.
    let clientModels = clients.flatMap { hints?[$0] ?? [] }
    let allowed = Set(clientModels.map { Data($0.utf8) })
    for id in models + clientModels {
      guard ApiConnectionValidation.isValidModelId(id) else { throw CloudServerClient.Failure.unreadable }
      let bytes = Data(id.utf8)
      if (includesGeneral || allowed.contains(bytes)), seen.insert(bytes).inserted { union.append(id) }
    }
    guard union.count <= ApiConnectionValidation.maxModelsCount else { throw CloudServerClient.Failure.unreadable }
    return Self(models: union, modelsByHarness: Self.selected(hints, models: union))
  }
}

/// One saved API connection returned by `GET /cloud/api-connections` or
/// `PUT /cloud/api-connections`. Secrets are never returned by the server.
struct ApiConnectionItem: Codable, Equatable, Identifiable, Hashable {
  let id: String
  let name: String
  let format: String
  let baseUrl: String
  let whereScope: IntegrationWhereScope
  let models: [String]
  /// The names a person gave some of `models`, by model ID.
  let modelNicknames: [String: String]
  let keyTail: String?
  let headerNames: [String]
  let testedModel: String?
  let revision: String?
  let harnesses: [ConnectionHarness]?
  let nativeKeyRef: NativeKeyRef?
  let modelsByHarness: ModelsByHarness?
  let openCodeConsole: Bool?

  /// Links and Console keys always require an explicit opt-in. Only ordinary
  /// connections can predate the harness list. An explicit [] means off.
  var effectiveHarnesses: [ConnectionHarness] {
    harnesses ?? (nativeKeyRef == nil && openCodeConsole == nil ? [.opencode] : [])
  }
  var connectionId: String { "api:\(id)" }
  var selection: ConnectionSelection { ConnectionSelection(source: sourceId, id: connectionId, keyVersion: revision) }

  /// A single Console key can list both plans. Select by the full registry
  /// ID the person chose. Never infer a plan from the endpoint or key name.
  func selection(for modelId: String) -> ConnectionSelection? {
    guard models.contains(where: { $0.utf8.elementsEqual(modelId.utf8) }) else { return nil }
    guard openCodeConsole == true else { return selection }
    guard let source = ApiConnectionValidation.openCodeConsoleModelSource(modelId), let revision else { return nil }
    return ConnectionSelection(source: source, id: connectionId, keyVersion: revision)
  }

  var knownFormat: ApiConnectionFormat? {
    ApiConnectionFormat(rawValue: format)
  }

  var formatShortLabel: String {
    knownFormat?.shortLabel ?? format
  }

  var formatLabel: String {
    knownFormat?.label ?? format
  }

  /// The saved key passed its test (`hasTestedApiKey` on the server).
  var keyTested: Bool { openCodeConsole != true && testedModel != nil && keyTail != nil }

  /// A model's name in the picker: its nickname, else the connection and its ID.
  func displayName(forModel model: String) -> String {
    nonEmptyTrimmed(modelNicknames[model]) ?? "\(name) · \(model)"
  }

  var displayHost: String? {
    URLComponents(string: baseUrl)?.host.flatMap { nonEmptyTrimmed($0) }
  }

  private enum CodingKeys: String, CodingKey {
    case id, name, format, baseUrl
    case whereScope = "where"
    case models, modelNicknames, keyTail, headerNames, testedModel, revision, harnesses, nativeKeyRef, modelsByHarness, openCodeConsole
  }

  init(
    id: String,
    name: String,
    format: String,
    baseUrl: String,
    whereScope: IntegrationWhereScope,
    models: [String],
    modelNicknames: [String: String] = [:],
    keyTail: String? = nil,
    headerNames: [String] = [],
    testedModel: String? = nil,
    revision: String? = nil,
    harnesses: [ConnectionHarness]? = nil,
    nativeKeyRef: NativeKeyRef? = nil,
    modelsByHarness: ModelsByHarness? = nil,
    openCodeConsole: Bool? = nil
  ) {
    self.id = id
    self.name = name
    self.format = format
    self.baseUrl = baseUrl
    self.whereScope = whereScope
    self.models = models
    self.modelNicknames = modelNicknames
    self.keyTail = keyTail
    self.headerNames = headerNames
    self.testedModel = testedModel
    self.revision = revision
    self.harnesses = harnesses
    self.nativeKeyRef = nativeKeyRef
    self.modelsByHarness = modelsByHarness
    self.openCodeConsole = openCodeConsole
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(String.self, forKey: .id)
    name = try c.decode(String.self, forKey: .name)
    format = try c.decode(String.self, forKey: .format)
    baseUrl = try c.decode(String.self, forKey: .baseUrl)
    whereScope = try c.decode(IntegrationWhereScope.self, forKey: .whereScope)
    models = (try? c.decodeIfPresent([String].self, forKey: .models)) ?? []
    modelNicknames = (try? c.decodeIfPresent([String: String].self, forKey: .modelNicknames)) ?? [:]
    keyTail = ((try? c.decodeIfPresent(String.self, forKey: .keyTail)) ?? nil).flatMap(nonEmptyTrimmed)
    headerNames = (try? c.decodeIfPresent([String].self, forKey: .headerNames)) ?? []
    testedModel = ((try? c.decodeIfPresent(String.self, forKey: .testedModel)) ?? nil).flatMap(nonEmptyTrimmed)
    revision = try c.decodeIfPresent(String.self, forKey: .revision)
    if let revision, !ApiConnectionValidation.isRowRevision(revision) {
      throw DecodingError.dataCorruptedError(forKey: .revision, in: c, debugDescription: "Invalid API connection revision")
    }
    harnesses = c.contains(.harnesses) ? try c.decode([ConnectionHarness].self, forKey: .harnesses) : nil
    nativeKeyRef = try c.decodeIfPresent(NativeKeyRef.self, forKey: .nativeKeyRef)
    modelsByHarness = try c.decodeIfPresent(ModelsByHarness.self, forKey: .modelsByHarness)
    openCodeConsole = c.contains(.openCodeConsole) ? try c.decode(Bool.self, forKey: .openCodeConsole) : nil
    if openCodeConsole == false {
      throw DecodingError.dataCorruptedError(forKey: .openCodeConsole, in: c, debugDescription: "Invalid Console key marker")
    }
  }
}

// MARK: - API source and direct compatibility (shared/connectionCompatibility.ts)

extension ApiConnectionItem {
  /// Match the address the adapter actually uses. In particular a custom
  /// path on a known host cannot acquire OpenRouter's extra capabilities.
  private var normalizedBase: String? { Self.normalizedBase(baseUrl, format: format) }

  fileprivate static func normalizedBase(_ baseUrl: String, format: String) -> String? {
    guard let format = ApiConnectionFormat(rawValue: format), let address = ApiConnectionValidation.parseBaseURL(baseUrl),
          var parts = URLComponents(url: address.url, resolvingAgainstBaseURL: false) else { return nil }
    parts.scheme = address.isHTTPS ? "https" : "http"
    parts.host = parts.host?.lowercased()
    if parts.port == (address.isHTTPS ? 443 : 80) { parts.port = nil }
    var path = parts.percentEncodedPath
    while path.hasSuffix("/") { path.removeLast() }
    switch format {
    case .anthropic, .gemini:
      if path.range(of: #"/v\d+[a-z0-9]*\z"#, options: [.regularExpression, .caseInsensitive]) == nil {
        path += format == .gemini ? "/v1beta" : "/v1"
      }
    case .azureChat, .azureResponses:
      if path.isEmpty { path = "/openai/v1" }
      if path.lowercased().hasSuffix("/openai") { path += "/v1" }
    default:
      if path.isEmpty { path = "/v1" }
    }
    parts.percentEncodedPath = path
    return parts.string
  }

  fileprivate static func isOpenRouter(_ base: String?, format: String) -> Bool {
    base == "https://openrouter.ai/api/v1" && ["chat", "responses", "anthropic"].contains(format)
  }

  // Copilot adds /openai/v1 to the resource origin. Match the exact desktop rule.
  private static func isAzureResource(_ base: String) -> Bool {
    base.range(
      of: #"^https://[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.openai\.azure\.com/openai/v1\z"#,
      options: .regularExpression
    ) != nil
  }

  private var source: (id: String, label: String) {
    let custom = ("custom:\(id)", name)
    guard let base = normalizedBase else { return custom }
    if Self.isOpenRouter(base, format: format) { return ("openrouter", "OpenRouter") }
    switch base {
    case "https://api.openai.com/v1": return ("openai", "OpenAI")
    case "https://api.anthropic.com/v1": return ("anthropic", "Anthropic")
    case "https://generativelanguage.googleapis.com/v1",
         "https://generativelanguage.googleapis.com/v1beta",
         "https://generativelanguage.googleapis.com/v1beta/openai": return ("antigravity-gemini", "Gemini")
    case "https://api.deepseek.com/v1", "https://api.deepseek.com/anthropic/v1": return ("deepseek", "DeepSeek")
    case "https://api.x.ai/v1": return ("xai", "xAI")
    case "https://api.groq.com/openai/v1": return ("groq", "Groq")
    case "https://api.mistral.ai/v1": return ("mistral", "Mistral")
    case "https://api.together.xyz/v1": return ("together", "Together AI")
    case "https://api.moonshot.ai/v1", "https://api.moonshot.ai/anthropic/v1": return ("moonshotai", "Moonshot AI")
    default:
      if knownFormat?.isAzure == true, Self.isAzureResource(base) {
        return ("azure", "Azure OpenAI")
      }
      if ApiConnectionValidation.parseBaseURL(baseUrl)?.isLoopback == true {
        if knownFormat == .ollama { return ("ollama", "Ollama") }
        if knownFormat == .lmstudio { return ("lmstudio", "LM Studio") }
      }
      return custom
    }
  }

  var sourceId: String { source.id }
  var sourceLabel: String { source.label }

  /// Compatibility only. Settings needs this answer before a harness is enabled.
  func directConnectionReason(_ harness: ConnectionHarness, mode: String = "chat", model: String? = nil) -> String? {
    if openCodeConsole == true {
      guard harness == .opencode, harnesses == [.opencode], format == "chat",
            baseUrl == ApiConnectionValidation.openCodeConsoleBaseURL, nativeKeyRef == nil,
            modelsByHarness == nil, headerNames.isEmpty, nonEmptyTrimmed(keyTail) != nil else {
        return "Use this Console key only with its saved OpenCode plan."
      }
      if let model, selection(for: model) == nil { return "Choose a paid Zen or Go model saved on this key." }
      return nil
    }
    if harness == .copilot && mode != "chat" { return "Copilot can use external API keys only in chat." }
    if harness == .antigravity { return "Google login or Gemini key only" }
    if let ref = nativeKeyRef {
      guard ref.isValid, format == ref.format, baseUrl == ref.baseUrl, headerNames.isEmpty else {
        return "This saved key has changed. Link it again."
      }
      if ref.nativeHarness == harness { return "Use the original key in \(harness.label)." }
    }
    guard let base = normalizedBase else { return "Check the API format and base URL." }
    if let model, !ApiConnectionValidation.isValidModelId(model) || !models.contains(where: { $0.utf8.elementsEqual(model.utf8) }) {
      return "Choose a model saved on this connection."
    }
    if let model, harness == .claude || harness == .codex, let listed = modelsByHarness?[harness.rawValue],
       !listed.contains(where: { $0.utf8.elementsEqual(model.utf8) }) {
      return "The provider doesn’t list this model for this agent. Refresh the list or choose another model."
    }
    if harness == .opencode { return nil }
    guard headerNames.isEmpty else { return "Only OpenCode can send this connection’s custom headers." }
    guard nativeKeyRef != nil || nonEmptyTrimmed(keyTail) != nil else { return "Enter an API key to use this agent." }
    if Self.isOpenRouter(base, format: format) { return nil }
    if harness == .codex {
      return knownFormat == .responses ? nil : "Codex requires the OpenAI Responses API."
    }
    if harness == .copilot {
      if knownFormat?.isAzure == true {
        return Self.isAzureResource(base) ? nil : "Use https://<resource>.openai.azure.com/openai/v1 for Copilot or choose OpenCode for this endpoint."
      }
      if ["chat", "responses", "ollama", "lmstudio"].contains(format) { return nil }
      if knownFormat != .anthropic { return "Copilot requires Chat Completions, Responses or Anthropic Messages." }
    }
    guard knownFormat == .anthropic else { return "Claude Code requires the Anthropic Messages API." }
    return base.hasSuffix("/v1") ? nil : "Use an Anthropic Messages URL ending in /v1."
  }

  /// A picker must also check the target's preferences and the saved revision
  /// against the original choice when restoring a draft.
  func route(
    for target: ConnectionTarget, model: String, mode: String = "chat",
    keptSeparate: Bool = false, nativeKeys: [NativeKeySource] = []
  ) -> ConnectionRoute? {
    if let ref = nativeKeyRef {
      guard nativeKeys.contains(where: {
        $0.nativeKeyRef == ref && $0.whereScope.allowsMachine(target.machineKey, keptSeparate: keptSeparate)
      }) else { return nil }
    }
    guard mode == "chat" || mode == "cli", !target.machineKey.isEmpty,
          effectiveHarnesses.contains(target.harness),
          whereScope.allowsMachine(target.machineKey, keptSeparate: keptSeparate),
          !target.isCloud || ApiConnectionValidation.parseBaseURL(baseUrl)?.canCheckOnServer == true,
          directConnectionReason(target.harness, mode: mode, model: model) == nil,
          let revision else { return nil }
    return ConnectionRoute(harness: target.harness, id: id, revision: revision, model: model,
                           openCodeConsole: openCodeConsole == true)
  }
}

/// Validate a frozen choice against the *destination* and the exact wire
/// fields. Only new starts call this. A running chat keeps its own sign-in.
struct NewChatConnectionLaunch: Equatable {
  let provider: String
  let modelId: String
  let cli: Bool
  let presetId: String?
  let instanceId: String?
  let credentialId: String?
  let cloudKeyVersion: String?
  let disableAutomaticApiKey: Bool
  let choice: NewChatConnectionChoice?

  func issue(
    machineKey: String?, keptSeparate: Bool, connections: [ApiConnectionItem],
    preferences: ConnectionPreferences, loaded: Bool, cloudSignIns: CloudAccountSignIns?,
    cloudPlanOn: Bool? = nil, signedIn: Bool = false, nativeKeys: [NativeKeySource] = []
  ) -> String? {
    let mismatch = "The selected account, key or computer changed. Choose the connection again."
    let direct = ConnectionRoute.isConnectionRoute(presetId)
    if !direct, nonEmptyTrimmed(presetId) != nil {
      // Ordinary Agent presets keep their own sign-in rules.
      return choice == nil && cloudKeyVersion == nil ? nil : mismatch
    }
    guard let harness = ConnectionHarness(rawValue: provider) else {
      if provider == "grok" {
        guard choice == nil, !direct, instanceId == nil else { return mismatch }
        let isCloud = machineKey == IntegrationWhereScope.cloudKey
        if credentialId == nil, let rawVersion = cloudKeyVersion {
          guard isCloud, !cli, !disableAutomaticApiKey,
                let reviewed = CloudKeyVersion(rawVersion),
                cloudSignIns?.launchKeyState("grok") == .automatic,
                cloudSignIns?.launchKeyVersion("grok") == reviewed else { return mismatch }
          return nil
        }
        if let credentialId {
          guard credentialId == "default" else { return cloudKeyVersion == nil ? nil : mismatch }
          if isCloud || cloudKeyVersion != nil {
            guard isCloud, !cli, !disableAutomaticApiKey,
                  let version = CloudKeyVersion(cloudKeyVersion),
                  cloudSignIns?.launchKeyVersion("grok") == version else { return mismatch }
          }
          return nil
        }
        if isCloud && !cli && !disableAutomaticApiKey { return mismatch }
        return nil
      }
      return choice == nil && !direct && cloudKeyVersion == nil ? nil : mismatch
    }
    let target = ConnectionTarget(machineKey: machineKey ?? "", harness: harness)
    let selection = choice?.selection
    let registry = harness == .opencode && modelId.hasPrefix("opencode/daex-")
    // A previously chosen paid default is irrelevant to a free model.
    if harness == .opencode, presetId == nil, workIsFreeModel(modelId) {
      return choice == nil && instanceId == nil && credentialId == nil && cloudKeyVersion == nil ? nil : mismatch
    }
    if let choice, choice.target != target || target.machineKey.isEmpty || !choice.selection.valid(for: harness) {
      return mismatch
    }
    let native = choice?.openCodeSelection
    let localLogin = native?.id.hasPrefix("account:") == true && !target.isCloud
    if (signedIn || direct || registry || (choice != nil && !localLogin)) && !loaded {
      return "Refresh your accounts and API keys before starting this chat."
    }
    func off(_ id: String) -> String? {
      preferences.isEnabled(target, id: id) ? nil : "This connection is off for new \(harness.label) chats here."
    }
    if let native {
      guard harness == .opencode, presetId == nil, credentialId == nil, instanceId == nil,
            cloudKeyVersion == nil, native.acceptsOpenCodeModel(modelId),
            choice?.connectionKeyVersion == native.keyVersion else { return mismatch }
      if native.id.hasPrefix("account:") {
        guard localLogin else { return "Choose a sign-in available on this computer or a Console key." }
      } else {
        guard let row = connections.first(where: { $0.connectionId == native.id }),
              row.openCodeConsole == true, row.selection(for: modelId)?.matches(native) == true,
              let route = row.route(for: target, model: modelId, mode: cli ? "cli" : "chat", keptSeparate: keptSeparate),
              route.modelId.utf8.elementsEqual(modelId.utf8) else { return mismatch }
      }
      return off(native.id)
    }
    if harness == .opencode && !registry {
      let targetPreferences = preferences.targets.first { $0.target == target }
      if selection != nil || ApiConnectionValidation.openCodeConsoleModelSource(modelId) != nil
          || (credentialId == nil && (targetPreferences?.defaultSelection != nil
            || targetPreferences?.disabled.contains(where: { $0.hasPrefix("account:") }) == true)) {
        return "Choose the OpenCode sign-in or Console plan and model together."
      }
    }
    if direct || registry {
      guard instanceId == nil, credentialId == nil, cloudKeyVersion == nil else { return mismatch }
      let id: String
      let rawModel: String
      if direct {
        guard let route = ConnectionRoute(presetId: presetId), route.harness == harness,
              route.model.utf8.elementsEqual(modelId.utf8) else { return mismatch }
        id = route.id
        rawModel = route.model
      } else {
        // The registry model ID alone cannot distinguish a replaced key.
        guard choice?.connectionKeyVersion != nil, let parts = openCodeRegistryParts(modelId),
              parts.source.hasPrefix("daex-") else { return mismatch }
        id = String(parts.source.dropFirst(5))
        rawModel = parts.modelId
      }
      guard let item = connections.first(where: { $0.id == id }),
            item.openCodeConsole != true,
            selection?.matches(item.selection) == true,
            let route = item.route(for: target, model: rawModel, mode: cli ? "cli" : "chat",
                                   keptSeparate: keptSeparate, nativeKeys: nativeKeys),
            route.presetId == presetId, route.modelId.utf8.elementsEqual(modelId.utf8) else { return mismatch }
      return off(item.connectionId)
    }
    guard selection?.id.hasPrefix("api:") != true, instanceId == nil || credentialId == nil else { return mismatch }
    if harness == .copilot {
      // A bare start can use the login fallback. A GitHub pick must explicitly
      // disallow it, including for CLI and for a saved GitHub default.
      guard credentialId == nil, cloudKeyVersion == nil, instanceId == nil else { return mismatch }
      if let login = selection ?? preferences.preferred(target) {
        guard login == .account(.copilot, instanceId: harness.accountSource), disableAutomaticApiKey else { return mismatch }
      }
      return off("account:\(harness.accountSource)")
    }
    if credentialId == nil, cloudKeyVersion != nil || selection?.id.hasPrefix("key:") == true {
      guard target.isCloud, !cli, instanceId == nil, !disableAutomaticApiKey,
            let native = harness.nativeKeyProvider,
            let reviewed = CloudKeyVersion(cloudKeyVersion),
            cloudSignIns?.launchKeyState(provider) == .automatic,
            cloudSignIns?.launchKeyVersion(provider) == reviewed else { return mismatch }
      // A bare automatic start has no Settings default. If one exists it
      // must name exactly the same payer and revision as the frozen choice.
      let key = ConnectionSelection.key(native, keyVersion: reviewed.value)
      guard selection?.matches(key) == true,
            preferences.preferred(target)?.matches(key) != false else { return mismatch }
      return off(key.id)
    }
    if let credentialId {
      guard let native = harness.nativeKeyProvider, credentialId == "default" else {
        // Existing catalog credentials (including Pi and OpenCode) are not
        // native account slots and must never be reinterpreted as one.
        return choice == nil && cloudKeyVersion == nil ? nil : mismatch
      }
      let key = ConnectionSelection.key(native, keyVersion: cloudKeyVersion)
      if let selection, selection.id != key.id || selection.keyVersion == nil { return mismatch }
      if target.isCloud || cloudKeyVersion != nil {
        guard target.isCloud, !disableAutomaticApiKey,
              let version = CloudKeyVersion(cloudKeyVersion), cloudSignIns?.launchKeyVersion(provider) == version,
              selection?.matches(key) != false else { return mismatch }
        if cli && harness == .antigravity { return "Use a Gemini API key in chat on \(Brand.cloudName)." }
      } else if signedIn && choice?.connectionKeyVersion == nil {
        return mismatch
      }
      return off(key.id)
    }
    if instanceId == nil, selection == nil, let saved = preferences.preferred(target) {
      if let blocked = off(saved.id) { return blocked }
      // A draft that predates the picker has no version or route to compare.
      if !saved.id.hasPrefix("account:") { return mismatch }
    }
    if let instanceId {
      let account = ConnectionSelection.account(harness, instanceId: instanceId)
      guard nonEmptyTrimmed(instanceId) == instanceId, selection?.matches(account) != false else { return mismatch }
      if let blocked = off(account.id) { return blocked }
    } else if let selection {
      guard harness != .claude, harness != .codex, selection.keyVersion == nil,
            selection.id == "account:\(harness.accountSource)" else { return mismatch }
      if let blocked = off(selection.id) { return blocked }
    } else if harness == .antigravity {
      if let blocked = off("account:\(harness.accountSource)") { return blocked }
    }
    // Antigravity signs in to Google on the destination computer, including
    // a Cloud computer. Gemini key launches pass the separate checks above.
    if target.isCloud && !cli && harness == .antigravity && !disableAutomaticApiKey { return mismatch }
    if target.isCloud && !cli && (harness == .codex || harness == .claude),
       !(cloudPlanOn ?? (cloudSignIns?.planOn(harness.rawValue) == true)) {
      return "Subscriptions on \(Brand.cloudName) require a CLI session. Choose an API key for chat."
    }
    return nil
  }
}

struct ApiConnectionHeaderDraft: Codable, Equatable, Hashable, Sendable {
  var name: String
  var value: String
}

/// Wire draft sent to `/cloud/api-connections`, `/models`, and `/test`.
/// A create uses one stable UUID through retries. Edits keep the original ID.
struct ApiConnectionDraft: Encodable, Equatable {
  var id: String?
  var name: String
  var format: String
  var baseUrl: String
  var whereScope: IntegrationWhereScope
  var key: String
  var headers: [ApiConnectionHeaderDraft]
  var harnesses: [ConnectionHarness]? = nil
  var nativeKeyRef: NativeKeyRef? = nil
  var openCodeConsole: Bool? = nil

  private enum CodingKeys: String, CodingKey {
    case id, name, format, baseUrl
    case whereScope = "where"
    case key, headers, harnesses, nativeKeyRef, openCodeConsole
  }

  func encode(to encoder: Encoder) throws {
    if let id, !ConnectionRoute.validId(id) {
      throw CloudServerClient.Failure.server(400, message: "Check the saved key’s ID.")
    }
    if let harnesses, Set(harnesses).count != harnesses.count {
      throw CloudServerClient.Failure.server(400, message: "Choose each agent only once.")
    }
    if let openCodeConsole {
      let secret = key.trimmingCharacters(in: .whitespacesAndNewlines)
      guard openCodeConsole, baseUrl == ApiConnectionValidation.openCodeConsoleBaseURL, format == "chat",
            harnesses == [.opencode], nativeKeyRef == nil, headers.isEmpty,
            !secret.isEmpty || nonEmptyTrimmed(id) != nil, secret.utf8.allSatisfy({ (33...126).contains($0) }) else {
        throw CloudServerClient.Failure.server(400, message: "Check the OpenCode Console key and its settings.")
      }
    }
    if let ref = nativeKeyRef {
      guard ref.isValid, ref.format == format, ref.baseUrl == baseUrl, key.isEmpty, headers.isEmpty,
            let harnesses, !harnesses.contains(where: { $0 == ref.nativeHarness }) else {
        throw CloudServerClient.Failure.server(400, message: "Check the saved key and its agents.")
      }
    }
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encodeIfPresent(id, forKey: .id)
    try c.encode(name, forKey: .name)
    try c.encode(format, forKey: .format)
    try c.encode(baseUrl, forKey: .baseUrl)
    try c.encode(whereScope, forKey: .whereScope)
    try c.encode(key, forKey: .key)
    try c.encode(headers, forKey: .headers)
    try c.encodeIfPresent(harnesses, forKey: .harnesses)
    try c.encodeIfPresent(nativeKeyRef, forKey: .nativeKeyRef)
    try c.encodeIfPresent(openCodeConsole, forKey: .openCodeConsole)
  }
}

// MARK: - Validation & address classification

enum ApiConnectionValidation {
  // "absent" is a create precondition, never the version of a saved key.
  // Echo a row revision unchanged in the save body and the If-Match header.
  static func isRowRevision(_ value: String) -> Bool {
    value != "absent" && nonEmptyTrimmed(value) == value && !value.contains(where: \.isNewline)
  }

  static let openCodeConsoleBaseURL = "https://opencode.ai/inference/openai/v1"

  /// Only Zen offers anonymous models. A Go listing always needs a Console key.
  static func openCodeConsoleModelSource(_ id: String) -> String? {
    guard id.utf16.count <= 300, let parts = openCodeRegistryParts(id),
          parts.source == "opencode" || parts.source == "opencode-go",
          isValidModelId(parts.modelId) else { return nil }
    let raw = parts.modelId.lowercased()
    if parts.source == "opencode" && (raw == "big-pickle" || raw.hasSuffix("-free")) { return nil }
    return parts.source
  }

  struct ParsedAddress: Equatable, Sendable {
    let url: URL
    let host: String
    let isHTTPS: Bool
    /// Strictly `localhost`, `127.0.0.1`, or `::1`.
    let isLoopback: Bool
    /// Loopback or private/LAN/link-local address unreachable from the public internet.
    let isPrivate: Bool

    /// Public HTTPS endpoints can be queried/tested directly by the account server
    /// without waking any computer.
    var canCheckOnServer: Bool {
      isHTTPS && !isPrivate
    }
  }

  static let reservedHeaderNames: Set<String> = [
    "host", "connection", "content-length", "transfer-encoding", "upgrade", "te",
    "proxy-authorization", "proxy-connection", "keep-alive", "trailer", "content-type",
    "cookie", "origin", "forwarded", "expect", "__proto__", "prototype", "constructor",
  ]

  static let reservedHeaderPrefixes: [String] = [
    "cf-", "x-forwarded-", "proxy-", "x-ade-", "x-daex-", "sec-",
  ]

  static let maxNameLength = 100
  static let maxBaseUrlLength = 1024
  static let maxKeyLength = 8192
  static let maxHeadersCount = 16
  static let maxHeaderNameLength = 100
  static let maxHeaderValueLength = 4096
  static let maxModelIdLength = 200
  /// UTF-16 units, as the server counts them.
  static let maxNicknameLength = 80
  // Matches encodeURIComponent and Cloud's 300-character registry ID ceiling.
  private static let unescapedModelCharacters = CharacterSet(charactersIn:
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")
  static let maxModelsCount = 5000

  private static let forbiddenPathSuffixes = [
    "/chat/completions",
    "/responses",
    "/messages",
    "/models",
  ]

  private static let forbiddenPublicHostSuffixes = [
    "localhost", "local", "internal", "intranet", "lan", "home", "arpa",
    "localdomain", "onion", "invalid",
  ]

  static func stripIPv6Brackets(_ host: String) -> String {
    var s = host.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if s.hasPrefix("[") && s.hasSuffix("]") && s.count >= 2 {
      s = String(s.dropFirst().dropLast())
    }
    return s
  }

  static func isLoopbackHost(_ rawHost: String) -> Bool {
    let host = stripIPv6Brackets(rawHost)
    return host == "localhost" || host == "127.0.0.1" || host == "::1"
  }

  /// Mirrors `apiBase` public DNS check in `apps/desktop/src/shared/apiConnections.ts`:
  /// multi-label DNS name ending in an alphabetic TLD, excluding internal/reserved suffixes.
  static func isPublicDNSHost(_ rawHost: String) -> Bool {
    let host = stripIPv6Brackets(rawHost)
    guard !host.isEmpty else { return false }
    let labels = host.split(separator: ".", omittingEmptySubsequences: false)
    guard labels.count >= 2 else { return false }
    for label in labels {
      guard !label.isEmpty,
            label.unicodeScalars.allSatisfy({
              ($0 >= "a" && $0 <= "z") || ($0 >= "0" && $0 <= "9") || $0 == "-"
            })
      else { return false }
    }
    guard let tld = labels.last, tld.count >= 2,
          let first = tld.unicodeScalars.first, first >= "a" && first <= "z"
    else { return false }
    for suffix in forbiddenPublicHostSuffixes {
      if host == suffix || host.hasSuffix(".\(suffix)") {
        return false
      }
    }
    return true
  }

  static func containsControlCharacters(_ value: String) -> Bool {
    value.unicodeScalars.contains { scalar in
      scalar.properties.generalCategory == .control
    }
  }

  static func normalizedBaseUrlString(_ raw: String) -> String {
    var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    while s.hasSuffix("/") { s.removeLast() }
    return s
  }

  /// Parses and validates the base URL against DAEX's shared `apiBase` rules:
  /// - Length <= 1024, no whitespace, control chars, `?`, `#`, or `\`.
  /// - No embedded credentials or trailing request path (`/chat/completions`, `/responses`, `/messages`, `/models`).
  /// - Loopback (`localhost`, `127.0.0.1`, `[::1]`): `http://` or `https://`.
  /// - Non-loopback: `https://` with a public DNS hostname only.
  static func parseBaseURL(_ raw: String) -> ParsedAddress? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty,
          trimmed.count <= maxBaseUrlLength,
          !containsControlCharacters(trimmed),
          !trimmed.contains("?"),
          !trimmed.contains("#"),
          !trimmed.contains("\\"),
          !trimmed.contains(where: \.isWhitespace),
          let components = URLComponents(string: trimmed),
          let scheme = components.scheme?.lowercased(),
          components.user == nil,
          components.password == nil,
          components.query == nil,
          components.percentEncodedQuery == nil,
          components.fragment == nil,
          let host = components.host,
          !host.isEmpty,
          let url = components.url
    else { return nil }

    var normalizedPath = components.path.lowercased()
    while normalizedPath.hasSuffix("/") { normalizedPath.removeLast() }
    if forbiddenPathSuffixes.contains(where: { normalizedPath.hasSuffix($0) })
      || normalizedPath.hasSuffix(":generatecontent") || normalizedPath.hasSuffix(":streamgeneratecontent") {
      return nil
    }

    let loopback = isLoopbackHost(host)
    let isHTTPS = scheme == "https"
    if loopback {
      guard isHTTPS || scheme == "http" else { return nil }
      return ParsedAddress(
        url: url,
        host: stripIPv6Brackets(host),
        isHTTPS: isHTTPS,
        isLoopback: true,
        isPrivate: true
      )
    }

    guard isHTTPS, isPublicDNSHost(host) else { return nil }
    return ParsedAddress(
      url: url,
      host: stripIPv6Brackets(host),
      isHTTPS: true,
      isLoopback: false,
      isPrivate: false
    )
  }

  static func isValidHeaderName(_ raw: String) -> Bool {
    let name = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !name.isEmpty, name.count <= maxHeaderNameLength else { return false }
    return name.unicodeScalars.allSatisfy { scalar in
      (scalar >= "a" && scalar <= "z")
        || (scalar >= "A" && scalar <= "Z")
        || (scalar >= "0" && scalar <= "9")
        || scalar == "-" || scalar == "_"
    }
  }

  static func isReservedHeaderName(_ raw: String) -> Bool {
    let lower = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if reservedHeaderNames.contains(lower) { return true }
    return reservedHeaderPrefixes.contains { lower.hasPrefix($0) }
  }

  /// ECMAScript trim includes a BOM and excludes NEL. Foundation uses a
  /// different set, which would change the identity of some raw model IDs.
  static func isTrimWhitespace(_ scalar: Unicode.Scalar) -> Bool {
    scalar.value == 0xFEFF || (scalar.properties.isWhitespace && scalar.value != 0x85)
  }

  static func isValidModelId(_ raw: String) -> Bool {
    guard let first = raw.unicodeScalars.first, let last = raw.unicodeScalars.last,
          !isTrimWhitespace(first), !isTrimWhitespace(last),
          raw.utf16.count <= maxModelIdLength,
          let encoded = raw.addingPercentEncoding(withAllowedCharacters: unescapedModelCharacters),
          encoded.utf8.count <= 300 - "opencode/daex-".utf8.count - 36 - 1,
          !containsControlCharacters(raw),
          raw != "__proto__", raw != "constructor", raw != "prototype",
          !raw.utf8.contains(UInt8(ascii: "?")), !raw.utf8.contains(UInt8(ascii: "#")),
          !raw.utf8.contains(UInt8(ascii: "\\"))
    else { return false }
    // A delimiter is still a delimiter when it shares a grapheme with a mark.
    return !raw.utf8.split(separator: UInt8(ascii: "/")).contains {
      $0.elementsEqual(".".utf8) || $0.elementsEqual("..".utf8)
    }
  }

  static func validateStep1(
    name: String,
    format: String,
    baseUrl: String,
    key: String,
    headers: [ApiConnectionHeaderDraft],
    whereScope: IntegrationWhereScope,
    whereScopeValid: Bool,
    existing: ApiConnectionItem?,
    endpointChanged: Bool
  ) -> String? {
    let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmedName.isEmpty {
      return "Give the connection a name for the model picker."
    }
    if trimmedName.count > maxNameLength || containsControlCharacters(trimmedName) {
      return "Use a shorter connection name (up to \(maxNameLength) characters)."
    }
    guard let address = parseBaseURL(baseUrl) else {
      return "Enter a public HTTPS base URL without credentials, query parameters, or a request path. Localhost (127.0.0.1, localhost, ::1) can use HTTP."
    }
    if !whereScopeValid || (whereScope.whereMode == .only && whereScope.realMachineKeys.isEmpty) {
      return "Choose at least one computer that can use this connection."
    }
    if address.isPrivate && whereScope.allowsCloud {
      return "Localhost refers to the computer running the server. Choose that computer and exclude \(Brand.cloudName)."
    }

    let keepKey = existing?.keyTail != nil && !endpointChanged
    let trimmedKey = key.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmedKey.isEmpty && !keepKey && format == ApiConnectionFormat.responses.rawValue {
      return "OpenAI Responses requires an API key. Enter it in the API key field."
    }
    if trimmedKey.count > maxKeyLength || !trimmedKey.utf8.allSatisfy({ (33...126).contains($0) }) {
      return "Check your API key format and try again."
    }
    if trimmedKey.isEmpty && !keepKey && !address.isLoopback && headers.isEmpty {
      return endpointChanged
        ? "Re-enter the API key for the new address or API format."
        : "Enter your API key or add an authentication header."
    }
    if headers.count > maxHeadersCount {
      return "You can add up to \(maxHeadersCount) custom headers."
    }

    let existingHeaderNames = Set((existing?.headerNames ?? []).map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() })
    var seenNames = Set<String>()
    for header in headers {
      let trimmedHeaderName = header.name.trimmingCharacters(in: .whitespacesAndNewlines)
      let lower = trimmedHeaderName.lowercased()
      if !isValidHeaderName(trimmedHeaderName) || !seenNames.insert(lower).inserted {
        return "Give each header a unique name using letters, numbers, hyphens, or underscores."
      }
      if isReservedHeaderName(trimmedHeaderName) {
        return "The “\(trimmedHeaderName)” header is reserved by the connection. Remove it to continue."
      }
      if !header.value.utf8.allSatisfy({ (32...126).contains($0) }) {
        return "Use a single line of printable ASCII characters for each header value."
      }
      if header.value.count > maxHeaderValueLength {
        return "The value for “\(trimmedHeaderName)” is too long."
      }
      if header.value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        let canKeepHeader = !endpointChanged && existingHeaderNames.contains(lower)
        if !canKeepHeader {
          return "Enter a value for “\(trimmedHeaderName)”."
        }
      }
    }

    return nil
  }

  static func normalizeModelIds(_ raw: [String]) -> [String] {
    var seen = Set<String>()
    var out: [String] = []
    out.reserveCapacity(raw.count)
    for item in raw {
      let trimmed = item.trimmingCharacters(in: .whitespacesAndNewlines)
      guard isValidModelId(trimmed), seen.insert(trimmed).inserted else { continue }
      out.append(trimmed)
      if out.count >= maxModelsCount { break }
    }
    return out
  }

  /// Cuts to the server's length without splitting a character.
  static func cappedNickname(_ raw: String) -> String {
    guard raw.utf16.count > maxNicknameLength else { return raw }
    var out = ""
    var length = 0
    for character in raw {
      length += character.utf16.count
      guard length <= maxNicknameLength else { break }
      out.append(character)
    }
    return out
  }

  /// The nicknames to save: one line each, trimmed and capped. A blank one,
  /// or one for a model that is no longer selected, is left out.
  static func normalizeNicknames(_ raw: [String: String], for models: [String]) -> [String: String] {
    guard !raw.isEmpty else { return [:] }
    var out: [String: String] = [:]
    for model in models {
      guard let value = raw[model] else { continue }
      let line = value.unicodeScalars
        .split { $0.properties.generalCategory == .control }
        .map { String($0) }
        .joined(separator: " ")
      let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
      if let nickname = nonEmptyTrimmed(cappedNickname(trimmed)) { out[model] = nickname }
    }
    return out
  }

  static func parseManualModelInput(_ raw: String) -> (valid: [String], invalid: [String]) {
    let parts = raw
      .replacingOccurrences(of: "\n", with: ",")
      .split(separator: ",")
      .map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
    var valid: [String] = []
    var invalid: [String] = []
    var seen = Set<String>()
    for part in parts {
      if isValidModelId(part) {
        if seen.insert(part).inserted { valid.append(part) }
      } else {
        invalid.append(part)
      }
    }
    return (valid, invalid)
  }

}

// MARK: - CloudServerClient API connection routes

extension CloudServerClient {
  struct ConnectionPreferencesResponse: Decodable {
    let preferences: ConnectionPreferences
    let preferencesRevision: String
  }

  private struct ConnectionPreferenceWrite: Encodable {
    let change: ConnectionChange
    let revision: String
  }

  private func preferencesResponse(_ data: Data) throws -> ConnectionPreferencesResponse {
    let result = try decode(ConnectionPreferencesResponse.self, from: data)
    guard result.preferences.isValid, nonEmptyTrimmed(result.preferencesRevision) != nil else { throw Failure.unreadable }
    return result
  }

  func connectionPreferences() async throws -> ConnectionPreferencesResponse {
    try preferencesResponse(await send("GET", "cloud/api-connections/preferences", timeout: 15))
  }

  func changeConnectionPreference(_ change: ConnectionChange, revision: String) async throws -> ConnectionPreferencesResponse {
    let body = try JSONEncoder().encode(ConnectionPreferenceWrite(change: change, revision: revision))
    return try preferencesResponse(await send("PUT", "cloud/api-connections/preferences", body: body, timeout: 20))
  }

  struct ApiConnectionsListResponse: Decodable {
    let connections: [ApiConnectionItem]
    let nativeKeys: [NativeKeySource]?
  }

  private struct ApiConnectionModelsRequest: Encodable {
    let draft: ApiConnectionDraft
  }

  private struct ApiConnectionTestRequest: Encodable {
    let draft: ApiConnectionDraft
    let model: String
  }

  private struct ApiConnectionOkResponse: Decodable {
    let ok: Bool
  }

  private struct ApiConnectionSaveRequest: Encodable {
    let draft: ApiConnectionDraft
    let models: [String]
    let modelsByHarness: ModelsByHarness?
    let modelNicknames: [String: String]
    let testedModel: String?
    let revision: String

    private enum CodingKeys: String, CodingKey {
      case draft, models, modelsByHarness, modelNicknames, testedModel, revision
    }

    func encode(to encoder: Encoder) throws {
      var c = encoder.container(keyedBy: CodingKeys.self)
      try c.encode(draft, forKey: .draft)
      try c.encode(models, forKey: .models)
      try c.encodeIfPresent(modelsByHarness, forKey: .modelsByHarness)
      // Sent even when empty: that is how the last nickname is removed.
      try c.encode(modelNicknames, forKey: .modelNicknames)
      if let testedModel = nonEmptyTrimmed(testedModel) {
        try c.encode(testedModel, forKey: .testedModel)
      }
      try c.encode(revision, forKey: .revision)
    }
  }

  private struct ApiConnectionSaveResponse: Decodable {
    let connection: ApiConnectionItem
  }

  /// `GET /cloud/api-connections`: every saved API connection on the account
  /// (never returns secrets; each entry includes its current `revision`).
  func listApiConnections() async throws -> ApiConnectionsListResponse {
    let data = try await send("GET", "cloud/api-connections", timeout: 15)
    return try decode(ApiConnectionsListResponse.self, from: data)
  }

  /// `POST /cloud/api-connections/models`: server-side model discovery for a
  /// public HTTPS endpoint, without waking any computer.
  func discoverApiConnectionModels(draft: ApiConnectionDraft) async throws -> ApiConnectionModelCatalog {
    guard draft.openCodeConsole == nil else { throw Failure.server(400, message: "Choose models from Zen or Go.") }
    guard draft.nativeKeyRef == nil else { throw Failure.server(400, message: "Enter models manually for a linked key.") }
    let body = try JSONEncoder().encode(ApiConnectionModelsRequest(draft: draft))
    let data = try await send("POST", "cloud/api-connections/models", body: body, timeout: 30)
    let result = try decode(ApiConnectionModelCatalog.self, from: data)
    return try result.discovered(for: draft)
  }

  /// `POST /cloud/api-connections/test`: server-side model prompt check for a
  /// public HTTPS endpoint, without waking any computer.
  func testApiConnection(draft: ApiConnectionDraft, model: String) async throws {
    guard draft.openCodeConsole == nil else { throw Failure.server(400, message: "Check this Console key in OpenCode.") }
    guard draft.nativeKeyRef == nil else { throw Failure.server(400, message: "Test the original key in Providers.") }
    let body = try JSONEncoder().encode(ApiConnectionTestRequest(draft: draft, model: model))
    let data = try await send("POST", "cloud/api-connections/test", body: body, timeout: 45)
    let reply = try decode(ApiConnectionOkResponse.self, from: data)
    guard reply.ok else { throw Failure.unreadable }
  }

  /// `PUT /cloud/api-connections`: create or update an API connection in the
  /// account vault (atomic `where` scope on the same row).
  func saveApiConnection(
    draft: ApiConnectionDraft,
    models: [String],
    modelsByHarness: ModelsByHarness? = nil,
    modelNicknames: [String: String],
    testedModel: String?,
    revision: String?
  ) async throws -> ApiConnectionItem {
    guard draft.id != nil, let revision, revision == "absent" || ApiConnectionValidation.isRowRevision(revision) else {
      throw Failure.server(409, message: "Refresh your API keys before saving this key.")
    }
    let modelIds: [String]
    if draft.openCodeConsole == true {
      guard !models.isEmpty, models.count <= ApiConnectionValidation.maxModelsCount,
            models.allSatisfy({ ApiConnectionValidation.openCodeConsoleModelSource($0) != nil }),
            modelsByHarness == nil,
            revision != "absent" || nonEmptyTrimmed(draft.key) != nil else {
        throw Failure.server(400, message: "Enter a Console key and choose paid Zen or Go models.")
      }
      var seen = Set<String>()
      modelIds = models.filter { seen.insert($0).inserted }
    } else if draft.nativeKeyRef != nil || draft.harnesses?.contains(where: { $0 != .opencode }) == true {
      // A direct preset carries the exact model bytes. Reject malformed or
      // oversized selections rather than silently changing the saved list.
      guard !models.isEmpty, models.count <= ApiConnectionValidation.maxModelsCount,
            models.allSatisfy(ApiConnectionValidation.isValidModelId) else {
        throw Failure.server(400, message: "Enter the model IDs to use with this saved key.")
      }
      var seen = Set<Data>()
      modelIds = models.filter { seen.insert(Data($0.utf8)).inserted }
    } else {
      modelIds = ApiConnectionValidation.normalizeModelIds(models)
    }
    let payload = ApiConnectionSaveRequest(
      draft: draft,
      models: modelIds,
      modelsByHarness: ApiConnectionModelCatalog.selected(modelsByHarness, models: modelIds),
      modelNicknames: ApiConnectionValidation.normalizeNicknames(modelNicknames, for: modelIds),
      testedModel: draft.openCodeConsole == true || draft.nativeKeyRef != nil ? nil : testedModel,
      revision: revision
    )
    let body = try JSONEncoder().encode(payload)
    let data = try await send("PUT", "cloud/api-connections", body: body, timeout: 20)
    let saved = try decode(ApiConnectionSaveResponse.self, from: data).connection
    if let expected = payload.modelsByHarness, saved.modelsByHarness != expected {
      throw Failure.server(409, message: "The saved model lists changed. Refresh the key and review each agent’s models.")
    }
    return saved
  }

  /// `DELETE /cloud/api-connections/<uuid>` with `If-Match: <revision>`.
  func deleteApiConnection(id: String, revision: String?) async throws {
    guard ConnectionRoute.validId(id), let revision, ApiConnectionValidation.isRowRevision(revision) else {
      throw Failure.server(409, message: "Refresh your API keys before removing this key.")
    }
    let data = try await send(
      "DELETE",
      "cloud/api-connections/\(segment(id))",
      headers: ["If-Match": revision],
      timeout: 15
    )
    if !data.isEmpty {
      let reply = try decode(ApiConnectionOkResponse.self, from: data)
      guard reply.ok else { throw Failure.unreadable }
    }
  }
}

/// Clear user-facing error copy for API connection requests, never leaking secrets.
func apiConnectionFailureMessage(_ error: Error, fallback: String, existingConnection: Bool = false) -> String {
  if error is CancellationError { return "" }
  switch error as? CloudServerClient.Failure {
  case .unauthorized:
    return "Sign in to \(Brand.name) again, then try again."
  case .noAccess:
    return existingConnection
      ? "That connection is no longer available."
      : "API connections aren’t available on this server yet."
  case .refused(_, let message, _):
    return cloudPhoneWords(message) ?? fallback
  case .server(let status, let message):
    if let message, let clean = cloudPhoneWords(message) {
      return clean
    }
    if status == 409 || status == 412 {
      return "This connection was updated on another device. Reload and try again."
    }
    return fallback
  case .transport:
    return "Couldn’t reach \(Brand.name). Check your connection and try again."
  case .unreadable:
    return fallback
  case .computerLimit(let limit):
    return limit.headline
  case .inviteRefused(_, let message):
    return cloudPhoneWords(message) ?? fallback
  case nil:
    return fallback
  }
}

// MARK: - Account-scoped API connections store

/// Account-scoped cache and mutations for saved API connections. Works with no
/// computer connected by calling `/cloud/api-connections` directly through the
/// signed-in account session (`SyncService.cloudServerClient()`).
@MainActor
final class ApiConnectionsStore: ObservableObject {
  static let shared = ApiConnectionsStore()

  @Published private(set) var connections: [ApiConnectionItem] = []
  @Published private(set) var nativeKeys: [NativeKeySource] = []
  @Published private(set) var hasLoaded = false
  @Published private(set) var loading = false
  @Published private(set) var loadError: String?
  @Published private(set) var unsupported = false
  @Published private(set) var preferences = ConnectionPreferences()
  @Published private(set) var preferencesLoaded = false
  @Published private(set) var preferencesError: String?
  @Published private(set) var changingPreference = false

  var loaded: Bool {
    hasLoaded && preferencesLoaded && loadError == nil && !unsupported && !changingPreference
      && ownerUserId == AccountService.shared.identity?.userId
  }

  private var preferencesRevision: String?
  private var preferenceGeneration: UInt64 = 0
  private var preferenceLoad: Task<Void, Never>?
  private var preferencesLoadedAt: Date?
  private var resetGeneration: UInt64 = 0
  private var loadGeneration: UInt64 = 0
  private var ownerUserId: String?
  private var inFlightLoad: Task<Void, Never>?
  private var lastLoadedAt: Date?

  private var discoveryGeneration = 0

  #if DEBUG
  let previewing = ADEPreviewScreen.requested == .settingsApiConnections
  #endif

  private init() {
    #if DEBUG
    if previewing {
      connections = ApiConnectionPreview.connections
      nativeKeys = ["default", "work"].map { slot in
        NativeKeySource(nativeKeyRef: NativeKeyRef(provider: "openrouter", credentialId: slot,
          revision: String(repeating: slot == "default" ? "a" : "b", count: 64)), whereScope: .everywhere)
      }
      hasLoaded = true
      preferencesLoaded = true
    }
    #endif
  }

  func reset() {
    resetGeneration &+= 1
    discoveryGeneration &+= 1
    preferenceGeneration &+= 1
    preferenceLoad?.cancel()
    preferenceLoad = nil
    preferencesRevision = nil
    preferencesLoadedAt = nil
    preferences = ConnectionPreferences()
    preferencesLoaded = false
    preferencesError = nil
    changingPreference = false
    loadGeneration &+= 1
    inFlightLoad?.cancel()
    inFlightLoad = nil
    ownerUserId = nil
    lastLoadedAt = nil
    connections = []
    nativeKeys = []
    hasLoaded = false
    loading = false
    loadError = nil
    unsupported = false
  }

  /// Ensures cached state belongs to the currently signed-in account.
  private func reconcileOwner() -> String? {
    let current = AccountService.shared.identity?.userId
    if current != ownerUserId {
      reset()
      ownerUserId = current
    }
    return current
  }

  /// Some starts (including those from a deep link) skip the picker.
  /// Wait for this account's first read without changing the chosen payer.
  func prepareForLaunch(provider: String, presetId: String?, using syncService: SyncService) async {
    guard ConnectionHarness(rawValue: provider) != nil,
          nonEmptyTrimmed(presetId) == nil || ConnectionRoute.isConnectionRoute(presetId),
          reconcileOwner() != nil, !loaded else { return }
    await load(using: syncService)
  }

  func load(using syncService: SyncService, force: Bool = false) async {
    #if DEBUG
    if previewing { return }
    #endif
    guard let currentUser = reconcileOwner(), !currentUser.isEmpty else { return }
    // A connection edit invalidates the list, never a concurrent preferences
    // read. An older server may support one endpoint without the other.
    async let choices: Void = loadPreferences(using: syncService, force: force)
    await loadConnections(using: syncService, force: force)
    await choices
  }

  private func accept(_ result: CloudServerClient.ConnectionPreferencesResponse) {
    preferencesRevision = result.preferencesRevision
    preferencesLoadedAt = Date()
    preferences = result.preferences
    preferencesLoaded = true
    preferencesError = nil
  }

  private func loadPreferences(using syncService: SyncService, force: Bool) async {
    guard !changingPreference, let owner = ownerUserId else { return }
    if !force, let preferencesLoadedAt, Date().timeIntervalSince(preferencesLoadedAt) < 15, preferencesError == nil { return }
    if let preferenceLoad {
      if !force {
        await preferenceLoad.value
        return
      }
      preferenceLoad.cancel()
    }
    preferenceGeneration &+= 1
    let generation = preferenceGeneration
    let task = Task { @MainActor [weak self] in
      guard let self else { return }
      defer {
        if generation == self.preferenceGeneration { self.preferenceLoad = nil }
      }
      do {
        guard let client = await syncService.cloudServerClient() else { throw CloudServerClient.Failure.unauthorized }
        let response = try await client.connectionPreferences()
        guard generation == self.preferenceGeneration, owner == self.reconcileOwner(), !Task.isCancelled else { return }
        self.accept(response)
      } catch {
        guard generation == self.preferenceGeneration, owner == self.reconcileOwner(), !Task.isCancelled else { return }
        self.preferencesLoaded = false
        self.preferencesRevision = nil
        self.preferencesError = apiConnectionFailureMessage(error, fallback: "Couldn’t load connection preferences.")
      }
    }
    preferenceLoad = task
    await task.value
  }

  /// Apply exactly one edit against the document the person saw. Never replay
  /// a conflicting default or enablement on top of another device's change.
  func change(_ change: ConnectionChange, using syncService: SyncService) async throws {
    guard let owner = reconcileOwner() else { throw CloudServerClient.Failure.unauthorized }
    if case let .default(target, selection, forNewChats) = change, selection.id.hasPrefix("api:") {
      guard loaded, let row = connections.first(where: { $0.connectionId == selection.id }),
            let revision = row.revision, selection.keyVersion == revision else {
        throw CloudServerClient.Failure.server(409, message: "Refresh your API keys and choose the key again.")
      }
      let candidates: [String]
      if row.openCodeConsole == true {
        candidates = row.models.filter { ApiConnectionValidation.openCodeConsoleModelSource($0) == selection.source }
        guard target.harness == .opencode, row.harnesses == [.opencode], !candidates.isEmpty else {
          throw CloudServerClient.Failure.server(409, message: "Choose a plan saved on this Console key.")
        }
      } else {
        guard row.selection.matches(selection) else {
          throw CloudServerClient.Failure.server(409, message: "Refresh your API keys and choose the key again.")
        }
        candidates = row.models
      }
      if forNewChats {
        let separate = !target.isCloud && (AccountService.shared.verifiedMachine(forAccountMachineKey: target.machineKey)?.keptSeparate ?? true)
        guard preferences.isEnabled(target, id: selection.id),
              candidates.contains(where: {
                row.route(for: target, model: $0, keptSeparate: separate, nativeKeys: nativeKeys) != nil
              }) else {
          throw CloudServerClient.Failure.server(409, message: "This key has no available model for that agent on this computer.")
        }
      }
    }
    guard !changingPreference, let revision = preferencesRevision else {
      throw CloudServerClient.Failure.server(409, message: "Refresh connection preferences and try again.")
    }
    preferenceGeneration &+= 1
    let generation = preferenceGeneration
    preferenceLoad?.cancel()
    preferenceLoad = nil
    changingPreference = true
    defer {
      if generation == preferenceGeneration { changingPreference = false }
    }
    do {
      guard let client = await syncService.cloudServerClient(),
            generation == preferenceGeneration, owner == reconcileOwner() else { throw CloudServerClient.Failure.unauthorized }
      let response = try await client.changeConnectionPreference(change, revision: revision)
      guard generation == preferenceGeneration, owner == reconcileOwner() else { throw CloudServerClient.Failure.unauthorized }
      accept(response)
    } catch {
      guard generation == preferenceGeneration, owner == reconcileOwner() else { throw CloudServerClient.Failure.unauthorized }
      changingPreference = false
      preferencesRevision = nil
      preferencesLoaded = false
      preferencesError = apiConnectionFailureMessage(error, fallback: "Couldn’t save connection preferences.")
      await loadPreferences(using: syncService, force: true)
      throw error
    }
  }

  private func loadConnections(using syncService: SyncService, force: Bool) async {
    if !force, let lastLoadedAt, Date().timeIntervalSince(lastLoadedAt) < 15, loadError == nil { return }
    if let existingTask = inFlightLoad {
      if !force {
        await existingTask.value
        return
      }
      existingTask.cancel()
    }

    loadGeneration &+= 1
    let gen = loadGeneration
    let resetGen = resetGeneration
    loading = true

    let task = Task { @MainActor [weak self] in
      guard let self else { return }
      defer {
        if self.loadGeneration == gen, self.resetGeneration == resetGen {
          self.loading = false
          self.inFlightLoad = nil
        }
      }
      guard let client = await syncService.cloudServerClient() else {
        guard self.loadGeneration == gen, self.resetGeneration == resetGen else { return }
        self.loadError = "Sign in to \(Brand.name) to see your API connections."
        return
      }
      do {
        let result = try await client.listApiConnections()
        guard self.loadGeneration == gen, self.resetGeneration == resetGen, !Task.isCancelled,
              self.ownerUserId == AccountService.shared.identity?.userId else { return }
        self.lastLoadedAt = Date()
        self.nativeKeys = (result.nativeKeys ?? []).filter { $0.nativeKeyRef.isValid }
        self.connections = result.connections
        AccountCloudLaunchStore.shared.reconcileApiConnections(result.connections, using: syncService)
        self.hasLoaded = true
        self.loadError = nil
        self.unsupported = false
      } catch CloudServerClient.Failure.noAccess {
        guard self.loadGeneration == gen, self.resetGeneration == resetGen, !Task.isCancelled else { return }
        self.unsupported = true
        self.hasLoaded = true
        self.loadError = nil
      } catch {
        guard self.loadGeneration == gen, self.resetGeneration == resetGen, !Task.isCancelled else { return }
        self.loadError = apiConnectionFailureMessage(error, fallback: "Couldn’t load API connections.")
      }
    }
    inFlightLoad = task
    await task.value
  }

  /// The editor owns the result. Two drafts can share a name and endpoint
  /// while using different keys, headers or client filters.
  func discoverModelCatalog(draft: ApiConnectionDraft, using syncService: SyncService) async throws -> ApiConnectionModelCatalog {
    #if DEBUG
    if previewing {
      let router = ApiConnectionItem.isOpenRouter(
        ApiConnectionItem.normalizedBase(draft.baseUrl, format: draft.format), format: draft.format
      )
      let hints = router ? ["claude": ["anthropic/claude-sonnet-4.5"], "codex": ["openai/gpt-5.2", "openai/gpt-5.2-codex"]] : nil
      return try ApiConnectionModelCatalog(models: ApiConnectionPreview.models, modelsByHarness: hints).discovered(for: draft)
    }
    #endif
    discoveryGeneration &+= 1
    let generation = discoveryGeneration
    let revision = connections.first { $0.id == draft.id }?.revision
    guard let owner = ownerUserId, let client = await syncService.cloudServerClient(),
          generation == discoveryGeneration, owner == reconcileOwner() else {
      throw CloudServerClient.Failure.unauthorized
    }
    do {
      let catalog = try await client.discoverApiConnectionModels(draft: draft)
      guard !Task.isCancelled, generation == discoveryGeneration, owner == reconcileOwner(),
            connections.first(where: { $0.id == draft.id })?.revision == revision else { throw CancellationError() }
      return catalog
    } catch CloudServerClient.Failure.noAccess {
      if nonEmptyTrimmed(draft.id) != nil {
        Task { @MainActor [weak self] in
          await self?.load(using: syncService, force: true)
        }
      }
      throw CloudServerClient.Failure.noAccess
    }
  }

  func testModel(draft: ApiConnectionDraft, model: String, using syncService: SyncService) async throws {
    #if DEBUG
    if previewing { return }
    #endif
    let generation = resetGeneration
    guard let owner = ownerUserId, let client = await syncService.cloudServerClient(),
          generation == resetGeneration, owner == reconcileOwner() else {
      throw CloudServerClient.Failure.unauthorized
    }
    do {
      try await client.testApiConnection(draft: draft, model: model)
      guard generation == resetGeneration, owner == reconcileOwner() else { throw CancellationError() }
    } catch CloudServerClient.Failure.noAccess {
      if nonEmptyTrimmed(draft.id) != nil {
        Task { @MainActor [weak self] in
          await self?.load(using: syncService, force: true)
        }
      }
      throw CloudServerClient.Failure.noAccess
    }
  }

  @discardableResult
  func save(
    draft input: ApiConnectionDraft,
    models: [String],
    modelsByHarness: ModelsByHarness? = nil,
    modelNicknames: [String: String],
    testedModel: String?,
    revision: String?,
    using syncService: SyncService
  ) async throws -> ApiConnectionItem {
    var draft = input
    let creating = revision == "absent"
    var hints = modelsByHarness
    if creating {
      // Only rows predating harness selection imply OpenCode.
      if draft.harnesses == nil { draft.harnesses = [] }
      if draft.nativeKeyRef == nil, ApiConnectionValidation.parseBaseURL(draft.baseUrl)?.canCheckOnServer == true {
        draft.whereScope = .everywhere
      }
    }
    #if DEBUG
    if previewing {
      let item = ApiConnectionItem(id: draft.id ?? UUID().uuidString, name: draft.name, format: draft.format,
        baseUrl: draft.baseUrl, whereScope: draft.whereScope, models: models,
        modelNicknames: ApiConnectionValidation.normalizeNicknames(modelNicknames, for: models),
        keyTail: draft.key.isEmpty ? connections.first(where: { $0.id == draft.id })?.keyTail : "••••",
        testedModel: testedModel, harnesses: draft.harnesses, nativeKeyRef: draft.nativeKeyRef,
        modelsByHarness: ApiConnectionModelCatalog.selected(hints, models: models), openCodeConsole: draft.openCodeConsole)
      if let index = connections.firstIndex(where: { $0.id == item.id }) {
        connections[index] = item
      } else {
        connections.append(item)
      }
      return item
    }
    #endif
    guard let expectedOwner = reconcileOwner() else { throw CloudServerClient.Failure.unauthorized }
    let expectedResetGen = resetGeneration
    if !creating {
      guard let existing = connections.first(where: { $0.id == draft.id }), let revision,
            existing.revision == revision, existing.nativeKeyRef == draft.nativeKeyRef,
            existing.openCodeConsole == draft.openCodeConsole else {
        throw CloudServerClient.Failure.server(409, message: "This key changed. Refresh your API keys before editing.")
      }
      if draft.harnesses == nil { draft.harnesses = existing.harnesses }
      // A link may be narrower than its source. Editing its agents cannot
      // widen that link, even after the original key gains more computers.
      if draft.nativeKeyRef != nil { draft.whereScope = existing.whereScope }
      if hints == nil, existing.format == draft.format, existing.baseUrl == draft.baseUrl,
         draft.key.isEmpty, draft.headers.allSatisfy({ $0.value.isEmpty }),
         Set(draft.headers.map(\.name)) == Set(existing.headerNames) {
        hints = existing.modelsByHarness
      }
    }
    if let ref = draft.nativeKeyRef {
      guard let source = nativeKeys.first(where: { $0.nativeKeyRef == ref }),
            !creating || draft.whereScope == source.whereScope,
            source.whereScope.whereMode != .only || !source.whereScope.realMachineKeys.isEmpty,
            draft.whereScope.whereMode != .only || !draft.whereScope.realMachineKeys.isEmpty else {
        throw CloudServerClient.Failure.server(409, message: "This saved key changed. Refresh and link it again.")
      }
    }
    // An older server can ignore an explicit [] and turn on OpenCode.
    guard draft.harnesses == nil || preferencesLoaded else {
      throw CloudServerClient.Failure.server(409, message: "Refresh connection preferences before saving this key.")
    }
    guard let client = await syncService.cloudServerClient(),
          expectedOwner == reconcileOwner(), resetGeneration == expectedResetGen else {
      throw CloudServerClient.Failure.unauthorized
    }
    let saved: ApiConnectionItem
    do {
      saved = try await client.saveApiConnection(
        draft: draft,
        models: models,
        modelsByHarness: hints,
        modelNicknames: modelNicknames,
        testedModel: testedModel,
        revision: revision
      )
    } catch let error as CloudServerClient.Failure {
      let isExisting = nonEmptyTrimmed(draft.id) != nil && revision != "absent"
      if case .server(let status, _) = error, status == 409 || status == 412 {
        Task { @MainActor [weak self] in
          await self?.load(using: syncService, force: true)
        }
      } else if case .noAccess = error, isExisting {
        Task { @MainActor [weak self] in
          await self?.load(using: syncService, force: true)
        }
      }
      throw error
    }
    guard reconcileOwner() == expectedOwner, resetGeneration == expectedResetGen else {
      throw CloudServerClient.Failure.unauthorized
    }
    guard saved.id == draft.id, saved.nativeKeyRef == draft.nativeKeyRef,
          saved.openCodeConsole == draft.openCodeConsole,
          Set(saved.effectiveHarnesses) == Set(draft.harnesses ?? [.opencode]) else {
      await load(using: syncService, force: true)
      throw CloudServerClient.Failure.server(409, message: "The saved key’s agents changed. Review them before starting a chat.")
    }
    // Supersede any older in-flight GET so it cannot overwrite the saved row.
    discoveryGeneration &+= 1
    loadGeneration &+= 1
    inFlightLoad?.cancel()
    inFlightLoad = nil
    loading = false
    if let index = connections.firstIndex(where: { $0.id == saved.id }) {
      connections[index] = saved
    } else {
      connections.append(saved)
    }
    hasLoaded = true
    loadError = nil
    unsupported = false
    AccountCloudLaunchStore.shared.apiConnectionsChanged(
      using: syncService,
      pruningConnectionId: saved.whereScope.allowsCloud && saved.effectiveHarnesses.contains(.opencode) ? nil : saved.id
    )
    // Ensure we hold the latest server revision even if PUT omitted it.
    if saved.revision == nil {
      Task { @MainActor [weak self] in
        await self?.load(using: syncService, force: true)
      }
    }
    return saved
  }

  func delete(_ connection: ApiConnectionItem, using syncService: SyncService) async throws {
    #if DEBUG
    if previewing { connections.removeAll { $0.id == connection.id }; return }
    #endif
    guard let expectedOwner = reconcileOwner() else { throw CloudServerClient.Failure.unauthorized }
    let expectedResetGen = resetGeneration
    guard let revision = connection.revision,
          connections.first(where: { $0.id == connection.id })?.revision == revision else {
      throw CloudServerClient.Failure.server(409, message: "This key changed. Refresh your API keys before removing it.")
    }
    guard let client = await syncService.cloudServerClient(),
          expectedOwner == reconcileOwner(), resetGeneration == expectedResetGen else {
      throw CloudServerClient.Failure.unauthorized
    }
    do {
      try await client.deleteApiConnection(id: connection.id, revision: revision)
    } catch CloudServerClient.Failure.noAccess {
      // Already removed on another device. Reconcile the local list below.
    } catch let error as CloudServerClient.Failure {
      if case .server(let status, _) = error, status == 409 || status == 412 {
        Task { @MainActor [weak self] in
          await self?.load(using: syncService, force: true)
        }
      }
      throw error
    }
    guard reconcileOwner() == expectedOwner, resetGeneration == expectedResetGen else { return }
    loadGeneration &+= 1
    inFlightLoad?.cancel()
    inFlightLoad = nil
    loading = false
    connections.removeAll { $0.id == connection.id }
    AccountCloudLaunchStore.shared.apiConnectionsChanged(
      using: syncService,
      pruningConnectionId: connection.id
    )
  }
}

#if DEBUG
/// Sample data for the offline -adePreviewScreen settings-api-connections fixture.
enum ApiConnectionPreview {
  /// The first read is the free-only preview. Retry shows the paid plans offline.
  static let consoleCatalog: CloudModelCatalog = CloudNoComputerFixtureData.decode(#"""
    {"providers":[{"provider":"opencode","label":"OpenCode","remoteSignIn":"api_key","models":[
      {"id":"opencode/opencode/big-pickle","displayName":"Big Pickle","free":{"source":"opencode-zen","badge":"free"}},
      {"id":"opencode/opencode/claude-sonnet-4-5","displayName":"Claude Sonnet 4.5"},
      {"id":"opencode/opencode/glm-5","displayName":"GLM-5"},
      {"id":"opencode/opencode-go/glm-5","displayName":"GLM-5"},
      {"id":"opencode/opencode-go/beam-free","displayName":"Beam Free"}
    ]}]}
    """#)
  static let signIns: CloudAccountSignIns = CloudNoComputerFixtureData.decode(#"""
    {"signIns":[{"id":"openrouter","label":"OpenRouter","providers":["opencode"],"method":"key","keyName":"OpenRouter API key","saved":false,"savedAt":null}],"unknown":false,"carried":{}}
    """#)
  static let machines = [
    IntegrationMachineOption(key: "mac", name: "MacBook", subtitle: "Mac", symbol: "laptopcomputer", isCloud: false, online: false),
    IntegrationMachineOption(key: "pc", name: "Desktop", subtitle: "Windows", symbol: "desktopcomputer", isCloud: false, online: false),
    IntegrationMachineOption(key: IntegrationWhereScope.cloudKey, name: Brand.cloudName, subtitle: "Cloud computers", symbol: "cloud.fill", isCloud: true, online: true),
  ]
  static let models = ["openai/gpt-oss-120b", "deepseek-ai/DeepSeek-V3", "Qwen/Qwen3-32B", "meta-llama/Llama-3.3-70B-Instruct"]
  static let connections = [
    ApiConnectionItem(id: "local", name: "Local Ollama", format: "ollama", baseUrl: "http://localhost:11434/v1",
      whereScope: .init(whereMode: .only, machines: ["mac"]), models: ["qwen3:8b"],
      modelNicknames: ["qwen3:8b": "Local Qwen"]),
  ]
}
#endif
