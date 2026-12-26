import Foundation

// MARK: - Relay client protocol & live push-relay transport

enum McpRegistryClientError: Error {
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

@MainActor
protocol McpRegistryClient {
  var isSignedIn: Bool { get }
  /// Captures the currently signed-in account owner + generation so in-flight
  /// mutations abort instead of writing Account A's data into Account B.
  func currentAccountFence() -> String?
  func isAccountFenceValid(_ fence: String?) -> Bool
  func readServers(fence: String?) async throws -> [McpRegistryServerItem]
  func writeServers(_ servers: [McpRegistryServerItem], pin: McpProjectPin?, fence: String?) async throws
  func readProjectSettings(rows: [McpAccessRow], fence: String?) async throws -> McpProjectSnapshot
  func writeProjectAccess(_ access: McpProjectAccess, row: McpAccessRow, fence: String?) async throws
  func listSecretVaultKeys(fence: String?) async throws -> Set<String>
  func putSecrets(server: String, secrets: [McpSecretDraft], whereScope: IntegrationWhereScope?, fence: String?) async throws
  func syncVaultWhere(keys: [String], whereScope: IntegrationWhereScope?, fence: String?) async throws
  func deleteVaultKeys(_ keys: [String], fence: String?) async throws
}

/// Direct push-relay access for MCP servers — works even with no computer awake.
struct McpRegistryRelayClient: McpRegistryClient {
  typealias ClientError = McpRegistryClientError

  static let settingKey = "mcp.servers"
  static let scopeAll = "all"
  static let secretKind = "secret"
  private static let maxSettingsPages = 50
  private static let maxWhereBatchItems = 50
  var session: URLSession

  nonisolated init(session: URLSession = .adeAccount) {
    self.session = session
  }

  @MainActor
  var isSignedIn: Bool {
    AccountService.shared.phase == .signedIn
  }

  @MainActor
  func currentAccountFence() -> String? {
    guard let auth = AccountService.shared.currentPairingAuthorization else { return nil }
    return "\(auth.ownerId):\(auth.generation)"
  }

  @MainActor
  func isAccountFenceValid(_ fence: String?) -> Bool {
    guard let fence, let current = currentAccountFence() else { return false }
    return current == fence
  }

  /// Reads all live key -> value rows for a single settings scope, following
  /// `cursor` across every page while `truncated` is true so rows past the
  /// 1,000-row page limit are never missed.
  @MainActor
  private func readScopeSettings(scope: String, fence: String?) async throws -> [String: Any] {
    guard let base = AccountConfig.attentionRelayBaseURL else { throw ClientError.signedOut }
    var cursor: String?
    var values: [String: Any] = [:]
    var pages = 0

    while true {
      pages += 1
      if pages > Self.maxSettingsPages {
        throw ClientError.transport
      }
      var components = URLComponents(url: settingsURL(base), resolvingAgainstBaseURL: false)
      var queryItems = [URLQueryItem(name: "scope", value: scope)]
      if let cursor, !cursor.isEmpty {
        queryItems.append(URLQueryItem(name: "since", value: cursor))
      }
      components?.queryItems = queryItems
      guard let url = components?.url else { throw ClientError.transport }
      let data = try await send(url: url, method: "GET", body: nil, fence: fence)
      let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
      guard let rows = object?["settings"] as? [[String: Any]] else { throw ClientError.transport }
      for row in rows {
        guard let key = row["key"] as? String else { continue }
        if (row["deleted"] as? Bool) == true {
          values.removeValue(forKey: key)
        } else if let value = row["value"], !(value is NSNull) {
          values[key] = value
        } else {
          values.removeValue(forKey: key)
        }
      }
      let truncated = (object?["truncated"] as? Bool) == true
      let nextCursor = (object?["cursor"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
      if !truncated {
        break
      }
      guard let nextCursor, !nextCursor.isEmpty, nextCursor != cursor else {
        throw ClientError.transport
      }
      cursor = nextCursor
    }
    return values
  }

  /// Reads the account's `mcp.servers` setting row.
  @MainActor
  func readServers(fence: String?) async throws -> [McpRegistryServerItem] {
    let values = try await readScopeSettings(scope: Self.scopeAll, fence: fence)
    return try decodeServers(in: values)
  }

  private func decodeServers(in values: [String: Any]) throws -> [McpRegistryServerItem] {
    guard let stored = values[Self.settingKey] else { return [] }
    guard let rawList = stored as? [Any] else { throw ClientError.transport }
    var seen = Set<String>()
    var servers: [McpRegistryServerItem] = []
    for entry in rawList {
      if let raw = entry as? [String: Any], let item = McpRegistryServerItem(json: raw), seen.insert(item.name).inserted {
        servers.append(item)
        if servers.count >= McpRegistryLimits.maxServers { break }
      }
    }
    return servers
  }

  /// Fetch each scope at most once. Resolve current and renamed project
  /// addresses in order, independently for the rule and the older off-list.
  @MainActor
  func readProjectSettings(rows: [McpAccessRow], fence: String?) async throws -> McpProjectSnapshot {
    let all = try await readScopeSettings(scope: Self.scopeAll, fence: fence)
    let servers = try decodeServers(in: all)
    var access: McpProjectAccess?
    var off: Set<String>?
    for row in rows {
      let values: [String: Any]
      if row.scope == Self.scopeAll {
        values = all
      } else {
        values = try await readScopeSettings(scope: row.scope, fence: fence)
      }
      if access == nil, let raw = values[row.key] { access = McpProjectAccess.normalize(raw) }
      if off == nil, row.scope != Self.scopeAll, let names = values["mcp.off"] as? [String] {
        off = Set(names)
      }
      if access != nil && off != nil { break }
    }
    return McpProjectSnapshot(servers: servers, access: access ?? .defaultAccess, off: off ?? [])
  }

  @MainActor
  func writeServers(_ servers: [McpRegistryServerItem], pin: McpProjectPin?, fence: String?) async throws {
    // One relay batch for a new account and the project's selection.
    let registry = McpAccessRow(scope: Self.scopeAll, key: Self.settingKey)
    var rows: [(McpAccessRow, Any)] = []
    if let pin { rows.append((pin.row, pin.access.json)) }
    rows.append((registry, servers.map(\.json)))
    try await writeSettings(rows, fence: fence)
  }

  @MainActor
  func writeProjectAccess(_ access: McpProjectAccess, row: McpAccessRow, fence: String?) async throws {
    try await writeSettings([(row, access.json)], fence: fence)
  }

  @MainActor
  private func writeSettings(_ rows: [(McpAccessRow, Any)], fence: String?) async throws {
    guard let base = AccountConfig.attentionRelayBaseURL else { throw ClientError.signedOut }
    let changedAt = ISO8601DateFormatter().string(from: Date())
    let payload: [String: Any] = [
      "deviceId": AccountService.shared.attentionDeviceId,
      "settings": rows.map { row, value in
        ["scope": row.scope, "key": row.key, "value": value, "changedAt": changedAt] as [String: Any]
      },
    ]
    let body = try JSONSerialization.data(withJSONObject: payload)
    _ = try await send(url: settingsURL(base), method: "PUT", body: body, fence: fence)
  }

  /// Lists live secret vault keys under scope `all` (key names only — never decrypts values).
  @MainActor
  func listSecretVaultKeys(fence: String?) async throws -> Set<String> {
    guard let base = AccountConfig.attentionRelayBaseURL else { throw ClientError.signedOut }
    var components = URLComponents(url: vaultURL(base).appendingPathComponent("keys"), resolvingAgainstBaseURL: false)
    components?.queryItems = [
      URLQueryItem(name: "scope", value: Self.scopeAll),
      URLQueryItem(name: "kind", value: Self.secretKind),
    ]
    guard let url = components?.url else { throw ClientError.transport }
    let data = try await send(url: url, method: "GET", body: nil, fence: fence)
    let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    let rows = (object?["items"] as? [[String: Any]]) ?? []
    return Set(rows.compactMap { $0["key"] as? String })
  }

  /// Writes one or more MCP secret values directly to the encrypted vault, tagged with `where`.
  /// `server` is the resolved vault slot, including the legacy name for older connections.
  @MainActor
  func putSecrets(
    server: String,
    secrets: [McpSecretDraft],
    whereScope: IntegrationWhereScope?,
    fence: String?
  ) async throws {
    guard !secrets.isEmpty else { return }
    guard let base = AccountConfig.attentionRelayBaseURL else { throw ClientError.signedOut }
    let nowIso = ISO8601DateFormatter().string(from: Date())
    let restrictedWhere: [String: Any]? = {
      guard let whereScope, !whereScope.isEverywhere else { return nil }
      return whereScope.json
    }()
    let items: [[String: Any]] = secrets.map { secret in
      var item: [String: Any] = [
        "scope": Self.scopeAll,
        "kind": Self.secretKind,
        "key": McpRegistryServerItem.vaultSecretKey(server: server, field: secret.field, name: secret.name),
        "value": secret.value,
        "writtenAt": nowIso,
      ]
      if let restrictedWhere {
        item["where"] = restrictedWhere
      }
      return item
    }
    let payload: [String: Any] = [
      "deviceId": AccountService.shared.attentionDeviceId,
      "sentAt": nowIso,
      "items": items,
    ]
    let body = try JSONSerialization.data(withJSONObject: payload)
    _ = try await send(url: vaultURL(base), method: "PUT", body: body, fence: fence)
  }

  /// Enforces server-side vault `where_scope` on all vaulted credentials of an MCP server
  /// so excluded computers and DAEX Cloud never receive tokens or headers.
  /// Batched in chunks of `maxWhereBatchItems` (50) to stay within push-relay's limit.
  @MainActor
  func syncVaultWhere(keys: [String], whereScope: IntegrationWhereScope?, fence: String?) async throws {
    let mcpKeys = Array(Set(keys)).filter { $0.hasPrefix("mcp/") }.sorted()
    guard !mcpKeys.isEmpty else { return }
    guard let base = AccountConfig.attentionRelayBaseURL else { throw ClientError.signedOut }
    let wherePayload: Any = (whereScope == nil || whereScope?.isEverywhere == true)
      ? NSNull()
      : whereScope!.json
    var offset = 0
    while offset < mcpKeys.count {
      let end = min(offset + Self.maxWhereBatchItems, mcpKeys.count)
      let batch = mcpKeys[offset..<end]
      let items: [[String: Any]] = batch.map { key in
        ["scope": Self.scopeAll, "kind": Self.secretKind, "key": key]
      }
      let payload: [String: Any] = [
        "items": items,
        "where": wherePayload,
      ]
      let body = try JSONSerialization.data(withJSONObject: payload)
      _ = try await send(url: vaultURL(base).appendingPathComponent("where"), method: "PUT", body: body, fence: fence)
      offset = end
    }
  }

  /// Deletes vaulted keys (e.g. when signing out or removing an MCP server).
  @MainActor
  func deleteVaultKeys(_ keys: [String], fence: String?) async throws {
    guard !keys.isEmpty else { return }
    guard let base = AccountConfig.attentionRelayBaseURL else { throw ClientError.signedOut }
    var segmentAllowed = CharacterSet.urlPathAllowed
    segmentAllowed.remove("/")
    for key in Set(keys) where key.hasPrefix("mcp/") {
      guard let encodedKey = key.addingPercentEncoding(withAllowedCharacters: segmentAllowed),
            let url = URL(string: "\(vaultURL(base).absoluteString)/\(Self.scopeAll)/\(Self.secretKind)/\(encodedKey)")
      else { continue }
      _ = try await send(url: url, method: "DELETE", body: nil, fence: fence)
    }
  }

  private func settingsURL(_ base: URL) -> URL {
    base.appendingPathComponent("attention").appendingPathComponent("account").appendingPathComponent("settings")
  }

  private func vaultURL(_ base: URL) -> URL {
    base.appendingPathComponent("attention").appendingPathComponent("account").appendingPathComponent("vault")
  }

  @MainActor
  private func send(url: URL, method: String, body: Data?, fence: String?) async throws -> Data {
    let account = AccountService.shared
    if let fence, !isAccountFenceValid(fence) {
      throw ClientError.signedOut
    }
    guard account.phase == .signedIn, let pairing = await account.pairingSession() else {
      throw ClientError.signedOut
    }
    let actualFence = "\(pairing.authorization.ownerId):\(pairing.authorization.generation)"
    if let fence, fence != actualFence {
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
       (fence == nil || isAccountFenceValid(fence)),
       let refreshed = try? await account.freshRelaySession(expectedAuthorization: pairing.authorization).token {
      (data, http) = try await request(refreshed)
    }
    guard account.isPairingCommitAuthorized(pairing.authorization),
          (fence == nil || isAccountFenceValid(fence)) else {
      throw ClientError.signedOut
    }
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

#if DEBUG
@MainActor
final class PreviewMcpRegistryClient: McpRegistryClient {
  var isSignedIn: Bool = true
  private var storedServers: [McpRegistryServerItem]
  private var storedVaultKeys: Set<String>
  private var storedProjectAccess: [McpAccessRow: McpProjectAccess]

  init(
    servers: [McpRegistryServerItem],
    vaultKeys: Set<String>,
    projectAccess: [McpAccessRow: McpProjectAccess] = [:]
  ) {
    self.storedServers = servers
    self.storedVaultKeys = vaultKeys
    self.storedProjectAccess = projectAccess
  }

  func currentAccountFence() -> String? { "preview" }
  func isAccountFenceValid(_ fence: String?) -> Bool { fence == nil || fence == "preview" }

  func readServers(fence _: String?) async throws -> [McpRegistryServerItem] {
    storedServers
  }

  func writeServers(_ servers: [McpRegistryServerItem], pin: McpProjectPin?, fence _: String?) async throws {
    if let pin { storedProjectAccess[pin.row] = pin.access }
    storedServers = servers
  }

  func readProjectSettings(rows: [McpAccessRow], fence _: String?) async throws -> McpProjectSnapshot {
    let access = rows.compactMap { storedProjectAccess[$0] }.first ?? .defaultAccess
    return McpProjectSnapshot(servers: storedServers, access: access, off: [])
  }

  func writeProjectAccess(_ access: McpProjectAccess, row: McpAccessRow, fence _: String?) async throws {
    storedProjectAccess[row] = access
  }

  func listSecretVaultKeys(fence _: String?) async throws -> Set<String> {
    storedVaultKeys
  }

  func putSecrets(
    server: String,
    secrets: [McpSecretDraft],
    whereScope _: IntegrationWhereScope?,
    fence _: String?
  ) async throws {
    for secret in secrets where !secret.value.isEmpty {
      storedVaultKeys.insert(McpRegistryServerItem.vaultSecretKey(server: server, field: secret.field, name: secret.name))
    }
  }

  func syncVaultWhere(keys _: [String], whereScope _: IntegrationWhereScope?, fence _: String?) async throws {}

  func deleteVaultKeys(_ keys: [String], fence _: String?) async throws {
    for key in keys {
      storedVaultKeys.remove(key)
    }
  }
}
#endif
