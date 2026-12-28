import Combine
import Foundation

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
  var keyTested: Bool { testedModel != nil && keyTail != nil }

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
    case models, modelNicknames, keyTail, headerNames, testedModel, revision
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
    revision: String? = nil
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
    revision = ((try? c.decodeIfPresent(String.self, forKey: .revision)) ?? nil).flatMap(nonEmptyTrimmed)
  }
}

struct ApiConnectionHeaderDraft: Codable, Equatable, Hashable, Sendable {
  var name: String
  var value: String
}

/// Wire draft sent to `/cloud/api-connections`, `/models`, and `/test`.
/// `id` is encoded ONLY when editing an existing connection.
struct ApiConnectionDraft: Encodable, Equatable {
  var id: String?
  var name: String
  var format: String
  var baseUrl: String
  var whereScope: IntegrationWhereScope
  var key: String
  var headers: [ApiConnectionHeaderDraft]

  private enum CodingKeys: String, CodingKey {
    case id, name, format, baseUrl
    case whereScope = "where"
    case key, headers
  }

  func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    if let id = nonEmptyTrimmed(id) {
      try c.encode(id, forKey: .id)
    }
    try c.encode(name, forKey: .name)
    try c.encode(format, forKey: .format)
    try c.encode(baseUrl, forKey: .baseUrl)
    try c.encode(whereScope, forKey: .whereScope)
    try c.encode(key, forKey: .key)
    try c.encode(headers, forKey: .headers)
  }
}

// MARK: - Validation & address classification

enum ApiConnectionValidation {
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

  static func isValidModelId(_ raw: String) -> Bool {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty,
          trimmed == raw,
          trimmed.utf16.count <= maxModelIdLength,
          let encoded = trimmed.addingPercentEncoding(withAllowedCharacters: unescapedModelCharacters),
          encoded.utf8.count <= 300 - "opencode/daex-".utf8.count - 36 - 1,
          !containsControlCharacters(trimmed),
          trimmed != "__proto__",
          trimmed != "constructor",
          trimmed != "prototype",
          !trimmed.contains("?"),
          !trimmed.contains("#"),
          !trimmed.contains("\\")
    else { return false }
    let segments = trimmed.split(separator: "/", omittingEmptySubsequences: false)
    return !segments.contains { $0 == "." || $0 == ".." }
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
  private struct ApiConnectionsListResponse: Decodable {
    let connections: [ApiConnectionItem]
  }

  private struct ApiConnectionModelsRequest: Encodable {
    let draft: ApiConnectionDraft
  }

  private struct ApiConnectionModelsResponse: Decodable {
    let models: [String]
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
    let modelNicknames: [String: String]
    let testedModel: String?
    let revision: String?

    private enum CodingKeys: String, CodingKey {
      case draft, models, modelNicknames, testedModel, revision
    }

    func encode(to encoder: Encoder) throws {
      var c = encoder.container(keyedBy: CodingKeys.self)
      try c.encode(draft, forKey: .draft)
      try c.encode(models, forKey: .models)
      // Sent even when empty: that is how the last nickname is removed.
      try c.encode(modelNicknames, forKey: .modelNicknames)
      if let testedModel = nonEmptyTrimmed(testedModel) {
        try c.encode(testedModel, forKey: .testedModel)
      }
      if let revision = nonEmptyTrimmed(revision) {
        try c.encode(revision, forKey: .revision)
      }
    }
  }

  private struct ApiConnectionSaveResponse: Decodable {
    let connection: ApiConnectionItem
  }

  /// `GET /cloud/api-connections`: every saved API connection on the account
  /// (never returns secrets; each entry includes its current `revision`).
  func listApiConnections() async throws -> [ApiConnectionItem] {
    let data = try await send("GET", "cloud/api-connections", timeout: 15)
    return try decode(ApiConnectionsListResponse.self, from: data).connections
  }

  /// `POST /cloud/api-connections/models`: server-side model discovery for a
  /// public HTTPS endpoint, without waking any computer.
  func discoverApiConnectionModels(draft: ApiConnectionDraft) async throws -> [String] {
    let body = try JSONEncoder().encode(ApiConnectionModelsRequest(draft: draft))
    let data = try await send("POST", "cloud/api-connections/models", body: body, timeout: 30)
    return ApiConnectionValidation.normalizeModelIds(
      try decode(ApiConnectionModelsResponse.self, from: data).models
    )
  }

  /// `POST /cloud/api-connections/test`: server-side model prompt check for a
  /// public HTTPS endpoint, without waking any computer.
  func testApiConnection(draft: ApiConnectionDraft, model: String) async throws {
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
    modelNicknames: [String: String],
    testedModel: String?,
    revision: String?
  ) async throws -> ApiConnectionItem {
    let modelIds = ApiConnectionValidation.normalizeModelIds(models)
    let payload = ApiConnectionSaveRequest(
      draft: draft,
      models: modelIds,
      modelNicknames: ApiConnectionValidation.normalizeNicknames(modelNicknames, for: modelIds),
      testedModel: testedModel,
      revision: revision
    )
    let body = try JSONEncoder().encode(payload)
    let data = try await send("PUT", "cloud/api-connections", body: body, timeout: 20)
    return try decode(ApiConnectionSaveResponse.self, from: data).connection
  }

  /// `DELETE /cloud/api-connections/<uuid>` with `If-Match: <revision>`.
  func deleteApiConnection(id: String, revision: String?) async throws {
    var headers: [String: String] = [:]
    if let rev = nonEmptyTrimmed(revision) {
      headers["If-Match"] = rev
    }
    let data = try await send(
      "DELETE",
      "cloud/api-connections/\(segment(id))",
      headers: headers,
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
  @Published private(set) var hasLoaded = false
  @Published private(set) var loading = false
  @Published private(set) var loadError: String?
  @Published private(set) var unsupported = false

  private var resetGeneration: UInt64 = 0
  private var loadGeneration: UInt64 = 0
  private var ownerUserId: String?
  private var inFlightLoad: Task<Void, Never>?
  private var lastLoadedAt: Date?

  #if DEBUG
  let previewing = ADEPreviewScreen.requested == .settingsApiConnections
  #endif

  private init() {
    #if DEBUG
    if previewing {
      connections = ApiConnectionPreview.connections
      hasLoaded = true
    }
    #endif
  }

  func reset() {
    resetGeneration &+= 1
    loadGeneration &+= 1
    inFlightLoad?.cancel()
    inFlightLoad = nil
    ownerUserId = nil
    lastLoadedAt = nil
    connections = []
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

  func load(using syncService: SyncService, force: Bool = false) async {
    #if DEBUG
    if previewing { return }
    #endif
    guard let currentUser = reconcileOwner(), !currentUser.isEmpty else { return }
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
    if force {
      loadError = nil
      unsupported = false
    }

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
        let items = try await client.listApiConnections()
        guard self.loadGeneration == gen, self.resetGeneration == resetGen, !Task.isCancelled else { return }
        self.lastLoadedAt = Date()
        self.connections = items
        AccountCloudLaunchStore.shared.reconcileApiConnections(items, using: syncService)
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

  func discoverModels(draft: ApiConnectionDraft, using syncService: SyncService) async throws -> [String] {
    #if DEBUG
    if previewing { return ApiConnectionPreview.models }
    #endif
    guard let client = await syncService.cloudServerClient() else {
      throw CloudServerClient.Failure.unauthorized
    }
    do {
      return try await client.discoverApiConnectionModels(draft: draft)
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
    guard let client = await syncService.cloudServerClient() else {
      throw CloudServerClient.Failure.unauthorized
    }
    do {
      try await client.testApiConnection(draft: draft, model: model)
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
    draft: ApiConnectionDraft,
    models: [String],
    modelNicknames: [String: String],
    testedModel: String?,
    revision: String?,
    using syncService: SyncService
  ) async throws -> ApiConnectionItem {
    #if DEBUG
    if previewing {
      let item = ApiConnectionItem(id: draft.id ?? UUID().uuidString, name: draft.name, format: draft.format,
        baseUrl: draft.baseUrl, whereScope: draft.whereScope, models: models,
        modelNicknames: ApiConnectionValidation.normalizeNicknames(modelNicknames, for: models),
        keyTail: draft.key.isEmpty ? connections.first(where: { $0.id == draft.id })?.keyTail : "••••",
        testedModel: testedModel)
      if let index = connections.firstIndex(where: { $0.id == item.id }) {
        connections[index] = item
      } else {
        connections.append(item)
      }
      return item
    }
    #endif
    let expectedOwner = reconcileOwner()
    let expectedResetGen = resetGeneration
    guard let client = await syncService.cloudServerClient() else {
      throw CloudServerClient.Failure.unauthorized
    }
    let saved: ApiConnectionItem
    do {
      saved = try await client.saveApiConnection(
        draft: draft,
        models: models,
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
    guard ownerUserId == expectedOwner, resetGeneration == expectedResetGen else {
      throw CloudServerClient.Failure.unauthorized
    }
    // Supersede any older in-flight GET so it cannot overwrite the saved row.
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
      pruningConnectionId: saved.whereScope.allowsCloud ? nil : saved.id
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
    let expectedOwner = reconcileOwner()
    let expectedResetGen = resetGeneration
    guard let client = await syncService.cloudServerClient() else {
      throw CloudServerClient.Failure.unauthorized
    }
    do {
      try await client.deleteApiConnection(id: connection.id, revision: connection.revision)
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
    guard ownerUserId == expectedOwner, resetGeneration == expectedResetGen else { return }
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
