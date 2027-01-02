import Foundation

// MARK: - Store

@MainActor
final class McpRegistryStore: ObservableObject {
  enum Phase: Equatable {
    case loading
    case ready
    case signedOut
    case failed(String)
  }

  @Published private(set) var settings = McpSettingsIndex()
  var servers: [McpRegistryServerItem] { settings.servers }
  @Published private var credentialRetry: (item: McpRegistryServerItem, clearOAuth: Bool, retiredSlots: Set<String>)?
  var retryCredentialsFor: McpRegistryServerItem? { credentialRetry?.item }
  @Published private(set) var vaultKeys: Set<String> = []
  @Published private(set) var phase: Phase = .loading
  @Published private(set) var saving = false
  @Published var errorMessage: String?

  private static let editConflict = "Connections changed while you were editing. Reload and review access before saving."

  private let client: any McpRegistryClient
  // The view cannot adopt a later login, even if the user id is reused.
  private let owner: String?
  private var loadGeneration = 0
  var isCurrent: Bool { owner != nil && client.isAccountFenceValid(owner) }
  private var signedOut: String { McpRegistryClientError.signedOut.userMessage }
  /// Serializes read-modify-write mutations so rapid taps (e.g. toggling
  /// multiple projects or computers) never race and let an older write win.
  private var mutationTail: Task<Void, Never>?
  private var activeMutations = 0
  private static let maxWhereMachines = McpRegistryLimits.maxWhereMachines
  /// Mirrors push-relay's `MAX_SETTING_VALUE_BYTES` and desktop's `checkMcpSettingSize`.
  private static let maxSettingValueBytes = 16_000

  init(client: (any McpRegistryClient)? = nil) {
    let source = client ?? McpRegistryRelayClient()
    self.client = source
    self.owner = source.currentAccountFence()
  }

  /// Shares one live store per signed-in account across Settings › Integrations
  /// and Settings › Projects using the same `ScreenMemory` slot.
  static func sharedForCurrentAccount() -> McpRegistryStore {
    guard let userId = AccountService.shared.identity?.userId else {
      return McpRegistryStore()
    }
    let scope = "account:\(userId)"
    if let kept = ScreenMemory.shared.value("settings-mcp-servers", scope: scope, as: McpRegistryStore.self), kept.isCurrent {
      return kept
    }
    let store = McpRegistryStore()
    ScreenMemory.shared.store(store, "settings-mcp-servers", scope: scope)
    return store
  }

  private func enqueueMutation<T>(_ work: @escaping (String?) async -> T) async -> T {
    let fence = owner
    loadGeneration += 1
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
    store.settings = McpSettingsIndex(servers: seedServers, access: seedAccess)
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
      let title = members.first?.serviceDisplayName ?? McpCatalogueLookup.vendorName(for: key)
        ?? String(key.drop(while: { $0 != "." }).dropFirst())
      return McpServiceGroup(serviceKey: key, displayName: title, servers: sorted)
    }
    .sorted { lhs, rhs in
      // Put services with a choice of accounts first.
      if (lhs.servers.count > 1) != (rhs.servers.count > 1) { return lhs.servers.count > 1 }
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
    keys.insert(McpRegistryServerItem.oauthRequiredKey(server: server.vaultSlot))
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

  private func read(forWrite: Bool = false) async throws -> McpSettingsIndex {
    guard isCurrent else { throw McpRegistryClientError.signedOut }
    let result = try await client.readSettings(fence: owner)
    guard isCurrent else { throw McpRegistryClientError.signedOut }
    if forWrite && !result.canWrite { throw McpRegistryClientError.unsupported }
    return result
  }

  func projectSettings(for project: AccountProject) async throws -> McpProjectSnapshot {
    let generation = loadGeneration
    let index = try await read()
    if generation == loadGeneration && !saving { settings = index }
    return index.project(project)
  }

  func saveProjectAccess(
    _ access: McpProjectAccess,
    for project: AccountProject,
    original: McpProjectSnapshot
  ) async -> String? {
    guard let row = project.mcpAccessRow else { return "Publish this project before editing access." }
    return await enqueueMutation { [self] fence in
      do {
        var index = try await read(forWrite: true)
        let latest = index.project(project)
        guard latest == original else { settings = index; return Self.editConflict }
        let pin = McpProjectPin(row: row, access: access)
        try Self.checkSize(access.json)
        try await client.writeSettings(servers: nil, pin: pin, expected: latest.revisions, fence: fence)
        guard isCurrent else { return signedOut }
        index.access[row] = access
        settings = index
        return nil
      } catch {
        guard isCurrent else { return signedOut }
        return (error as? McpRegistryClientError)?.userMessage ?? "Couldn't save project access. Try again."
      }
    }
  }

  // MARK: - Registry loading & mutations

  func load() async {
    loadGeneration += 1
    let generation = loadGeneration
    guard isCurrent, client.isSignedIn else {
      phase = .signedOut
      settings = McpSettingsIndex()
      vaultKeys = []
      credentialRetry = nil
      errorMessage = nil
      return
    }
    guard !saving else { return }
    if servers.isEmpty, phase != .ready { phase = .loading }
    errorMessage = nil
    do {
      async let fetchedKeys = client.listSecretVaultKeys(fence: owner)
      let index = try await read()
      let keys = try? await fetchedKeys
      guard generation == loadGeneration, isCurrent else { return }
      settings = index
      if let keys { vaultKeys = keys }
      if keys == nil { errorMessage = "Couldn’t check the saved credentials. Reload to try again." }
      if !index.canWrite { errorMessage = McpRegistryClientError.unsupported.userMessage }
      phase = .ready
    } catch {
      guard generation == loadGeneration, isCurrent else { return }
      let msg = (error as? McpRegistryClientError)?.userMessage ?? "Couldn't load MCP servers. Try again."
      phase = servers.isEmpty ? .failed(msg) : .ready
      errorMessage = msg
    }
  }

  private static func checkSize(_ value: Any) throws {
    guard try JSONSerialization.data(withJSONObject: value).count <= maxSettingValueBytes else {
      throw McpRegistryClientError.refused("These connections exceed the account settings limit. Reduce the configuration and try again.")
    }
  }

  func updateLabel(original: McpRegistryServerItem, label: String) async {
    var item = original
    let clean = label.trimmingCharacters(in: .whitespacesAndNewlines)
    item.label = clean.isEmpty ? nil : String(clean.prefix(80))
    guard item != original else { return }
    let message = await saveServer(item, secrets: [], editing: original)
    if isCurrent, let message { errorMessage = message }
  }

  func saveServer(
    _ draft: McpRegistryServerItem, secrets: [McpSecretDraft],
    editing original: McpRegistryServerItem?,
    replacingIn project: AccountProject? = nil,
    keepOthers: Bool = false,
    confirmedAccounts: [McpRegistryServerItem]? = nil,
    reviewedProject: McpProjectSnapshot? = nil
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
        var index = try await read(forWrite: true)
        // Keep the server list fresh on a conflict, but the editor keeps the
        // exact snapshot that the user reviewed until it is dismissed.
        settings = index
        let current = index.servers
        let projectSettings = project.map { index.project($0) }
        if let projectSettings, projectSettings.access != reviewedProject?.access
          || projectSettings.off != reviewedProject?.off {
          return Self.editConflict
        }
        var next = current
        var item = isNew ? draft.groupedWith(current) : draft
        item.name = trimmedName
        if item.transport == .stdio {
          item.command = item.command?.trimmingCharacters(in: .whitespacesAndNewlines)
          item.url = nil
          item.headerNames = []
        } else {
          item.url = item.url?.trimmingCharacters(in: .whitespacesAndNewlines)
          item.command = nil
          item.args = []
          item.envNames = []
        }
        if let whereScope = item.whereScope, whereScope.isEverywhere {
          item.whereScope = nil
        }
        if let projects = item.projects, projects.isOmissibleDefault {
          item.projects = nil
        }

        let additions = secrets.filter { !$0.value.isEmpty }
        let expectedField: McpSecretField = item.transport == .stdio ? .env : .header
        let declaredNames = Set(item.transport == .stdio ? item.envNames : item.headerNames)
        if additions.contains(where: { $0.field != expectedField || !declaredNames.contains($0.name) }) {
          return "Every entered credential must match a field on this server."
        }

        var previousWhere: IntegrationWhereScope?
        var previousItem: McpRegistryServerItem?
        let siblings: [McpRegistryServerItem]
        var destinationChanged = false
        var rotatesSlot = false

        if isNew {
          item.projectAccountId = nil
          siblings = current.filter { $0.serviceKey == item.serviceKey }
          if siblings.contains(where: { $0.accountDisplayLabel.caseInsensitiveCompare(item.accountDisplayLabel) == .orderedSame }) {
            return "Choose a different label for this account."
          }
          if siblings != (confirmedAccounts ?? []) { return Self.editConflict }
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
          if current.contains(where: { $0.connectionId == item.connectionId || $0.projectSelectionId == item.connectionId }) {
            return Self.editConflict
          }
          next.append(item)
        } else if let idx = current.firstIndex(where: { $0.name == item.name }) {
          let existing = current[idx]
          guard existing == original else { return Self.editConflict }
          previousItem = existing
          previousWhere = existing.whereScope
          // Preserve immutable incarnation, project identity, in-flight reservation & service grouping ids.
          item.connectionId = existing.connectionId
          item.projectAccountId = existing.projectAccountId
          if !item.enabled && item.pendingSince == nil { item.pendingSince = existing.pendingSince }
          if item.enabled { item.pendingSince = nil }
          item.groupId = existing.groupId
          item.catalogueId = existing.catalogueId
          if let error = item.destinationEditError(from: existing, supplying: Set(additions.map(\.name))) {
            return error
          }
          siblings = current.filter { $0.serviceKey == item.serviceKey && $0.name != item.name }
          if siblings.contains(where: { $0.accountDisplayLabel.caseInsensitiveCompare(item.accountDisplayLabel) == .orderedSame }) {
            return "Choose a different label for this account."
          }
          destinationChanged = !item.hasSameDestination(as: existing)
          rotatesSlot = destinationChanged && !additions.isEmpty
          if rotatesSlot {
            item.projectAccountId = existing.projectSelectionId
            var freshId = UUID().uuidString.lowercased()
            while current.contains(where: { $0.connectionId == freshId || $0.projectSelectionId == freshId }) {
              freshId = UUID().uuidString.lowercased()
            }
            item.connectionId = freshId
          }
          next[idx] = item
        } else {
          return "\(item.name) was removed on another computer."
        }

        var pin: McpProjectPin?
        if let project, let snapshot = projectSettings,
           !siblings.isEmpty || snapshot.access.selections[item.serviceKey] != nil {
          guard let row = project.mcpAccessRow, project.mcpScopeKeys.contains(where: item.effectiveProjects.projects.contains) else {
            return "Reload projects before choosing this account."
          }
          let service = item.serviceKey
          let keys = project.mcpScopeKeys
          let others = siblings.filter {
            snapshot.includes($0, keys: keys) && snapshot.access.allowsConnection($0, projectKeys: keys)
          }.map(\.projectSelectionId)
          let ids = (keepOthers ? others : []) + [item.projectSelectionId]
          pin = McpProjectPin(row: row, access: snapshot.access.selectingAccounts(service: service, ids: ids))
        }

        // Match the order in desktop editMcpConnection.
        // - Newly-removed computers are excluded from the OLD vault slot BEFORE `writeSettings`.
        // - Destination + new-secret edits stage all declared values in a fresh slot
        //   under the intersection scope, then clean up the previous slot and widen the new slot.
        // - Same-destination replacements are never written to the existing slot before
        //   the conditional settings commit succeeds.
        let effectivePrevious = previousWhere ?? .everywhere
        let effectiveNext = item.effectiveWhere
        let whereChanged = !isNew && (effectivePrevious.whereMode != effectiveNext.whereMode
          || Set(effectivePrevious.machines) != Set(effectiveNext.machines))
        let fieldsChanged = previousItem?.declaredSecretVaultKeys != item.declaredSecretVaultKeys || destinationChanged
        let preSaveWhere: IntegrationWhereScope? = isNew
          ? item.whereScope
          : (whereChanged ? IntegrationWhereScope.intersecting(effectivePrevious, effectiveNext) : previousWhere)

        if let preSaveWhere, preSaveWhere.whereMode == .except && preSaveWhere.machines.count > Self.maxWhereMachines {
          return "Too many excluded computers to update in one step. Pick specific computers instead."
        }

        try Self.checkSize(next.map(\.json))
        if let pin { try Self.checkSize(pin.access.json) }
        if whereChanged, let preSaveWhere, preSaveWhere != effectivePrevious, let previousItem {
          try await restrictCredentials(for: previousItem, to: preSaveWhere, fence: fence)
        }

        let newKeys = additions.map {
          McpRegistryServerItem.vaultSecretKey(server: item.vaultSlot, field: $0.field, name: $0.name)
        }
        if isNew || rotatesSlot {
          do {
            if !additions.isEmpty {
              try await client.putSecrets(server: item.vaultSlot, secrets: additions, whereScope: preSaveWhere, fence: fence)
            }
            try await client.writeSettings(servers: next, pin: pin,
                                           expected: projectSettings?.revisions ?? index.comparedRows(), fence: fence)
          } catch {
            // A lost response may mean the save landed. Only clean the fresh
            // slot's own keys after confirming the slot is unused.
            if isCurrent, try await reconcileRegistration(
              item, pin: pin, keys: newKeys, retiredSlot: rotatesSlot ? previousItem?.vaultSlot : nil, error: error
            ) {
              return nil
            }
            throw error
          }
          guard isCurrent else { return signedOut }
          index.servers = next
          if let pin { index.access[pin.row] = pin.access }
          settings = index
          vaultKeys.formUnion(newKeys)
          if rotatesSlot {
            await finishCredentialUpdate(item, destinationChanged: false, retiredSlot: previousItem?.vaultSlot)
          }
          return nil
        }

        try await client.writeSettings(servers: next, pin: pin,
                                       expected: projectSettings?.revisions ?? index.comparedRows(), fence: fence)
        guard isCurrent else { return signedOut }
        index.servers = next
        if let pin { index.access[pin.row] = pin.access }
        settings = index
        if !additions.isEmpty {
          do {
            try await client.putSecrets(server: item.vaultSlot, secrets: additions, whereScope: item.whereScope, fence: fence)
            guard isCurrent else { return signedOut }
            vaultKeys.formUnion(newKeys)
          } catch {
            guard isCurrent else { return signedOut }
            if whereChanged || fieldsChanged || previousItem == item {
              await finishCredentialUpdate(item, destinationChanged: destinationChanged)
            }
            let message = (error as? McpRegistryClientError)?.userMessage
              ?? "Saved \(item.accountDisplayLabel), but couldn't update its credentials. Try again."
            errorMessage = message
            return message
          }
        }
        if whereChanged || fieldsChanged || !additions.isEmpty || previousItem == item {
          await finishCredentialUpdate(item, destinationChanged: destinationChanged)
        }
        return nil
      } catch {
        guard isCurrent else { return signedOut }
        let message = (error as? McpRegistryClientError)?.userMessage ?? "Couldn't save \(draft.name). Try again."
        errorMessage = message
        return message
      }
    }
  }

  func setSecret(server original: McpRegistryServerItem, field: McpSecretField, fieldName: String, value: String) async -> String? {
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return "Enter a value first." }
    errorMessage = nil
    let name = original.name
    let key = McpRegistryServerItem.vaultSecretKey(server: original.vaultSlot, field: field, name: fieldName)
    return await enqueueMutation { [self] fence in
      do {
        // Read the account's current server list before writing so a computer
        // restriction added on another device is never undone by a stale copy.
        let fresh = try await read()
        settings = fresh
        guard let target = fresh.servers.first(where: { $0.name == name }), target == original,
              target.declaredSecretVaultKeys.contains(key) else { return Self.editConflict }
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
        guard isCurrent else { return signedOut }
        errorMessage = err.userMessage
        return err.userMessage
      } catch {
        guard isCurrent else { return signedOut }
        let msg = "Couldn't save that credential. Try again."
        errorMessage = msg
        return msg
      }
    }
  }

  func signOut(_ original: McpRegistryServerItem) async {
    errorMessage = nil
    let oauthKeys = [
      McpRegistryServerItem.oauthTokenKey(server: original.vaultSlot),
      McpRegistryServerItem.oauthClientKey(server: original.vaultSlot),
    ]
    await enqueueMutation { [self] fence in
      do {
        let latest = try await read()
        settings = latest
        guard latest.servers.contains(original) else { errorMessage = Self.editConflict; return }
        try await client.deleteVaultKeys(oauthKeys, fence: fence)
        if isCurrent { vaultKeys.subtract(oauthKeys) }
      } catch {
        guard isCurrent else { return }
        errorMessage = (error as? McpRegistryClientError)?.userMessage ?? "Couldn't sign out. Try again."
      }
    }
  }

  func removeServer(_ original: McpRegistryServerItem) async -> Bool {
    errorMessage = nil
    return await enqueueMutation { [self] fence in
      do {
        var index = try await read(forWrite: true)
        guard index.servers.contains(original) else { settings = index; errorMessage = Self.editConflict; return false }
        index.servers.removeAll { $0.name == original.name }
        // An inventory includes obsolete field names too. If the inventory
        // fails, still delete all deterministic keys and the local inventory.
        if let keys = try? await client.listSecretVaultKeys(fence: fence), isCurrent { vaultKeys = keys }
        var removedSet = Set(heldVaultKeys(for: original))
        if let retry = credentialRetry, retry.item.name == original.name {
          for slot in retry.retiredSlots {
            let retiredPrefix = McpRegistryServerItem.vaultPrefix(server: slot)
            removedSet.formUnion(vaultKeys.filter { $0.hasPrefix(retiredPrefix) })
          }
        }
        let removed = removedSet.sorted()
        try await client.writeSettings(servers: index.servers, pin: nil, expected: index.comparedRows(), fence: fence)
        guard isCurrent else { return false }
        settings = index
        if retryCredentialsFor?.name == original.name || retryCredentialsFor?.vaultSlot == original.vaultSlot {
          credentialRetry = nil
        }
        do {
          try await client.deleteVaultKeys(removed, fence: fence)
          if isCurrent { vaultKeys.subtract(removed) }
        } catch {
          guard isCurrent else { return false }
          errorMessage = "Removed \(original.accountDisplayLabel), but couldn't clear all of its saved credentials."
        }
        return true
      } catch {
        guard isCurrent else { return false }
        errorMessage = (error as? McpRegistryClientError)?.userMessage ?? "Couldn’t remove the connection. Try again."
        return false
      }
    }
  }

  private func reconcileRegistration(
    _ item: McpRegistryServerItem, pin: McpProjectPin?, keys: [String], retiredSlot: String? = nil, error: Error
  ) async throws -> Bool {
    if case .signedOut? = error as? McpRegistryClientError { return false }
    do {
      if case .refused? = error as? McpRegistryClientError {
        if !keys.isEmpty { try await client.deleteVaultKeys(keys, fence: owner) }
        return false
      }
      let index = try await read()
      settings = index
      if index.servers.contains(item), pin.map({ index.access[$0.row] == $0.access }) ?? true {
        vaultKeys.formUnion(keys)
        if let retiredSlot {
          await finishCredentialUpdate(item, destinationChanged: false, retiredSlot: retiredSlot)
        }
        return true
      }
      if !keys.isEmpty && !index.servers.contains(where: { $0.vaultSlot == item.vaultSlot }) {
        try await client.deleteVaultKeys(keys, fence: owner)
      }
      return false
    } catch {
      throw McpRegistryClientError.refused("Couldn't confirm the save or clear the new credentials. Review the connection on a computer.")
    }
  }

  private func restrictCredentials(
    for server: McpRegistryServerItem, to whereScope: IntegrationWhereScope, fence: String?
  ) async throws {
    let keys = try await client.listSecretVaultKeys(fence: fence)
    guard isCurrent else { throw McpRegistryClientError.signedOut }
    vaultKeys = keys
    // The sign-in-required marker is non-secret and must reach computers
    // that don't hold the token, just as it does on the desktop.
    let marker = McpRegistryServerItem.oauthRequiredKey(server: server.vaultSlot)
    let restricted = heldVaultKeys(for: server).filter { $0 != marker }
    try await client.syncVaultWhere(keys: restricted, whereScope: whereScope, fence: fence)
  }

  func retryCredentialUpdate() async {
    await enqueueMutation { [self] _ in
      guard let retry = credentialRetry else { return }
      await finishCredentialUpdate(retry.item, destinationChanged: retry.clearOAuth)
    }
  }

  /// Finish only after the registry landed. A retry never replays the edit.
  private func finishCredentialUpdate(
    _ item: McpRegistryServerItem,
    destinationChanged: Bool = false,
    retiredSlot: String? = nil
  ) async {
    // A transport failure before cleanup must preserve the old endpoint's
    // cleanup step. After it succeeds a retry must leave new sign-ins alone.
    let previousRetry = credentialRetry?.item.name == item.name ? credentialRetry : nil
    var clearOAuth = destinationChanged
      || (previousRetry?.item.vaultSlot == item.vaultSlot && previousRetry?.clearOAuth == true)
    var pendingRetiredSlots = previousRetry?.retiredSlots ?? []
    if let retiredSlot, retiredSlot != item.vaultSlot {
      pendingRetiredSlots.insert(retiredSlot)
    }
    do {
      let latest = try await read()
      let activeSlots = Set(latest.servers.map(\.vaultSlot))
      let unusedRetired = pendingRetiredSlots.subtracting(activeSlots)
      guard latest.servers.contains(item) else {
        if !unusedRetired.isEmpty {
          let keys = try await client.listSecretVaultKeys(fence: owner)
          guard isCurrent else { return }
          let retiredKeys = keys.filter { key in
            unusedRetired.contains { key.hasPrefix(McpRegistryServerItem.vaultPrefix(server: $0)) }
          }
          if !retiredKeys.isEmpty { try await client.deleteVaultKeys(Array(retiredKeys), fence: owner) }
          guard isCurrent else { return }
          vaultKeys = keys.subtracting(retiredKeys)
        }
        credentialRetry = nil
        errorMessage = Self.editConflict
        return
      }
      let keys = try await client.listSecretVaultKeys(fence: owner)
      guard isCurrent else { return }
      let prefix = McpRegistryServerItem.vaultPrefix(server: item.vaultSlot)
      var stale = keys.filter { $0.hasPrefix("\(prefix)env/") || $0.hasPrefix("\(prefix)header/") }
        .subtracting(item.declaredSecretVaultKeys)
      if clearOAuth {
        // Sign-ins and the sign-in-required marker belong to the old endpoint.
        stale.formUnion(keys.filter { $0.hasPrefix("\(prefix)oauth/") })
      }
      for slot in unusedRetired {
        let retiredPrefix = McpRegistryServerItem.vaultPrefix(server: slot)
        stale.formUnion(keys.filter { $0.hasPrefix(retiredPrefix) })
      }
      if !stale.isEmpty { try await client.deleteVaultKeys(Array(stale), fence: owner) }
      clearOAuth = false
      pendingRetiredSlots.subtract(unusedRetired)
      guard isCurrent else { return }
      vaultKeys = keys.subtracting(stale)
      let allowed = item.declaredSecretVaultKeys.union([
        McpRegistryServerItem.oauthTokenKey(server: item.vaultSlot),
        McpRegistryServerItem.oauthClientKey(server: item.vaultSlot),
      ])
      let held = allowed.intersection(vaultKeys)
      if !held.isEmpty { try await client.syncVaultWhere(keys: held.sorted(), whereScope: item.whereScope, fence: owner) }
      guard isCurrent else { return }
      if retryCredentialsFor?.name == item.name { credentialRetry = nil }
      errorMessage = nil
    } catch {
      guard isCurrent else { return }
      credentialRetry = (item: item, clearOAuth: clearOAuth, retiredSlots: pendingRetiredSlots)
      errorMessage = "The connection was saved, but credential sync is incomplete. Retry to finish."
    }
  }
}
