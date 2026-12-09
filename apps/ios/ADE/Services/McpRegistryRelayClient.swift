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
  func readServers() async throws -> [McpRegistryServerItem]
  func writeServers(_ servers: [McpRegistryServerItem]) async throws
  func listSecretVaultKeys() async throws -> Set<String>
  func putSecrets(server: String, secrets: [McpSecretDraft], whereScope: IntegrationWhereScope?) async throws
  func syncVaultWhere(keys: [String], whereScope: IntegrationWhereScope?) async throws
  func deleteVaultKeys(_ keys: [String]) async throws
}

/// Direct push-relay access for MCP servers — works even with no computer awake.
struct McpRegistryRelayClient: McpRegistryClient {
  typealias ClientError = McpRegistryClientError

  static let settingKey = "mcp.servers"
  static let scopeAll = "all"
  static let secretKind = "secret"
  private static let maxSettingsPages = 50
  var session: URLSession

  nonisolated init(session: URLSession = .adeAccount) {
    self.session = session
  }

  @MainActor
  var isSignedIn: Bool {
    AccountService.shared.phase == .signedIn
  }

  /// Reads the account's `mcp.servers` setting row, following `cursor` across
  /// every page while `truncated` is true so older/newer rows past the 1,000-row
  /// page limit are never missed and adding a server can never overwrite them.
  @MainActor
  func readServers() async throws -> [McpRegistryServerItem] {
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
      let data = try await send(url: url, method: "GET", body: nil)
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

  func readServers() async throws -> [McpRegistryServerItem] {
    storedServers
  }

  func writeServers(_ servers: [McpRegistryServerItem]) async throws {
    storedServers = servers
  }

  func listSecretVaultKeys() async throws -> Set<String> {
    storedVaultKeys
  }

  func putSecrets(
    server: String,
    secrets: [McpSecretDraft],
    whereScope _: IntegrationWhereScope?
  ) async throws {
    for secret in secrets where !secret.value.isEmpty {
      storedVaultKeys.insert(McpRegistryServerItem.vaultSecretKey(server: server, field: secret.field, name: secret.name))
    }
  }

  func syncVaultWhere(keys _: [String], whereScope _: IntegrationWhereScope?) async throws {}

  func deleteVaultKeys(_ keys: [String]) async throws {
    for key in keys {
      storedVaultKeys.remove(key)
    }
  }
}
#endif
