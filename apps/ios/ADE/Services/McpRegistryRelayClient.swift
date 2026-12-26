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
  func readSettings(fence: String?) async throws -> McpSettingsIndex
  func writeSettings(servers: [McpRegistryServerItem]?, pin: McpProjectPin?,
                     expected: [McpSettingRevision], fence: String?) async throws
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

  /// One filtered read covers the registry, aliases, per-project rules and
  /// device exceptions. Older relays ignore the filter, so filter locally too.
  @MainActor
  func readSettings(fence: String?) async throws -> McpSettingsIndex {
    guard let base = AccountConfig.attentionRelayBaseURL else { throw ClientError.signedOut }
    var cursor: String?
    var index = McpSettingsIndex()
    for _ in 0..<Self.maxSettingsPages {
      var components = URLComponents(url: settingsURL(base), resolvingAgainstBaseURL: false)
      var query = [URLQueryItem(name: "mcp", value: "1")]
      if let cursor { query.append(URLQueryItem(name: "since", value: cursor)) }
      components?.queryItems = query
      guard let url = components?.url else { throw ClientError.transport }
      let data = try await send(url: url, method: "GET", body: nil, fence: fence)
      guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any],
            let rows = object["settings"] as? [[String: Any]] else { throw ClientError.transport }
      index.canWrite = index.canWrite && object["conditionalMcpWrites"] as? Bool == true
      for row in rows {
        guard let key = row["key"] as? String, let scope = row["scope"] as? String,
              let revision = row["updatedAt"] as? String else { throw ClientError.transport }
        let ref = McpAccessRow(scope: scope, key: key)
        let deleted = row["deleted"] as? Bool == true
        let value = deleted ? nil : row["value"]
        if ref == .registry {
          index.servers = try decodeServers(value)
        } else if key == "mcp.access" || key.hasPrefix("mcp.access.") {
          index.access[ref] = value.map(McpProjectAccess.normalize)
        } else if key == "mcp.off" || (key.hasPrefix("device.") && key.hasSuffix(".mcp.off")) {
          index.off[ref] = (value as? [Any]).map { entries in
            Set(entries.compactMap { $0 as? String }.filter(McpRegistryServerItem.isValidName))
          }
        } else {
          continue
        }
        index.revisions[ref] = deleted ? nil : revision
      }
      guard object["truncated"] as? Bool == true else { return index }
      guard let next = object["cursor"] as? String, !next.isEmpty, next != cursor else { throw ClientError.transport }
      cursor = next
    }
    throw ClientError.transport
  }

  private func decodeServers(_ stored: Any?) throws -> [McpRegistryServerItem] {
    guard let stored else { return [] }
    guard let rawList = stored as? [[String: Any]], rawList.count <= McpRegistryLimits.maxServers else {
      throw ClientError.refused("Update \(Brand.name) before editing these connections.")
    }
    var seen = Set<String>()
    // Never save a partial registry over a newer or unreadable one.
    return try rawList.map { raw in
      guard let item = McpRegistryServerItem(json: raw), seen.insert(item.name).inserted else {
        throw ClientError.refused("Reload the connections on a computer before editing them here.")
      }
      return item
    }
  }

  @MainActor
  func writeSettings(servers: [McpRegistryServerItem]?, pin: McpProjectPin?,
                     expected: [McpSettingRevision], fence: String?) async throws {
    guard let base = AccountConfig.attentionRelayBaseURL else { throw ClientError.signedOut }
    let changedAt = ISO8601DateFormatter().string(from: Date())
    var rows: [[String: Any]] = []
    if let servers {
      rows.append(["scope": Self.scopeAll, "key": Self.settingKey, "value": servers.map(\.json), "changedAt": changedAt])
    }
    if let pin {
      rows.append(["scope": pin.row.scope, "key": pin.row.key, "value": pin.access.json, "changedAt": changedAt])
    }
    let body = try JSONSerialization.data(withJSONObject: [
      "deviceId": AccountService.shared.attentionDeviceId,
      "settings": rows,
      "expected": expected.map { condition -> [String: Any] in
        ["scope": condition.row.scope, "key": condition.row.key, "revision": condition.revision as Any? ?? NSNull()]
      },
    ] as [String: Any])
    let result = try await send(url: settingsURL(base).appendingPathComponent("mcp"), method: "PUT", body: body, fence: fence)
    guard let answer = try JSONSerialization.jsonObject(with: result) as? [String: Any],
          answer["written"] as? Int == rows.count else { throw ClientError.transport }
    ProductAnalytics.shared.captureFeature(.mcpServers, outcome: .completed)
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
        if !(error is CancellationError) {
          CrashReporting.capture(error, context: ["area": "mcp.relay.request"], withText: false)
        }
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
    case 401: throw ClientError.signedOut
    default:
      if http.statusCode != 429 {
        CrashReporting.capture(ClientError.transport, context: ["area": "mcp.relay.response"], withText: false)
      }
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
  private(set) var storedVaultValues: [String: String]
  private(set) var storedVaultWhere: [String: IntegrationWhereScope] = [:]
  private var storedProjectAccess: [McpAccessRow: McpProjectAccess]

  init(
    servers: [McpRegistryServerItem],
    vaultKeys: Set<String>,
    projectAccess: [McpAccessRow: McpProjectAccess] = [:],
    vaultValues: [String: String] = [:]
  ) {
    self.storedServers = servers
    self.storedVaultValues = vaultValues
    self.storedVaultKeys = vaultKeys.union(vaultValues.keys)
    self.storedProjectAccess = projectAccess
  }

  var accountFence = "preview"
  func currentAccountFence() -> String? { isSignedIn ? accountFence : nil }
  func isAccountFenceValid(_ fence: String?) -> Bool { isSignedIn && fence == accountFence }

  func readSettings(fence _: String?) async throws -> McpSettingsIndex {
    McpSettingsIndex(servers: storedServers, access: storedProjectAccess, revisions: revisions)
  }

  private var revisions: [McpAccessRow: String] = [:]
  var changeRevisionBeforeWrite = false
  var nextWriteError: McpRegistryClientError?
  var dropNextWriteResponse = false

  func seedVaultKey(_ key: String, value: String = "seeded", whereScope: IntegrationWhereScope? = nil) {
    storedVaultKeys.insert(key)
    storedVaultValues[key] = value
    storedVaultWhere[key] = whereScope
  }

  func writeSettings(servers: [McpRegistryServerItem]?, pin: McpProjectPin?,
                     expected: [McpSettingRevision], fence: String?) async throws {
    guard isAccountFenceValid(fence) else { throw McpRegistryClientError.signedOut }
    if changeRevisionBeforeWrite {
      changeRevisionBeforeWrite = false
      revisions[.registry] = UUID().uuidString
    }
    if let error = nextWriteError {
      nextWriteError = nil
      throw error
    }
    guard expected.allSatisfy({ revisions[$0.row] == $0.revision }) else {
      throw McpRegistryClientError.refused("Connections changed on another device.")
    }
    if let pin {
      storedProjectAccess[pin.row] = pin.access
      revisions[pin.row] = UUID().uuidString
    }
    if let servers {
      storedServers = servers
      revisions[.registry] = UUID().uuidString
    }
    if dropNextWriteResponse {
      dropNextWriteResponse = false
      throw McpRegistryClientError.transport
    }
  }

  func listSecretVaultKeys(fence _: String?) async throws -> Set<String> {
    storedVaultKeys
  }

  func putSecrets(
    server: String,
    secrets: [McpSecretDraft],
    whereScope: IntegrationWhereScope?,
    fence _: String?
  ) async throws {
    for secret in secrets where !secret.value.isEmpty {
      let key = McpRegistryServerItem.vaultSecretKey(server: server, field: secret.field, name: secret.name)
      storedVaultKeys.insert(key)
      storedVaultValues[key] = secret.value
      storedVaultWhere[key] = whereScope
    }
  }

  func syncVaultWhere(keys: [String], whereScope: IntegrationWhereScope?, fence _: String?) async throws {
    for key in keys where key.hasPrefix("mcp/") {
      storedVaultWhere[key] = whereScope
    }
  }

  var failNextVaultDelete = false
  func deleteVaultKeys(_ keys: [String], fence _: String?) async throws {
    if failNextVaultDelete {
      failNextVaultDelete = false
      throw McpRegistryClientError.transport
    }
    for key in keys {
      storedVaultKeys.remove(key)
      storedVaultValues.removeValue(forKey: key)
      storedVaultWhere.removeValue(forKey: key)
    }
  }
}
#endif
