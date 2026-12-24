import Foundation
import OSLog

private let mcpRegistryLog = Logger(subsystem: "com.ade.ios", category: "McpRegistry")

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

  private let client: any McpRegistryClient
  /// Serializes read-modify-write mutations so rapid taps (e.g. toggling
  /// multiple projects or computers) never race and let an older write win.
  private var mutationTail: Task<Void, Never>?
  private var activeMutations = 0
  private static let maxWhereMachines = 64

  init(client: (any McpRegistryClient)? = nil) {
    self.client = client ?? McpRegistryRelayClient()
  }

  private func enqueueMutation<T>(_ work: @escaping (String?) async -> T) async -> T {
    let fence = client.currentAccountFence()
    activeMutations += 1
    saving = true
    let previous = mutationTail
    let task = Task<T, Never> {
      await previous?.value
      return await work(fence)
    }
    mutationTail = Task<Void, Never> {
      _ = await task.value
    }
    let result = await task.value
    activeMutations = max(0, activeMutations - 1)
    saving = activeMutations > 0
    return result
  }

  #if DEBUG
  var previewMachines: [IntegrationMachineOption]? = nil
  var previewProjects: [AccountProject]? = nil

  static func previewFixture() -> McpRegistryStore {
    let seedServers = [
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
        whereScope: IntegrationWhereScope(whereMode: .only, machines: ["mac_studio", IntegrationWhereScope.cloudKey]),
        projects: IntegrationProjectsScope(projectsMode: .only, projects: ["repo:github.com/arul28/daex"], personalChats: false)
      ),
      McpRegistryServerItem(
        name: "ProductHunt",
        transport: .http,
        url: "https://mcp.producthunt.com/mcp",
        enabled: true,
        whereScope: IntegrationWhereScope(whereMode: .only, machines: ["mac_studio", "macbook_pro"]),
        projects: .all
      ),
      McpRegistryServerItem(
        name: "context7",
        transport: .stdio,
        command: "npx",
        args: ["-y", "@upstash/context7-mcp@latest"],
        envNames: ["CONTEXT7_API_KEY"],
        enabled: true,
        whereScope: IntegrationWhereScope(whereMode: .only, machines: ["mac_studio", "macbook_pro"]),
        projects: .all
      ),
    ]
    let seedKeys: Set<String> = [
      "mcp/HIGGSFIELD/oauth/token",
      "mcp/sentry/oauth/token",
      "mcp/ProductHunt/oauth/required",
      "mcp/context7/env/CONTEXT7_API_KEY",
    ]
    let store = McpRegistryStore(client: PreviewMcpRegistryClient(servers: seedServers, vaultKeys: seedKeys))
    store.phase = .ready
    store.servers = seedServers
    store.vaultKeys = seedKeys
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
    guard client.isSignedIn, let fence = client.currentAccountFence() else {
      phase = .signedOut
      servers = []
      vaultKeys = []
      return
    }
    if servers.isEmpty, phase != .ready { phase = .loading }
    errorMessage = nil
    do {
      let existingKeys = vaultKeys
      async let fetchedServers = client.readServers(fence: fence)
      async let fetchedKeys: Set<String> = {
        do {
          return try await client.listSecretVaultKeys(fence: fence)
        } catch {
          mcpRegistryLog.warning("mcp vault key list failed during load: \(error.localizedDescription, privacy: .public)")
          return existingKeys
        }
      }()
      let (nextServers, nextKeys) = try await (fetchedServers, fetchedKeys)
      guard client.isAccountFenceValid(fence) else { return }
      servers = nextServers
      vaultKeys = nextKeys
      phase = .ready
    } catch let err as McpRegistryClientError {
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
    guard let idx = servers.firstIndex(where: { $0.name == name }) else { return }
    let optimisticPrevious = servers[idx]
    servers[idx].whereScope = whereScope
    errorMessage = nil

    await enqueueMutation { [self] fence in
      do {
        var fresh = try await client.readServers(fence: fence)
        guard client.isAccountFenceValid(fence) else { return }
        guard let freshIdx = fresh.firstIndex(where: { $0.name == name }) else {
          servers.removeAll { $0.name == name }
          errorMessage = "\(name) was removed on another computer."
          return
        }
        let target = fresh[freshIdx]
        let previousWhere = target.effectiveWhere
        let preSaveWhere = IntegrationWhereScope.intersecting(previousWhere, whereScope)
        if preSaveWhere.whereMode == .except && preSaveWhere.machines.count > Self.maxWhereMachines {
          if let restoreIdx = servers.firstIndex(where: { $0.name == name }) {
            servers[restoreIdx] = optimisticPrevious
          }
          errorMessage = "Too many excluded computers to update in one step. Pick specific computers instead."
          return
        }
        // Security ordering: exclude newly-removed computers from the vault BEFORE
        // writing the server list; reconcile after it lands so widening succeeds
        // only post-save, retries heal interrupted syncs, and concurrent writes
        // during a narrowing window are also restricted.
        if preSaveWhere != previousWhere {
          do {
            try await syncCredentialScope(for: target, whereScope: preSaveWhere, fence: fence)
          } catch let err as McpRegistryClientError {
            if let restoreIdx = servers.firstIndex(where: { $0.name == name }) {
              servers[restoreIdx] = optimisticPrevious
            }
            errorMessage = "Couldn't restrict credential sync: \(err.userMessage)"
            return
          } catch {
            if let restoreIdx = servers.firstIndex(where: { $0.name == name }) {
              servers[restoreIdx] = optimisticPrevious
            }
            errorMessage = "Couldn't restrict credential sync. Try again."
            return
          }
        }

        fresh[freshIdx].whereScope = whereScope
        try await client.writeServers(fresh, fence: fence)
        guard client.isAccountFenceValid(fence) else { return }
        servers = fresh

        do {
          try await syncCredentialScope(for: fresh[freshIdx], whereScope: whereScope, fence: fence)
        } catch let err as McpRegistryClientError {
          errorMessage = "Saved computers, but couldn't update credential sync scope: \(err.userMessage)"
        } catch {
          errorMessage = "Saved computers, but couldn't update credential sync scope. Try again."
        }
      } catch let err as McpRegistryClientError {
        if client.isAccountFenceValid(fence), let restoreIdx = servers.firstIndex(where: { $0.name == name }) {
          servers[restoreIdx] = optimisticPrevious
        }
        errorMessage = err.userMessage
      } catch {
        if client.isAccountFenceValid(fence), let restoreIdx = servers.firstIndex(where: { $0.name == name }) {
          servers[restoreIdx] = optimisticPrevious
        }
        errorMessage = "Couldn't save changes to \(name). Try again."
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

    errorMessage = nil
    return await enqueueMutation { [self] fence in
      do {
        let current = try await client.readServers(fence: fence)
        guard client.isAccountFenceValid(fence) else {
          return McpRegistryClientError.signedOut.userMessage
        }
        var next = current
        var previousWhere: IntegrationWhereScope?
        if isNew {
          if current.contains(where: { $0.name == draft.name }) {
            return "You already have a server named \(draft.name)."
          }
          if current.count >= McpRegistryLimits.maxServers {
            return "You can have up to \(McpRegistryLimits.maxServers) MCP servers."
          }
          next.append(draft)
        } else if let idx = current.firstIndex(where: { $0.name == draft.name }) {
          previousWhere = current[idx].whereScope
          next[idx] = draft
        } else {
          return "\(draft.name) was removed on another computer."
        }

        // Security ordering (mirrors desktop `useMcpRegistry.saveServer`):
        // - Newly-removed computers are excluded from the vault BEFORE `writeServers`.
        // - Newly-added computers are withheld from existing and new secrets until
        //   AFTER `writeServers` lands.
        // - Post-save reconciliation runs on every edit so retries heal failed
        //   post-save syncs and concurrent writes during narrowing are restricted.
        let effectivePrevious = previousWhere ?? .everywhere
        let effectiveNext = draft.effectiveWhere
        let whereChanged = !isNew && effectivePrevious != effectiveNext
        let preSaveWhere: IntegrationWhereScope? = isNew
          ? draft.whereScope
          : (whereChanged ? IntegrationWhereScope.intersecting(effectivePrevious, effectiveNext) : previousWhere)

        if let preSaveWhere, preSaveWhere.whereMode == .except && preSaveWhere.machines.count > Self.maxWhereMachines {
          return "Too many excluded computers to update in one step. Pick specific computers instead."
        }

        if whereChanged, let preSaveWhere, preSaveWhere != effectivePrevious {
          try await syncCredentialScope(for: draft, whereScope: preSaveWhere, fence: fence)
        }

        let nonEmptySecrets = secrets.filter { !$0.value.isEmpty }
        if !nonEmptySecrets.isEmpty {
          try await client.putSecrets(server: draft.name, secrets: nonEmptySecrets, whereScope: preSaveWhere, fence: fence)
        }

        try await client.writeServers(next, fence: fence)
        guard client.isAccountFenceValid(fence) else {
          return McpRegistryClientError.signedOut.userMessage
        }
        servers = next
        for secret in nonEmptySecrets {
          vaultKeys.insert(McpRegistryServerItem.vaultSecretKey(server: draft.name, field: secret.field, name: secret.name))
        }

        if !isNew {
          try await syncCredentialScope(for: draft, whereScope: draft.whereScope, fence: fence)
        }

        return nil
      } catch let err as McpRegistryClientError {
        errorMessage = err.userMessage
        return err.userMessage
      } catch {
        let msg = "Couldn't save \(draft.name). Try again."
        errorMessage = msg
        return msg
      }
    }
  }

  func setSecret(server name: String, field: McpSecretField, fieldName: String, value: String) async -> String? {
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return "Enter a value first." }
    errorMessage = nil
    let key = McpRegistryServerItem.vaultSecretKey(server: name, field: field, name: fieldName)
    return await enqueueMutation { [self] fence in
      do {
        // Read the account's current server list before writing so a computer
        // restriction added on another device is never undone by a stale copy.
        let fresh = try await client.readServers(fence: fence)
        guard client.isAccountFenceValid(fence) else {
          return McpRegistryClientError.signedOut.userMessage
        }
        servers = fresh
        guard let target = fresh.first(where: { $0.name == name }) else {
          let msg = "\(name) was removed on another computer."
          errorMessage = msg
          return msg
        }
        try await client.putSecrets(
          server: name,
          secrets: [McpSecretDraft(field: field, name: fieldName, value: trimmed)],
          whereScope: target.whereScope,
          fence: fence
        )
        guard client.isAccountFenceValid(fence) else {
          return McpRegistryClientError.signedOut.userMessage
        }
        vaultKeys.insert(key)
        return nil
      } catch let err as McpRegistryClientError {
        errorMessage = err.userMessage
        return err.userMessage
      } catch {
        let msg = "Couldn't save that credential. Try again."
        errorMessage = msg
        return msg
      }
    }
  }

  func signOut(name: String) async {
    errorMessage = nil
    let oauthKeys = [
      McpRegistryServerItem.oauthTokenKey(server: name),
      McpRegistryServerItem.oauthClientKey(server: name),
    ]
    await enqueueMutation { [self] fence in
      do {
        try await client.deleteVaultKeys(oauthKeys, fence: fence)
        guard client.isAccountFenceValid(fence) else { return }
        for k in oauthKeys { vaultKeys.remove(k) }
      } catch let err as McpRegistryClientError {
        errorMessage = err.userMessage
      } catch {
        errorMessage = "Couldn't sign out of \(name). Try again."
      }
    }
  }

  func removeServer(name: String) async -> Bool {
    errorMessage = nil
    let removed = server(named: name)
    return await enqueueMutation { [self] fence in
      do {
        let current = try await client.readServers(fence: fence)
        guard client.isAccountFenceValid(fence) else { return false }
        let next = current.filter { $0.name != name }
        try await client.writeServers(next, fence: fence)
        guard client.isAccountFenceValid(fence) else { return false }
        servers = next
        let prefix = McpRegistryServerItem.vaultPrefix(server: name)
        let keysToDelete = Array(vaultKeys.filter { $0.hasPrefix(prefix) })
          + (removed.map { heldVaultKeys(for: $0) } ?? [])
        do {
          try await client.deleteVaultKeys(keysToDelete, fence: fence)
          if client.isAccountFenceValid(fence) {
            vaultKeys = vaultKeys.filter { !$0.hasPrefix(prefix) }
          }
        } catch let err as McpRegistryClientError {
          mcpRegistryLog.error("mcp removeServer(\(name, privacy: .public)) vault cleanup failed: \(err.userMessage, privacy: .public)")
          errorMessage = "Removed \(name), but couldn't clear its saved credentials: \(err.userMessage)"
        } catch {
          mcpRegistryLog.error("mcp removeServer(\(name, privacy: .public)) vault cleanup failed: \(error.localizedDescription, privacy: .public)")
          errorMessage = "Removed \(name), but couldn't clear its saved credentials. Try again."
        }
        return true
      } catch let err as McpRegistryClientError {
        errorMessage = err.userMessage
        return false
      } catch {
        errorMessage = "Couldn't remove \(name). Try again."
        return false
      }
    }
  }

  private func syncCredentialScope(
    for server: McpRegistryServerItem,
    whereScope: IntegrationWhereScope?,
    fence: String?
  ) async throws {
    // Require a fresh key inventory before syncing `where_scope` so credentials
    // added on another computer aren't silently omitted.
    let freshKeys = try await client.listSecretVaultKeys(fence: fence)
    guard client.isAccountFenceValid(fence) else { throw McpRegistryClientError.signedOut }
    vaultKeys = freshKeys
    try await client.syncVaultWhere(keys: heldVaultKeys(for: server), whereScope: whereScope, fence: fence)
  }

  private func mutateServer(name: String, transform: @escaping (inout McpRegistryServerItem) -> Void) async {
    guard let idx = servers.firstIndex(where: { $0.name == name }) else { return }
    let previous = servers[idx]
    var optimistic = previous
    transform(&optimistic)
    servers[idx] = optimistic
    errorMessage = nil

    await enqueueMutation { [self] fence in
      do {
        var fresh = try await client.readServers(fence: fence)
        guard client.isAccountFenceValid(fence) else { return }
        guard let freshIdx = fresh.firstIndex(where: { $0.name == name }) else {
          servers.removeAll { $0.name == name }
          errorMessage = "\(name) was removed on another computer."
          return
        }
        var updated = fresh[freshIdx]
        transform(&updated)
        fresh[freshIdx] = updated
        try await client.writeServers(fresh, fence: fence)
        guard client.isAccountFenceValid(fence) else { return }
        servers = fresh
      } catch let err as McpRegistryClientError {
        if client.isAccountFenceValid(fence), let restoreIdx = servers.firstIndex(where: { $0.name == name }) {
          servers[restoreIdx] = previous
        }
        errorMessage = err.userMessage
      } catch {
        if client.isAccountFenceValid(fence), let restoreIdx = servers.firstIndex(where: { $0.name == name }) {
          servers[restoreIdx] = previous
        }
        errorMessage = "Couldn't save changes to \(name). Try again."
      }
    }
  }
}
