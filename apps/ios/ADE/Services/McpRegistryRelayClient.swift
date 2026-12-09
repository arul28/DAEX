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
  func writeServers(_ servers: [McpRegistryServerItem], fence: String?) async throws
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

  /// Reads the account's `mcp.servers` setting row, following `cursor` across
  /// every page while `truncated` is true so older/newer rows past the 1,000-row
  /// page limit are never missed and adding a server can never overwrite them.
  @MainActor
  func readServers(fence: String?) async throws -> [McpRegistryServerItem] {
    guard let base = AccountConfig.attentionRelayBaseURL else { throw ClientError.signedOut }
    var cursor: String?
    var matchedRow: [String: Any]?
    var pages = 0

    while true {
      pages += 1
      if pages > Self.maxSettingsPages {
        throw ClientError.transport
      }
      var components = URLComponents(url: settingsURL(base), resolvingAgainstBaseURL: false)
      var queryItems = [URLQueryItem(name: "scope", value: Self.scopeAll)]
      if let cursor, !cursor.isEmpty {
        queryItems.append(URLQueryItem(name: "since", value: cursor))
      }
      components?.queryItems = queryItems
      guard let url = components?.url else { throw ClientError.transport }
      let data = try await send(url: url, method: "GET", body: nil, fence: fence)
      let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
      let rows = (object?["settings"] as? [[String: Any]]) ?? []
      for row in rows where (row["key"] as? String) == Self.settingKey {
        if (row["deleted"] as? Bool) == true {
          matchedRow = nil
        } else {
          matchedRow = row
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

    let rawList = (matchedRow?["value"] as? [[String: Any]]) ?? []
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
  func writeServers(_ servers: [McpRegistryServerItem], fence: String?) async throws {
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

  init(servers: [McpRegistryServerItem], vaultKeys: Set<String>) {
    self.storedServers = servers
    self.storedVaultKeys = vaultKeys
  }

  func currentAccountFence() -> String? { "preview" }
  func isAccountFenceValid(_ fence: String?) -> Bool { fence == nil || fence == "preview" }

  func readServers(fence _: String?) async throws -> [McpRegistryServerItem] {
    storedServers
  }

  func writeServers(_ servers: [McpRegistryServerItem], fence _: String?) async throws {
    storedServers = servers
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
