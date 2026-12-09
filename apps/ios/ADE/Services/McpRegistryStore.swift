import Foundation
import OSLog

private let mcpRegistryLog = Logger(subsystem: "com.ade.ios", category: "McpRegistry")

// MARK: - Wire models (mirrors `apps/desktop/src/shared/mcpRegistry.ts` & `whereScope.ts`)

enum McpTransport: String, CaseIterable, Codable, Identifiable {
  case http
  case sse
  case stdio

  var id: String { rawValue }

  var label: String {
    switch self {
    case .http: return "HTTP"
    case .sse: return "SSE"
    case .stdio: return "Command"
    }
  }

  var symbol: String {
    switch self {
    case .http: return "globe"
    case .sse: return "antenna.radiowaves.left.and.right"
    case .stdio: return "terminal"
    }
  }

  var tint: ADESettingsTint {
    switch self {
    case .http: return .blue
    case .sse: return .teal
    case .stdio: return .violet
    }
  }
}

struct IntegrationWhereScope: Codable, Equatable, Hashable {
  static let cloudKey = "__ade_cloud__"
  static let everywhere = IntegrationWhereScope(mode: "everywhere", machines: [])

  var mode: String
  var machines: [String]

  init(mode: String = "everywhere", machines: [String] = []) {
    let clean = Self.dedupe(machines)
    switch mode {
    case "only":
      self.mode = "only"
      self.machines = clean
    case "except":
      if clean.isEmpty {
        self.mode = "everywhere"
        self.machines = []
      } else {
        self.mode = "except"
        self.machines = clean
      }
    default:
      self.mode = "everywhere"
      self.machines = []
    }
  }

  init?(json: [String: Any]?) {
    guard let json, let rawMode = json["mode"] as? String else { return nil }
    let rawMachines = (json["machines"] as? [String]) ?? []
    self.init(mode: rawMode, machines: rawMachines)
  }

  var json: [String: Any] {
    ["mode": mode, "machines": machines]
  }

  var isEverywhere: Bool {
    mode == "everywhere" || (mode == "except" && machines.isEmpty)
  }

  func allowsMachine(_ key: String) -> Bool {
    switch mode {
    case "only":
      return machines.contains(key)
    case "except":
      return !machines.contains(key)
    default:
      return true
    }
  }

  var allowsCloud: Bool {
    allowsMachine(Self.cloudKey)
  }

  func selectedCount(in options: [IntegrationMachineOption]) -> Int {
    options.filter { allowsMachine($0.key) }.count
  }

  /// Toggles one computer (or DAEX Cloud) cleanly: selecting all known computers
  /// collapses to `everywhere`; unchecking from `everywhere` switches to `only`
  /// with the remaining computers so newly added computers don't silently get
  /// restricted credentials (matching desktop `McpComputersGrid.tsx`).
  func toggling(_ machineKey: String, allOptions: [IntegrationMachineOption]) -> IntegrationWhereScope {
    let allKeys = allOptions.map(\.key)
    let currentlyOn = allowsMachine(machineKey)
    var nextSelected = Set(allKeys.filter { allowsMachine($0) })
    if currentlyOn {
      nextSelected.remove(machineKey)
    } else {
      nextSelected.insert(machineKey)
    }
    if !allKeys.isEmpty && nextSelected.count == allKeys.count {
      return .everywhere
    }
    let ordered = allKeys.filter { nextSelected.contains($0) }
    // Preserve any machine keys not currently in `allOptions` if we were already in `only` mode.
    let extra = mode == "only" ? machines.filter { !allKeys.contains($0) && $0 != machineKey } : []
    return IntegrationWhereScope(mode: "only", machines: ordered + extra)
  }

  func summary(machines options: [IntegrationMachineOption]) -> String {
    if isEverywhere { return "All computers" }
    let namesByKey = Dictionary(uniqueKeysWithValues: options.map { ($0.key, $0.name) })
    if mode == "only" {
      if machines.isEmpty { return "No computers" }
      if machines == [Self.cloudKey] { return "\(Brand.cloudName) only" }
      if machines.count == 1, let first = machines.first {
        return namesByKey[first] ?? "1 computer"
      }
      if allowsCloud {
        return "\(machines.count) (incl. Cloud)"
      }
      return "\(machines.count) computers"
    }
    if machines == [Self.cloudKey] { return "Except \(Brand.cloudName)" }
    if machines.count == 1, let first = machines.first {
      return "Except \(namesByKey[first] ?? "1 computer")"
    }
    return "All except \(machines.count)"
  }

  private static func dedupe(_ list: [String]) -> [String] {
    var seen = Set<String>()
    var out: [String] = []
    for raw in list {
      let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty, seen.insert(trimmed).inserted else { continue }
      out.append(trimmed)
    }
    return out
  }
}

struct IntegrationProjectsScope: Codable, Equatable, Hashable {
  static let all = IntegrationProjectsScope(mode: "all", projects: [], personalChats: true)

  var mode: String
  var projects: [String]
  var personalChats: Bool?

  init(mode: String = "all", projects: [String] = [], personalChats: Bool? = nil) {
    let clean = Self.dedupe(projects)
    switch mode {
    case "only":
      self.mode = "only"
      self.projects = clean
      self.personalChats = personalChats ?? false
    case "except":
      self.mode = clean.isEmpty ? "all" : "except"
      self.projects = clean
      self.personalChats = personalChats ?? true
    default:
      self.mode = "all"
      self.projects = []
      self.personalChats = personalChats ?? true
    }
  }

  init?(json: [String: Any]?) {
    guard let json, let rawMode = json["mode"] as? String else { return nil }
    let rawProjects = (json["projects"] as? [String]) ?? []
    let rawPersonal = json["personalChats"] as? Bool
    self.init(mode: rawMode, projects: rawProjects, personalChats: rawPersonal)
  }

  var json: [String: Any] {
    var out: [String: Any] = ["mode": mode, "projects": projects]
    out["personalChats"] = allowsPersonalChats
    return out
  }

  var allowsPersonalChats: Bool {
    personalChats ?? (mode != "only")
  }

  var isAll: Bool {
    mode == "all" && allowsPersonalChats
  }

  func summary(knownProjects: [AccountProject]) -> String {
    let names = Dictionary(uniqueKeysWithValues: knownProjects.map { ($0.repoKey.lowercased(), $0.name) })
    let personal = allowsPersonalChats
    if mode == "all" {
      return personal ? "All projects" : "All projects, no personal chats"
    }
    if mode == "except" {
      let base: String
      if projects.isEmpty {
        base = "All projects"
      } else if projects.count == 1, let first = projects.first {
        base = "All except \(names[first.lowercased()] ?? Self.shortRepoName(first))"
      } else {
        base = "All except \(projects.count) projects"
      }
      return personal ? base : "\(base), no personal chats"
    }
    if projects.isEmpty {
      return personal ? "Personal chats only" : "No projects"
    }
    let base: String
    if projects.count == 1, let first = projects.first {
      base = "Only \(names[first.lowercased()] ?? Self.shortRepoName(first))"
    } else {
      base = "Only \(projects.count) projects"
    }
    return personal ? "\(base) + personal chats" : base
  }

  private static func shortRepoName(_ key: String) -> String {
    let trimmed = key.replacingOccurrences(of: "repo:", with: "")
    return trimmed.split(separator: "/").last.map(String.init) ?? trimmed
  }

  private static func dedupe(_ list: [String]) -> [String] {
    var seen = Set<String>()
    var out: [String] = []
    for raw in list {
      let lower = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      guard !lower.isEmpty, seen.insert(lower).inserted else { continue }
      out.append(lower)
    }
    return out
  }
}

struct IntegrationMachineOption: Identifiable, Equatable, Hashable {
  let key: String
  let name: String
  let subtitle: String
  let symbol: String
  let isCloud: Bool
  let online: Bool

  var id: String { key }
}

enum McpSecretField: String {
  case header
  case env

  var label: String {
    self == .header ? "Header" : "Environment variable"
  }
}

struct McpSecretDraft: Equatable {
  let field: McpSecretField
  let name: String
  let value: String
}

struct McpRegistryServerItem: Identifiable, Equatable {
  var name: String
  var label: String?
  var catalogueId: String?
  var transport: McpTransport
  var command: String?
  var args: [String]
  var url: String?
  var envNames: [String]
  var headerNames: [String]
  var enabled: Bool
  var whereScope: IntegrationWhereScope?
  var projects: IntegrationProjectsScope?

  var id: String { name }

  var effectiveWhere: IntegrationWhereScope {
    whereScope ?? .everywhere
  }

  var effectiveProjects: IntegrationProjectsScope {
    projects ?? .all
  }

  var displayName: String {
    if let label = label?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty {
      return "\(name) · \(label)"
    }
    return name
  }

  /// Short readable endpoint: host + path for HTTP/SSE, or command line for stdio.
  var targetSummary: String {
    if transport == .stdio {
      let parts = ([command ?? ""] + args).filter { !$0.isEmpty }
      return parts.joined(separator: " ")
    }
    guard let raw = url?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return "" }
    if let parsed = URL(string: raw), let host = parsed.host {
      let path = parsed.path == "/" ? "" : parsed.path
      return "\(host)\(path)"
    }
    return raw
  }

  var rawTarget: String {
    if transport == .stdio {
      return ([command ?? ""] + args).filter { !$0.isEmpty }.joined(separator: " ")
    }
    return url ?? ""
  }

  static func isValidName(_ raw: String) -> Bool {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed.count <= 64, let first = trimmed.unicodeScalars.first else { return false }
    guard isAsciiAlphaNum(first) else { return false }
    return trimmed.unicodeScalars.allSatisfy { isAsciiAlphaNum($0) || $0 == "_" || $0 == "-" }
  }

  static func isValidFieldName(_ raw: String) -> Bool {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed.count <= 128 else { return false }
    return trimmed.unicodeScalars.allSatisfy { isAsciiAlphaNum($0) || $0 == "_" || $0 == "-" }
  }

  private static func isAsciiAlphaNum(_ scalar: UnicodeScalar) -> Bool {
    (scalar >= "A" && scalar <= "Z")
      || (scalar >= "a" && scalar <= "z")
      || (scalar >= "0" && scalar <= "9")
  }

  static func vaultSecretKey(server: String, field: McpSecretField, name: String) -> String {
    "mcp/\(server)/\(field.rawValue)/\(name)"
  }

  static func oauthTokenKey(server: String) -> String {
    "mcp/\(server)/oauth/token"
  }

  static func oauthClientKey(server: String) -> String {
    "mcp/\(server)/oauth/client"
  }

  static func oauthRequiredKey(server: String) -> String {
    "mcp/\(server)/oauth/required"
  }

  static func vaultPrefix(server: String) -> String {
    "mcp/\(server)/"
  }

  init(
    name: String,
    label: String? = nil,
    catalogueId: String? = nil,
    transport: McpTransport,
    command: String? = nil,
    args: [String] = [],
    url: String? = nil,
    envNames: [String] = [],
    headerNames: [String] = [],
    enabled: Bool = true,
    whereScope: IntegrationWhereScope? = nil,
    projects: IntegrationProjectsScope? = nil
  ) {
    self.name = name
    self.label = label
    self.catalogueId = catalogueId
    self.transport = transport
    self.command = command
    self.args = args
    self.url = url
    self.envNames = envNames
    self.headerNames = headerNames
    self.enabled = enabled
    self.whereScope = whereScope
    self.projects = projects
  }

  init?(json: [String: Any]) {
    guard let rawName = (json["name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
          Self.isValidName(rawName),
          let rawTransport = json["transport"] as? String,
          let transport = McpTransport(rawValue: rawTransport)
    else { return nil }

    let enabled = (json["enabled"] as? Bool) ?? true
    let label = (json["label"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
    let catalogueId = (json["catalogueId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().nilIfEmpty
    let whereScope = IntegrationWhereScope(json: json["where"] as? [String: Any])
    let projects = IntegrationProjectsScope(json: json["projects"] as? [String: Any])

    if transport == .stdio {
      guard let cmd = (json["command"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !cmd.isEmpty else {
        return nil
      }
      let args = (json["args"] as? [String]) ?? []
      let envNames = ((json["envNames"] as? [String]) ?? []).filter(Self.isValidFieldName)
      self.init(
        name: rawName, label: label, catalogueId: catalogueId, transport: .stdio,
        command: cmd, args: args, url: nil, envNames: envNames, headerNames: [],
        enabled: enabled, whereScope: whereScope, projects: projects
      )
    } else {
      guard let url = (json["url"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
            url.lowercased().hasPrefix("http://") || url.lowercased().hasPrefix("https://")
      else { return nil }
      let headerNames = ((json["headerNames"] as? [String]) ?? []).filter(Self.isValidFieldName)
      self.init(
        name: rawName, label: label, catalogueId: catalogueId, transport: transport,
        command: nil, args: [], url: url, envNames: [], headerNames: headerNames,
        enabled: enabled, whereScope: whereScope, projects: projects
      )
    }
  }

  var json: [String: Any] {
    var out: [String: Any] = [
      "name": name,
      "transport": transport.rawValue,
      "envNames": transport == .stdio ? envNames : [],
      "headerNames": transport == .stdio ? [] : headerNames,
      "enabled": enabled,
    ]
    if let label = label?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty {
      out["label"] = String(label.prefix(80))
    }
    if let catalogueId = catalogueId?.trimmingCharacters(in: .whitespacesAndNewlines), !catalogueId.isEmpty {
      out["catalogueId"] = catalogueId.lowercased()
    }
    if transport == .stdio {
      if let command { out["command"] = command }
      if !args.isEmpty { out["args"] = args }
    } else {
      if let url { out["url"] = url }
    }
    if let whereScope {
      out["where"] = whereScope.json
    }
    if let projects {
      out["projects"] = projects.json
    }
    return out
  }
}

private extension String {
  var nilIfEmpty: String? { isEmpty ? nil : self }
}

// MARK: - Relay client (direct push-relay access — works with no computer awake)

struct McpRegistryRelayClient {
  enum ClientError: Error {
    case signedOut
    case unsupported
    case refused(String)
    case transport

    var userMessage: String {
      switch self {
      case .signedOut: return "Sign in to your \(Brand.name) account to manage MCP servers."
      case .unsupported: return "\(Brand.name)'s account server doesn't support this action yet."
      case .refused(let message): return message
      case .transport: return "Couldn't reach the \(Brand.name) account server. Try again."
      }
    }
  }

  static let settingKey = "mcp.servers"
  static let scopeAll = "all"
  static let secretKind = "secret"
  var session: URLSession = .adeAccount

  /// Reads the account's `mcp.servers` setting row.
  @MainActor
  func readServers() async throws -> [McpRegistryServerItem] {
    guard let base = AccountConfig.attentionRelayBaseURL else { throw ClientError.signedOut }
    var components = URLComponents(url: settingsURL(base), resolvingAgainstBaseURL: false)
    components?.queryItems = [URLQueryItem(name: "scope", value: Self.scopeAll)]
    guard let url = components?.url else { throw ClientError.transport }
    let data = try await send(url: url, method: "GET", body: nil)
    let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    let rows = (object?["settings"] as? [[String: Any]]) ?? []
    let row = rows.first { ($0["key"] as? String) == Self.settingKey && ($0["deleted"] as? Bool) != true }
    let rawList = (row?["value"] as? [[String: Any]]) ?? []
    var seen = Set<String>()
    var servers: [McpRegistryServerItem] = []
    for raw in rawList {
      if let item = McpRegistryServerItem(json: raw), seen.insert(item.name).inserted {
        servers.append(item)
      }
    }
    return servers
  }

  /// Writes the account's `mcp.servers` setting row.
  @MainActor
  func writeServers(_ servers: [McpRegistryServerItem]) async throws {
    guard let base = AccountConfig.attentionRelayBaseURL else { throw ClientError.signedOut }
    let payload: [String: Any] = [
      "deviceId": AccountService.shared.attentionDeviceId,
      "settings": [[
        "scope": Self.scopeAll,
        "key": Self.settingKey,
        "value": servers.map(\.json),
        "changedAt": ISO8601DateFormatter().string(from: Date()),
      ]],
    ]
    let body = try JSONSerialization.data(withJSONObject: payload)
    _ = try await send(url: settingsURL(base), method: "PUT", body: body)
  }

  /// Lists live secret vault keys under scope `all` (key names only — never decrypts values).
  @MainActor
  func listSecretVaultKeys() async throws -> Set<String> {
    guard let base = AccountConfig.attentionRelayBaseURL else { throw ClientError.signedOut }
    var components = URLComponents(url: vaultURL(base).appendingPathComponent("keys"), resolvingAgainstBaseURL: false)
    components?.queryItems = [
      URLQueryItem(name: "scope", value: Self.scopeAll),
      URLQueryItem(name: "kind", value: Self.secretKind),
    ]
    guard let url = components?.url else { throw ClientError.transport }
    let data = try await send(url: url, method: "GET", body: nil)
    let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    let rows = (object?["items"] as? [[String: Any]]) ?? []
    return Set(rows.compactMap { $0["key"] as? String })
  }

  /// Writes one or more MCP secret values directly to the encrypted vault, tagged with `where`.
  @MainActor
  func putSecrets(
    server: String,
    secrets: [McpSecretDraft],
    whereScope: IntegrationWhereScope?
  ) async throws {
    guard !secrets.isEmpty else { return }
    guard let base = AccountConfig.attentionRelayBaseURL else { throw ClientError.signedOut }
    let nowIso = ISO8601DateFormatter().string(from: Date())
    let whereJson: Any = whereScope.map(\.json) ?? NSNull()
    let items: [[String: Any]] = secrets.map { secret in
      var item: [String: Any] = [
        "scope": Self.scopeAll,
        "kind": Self.secretKind,
        "key": McpRegistryServerItem.vaultSecretKey(server: server, field: secret.field, name: secret.name),
        "value": secret.value,
        "writtenAt": nowIso,
      ]
      if whereScope != nil {
        item["where"] = whereJson
      }
      return item
    }
    let payload: [String: Any] = [
      "deviceId": AccountService.shared.attentionDeviceId,
      "sentAt": nowIso,
      "items": items,
    ]
    let body = try JSONSerialization.data(withJSONObject: payload)
    _ = try await send(url: vaultURL(base), method: "PUT", body: body)
  }

  /// Enforces server-side vault `where_scope` on all vaulted credentials of an MCP server
  /// so excluded computers and DAEX Cloud never receive tokens or headers.
  @MainActor
  func syncVaultWhere(keys: [String], whereScope: IntegrationWhereScope?) async throws {
    let mcpKeys = Array(Set(keys)).filter { $0.hasPrefix("mcp/") }.sorted()
    guard !mcpKeys.isEmpty else { return }
    guard let base = AccountConfig.attentionRelayBaseURL else { throw ClientError.signedOut }
    let items: [[String: Any]] = mcpKeys.map { key in
      ["scope": Self.scopeAll, "kind": Self.secretKind, "key": key]
    }
    let wherePayload: Any = (whereScope == nil || whereScope?.isEverywhere == true)
      ? NSNull()
      : whereScope!.json
    let payload: [String: Any] = [
      "items": items,
      "where": wherePayload,
    ]
    let body = try JSONSerialization.data(withJSONObject: payload)
    _ = try await send(url: vaultURL(base).appendingPathComponent("where"), method: "PUT", body: body)
  }

  /// Deletes vaulted keys (e.g. when signing out or removing an MCP server).
  @MainActor
  func deleteVaultKeys(_ keys: [String]) async throws {
    guard !keys.isEmpty else { return }
    guard let base = AccountConfig.attentionRelayBaseURL else { throw ClientError.signedOut }
    var segmentAllowed = CharacterSet.urlPathAllowed
    segmentAllowed.remove("/")
    for key in Set(keys) where key.hasPrefix("mcp/") {
      guard let encodedKey = key.addingPercentEncoding(withAllowedCharacters: segmentAllowed),
            let url = URL(string: "\(vaultURL(base).absoluteString)/\(Self.scopeAll)/\(Self.secretKind)/\(encodedKey)")
      else { continue }
      _ = try await send(url: url, method: "DELETE", body: nil)
    }
  }

  private func settingsURL(_ base: URL) -> URL {
    base.appendingPathComponent("attention").appendingPathComponent("account").appendingPathComponent("settings")
  }

  private func vaultURL(_ base: URL) -> URL {
    base.appendingPathComponent("attention").appendingPathComponent("account").appendingPathComponent("vault")
  }

  @MainActor
  private func send(url: URL, method: String, body: Data?) async throws -> Data {
    let account = AccountService.shared
    guard account.phase == .signedIn, let pairing = await account.pairingSession() else {
      throw ClientError.signedOut
    }
    let urlSession = session
    func request(_ token: String) async throws -> (Data, HTTPURLResponse) {
      var req = URLRequest(url: url)
      req.httpMethod = method
      req.httpBody = body
      req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
      req.setValue("application/json", forHTTPHeaderField: "Accept")
      if body != nil {
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
      }
      req.setValue(UUID().uuidString.lowercased(), forHTTPHeaderField: "X-ADE-Correlation-ID")
      req.timeoutInterval = 12
      req.cachePolicy = .reloadIgnoringLocalCacheData
      do {
        let (data, response) = try await urlSession.data(for: req)
        guard let http = response as? HTTPURLResponse else { throw ClientError.transport }
        return (data, http)
      } catch let err as ClientError {
        throw err
      } catch {
        throw ClientError.transport
      }
    }
    var (data, http) = try await request(pairing.token)
    if http.statusCode == 401,
       account.isPairingCommitAuthorized(pairing.authorization),
       let refreshed = try? await account.freshRelaySession(expectedAuthorization: pairing.authorization).token {
      (data, http) = try await request(refreshed)
    }
    guard account.isPairingCommitAuthorized(pairing.authorization) else { throw ClientError.signedOut }
    switch http.statusCode {
    case 200..<300: return data
    case 404: throw ClientError.unsupported
    case 400, 403, 409, 413, 507:
      let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
      let message = ((object?["error"] as? [String: Any])?["message"] as? String) ?? (object?["error"] as? String)
      throw ClientError.refused(message ?? "\(Brand.name) couldn't save that change.")
    default:
      throw ClientError.transport
    }
  }
}

// MARK: - Store

@MainActor
final class McpRegistryStore: ObservableObject {
  enum Phase: Equatable {
    case loading
    case ready
    case signedOut
    case failed(String)
  }

  @Published private(set) var servers: [McpRegistryServerItem] = []
  @Published private(set) var vaultKeys: Set<String> = []
  @Published private(set) var phase: Phase = .loading
  @Published private(set) var saving = false
  @Published var errorMessage: String?

  private let client = McpRegistryRelayClient()
  private var isFixture = false

  #if DEBUG
  var previewMachines: [IntegrationMachineOption]? = nil
  var previewProjects: [AccountProject]? = nil

  static func previewFixture() -> McpRegistryStore {
    let store = McpRegistryStore()
    store.isFixture = true
    store.phase = .ready
    store.previewMachines = [
      IntegrationMachineOption(key: "mac_studio", name: "Arul’s Mac Studio", subtitle: "Mac", symbol: "desktopcomputer", isCloud: false, online: true),
      IntegrationMachineOption(key: "macbook_pro", name: "MacBook Pro", subtitle: "Mac", symbol: "laptopcomputer", isCloud: false, online: true),
      IntegrationMachineOption(key: "windows_pc", name: "Windows Workstation", subtitle: "Windows", symbol: "pc", isCloud: false, online: false),
      IntegrationMachineOption(key: IntegrationWhereScope.cloudKey, name: Brand.cloudName, subtitle: "Cloud computers", symbol: "cloud.fill", isCloud: true, online: true),
    ]
    store.previewProjects = [
      AccountProject(
        id: "proj_ade", host: "github.com", repoId: 1, repoKey: "repo:github.com/arul28/daex",
        owner: "arul28", name: "DAEX", defaultBranch: "main", addedAt: 1, removedAt: nil, mergedInto: nil, aliases: [], copies: []
      ),
      AccountProject(
        id: "proj_site", host: "github.com", repoId: 2, repoKey: "repo:github.com/arul28/daex-site",
        owner: "arul28", name: "daex-site", defaultBranch: "main", addedAt: 2, removedAt: nil, mergedInto: nil, aliases: [], copies: []
      ),
    ]
    store.servers = [
      McpRegistryServerItem(
        name: "HIGGSFIELD",
        transport: .http,
        url: "https://mcp.higgsfield.ai/mcp",
        enabled: true,
        whereScope: .everywhere,
        projects: .all
      ),
      McpRegistryServerItem(
        name: "sentry",
        catalogueId: "sentry",
        transport: .http,
        url: "https://mcp.sentry.dev/mcp",
        enabled: true,
        whereScope: IntegrationWhereScope(mode: "only", machines: ["mac_studio", IntegrationWhereScope.cloudKey]),
        projects: IntegrationProjectsScope(mode: "only", projects: ["repo:github.com/arul28/daex"], personalChats: false)
      ),
      McpRegistryServerItem(
        name: "ProductHunt",
        transport: .http,
        url: "https://mcp.producthunt.com/mcp",
        enabled: true,
        whereScope: IntegrationWhereScope(mode: "only", machines: ["mac_studio", "macbook_pro"]),
        projects: .all
      ),
      McpRegistryServerItem(
        name: "context7",
        transport: .stdio,
        command: "npx",
        args: ["-y", "@upstash/context7-mcp@latest"],
        envNames: ["CONTEXT7_API_KEY"],
        enabled: true,
        whereScope: IntegrationWhereScope(mode: "only", machines: ["mac_studio", "macbook_pro"]),
        projects: .all
      ),
    ]
    store.vaultKeys = [
      "mcp/HIGGSFIELD/oauth/token",
      "mcp/sentry/oauth/token",
      "mcp/ProductHunt/oauth/required",
      "mcp/context7/env/CONTEXT7_API_KEY",
    ]
    return store
  }
  #endif

  func server(named name: String) -> McpRegistryServerItem? {
    servers.first { $0.name == name }
  }

  func hasOAuthToken(for server: McpRegistryServerItem) -> Bool {
    vaultKeys.contains(McpRegistryServerItem.oauthTokenKey(server: server.name))
  }

  func oauthRequired(for server: McpRegistryServerItem) -> Bool {
    vaultKeys.contains(McpRegistryServerItem.oauthRequiredKey(server: server.name))
  }

  func missingSecrets(for server: McpRegistryServerItem) -> [(field: McpSecretField, name: String)] {
    let headers = server.headerNames.map { (McpSecretField.header, $0) }
    let envs = server.envNames.map { (McpSecretField.env, $0) }
    return (headers + envs).filter { pair in
      !vaultKeys.contains(McpRegistryServerItem.vaultSecretKey(server: server.name, field: pair.0, name: pair.1))
    }
  }

  func heldVaultKeys(for server: McpRegistryServerItem) -> [String] {
    let prefix = McpRegistryServerItem.vaultPrefix(server: server.name)
    var keys = vaultKeys.filter { $0.hasPrefix(prefix) }
    keys.insert(McpRegistryServerItem.oauthTokenKey(server: server.name))
    keys.insert(McpRegistryServerItem.oauthClientKey(server: server.name))
    for h in server.headerNames {
      keys.insert(McpRegistryServerItem.vaultSecretKey(server: server.name, field: .header, name: h))
    }
    for e in server.envNames {
      keys.insert(McpRegistryServerItem.vaultSecretKey(server: server.name, field: .env, name: e))
    }
    return Array(keys).sorted()
  }

  func statusBadge(for server: McpRegistryServerItem, machines: [IntegrationMachineOption]) -> (label: String, tone: ADEKitTone) {
    if !server.enabled { return ("Off", .neutral) }
    if server.effectiveWhere.selectedCount(in: machines) == 0 && !machines.isEmpty {
      return ("No computers", .warn)
    }
    if oauthRequired(for: server) && !hasOAuthToken(for: server) {
      return ("Needs sign-in", .warn)
    }
    if !missingSecrets(for: server).isEmpty {
      return ("Needs key", .warn)
    }
    if hasOAuthToken(for: server) {
      return ("Signed in", .ok)
    }
    return ("Active", .ok)
  }

  func load() async {
    if isFixture { return }
    if AccountService.shared.phase != .signedIn {
      phase = .signedOut
      servers = []
      vaultKeys = []
      return
    }
    if servers.isEmpty { phase = .loading }
    errorMessage = nil
    do {
      async let fetchedServers = client.readServers()
      async let fetchedKeys: Set<String> = {
        (try? await client.listSecretVaultKeys()) ?? []
      }()
      let (nextServers, nextKeys) = try await (fetchedServers, fetchedKeys)
      servers = nextServers
      vaultKeys = nextKeys
      phase = .ready
    } catch let err as McpRegistryRelayClient.ClientError {
      if case .signedOut = err {
        phase = .signedOut
      } else {
        phase = servers.isEmpty ? .failed(err.userMessage) : .ready
        errorMessage = err.userMessage
      }
      mcpRegistryLog.warning("mcp load failed: \(err.userMessage, privacy: .public)")
    } catch {
      let msg = "Couldn't load MCP servers. Try again."
      phase = servers.isEmpty ? .failed(msg) : .ready
      errorMessage = msg
      mcpRegistryLog.warning("mcp load failed: \(error.localizedDescription, privacy: .public)")
    }
  }

  func toggleEnabled(name: String, on: Bool) async {
    await mutateServer(name: name) { server in
      server.enabled = on
    }
  }

  func updateWhere(name: String, whereScope: IntegrationWhereScope) async {
    guard let target = server(named: name) else { return }
    let narrowing = !whereScope.isEverywhere
    if narrowing && !isFixture {
      saving = true
      errorMessage = nil
      do {
        if let freshKeys = try? await client.listSecretVaultKeys() {
          vaultKeys = freshKeys
        }
        try await client.syncVaultWhere(keys: heldVaultKeys(for: target), whereScope: whereScope)
      } catch let err as McpRegistryRelayClient.ClientError {
        saving = false
        errorMessage = "Couldn't restrict credential sync: \(err.userMessage)"
        return
      } catch {
        saving = false
        errorMessage = "Couldn't restrict credential sync. Try again."
        return
      }
      saving = false
    }
    await mutateServer(name: name) { server in
      server.whereScope = whereScope
    }
    guard errorMessage == nil, !narrowing, !isFixture else { return }
    if let updated = server(named: name) {
      do {
        if let freshKeys = try? await client.listSecretVaultKeys() {
          vaultKeys = freshKeys
        }
        try await client.syncVaultWhere(keys: heldVaultKeys(for: updated), whereScope: whereScope)
      } catch let err as McpRegistryRelayClient.ClientError {
        errorMessage = "Saved computers, but couldn't update credential sync scope: \(err.userMessage)"
      } catch {
        errorMessage = "Saved computers, but couldn't update credential sync scope. Try again."
      }
    }
  }

  func updateProjects(name: String, projects: IntegrationProjectsScope) async {
    await mutateServer(name: name) { server in
      server.projects = projects
    }
  }

  func saveServer(_ draft: McpRegistryServerItem, secrets: [McpSecretDraft], isNew: Bool) async -> String? {
    guard McpRegistryServerItem.isValidName(draft.name) else {
      return "Use letters, numbers, dashes, or underscores for the server name."
    }
    if draft.transport == .stdio {
      guard let cmd = draft.command?.trimmingCharacters(in: .whitespacesAndNewlines), !cmd.isEmpty else {
        return "Enter the command to run."
      }
    } else {
      guard let rawUrl = draft.url?.trimmingCharacters(in: .whitespacesAndNewlines),
            rawUrl.lowercased().hasPrefix("http://") || rawUrl.lowercased().hasPrefix("https://")
      else {
        return "Enter a valid http:// or https:// URL."
      }
    }

    saving = true
    errorMessage = nil
    defer { saving = false }

    if isFixture {
      if isNew {
        if servers.contains(where: { $0.name == draft.name }) {
          return "You already have a server named \(draft.name)."
        }
        servers.append(draft)
      } else if let idx = servers.firstIndex(where: { $0.name == draft.name }) {
        servers[idx] = draft
      }
      for secret in secrets where !secret.value.isEmpty {
        vaultKeys.insert(McpRegistryServerItem.vaultSecretKey(server: draft.name, field: secret.field, name: secret.name))
      }
      return nil
    }

    do {
      let current = try await client.readServers()
      var next = current
      var previousWhere: IntegrationWhereScope?
      if isNew {
        if current.contains(where: { $0.name == draft.name }) {
          return "You already have a server named \(draft.name)."
        }
        if current.count >= 32 {
          return "You can have up to 32 MCP servers."
        }
        next.append(draft)
      } else if let idx = current.firstIndex(where: { $0.name == draft.name }) {
        previousWhere = current[idx].whereScope
        next[idx] = draft
      } else {
        return "\(draft.name) was removed on another computer."
      }

      // Write secrets first with `where` so excluded computers & DAEX Cloud never receive them.
      let nonEmptySecrets = secrets.filter { !$0.value.isEmpty }
      if !nonEmptySecrets.isEmpty {
        try await client.putSecrets(server: draft.name, secrets: nonEmptySecrets, whereScope: draft.whereScope)
      }

      try await client.writeServers(next)

      if !isNew && previousWhere != draft.whereScope {
        if let freshKeys = try? await client.listSecretVaultKeys() {
          vaultKeys = freshKeys
        }
        try await client.syncVaultWhere(keys: heldVaultKeys(for: draft), whereScope: draft.whereScope)
      }

      servers = next
      for secret in nonEmptySecrets {
        vaultKeys.insert(McpRegistryServerItem.vaultSecretKey(server: draft.name, field: secret.field, name: secret.name))
      }
      return nil
    } catch let err as McpRegistryRelayClient.ClientError {
      errorMessage = err.userMessage
      return err.userMessage
    } catch {
      let msg = "Couldn't save \(draft.name). Try again."
      errorMessage = msg
      return msg
    }
  }

  func setSecret(server name: String, field: McpSecretField, fieldName: String, value: String) async -> String? {
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return "Enter a value first." }
    saving = true
    errorMessage = nil
    defer { saving = false }
    let key = McpRegistryServerItem.vaultSecretKey(server: name, field: field, name: fieldName)
    if isFixture {
      vaultKeys.insert(key)
      return nil
    }
    do {
      let scope = server(named: name)?.whereScope
      try await client.putSecrets(
        server: name,
        secrets: [McpSecretDraft(field: field, name: fieldName, value: trimmed)],
        whereScope: scope
      )
      vaultKeys.insert(key)
      return nil
    } catch let err as McpRegistryRelayClient.ClientError {
      errorMessage = err.userMessage
      return err.userMessage
    } catch {
      let msg = "Couldn't save that credential. Try again."
      errorMessage = msg
      return msg
    }
  }

  func signOut(name: String) async {
    saving = true
    errorMessage = nil
    defer { saving = false }
    let oauthKeys = [
      McpRegistryServerItem.oauthTokenKey(server: name),
      McpRegistryServerItem.oauthClientKey(server: name),
    ]
    if isFixture {
      for k in oauthKeys { vaultKeys.remove(k) }
      vaultKeys.insert(McpRegistryServerItem.oauthRequiredKey(server: name))
      return
    }
    do {
      try await client.deleteVaultKeys(oauthKeys)
      for k in oauthKeys { vaultKeys.remove(k) }
    } catch let err as McpRegistryRelayClient.ClientError {
      errorMessage = err.userMessage
    } catch {
      errorMessage = "Couldn't sign out of \(name). Try again."
    }
  }

  func removeServer(name: String) async -> Bool {
    saving = true
    errorMessage = nil
    defer { saving = false }
    let removed = server(named: name)
    if isFixture {
      servers.removeAll { $0.name == name }
      let prefix = McpRegistryServerItem.vaultPrefix(server: name)
      vaultKeys = vaultKeys.filter { !$0.hasPrefix(prefix) }
      return true
    }
    do {
      let current = try await client.readServers()
      let next = current.filter { $0.name != name }
      try await client.writeServers(next)
      let prefix = McpRegistryServerItem.vaultPrefix(server: name)
      let keysToDelete = Array(vaultKeys.filter { $0.hasPrefix(prefix) })
        + (removed.map { heldVaultKeys(for: $0) } ?? [])
      try? await client.deleteVaultKeys(keysToDelete)
      servers = next
      vaultKeys = vaultKeys.filter { !$0.hasPrefix(prefix) }
      return true
    } catch let err as McpRegistryRelayClient.ClientError {
      errorMessage = err.userMessage
      return false
    } catch {
      errorMessage = "Couldn't remove \(name). Try again."
      return false
    }
  }

  private func mutateServer(name: String, transform: (inout McpRegistryServerItem) -> Void) async {
    guard let idx = servers.firstIndex(where: { $0.name == name }) else { return }
    let previous = servers[idx]
    var optimistic = previous
    transform(&optimistic)
    servers[idx] = optimistic
    errorMessage = nil
    if isFixture { return }

    saving = true
    defer { saving = false }
    do {
      var fresh = try await client.readServers()
      guard let freshIdx = fresh.firstIndex(where: { $0.name == name }) else {
        servers.removeAll { $0.name == name }
        errorMessage = "\(name) was removed on another computer."
        return
      }
      var updated = fresh[freshIdx]
      transform(&updated)
      fresh[freshIdx] = updated
      try await client.writeServers(fresh)
      servers = fresh
    } catch let err as McpRegistryRelayClient.ClientError {
      if let restoreIdx = servers.firstIndex(where: { $0.name == name }) {
        servers[restoreIdx] = previous
      }
      errorMessage = err.userMessage
    } catch {
      if let restoreIdx = servers.firstIndex(where: { $0.name == name }) {
        servers[restoreIdx] = previous
      }
      errorMessage = "Couldn't save changes to \(name). Try again."
    }
  }
}

// MARK: - Account machine & project lists for scope pickers

@MainActor
func integrationMachineOptions(
  account: AccountService,
  syncService: SyncService,
  override: [IntegrationMachineOption]? = nil
) -> [IntegrationMachineOption] {
  if let override { return override }
  var seen = Set<String>()
  var own: [IntegrationMachineOption] = []
  for machine in account.machines {
    guard !settingsMachineIsCloud(machine, syncService: syncService) else { continue }
    let key = machine.machineKey.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !key.isEmpty, seen.insert(key).inserted else { continue }
    let symbol = machineDeviceSymbol(deviceType: machine.deviceType, platform: machine.platform)
    let subtitle: String = {
      let plat = (machine.platform ?? "").lowercased()
      if plat.contains("darwin") || plat.contains("mac") { return machine.online ? "Mac · Online" : "Mac" }
      if plat.contains("win") { return machine.online ? "Windows · Online" : "Windows" }
      if plat.contains("linux") { return machine.online ? "Linux · Online" : "Linux" }
      return machine.online ? "Online" : "Computer"
    }()
    own.append(IntegrationMachineOption(
      key: key,
      name: machine.displayName,
      subtitle: subtitle,
      symbol: symbol,
      isCloud: false,
      online: machine.online
    ))
  }
  own.sort { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
  own.append(IntegrationMachineOption(
    key: IntegrationWhereScope.cloudKey,
    name: Brand.cloudName,
    subtitle: "Cloud computers",
    symbol: "cloud.fill",
    isCloud: true,
    online: true
  ))
  return own
}
