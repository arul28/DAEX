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

  private static let editConflict = "Connections changed while you were editing. Reload and review access before saving."

  private let client: any McpRegistryClient
  /// Serializes read-modify-write mutations so rapid taps (e.g. toggling
  /// multiple projects or computers) never race and let an older write win.
  private var mutationTail: Task<Void, Never>?
  private var activeMutations = 0
  private static let maxWhereMachines = McpRegistryLimits.maxWhereMachines
  /// Mirrors push-relay's `MAX_SETTING_VALUE_BYTES` and desktop's `checkMcpSettingSize`.
  private static let maxSettingValueBytes = 16_000

  init(client: (any McpRegistryClient)? = nil) {
    self.client = client ?? McpRegistryRelayClient()
  }

  /// Shares one live store per signed-in account across Settings › Integrations
  /// and Settings › Projects using the same `ScreenMemory` slot.
  static func sharedForCurrentAccount() -> McpRegistryStore {
    guard let userId = AccountService.shared.identity?.userId else {
      return McpRegistryStore()
    }
    let scope = "account:\(userId)"
    if let kept = ScreenMemory.shared.value("settings-mcp-servers", scope: scope, as: McpRegistryStore.self) {
      return kept
    }
    let store = McpRegistryStore()
    ScreenMemory.shared.store(store, "settings-mcp-servers", scope: scope)
    return store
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
    let sentryWorkId = "3d8e7b2a-91d4-4c8f-8e4b-1b7c5f1a9001"
    let sentryPersonalId = "3d8e7b2a-91d4-4c8f-8e4b-1b7c5f1a9002"
    let seedServers = [
      McpRegistryServerItem(
        name: "HIGGSFIELD",
        connectionId: "8f12c9b4-2140-4d38-9c6b-52a0e184f010",
        transport: .http,
        url: "https://mcp.higgsfield.ai/mcp",
        enabled: true
      ),
      McpRegistryServerItem(
        name: "sentry",
        connectionId: sentryWorkId,
        label: "Work",
        catalogueId: "sentry",
        transport: .http,
        url: "https://mcp.sentry.dev/mcp",
        enabled: true,
        whereScope: IntegrationWhereScope(whereMode: .only, machines: ["mac_studio", IntegrationWhereScope.cloudKey]),
        projects: IntegrationProjectsScope(projectsMode: .only, projects: ["repo:github.com/arul28/daex"])
      ),
      McpRegistryServerItem(
        name: "sentry-personal",
        connectionId: sentryPersonalId,
        label: "Personal",
        catalogueId: "sentry",
        transport: .http,
        url: "https://mcp.sentry.dev/mcp",
        enabled: true
      ),
      McpRegistryServerItem(
        name: "ProductHunt",
        connectionId: "5a71e0f2-7723-49b0-a11d-8e23f49d2020",
        transport: .http,
        url: "https://mcp.producthunt.com/mcp",
        enabled: true,
        whereScope: IntegrationWhereScope(whereMode: .except, machines: ["windows_pc"])
      ),
      McpRegistryServerItem(
        name: "context7",
        connectionId: "9c43d2a1-5b11-4f92-b07c-3e11a6c03030",
        transport: .stdio,
        command: "npx",
        args: ["-y", "@upstash/context7-mcp@latest"],
        envNames: ["CONTEXT7_API_KEY"],
        enabled: true
      ),
    ]
    let seedKeys: Set<String> = [
      McpRegistryServerItem.oauthTokenKey(server: seedServers[0].vaultSlot),
      McpRegistryServerItem.oauthTokenKey(server: seedServers[1].vaultSlot),
      McpRegistryServerItem.oauthTokenKey(server: seedServers[2].vaultSlot),
      McpRegistryServerItem.oauthRequiredKey(server: seedServers[3].vaultSlot),
      McpRegistryServerItem.vaultSecretKey(server: seedServers[4].vaultSlot, field: .env, name: "CONTEXT7_API_KEY"),
    ]
    let daexRow = McpAccessRow(scope: "repo:github.com/arul28/daex", key: McpAccessRow.settingKey)
    let seedAccess: [McpAccessRow: McpProjectAccess] = [
      daexRow: McpProjectAccess(mode: .all, selections: ["vendor.sentry": [sentryWorkId]]),
    ]
    let store = McpRegistryStore(client: PreviewMcpRegistryClient(
      servers: seedServers,
      vaultKeys: seedKeys,
      projectAccess: seedAccess
    ))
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

  /// Servers shown in UI lists, hiding active in-flight OAuth reservations
  /// (`!enabled && pendingSince` within the last 6 minutes) while keeping them
  /// intact in `servers` for writes and uniqueness checks.
  var visibleServers: [McpRegistryServerItem] {
    let nowMs = Date().timeIntervalSince1970 * 1_000
    return servers.filter { !$0.isPendingRegistration(nowMs: nowMs) }
  }

  /// Visible servers grouped by canonical `serviceKey`, sorted by display name.
  static func serviceGroups(_ snapshot: McpProjectSnapshot) -> [McpServiceGroup] {
    let visible = snapshot.servers.filter { !$0.isPendingRegistration() }
    var grouped: [String: [McpRegistryServerItem]] = [:]
    var order: [String] = []
    for server in visible {
      let key = server.serviceKey
      if grouped[key] == nil { order.append(key) }
      grouped[key, default: []].append(server)
    }
    order.append(contentsOf: snapshot.access.selections.keys.filter { grouped[$0] == nil })
    return order.map { key in
      let members = grouped[key] ?? []
      let sorted = members.sorted { lhs, rhs in
        let cmp = lhs.accountDisplayLabel.localizedCaseInsensitiveCompare(rhs.accountDisplayLabel)
        return cmp == .orderedSame
          ? lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
          : cmp == .orderedAscending
      }
      let title = members.first?.serviceDisplayName ?? String(key.drop(while: { $0 != "." }).dropFirst())
      return McpServiceGroup(serviceKey: key, displayName: title, servers: sorted)
    }
    .sorted { lhs, rhs in
      let cmp = lhs.displayName.localizedCaseInsensitiveCompare(rhs.displayName)
      return cmp == .orderedSame ? lhs.serviceKey < rhs.serviceKey : cmp == .orderedAscending
    }
  }

  func siblingServers(for server: McpRegistryServerItem) -> [McpRegistryServerItem] {
    let key = server.serviceKey
    return visibleServers.filter { $0.serviceKey == key }
  }

  func hasOAuthToken(for server: McpRegistryServerItem) -> Bool {
    vaultKeys.contains(McpRegistryServerItem.oauthTokenKey(server: server.vaultSlot))
  }

  func oauthRequired(for server: McpRegistryServerItem) -> Bool {
    vaultKeys.contains(McpRegistryServerItem.oauthRequiredKey(server: server.vaultSlot))
  }

  func hasSavedAuthHeader(for server: McpRegistryServerItem) -> Bool {
    guard server.transport != .stdio else { return false }
    return server.headerNames.contains { header in
      McpRegistryServerItem.isAuthHeaderName(header)
        && vaultKeys.contains(McpRegistryServerItem.vaultSecretKey(server: server.vaultSlot, field: .header, name: header))
    }
  }

  func needsDesktopSignIn(for server: McpRegistryServerItem) -> Bool {
    guard server.transport != .stdio else { return false }
    guard !hasOAuthToken(for: server), !hasSavedAuthHeader(for: server) else { return false }
    return oauthRequired(for: server) || server.matchedCatalogue?.auth == .oauth
  }

  func missingSecrets(for server: McpRegistryServerItem) -> [(field: McpSecretField, name: String)] {
    let headers = server.headerNames.map { (McpSecretField.header, $0) }
    let envs = server.envNames.map { (McpSecretField.env, $0) }
    return (headers + envs).filter { pair in
      !vaultKeys.contains(McpRegistryServerItem.vaultSecretKey(server: server.vaultSlot, field: pair.0, name: pair.1))
    }
  }

  func heldVaultKeys(for server: McpRegistryServerItem) -> [String] {
    let prefix = McpRegistryServerItem.vaultPrefix(server: server.vaultSlot)
    var keys = vaultKeys.filter { $0.hasPrefix(prefix) }
    keys.insert(McpRegistryServerItem.oauthTokenKey(server: server.vaultSlot))
    keys.insert(McpRegistryServerItem.oauthClientKey(server: server.vaultSlot))
    for h in server.headerNames {
      keys.insert(McpRegistryServerItem.vaultSecretKey(server: server.vaultSlot, field: .header, name: h))
    }
    for e in server.envNames {
      keys.insert(McpRegistryServerItem.vaultSecretKey(server: server.vaultSlot, field: .env, name: e))
    }
    return Array(keys).sorted()
  }

  func statusBadge(for server: McpRegistryServerItem, machines: [IntegrationMachineOption]) -> (label: String, tone: ADEKitTone) {
    if !server.enabled { return ("Off", .neutral) }
    let whereScope = server.effectiveWhere
    if whereScope.whereMode == .only && whereScope.realMachineKeys.isEmpty {
      return ("No computers", .warn)
    }
    if whereScope.whereMode == .only && !machines.isEmpty && whereScope.selectedCount(in: machines) == 0 {
      return ("No computers", .warn)
    }
    let projectsScope = server.effectiveProjects
    if projectsScope.projectsMode == .only && projectsScope.projects.isEmpty && !projectsScope.allowsPersonalChats {
      return ("No projects", .warn)
    }
    if needsDesktopSignIn(for: server) {
      return ("Needs sign-in", .warn)
    }
    if !missingSecrets(for: server).isEmpty {
      return ("Needs key", .warn)
    }
    if hasOAuthToken(for: server) {
      return ("Signed in", .ok)
    }
    if server.matchedCatalogue?.auth == .oauth && !hasSavedAuthHeader(for: server) {
      return ("Needs sign-in", .warn)
    }
    return ("Active", .ok)
  }

  // MARK: - Project access (`mcp.access`)

  func projectSettings(for project: AccountProject) async throws -> McpProjectSnapshot {
    guard let fence = client.currentAccountFence() else { throw McpRegistryClientError.signedOut }
    let snapshot = try await client.readProjectSettings(rows: project.mcpReadAccessRows, fence: fence)
    guard client.isAccountFenceValid(fence) else { throw McpRegistryClientError.signedOut }
    return snapshot
  }

  /// Apply all toggles together. A removed account stays pinned and unavailable
  /// until the person deliberately changes the selection.
  func saveProjectAccess(
    _ access: McpProjectAccess,
    for project: AccountProject,
    original: McpProjectSnapshot
  ) async -> String? {
    guard let row = project.mcpAccessRow else { return "Sync this project before editing access." }
    return await enqueueMutation { [self] fence in
      do {
        let latest = try await client.readProjectSettings(rows: project.mcpReadAccessRows, fence: fence)
        guard client.isAccountFenceValid(fence) else { return McpRegistryClientError.signedOut.userMessage }
        guard latest == original else { return Self.editConflict }
        guard try JSONSerialization.data(withJSONObject: access.json).count <= Self.maxSettingValueBytes else {
          return "These selections exceed the account settings limit. Reduce the selections and try again."
        }
        try await client.writeProjectAccess(access, row: row, fence: fence)
        return nil
      } catch let err as McpRegistryClientError {
        return err.userMessage
      } catch {
        return "Couldn't save project access. Try again."
      }
    }
  }

  // MARK: - Registry loading & mutations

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
      if on {
        server.pendingSince = nil
      }
    }
  }

  func updateLabel(name: String, label: String?) async {
    let clean = label?.trimmingCharacters(in: .whitespacesAndNewlines)
    let normalized = (clean?.isEmpty == false) ? String(clean!.prefix(80)) : nil
    await mutateServer(name: name) { server in
      server.label = normalized
    }
  }

  func updateWhere(name: String, whereScope: IntegrationWhereScope) async {
    guard let idx = servers.firstIndex(where: { $0.name == name }) else { return }
    let storedWhere: IntegrationWhereScope? = whereScope.isEverywhere ? nil : whereScope
    let optimisticPrevious = servers[idx]
    servers[idx].whereScope = storedWhere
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

        fresh[freshIdx].whereScope = storedWhere
        try await client.writeServers(fresh, pin: nil, fence: fence)
        guard client.isAccountFenceValid(fence) else { return }
        servers = fresh

        do {
          try await syncCredentialScope(for: fresh[freshIdx], whereScope: storedWhere, fence: fence)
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
    let stored: IntegrationProjectsScope? = projects.isOmissibleDefault ? nil : projects
    await mutateServer(name: name) { server in
      server.projects = stored
    }
  }

  func saveServer(
    _ draft: McpRegistryServerItem, secrets: [McpSecretDraft],
    editing original: McpRegistryServerItem?,
    replacingIn project: AccountProject? = nil,
    keepOthers: Bool = false,
    confirmedAccounts: [String]? = nil
  ) async -> String? {
    let isNew = original == nil
    let trimmedName = draft.name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard McpRegistryServerItem.isValidName(trimmedName) else {
      return "Use letters, numbers, dashes, or underscores for the server name."
    }
    if McpRegistryServerItem.isReservedName(trimmedName) {
      return "\(Brand.name) uses that name itself. Pick another."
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
        let current: [McpRegistryServerItem]
        let projectSettings: McpProjectSnapshot?
        if let project {
          let snapshot = try await client.readProjectSettings(rows: project.mcpReadAccessRows, fence: fence)
          current = snapshot.servers
          projectSettings = snapshot
        } else {
          current = try await client.readServers(fence: fence)
          projectSettings = nil
        }
        guard client.isAccountFenceValid(fence) else { return McpRegistryClientError.signedOut.userMessage }
        var next = current
        var item = draft
        item.name = trimmedName
        if let whereScope = item.whereScope, whereScope.isEverywhere {
          item.whereScope = nil
        }
        if let projects = item.projects, projects.isOmissibleDefault {
          item.projects = nil
        }

        var previousWhere: IntegrationWhereScope?
        var previousItem: McpRegistryServerItem?
        let siblings = current.filter { $0.serviceKey == item.serviceKey && (isNew || $0.name != item.name) }
        if let label = item.label, siblings.contains(where: { $0.accountDisplayLabel.caseInsensitiveCompare(label) == .orderedSame }) {
          return "Choose a different label for this account."
        }
        if isNew {
          if Set(siblings.map(\.effectiveConnectionId)) != Set(confirmedAccounts ?? []) { return Self.editConflict }
          if current.contains(where: { $0.name == item.name }) {
            return "You already have a server named \(item.name)."
          }
          if current.count >= McpRegistryLimits.maxServers {
            return "You can have up to \(McpRegistryLimits.maxServers) MCP servers."
          }
          // Every new registration created on iOS carries a stable UUID `connectionId`.
          if let existingId = item.connectionId?.trimmingCharacters(in: .whitespacesAndNewlines),
             McpRegistryServerItem.isValidName(existingId) {
            item.connectionId = existingId
          } else {
            item.connectionId = UUID().uuidString.lowercased()
          }
          if current.contains(where: { $0.connectionId == item.connectionId }) { return Self.editConflict }
          next.append(item)
        } else if let idx = current.firstIndex(where: { $0.name == item.name }) {
          let existing = current[idx]
          guard existing == original else { return Self.editConflict }
          previousItem = existing
          previousWhere = existing.whereScope
          // Preserve immutable incarnation, in-flight reservation & service grouping ids across round trips.
          item.connectionId = existing.connectionId
          if !item.enabled && item.pendingSince == nil { item.pendingSince = existing.pendingSince }
          if item.enabled { item.pendingSince = nil }
          if item.groupId == nil { item.groupId = existing.groupId }
          if item.catalogueId == nil { item.catalogueId = existing.catalogueId }
          next[idx] = item
        } else {
          return "\(item.name) was removed on another computer."
        }

        var pin: McpProjectPin?
        if let project, let snapshot = projectSettings {
          guard let row = project.mcpAccessRow, project.mcpScopeKeys.contains(where: item.effectiveProjects.projects.contains) else {
            return "Reload projects before choosing this account."
          }
          let service = item.serviceKey
          let keys = project.mcpScopeKeys
          let others = snapshot.access.selections[service] ?? siblings.filter {
            snapshot.includes($0, keys: keys) && snapshot.access.allowsConnection($0, projectKeys: keys)
          }.map(\.effectiveConnectionId)
          let ids = (keepOthers ? others : []) + [item.effectiveConnectionId]
          pin = McpProjectPin(row: row, access: snapshot.access.selectingAccounts(service: service, ids: ids))
        }

        // Security ordering (mirrors desktop `useMcpRegistry.saveServer`):
        // - Newly-removed computers are excluded from the vault BEFORE `writeServers`.
        // - Newly-added computers are withheld from existing and new secrets until
        //   AFTER `writeServers` lands.
        // - Post-save reconciliation runs on every edit so retries heal failed
        //   post-save syncs and concurrent writes during narrowing are restricted.
        let effectivePrevious = previousWhere ?? .everywhere
        let effectiveNext = item.effectiveWhere
        let whereChanged = !isNew && (effectivePrevious.whereMode != effectiveNext.whereMode
          || Set(effectivePrevious.machines) != Set(effectiveNext.machines))
        let fieldsChanged = previousItem?.declaredSecretVaultKeys != item.declaredSecretVaultKeys
          || previousItem?.transport != item.transport
        let preSaveWhere: IntegrationWhereScope? = isNew
          ? item.whereScope
          : (whereChanged ? IntegrationWhereScope.intersecting(effectivePrevious, effectiveNext) : previousWhere)

        if let preSaveWhere, preSaveWhere.whereMode == .except && preSaveWhere.machines.count > Self.maxWhereMachines {
          return "Too many excluded computers to update in one step. Pick specific computers instead."
        }

        if let encoded = try? JSONSerialization.data(withJSONObject: next.map(\.json)),
           encoded.count > Self.maxSettingValueBytes {
          return "These connections exceed the account settings limit. Reduce the configuration and try again."
        }

        if whereChanged, let preSaveWhere, preSaveWhere != effectivePrevious {
          try await syncCredentialScope(for: item, whereScope: preSaveWhere, fence: fence)
        }

        let nonEmptySecrets = secrets.filter { !$0.value.isEmpty }
        if !nonEmptySecrets.isEmpty {
          try await client.putSecrets(server: item.vaultSlot, secrets: nonEmptySecrets, whereScope: preSaveWhere, fence: fence)
        }

        try await client.writeServers(next, pin: pin, fence: fence)
        guard client.isAccountFenceValid(fence) else {
          return McpRegistryClientError.signedOut.userMessage
        }
        servers = next
        for secret in nonEmptySecrets {
          vaultKeys.insert(McpRegistryServerItem.vaultSecretKey(server: item.vaultSlot, field: secret.field, name: secret.name))
        }

        if !isNew {
          if whereChanged || fieldsChanged || !nonEmptySecrets.isEmpty || previousItem == item {
            try await syncCredentialScope(for: item, whereScope: item.whereScope, fence: fence)
          }
          // Prune secret env/header vault keys removed during edit (never drop OAuth keys on edit).
          if fieldsChanged, let previousItem {
            let kept = item.declaredSecretVaultKeys
            let prefix = McpRegistryServerItem.vaultPrefix(server: item.vaultSlot)
            let envPrefix = "\(prefix)env/"
            let headerPrefix = "\(prefix)header/"
            let candidates = previousItem.declaredSecretVaultKeys.union(
              vaultKeys.filter { $0.hasPrefix(envPrefix) || $0.hasPrefix(headerPrefix) }
            )
            let stale = Array(candidates.subtracting(kept)).sorted()
            if !stale.isEmpty {
              do {
                try await client.deleteVaultKeys(stale, fence: fence)
                if client.isAccountFenceValid(fence) {
                  for key in stale { vaultKeys.remove(key) }
                }
              } catch {
                mcpRegistryLog.warning("mcp edit secret prune failed for \(item.name, privacy: .public): \(error.localizedDescription, privacy: .public)")
              }
            }
          }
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
    guard let original = server(named: name) else { return Self.editConflict }
    let key = McpRegistryServerItem.vaultSecretKey(server: original.vaultSlot, field: field, name: fieldName)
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
        guard target.connectionId == original.connectionId else { return Self.editConflict }
        try await client.putSecrets(
          server: target.vaultSlot,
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
    guard let original = server(named: name) else { return }
    let oauthKeys = [
      McpRegistryServerItem.oauthTokenKey(server: original.vaultSlot),
      McpRegistryServerItem.oauthClientKey(server: original.vaultSlot),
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
    guard let removed = server(named: name) else { return false }
    return await enqueueMutation { [self] fence in
      do {
        let current = try await client.readServers(fence: fence)
        guard client.isAccountFenceValid(fence) else { return false }
        guard current.first(where: { $0.name == name }) == removed else {
          errorMessage = Self.editConflict
          return false
        }
        let next = current.filter { $0.name != name }
        try await client.writeServers(next, pin: nil, fence: fence)
        guard client.isAccountFenceValid(fence) else { return false }
        servers = next
        let prefix = McpRegistryServerItem.vaultPrefix(server: removed.vaultSlot)
        let keysToDelete = heldVaultKeys(for: removed)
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
        try await client.writeServers(fresh, pin: nil, fence: fence)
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
