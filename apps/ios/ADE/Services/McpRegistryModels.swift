import Foundation

// MARK: - Wire models (mirrors `apps/desktop/src/shared/mcpRegistry.ts`, `mcpProjectAccess.ts`, `mcpCatalogue.ts` & `whereScope.ts`)

enum McpRegistryLimits {
  /// Mirrors `MCP_REGISTRY_LIMITS.maxServers` in `apps/desktop/src/shared/mcpRegistry.ts`.
  static let maxServers = 32
  static let maxNameLength = 64
  static let maxFieldNameLength = 128
  static let maxArgs = 64
  static let maxFieldNames = 32
  static let maxStringLength = 2_000
  static let maxWhereMachines = 64
  static let maxProjectScopeKeys = 128
}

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

// MARK: - Project MCP access (mirrors `apps/desktop/src/shared/mcpProjectAccess.ts`)

enum McpProjectAccessMode: String, Codable, Equatable, Hashable, CaseIterable {
  case all
  case only
}

struct McpAccessRow: Equatable, Hashable {
  let scope: String
  let key: String

  static let settingKey = "mcp.access"
  static let registry = McpAccessRow(scope: "all", key: "mcp.servers")

  /// Mirrors `mcpAccessRow` in `apps/desktop/src/shared/mcpProjectAccess.ts`.
  static func forProjectKey(_ projectKey: String) -> McpAccessRow? {
    let normalized = IntegrationProjectsScope.normalizeProjectKey(projectKey)
    if normalized.hasPrefix("repo:"), normalized.count > 5 {
      return McpAccessRow(scope: normalized, key: settingKey)
    }
    guard normalized.hasPrefix("local:") else { return nil }
    let rest = String(normalized.dropFirst("local:".count))
    let parts = rest.split(separator: ":", omittingEmptySubsequences: false)
    guard parts.count == 2 else { return nil }
    let machineKey = String(parts[0])
    let checkoutId = String(parts[1])
    guard Self.isLocalIdentifierSegment(machineKey),
          checkoutId.hasPrefix("project_"),
          checkoutId.count > "project_".count,
          Self.isLocalIdentifierSegment(checkoutId)
    else { return nil }
    let key = "\(settingKey).\(machineKey).\(checkoutId)"
    guard key.count <= 200 else { return nil }
    return McpAccessRow(scope: "all", key: key)
  }

  private static func isLocalIdentifierSegment(_ raw: String) -> Bool {
    guard !raw.isEmpty else { return false }
    return raw.unicodeScalars.allSatisfy { scalar in
      (scalar >= "a" && scalar <= "z")
        || (scalar >= "0" && scalar <= "9")
        || scalar == "_"
        || scalar == "-"
    }
  }
}

struct McpSettingRevision: Equatable {
  let row: McpAccessRow
  let revision: String?
}

/// Non-secret settings fetched in one paginated read. The order of proved
/// addresses matters, including an explicitly empty exception list.
struct McpSettingsIndex {
  var servers: [McpRegistryServerItem] = []
  var access: [McpAccessRow: McpProjectAccess] = [:]
  var off: [McpAccessRow: Set<String>] = [:]
  var revisions: [McpAccessRow: String] = [:]
  var canWrite = true

  func comparedRows(_ rows: [McpAccessRow] = []) -> [McpSettingRevision] {
    var seen: Set<McpAccessRow> = []
    return ([.registry] + rows).compactMap { row in
      guard seen.insert(row).inserted else { return nil }
      return McpSettingRevision(row: row, revision: revisions[row])
    }
  }

  func project(_ project: AccountProject, includeDeviceRules: Bool = true) -> McpProjectSnapshot {
    let rows = project.mcpReadAccessRows
    let offRows = rows.filter { $0.scope != "all" }.map { McpAccessRow(scope: $0.scope, key: "mcp.off") }
    return McpProjectSnapshot(
      servers: servers,
      access: rows.lazy.compactMap { access[$0] }.first ?? .defaultAccess,
      off: offRows.lazy.compactMap { off[$0] }.first ?? [],
      deviceOff: includeDeviceRules ? off.filter { $0.key.scope == "all" } : [:],
      revisions: comparedRows(rows + offRows)
    )
  }
}

/// Settings needed to review one project. No machine or vault lookup.
struct McpProjectSnapshot: Equatable {
  let servers: [McpRegistryServerItem]
  let access: McpProjectAccess
  let off: Set<String>
  var deviceOff: [McpAccessRow: Set<String>] = [:]
  var revisions: [McpSettingRevision] = []

  func includes(_ server: McpRegistryServerItem, keys: [String]) -> Bool {
    !off.contains(server.name) && server.effectiveProjects.allowsProject(keys: keys)
  }
}

struct McpProjectPin {
  let row: McpAccessRow
  let access: McpProjectAccess
}

struct McpProjectAccess: Equatable, Hashable {
  static let defaultAccess = McpProjectAccess(mode: .all, selections: [:])

  var mode: McpProjectAccessMode
  /// Missing service key means follow the project rule; `[]` means off for this service.
  var selections: [String: [String]]

  init(mode: McpProjectAccessMode = .all, selections: [String: [String]] = [:]) {
    self.mode = mode
    self.selections = selections
  }

  /// Mirrors `normalizeMcpProjectAccess` in `apps/desktop/src/shared/mcpProjectAccess.ts`.
  /// An unfamiliar rule is never treated as consent to turn shared services back on.
  static func normalize(_ raw: Any?) -> McpProjectAccess {
    guard let raw, !(raw is NSNull) else { return .defaultAccess }
    guard let dict = raw as? [String: Any],
          let versionNumber = dict["version"] as? NSNumber,
          !(CFGetTypeID(versionNumber) == CFBooleanGetTypeID()),
          versionNumber.intValue == 1,
          versionNumber.doubleValue == 1,
          let rawSelections = dict["selections"] as? [String: Any]
    else {
      return McpProjectAccess(mode: .only, selections: [:])
    }

    var cleanSelections: [String: [String]] = [:]
    for (service, rawIds) in rawSelections {
      guard isValidServiceKey(service) else { continue }
      if let list = rawIds as? [Any] {
        var seen = Set<String>()
        var ids: [String] = []
        for item in list {
          guard let id = item as? String, isValidConnectionSelectionId(id), seen.insert(id).inserted else { continue }
          ids.append(id)
        }
        cleanSelections[service] = ids
      } else {
        cleanSelections[service] = []
      }
    }
    let parsedMode: McpProjectAccessMode = (dict["mode"] as? String) == "all" ? .all : .only
    return McpProjectAccess(mode: parsedMode, selections: cleanSelections)
  }

  var json: [String: Any] {
    [
      "version": 1,
      "mode": mode.rawValue,
      "selections": selections,
    ]
  }

  /// Mirrors `selectMcpAccounts` in `apps/desktop/src/shared/mcpProjectAccess.ts`.
  func selectingAccounts(service: String, ids: [String]?) -> McpProjectAccess {
    var next = selections
    if let ids {
      var seen = Set<String>()
      next[service] = ids.filter { seen.insert($0).inserted }
    } else {
      next.removeValue(forKey: service)
    }
    return McpProjectAccess(mode: mode, selections: next)
  }

  /// Mirrors `mcpProjectAllowsConnection` in `apps/desktop/src/shared/mcpProjectAccess.ts`.
  /// Match the selection before checking machine, credentials or health. A
  /// missing selection stays unavailable; no other account takes its place.
  func allowsConnection(
    _ server: McpRegistryServerItem,
    projectKeys: [String],
    isPersonalChat: Bool = false
  ) -> Bool {
    if let projects = server.projects, !projects.allowsProject(keys: projectKeys, isPersonalChat: isPersonalChat) {
      return false
    }
    if isPersonalChat { return true }
    if let choice = selections[server.serviceKey] {
      return choice.contains(server.projectSelectionId)
    }
    // Explicitly choosing "Only selected projects" during setup is itself a grant.
    return mode == .all || server.projects?.projectsMode == .only
  }

  static func isValidServiceKey(_ raw: String) -> Bool {
    let lower = raw.lowercased()
    let suffix: Substring
    if lower.hasPrefix("vendor.") {
      suffix = raw.dropFirst("vendor.".count)
    } else if lower.hasPrefix("server.") {
      suffix = raw.dropFirst("server.".count)
    } else {
      return false
    }
    guard !suffix.isEmpty, suffix.count <= 64 else { return false }
    return suffix.unicodeScalars.allSatisfy(Self.isIdChar)
  }

  static func isValidConnectionSelectionId(_ raw: String) -> Bool {
    let body: Substring = raw.lowercased().hasPrefix("legacy:")
      ? raw.dropFirst("legacy:".count)
      : Substring(raw)
    guard !body.isEmpty, body.count <= 64 else { return false }
    return body.unicodeScalars.allSatisfy(Self.isIdChar)
  }

  private static func isIdChar(_ scalar: UnicodeScalar) -> Bool {
    (scalar >= "A" && scalar <= "Z")
      || (scalar >= "a" && scalar <= "z")
      || (scalar >= "0" && scalar <= "9")
      || scalar == "_"
      || scalar == "-"
  }
}

extension AccountProject {
  /// Primary canonical project scope key (`repo:<host>/<owner>/<name>` or `local:<machineKey>:<checkoutId>`).
  var mcpPrimaryScopeKey: String {
    let normalized = IntegrationProjectsScope.normalizeProjectKey(repoKey)
    // A directory alias set that no longer includes the primary GitHub
    // address means someone reclaimed it. Never write to that new owner.
    if isGitHub && !aliases.isEmpty && !aliases.contains(repoKey) { return "" }
    if McpAccessRow.forProjectKey(normalized) != nil { return normalized }
    if storageKind == "local", let copy = copies.first {
      return IntegrationProjectsScope.normalizeProjectKey("local:\(copy.machineKey):\(copy.checkoutId)")
    }
    return ""
  }

  /// Every scope key this project can match (workspace key, rename aliases, and
  /// machine-bound checkout keys for legacy local scopes).
  var mcpScopeKeys: [String] {
    var seen = Set<String>()
    var keys: [String] = []
    func push(_ raw: String) {
      let normalized = IntegrationProjectsScope.normalizeProjectKey(raw)
      guard McpAccessRow.forProjectKey(normalized) != nil, seen.insert(normalized).inserted else { return }
      keys.append(normalized)
    }
    push(mcpPrimaryScopeKey)
    for alias in aliases { push(alias) }
    if storageKind == "local" {
      for copy in copies {
        push("local:\(copy.machineKey):\(copy.checkoutId)")
      }
    }
    return keys
  }

  /// Canonical settings row where this project's `mcp.access` rule is written.
  var mcpAccessRow: McpAccessRow? {
    McpAccessRow.forProjectKey(mcpPrimaryScopeKey)
  }

  /// Ordered settings rows to read for `mcp.access`: current canonical address
  /// first, then proved aliases (mirrors `readMcpProjectAccess`).
  var mcpReadAccessRows: [McpAccessRow] {
    var seen = Set<McpAccessRow>()
    var rows: [McpAccessRow] = []
    for key in mcpScopeKeys {
      if let row = McpAccessRow.forProjectKey(key), seen.insert(row).inserted {
        rows.append(row)
      }
    }
    return rows
  }
}

// MARK: - Catalogue metadata lookup (mirrors `matchMcpCatalogue` in `apps/desktop/src/shared/mcpCatalogue.ts`)

enum McpCatalogueAuthKind: Equatable {
  case oauth
  case header
  case env
  case none
}

struct McpCatalogueMatch: Equatable {
  let id: String
  let name: String
  let auth: McpCatalogueAuthKind
  let isNative: Bool
}

enum McpCatalogueLookup {
  struct Entry {
    let id: String
    let name: String
    let isStdio: Bool
    let normalizedUrl: String?
    let runnerPackage: String?
    let auth: McpCatalogueAuthKind
    let isNative: Bool
  }

  private static let packageRunners: Set<String> = ["npx", "bunx", "uvx", "pnpx"]
  private static let plainRunnerOptions: Set<String> = ["-y", "--yes"]

  private static let byId: [String: Entry] = Dictionary(uniqueKeysWithValues: entries.map { ($0.id, $0) })

  private static let byTarget: [String: Entry] = Dictionary(entries.compactMap { entry in
    (entry.isStdio ? entry.runnerPackage : entry.normalizedUrl).map { ($0, entry) }
  }, uniquingKeysWith: { first, _ in first })

  static func vendorName(for service: String) -> String? {
    guard service.hasPrefix("vendor.") else { return nil }
    return byId[String(service.dropFirst("vendor.".count))]?.name
  }

  /// Preserve query and user info for identity comparisons. The catalogue
  /// lookup alone can ignore them when identifying a service logo.
  static func sameEndpoint(_ left: String?, _ right: String?) -> Bool {
    func key(_ raw: String?) -> String? {
      guard let raw, var url = URLComponents(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)),
            let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased() else { return nil }
      url.host = host
      url.scheme = scheme
      url.fragment = nil
      if (scheme == "https" && url.port == 443) || (scheme == "http" && url.port == 80) { url.port = nil }
      var path = url.percentEncodedPath
      while path.hasSuffix("/") { path.removeLast() }
      url.percentEncodedPath = path
      return url.string
    }
    guard let target = key(left) else { return false }
    return target == key(right)
  }

  static func match(server: McpRegistryServerItem) -> McpCatalogueMatch? {
    if let catalogueId = server.catalogueId?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
       let found = byId[catalogueId] {
      return McpCatalogueMatch(id: found.id, name: found.name, auth: found.auth, isNative: found.isNative)
    }
    if server.transport == .stdio {
      guard let pkg = runnerPackage(command: server.command, args: server.args),
            let found = byTarget[pkg]
      else { return nil }
      return McpCatalogueMatch(id: found.id, name: found.name, auth: found.auth, isNative: found.isNative)
    }
    guard let url = normalizedUrl(server.url),
          let found = byTarget[url]
    else { return nil }
    return McpCatalogueMatch(id: found.id, name: found.name, auth: found.auth, isNative: found.isNative)
  }

  private static func normalizedUrl(_ raw: String?) -> String? {
    guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
          !trimmed.isEmpty,
          let components = URLComponents(string: trimmed),
          let scheme = components.scheme?.lowercased(),
          scheme == "http" || scheme == "https",
          let host = components.host?.lowercased(),
          !host.isEmpty
    else { return nil }
    let portSuffix: String
    if let port = components.port,
       !((scheme == "http" && port == 80) || (scheme == "https" && port == 443)) {
      portSuffix = ":\(port)"
    } else {
      portSuffix = ""
    }
    var path = components.path
    while path.hasSuffix("/") { path.removeLast() }
    return "\(scheme)://\(host)\(portSuffix)\(path)"
  }

  private static func runnerPackage(command: String?, args: [String]) -> String? {
    guard let rawCmd = command?.trimmingCharacters(in: .whitespacesAndNewlines), !rawCmd.isEmpty else { return nil }
    var runner = rawCmd
      .split(whereSeparator: { $0 == "/" || $0 == "\\" })
      .last
      .map(String.init)?
      .lowercased() ?? ""
    if runner.hasSuffix(".cmd") || runner.hasSuffix(".exe") {
      runner = String(runner.dropLast(4))
    }
    guard packageRunners.contains(runner) else { return nil }
    var spec: String?
    for arg in args {
      if !arg.hasPrefix("-") {
        spec = arg
        break
      }
      if !plainRunnerOptions.contains(arg) { return nil }
    }
    guard let spec, !spec.isEmpty else { return nil }
    if let lastAt = spec.lastIndex(of: "@"), lastAt > spec.startIndex {
      return String(spec[..<lastAt]).lowercased()
    }
    return spec.lowercased()
  }
}

// MARK: - Registry Server Item

struct McpRegistryServerItem: Identifiable, Equatable {
  /// Mirrors `ADE_RESERVED_MCP_SERVER_NAMES` in `apps/desktop/src/shared/callerMcpServers.ts`.
  private static let reservedNamesLower: Set<String> = [
    "computer_use",
    "daex-cto",
    "daex_cto",
    "ade-cto",
    "ade_cto",
    "daex-apps",
    "daex_apps",
  ]

  var name: String
  /// Immutable registration incarnation id (`connectionId` in `mcp.servers`).
  /// New registrations on iOS assign a stable UUID; older rows may omit it.
  var connectionId: String?
  /// Optional stable project-selection identity preserved when an edit rotates
  /// `connectionId` to stage new credentials for a changed destination.
  /// Used ONLY for project selections (`projectSelectionId`), never for
  /// `vaultSlot`, OAuth keys, or stale-version checks.
  var projectAccountId: String?
  /// Optional epoch-ms timestamp for a disabled in-flight OAuth reservation
  /// (`pendingSince` in `mcp.servers`). Preserved across round trips while `!enabled`.
  var pendingSince: Double?
  /// Optional group id linking multiple custom accounts of the same service.
  var groupId: String?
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

  /// Mirrors `isPendingMcpRegistration` in `apps/desktop/src/shared/mcpRegistration.ts`:
  /// a disabled reservation within the 6-minute sign-in window is hidden from lists
  /// while still preserved during registry writes.
  static let pendingRegistrationWindowMs: Double = 6 * 60 * 1_000

  func isPendingRegistration(nowMs: Double = Date().timeIntervalSince1970 * 1_000) -> Bool {
    guard !enabled, let pendingSince, pendingSince.isFinite else { return false }
    return nowMs - pendingSince < Self.pendingRegistrationWindowMs
  }

  /// Mirrors `mcpProjectAccountId` / `mcpConnectionId` in `apps/desktop/src/shared/mcpProjectAccess.ts`.
  var projectSelectionId: String {
    if let connectionId = connectionId?.trimmingCharacters(in: .whitespacesAndNewlines),
       Self.isValidName(connectionId) {
      if let projectAccountId = projectAccountId?.trimmingCharacters(in: .whitespacesAndNewlines),
         Self.isValidProjectAccountId(projectAccountId, serverName: name) {
        return projectAccountId
      }
      return connectionId
    }
    return "legacy:\(name)"
  }

  /// True when two definitions point to the same transport kind (stdio vs remote)
  /// and the same endpoint URL or command + arguments.
  func hasSameDestination(as other: McpRegistryServerItem) -> Bool {
    if (transport == .stdio) != (other.transport == .stdio) { return false }
    if transport == .stdio {
      return command == other.command && args == other.args
    }
    return url == other.url
  }

  /// Keep the form and the conditional write on the same rules. The form
  /// can separately ask for approval to reuse all previously saved values.
  func destinationEditError(from original: Self, supplying fields: Set<String>) -> String? {
    guard !hasSameDestination(as: original) else { return nil }
    // A stored catalogue label may still name the old service. Check the
    // actual targets independently before carrying this account's grants.
    var before = original
    var after = self
    before.catalogueId = nil
    after.catalogueId = nil
    guard serviceKey == original.serviceKey, before.matchedCatalogue?.id == after.matchedCatalogue?.id else {
      return "This is a different service. Add a new connection to keep your current project settings."
    }
    if !fields.isEmpty {
      let required = Set(transport == .stdio ? envNames : headerNames)
      if !required.isSubset(of: fields) {
        return "Enter every value for this new destination or remove any fields you don’t need."
      }
    }
    return nil
  }

  /// Group a second custom connection by the same target as the reviewed one.
  /// A URL alone never identifies a sign-in.
  func groupedWith(_ servers: [McpRegistryServerItem]) -> Self {
    guard matchedCatalogue?.isNative != false, groupId == nil else { return self }
    let same = servers.first { other in
      transport == .stdio
        ? other.transport == .stdio && other.command == command && other.args == args
        : other.transport != .stdio && McpCatalogueLookup.sameEndpoint(other.url, url)
    }
    guard let same else { return self }
    var grouped = self
    grouped.groupId = same.groupId ?? same.name
    return grouped
  }

  var matchedCatalogue: McpCatalogueMatch? {
    McpCatalogueLookup.match(server: self)
  }

  /// Mirrors `mcpServiceKey` in `apps/desktop/src/shared/mcpProjectAccess.ts`.
  var serviceKey: String {
    if let match = matchedCatalogue, !match.isNative {
      return "vendor.\(match.id)"
    }
    return "server.\(groupId ?? name)"
  }

  /// Human-friendly service name shared across sibling accounts.
  var serviceDisplayName: String {
    if let match = matchedCatalogue, !match.isNative {
      return match.name
    }
    return groupId ?? name
  }

  /// Short label distinguishing one account within its service (e.g. "Work", "Personal").
  var accountDisplayLabel: String {
    if let label = label?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty {
      return label
    }
    if let match = matchedCatalogue, !match.isNative, name.lowercased() == match.id {
      return match.name
    }
    return name
  }

  var displayName: String {
    let trimmedLabel = label?.trimmingCharacters(in: .whitespacesAndNewlines)
    if let match = matchedCatalogue, !match.isNative {
      if let trimmedLabel, !trimmedLabel.isEmpty {
        if trimmedLabel.caseInsensitiveCompare(match.name) == .orderedSame {
          return match.name
        }
        return "\(match.name) · \(trimmedLabel)"
      }
      return name.lowercased() == match.id ? match.name : "\(match.name) · \(name)"
    }
    if let trimmedLabel, !trimmedLabel.isEmpty {
      let stem = groupId ?? name
      if trimmedLabel.caseInsensitiveCompare(stem) == .orderedSame {
        return trimmedLabel
      }
      return "\(stem) · \(trimmedLabel)"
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

  /// Matches mcpSecretVaultKeyPrefix on desktop. A tool name can't begin
  /// with an underscore, so the new ID slots never overlap legacy keys.
  var vaultSlot: String {
    guard let id = connectionId?.trimmingCharacters(in: .whitespacesAndNewlines),
          Self.isValidName(id) else { return name }
    return "_\(id)"
  }

  /// All vault secret keys declared by this server's `envNames` or `headerNames`.
  var declaredSecretVaultKeys: Set<String> {
    if transport == .stdio {
      return Set(envNames.map { Self.vaultSecretKey(server: vaultSlot, field: .env, name: $0) })
    }
    return Set(headerNames.map { Self.vaultSecretKey(server: vaultSlot, field: .header, name: $0) })
  }

  static func isReservedName(_ raw: String) -> Bool {
    reservedNamesLower.contains(raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
  }

  static func isValidName(_ raw: String) -> Bool {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed.count <= McpRegistryLimits.maxNameLength,
          let first = trimmed.unicodeScalars.first else { return false }
    guard isAsciiAlphaNum(first) else { return false }
    return trimmed.unicodeScalars.allSatisfy { isAsciiAlphaNum($0) || $0 == "_" || $0 == "-" }
  }

  static func isValidProjectAccountId(_ raw: String, serverName: String) -> Bool {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    return isValidName(trimmed) || trimmed == "legacy:\(serverName)"
  }

  static func isValidFieldName(_ raw: String) -> Bool {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed.count <= McpRegistryLimits.maxFieldNameLength else { return false }
    return trimmed.unicodeScalars.allSatisfy { isAsciiAlphaNum($0) || $0 == "_" || $0 == "-" }
  }

  /// Mirrors `isMcpAuthHeaderName` in `apps/desktop/src/shared/mcpRegistry.ts`.
  static func isAuthHeaderName(_ name: String) -> Bool {
    let lower = name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if lower == "authorization" || lower == "proxy-authorization" || lower == "cookie" {
      return true
    }
    return ["token", "key", "secret", "auth", "credential", "bearer"].contains { lower.contains($0) }
  }

  /// Mirrors `nextUniqueMcpServerName` in `apps/desktop/src/shared/mcpRegistry.ts`.
  static func nextUniqueName(
    baseName: String,
    label: String?,
    existingNames: [String]
  ) -> String {
    let taken = Set(existingNames.map { $0.lowercased() })
    let base = sanitizeSlug(baseName, allowUnderscore: true).nilIfEmpty ?? "server"
    let slug = sanitizeSlug(label ?? "", allowUnderscore: false)

    func candidate(_ suffix: String) -> String {
      let combined = slug.isEmpty ? base : "\(base)-\(slug)"
      let maxStem = max(1, McpRegistryLimits.maxNameLength - suffix.count)
      var stem = String(combined.prefix(maxStem))
      while stem.hasSuffix("-") { stem.removeLast() }
      return (stem.isEmpty ? "server" : stem) + suffix
    }

    let first = candidate("")
    if isValidName(first), !isReservedName(first), !taken.contains(first.lowercased()) {
      return first
    }
    let plain = String(base.prefix(McpRegistryLimits.maxNameLength))
    if isValidName(plain), !isReservedName(plain), !taken.contains(plain.lowercased()) {
      return plain
    }
    var index = 2
    while true {
      let next = candidate("-\(index)")
      if isValidName(next), !isReservedName(next), !taken.contains(next.lowercased()) {
        return next
      }
      index += 1
    }
  }

  private static func sanitizeSlug(_ raw: String, allowUnderscore: Bool) -> String {
    let lowered = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    var result = ""
    var lastWasDash = false
    for scalar in lowered.unicodeScalars {
      let allowed = isAsciiAlphaNum(scalar) || (allowUnderscore && (scalar == "_" || scalar == "-"))
      if allowed {
        result.unicodeScalars.append(scalar)
        lastWasDash = scalar == "-"
      } else if !lastWasDash && !result.isEmpty {
        result.append("-")
        lastWasDash = true
      }
    }
    while result.hasPrefix("-") || result.hasPrefix("_") { result.removeFirst() }
    while result.hasSuffix("-") { result.removeLast() }
    return result
  }

  private static func isAsciiAlphaNum(_ scalar: UnicodeScalar) -> Bool {
    (scalar >= "A" && scalar <= "Z")
      || (scalar >= "a" && scalar <= "z")
      || (scalar >= "0" && scalar <= "9")
  }

  // Callers pass the resolved vaultSlot for the registration.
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
    connectionId: String? = nil,
    projectAccountId: String? = nil,
    pendingSince: Double? = nil,
    groupId: String? = nil,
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
    self.connectionId = connectionId
    let hasValidConnectionId = connectionId
      .map { Self.isValidName($0.trimmingCharacters(in: .whitespacesAndNewlines)) } ?? false
    self.projectAccountId = hasValidConnectionId
      ? projectAccountId?
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .nilIfEmpty
        .flatMap { Self.isValidProjectAccountId($0, serverName: name) ? $0 : nil }
      : nil
    self.pendingSince = (!enabled && (pendingSince?.isFinite == true)) ? pendingSince : nil
    self.groupId = groupId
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
    let connectionId = (json["connectionId"] as? String)?
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .nilIfEmpty
      .flatMap { Self.isValidName($0) ? $0 : nil }
    let projectAccountId: String? = connectionId == nil ? nil : (json["projectAccountId"] as? String)?
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .nilIfEmpty
      .flatMap { Self.isValidProjectAccountId($0, serverName: rawName) ? $0 : nil }
    let pendingSince: Double? = {
      guard !enabled,
            let num = json["pendingSince"] as? NSNumber,
            !(CFGetTypeID(num) == CFBooleanGetTypeID())
      else { return nil }
      let value = num.doubleValue
      return value.isFinite ? value : nil
    }()
    let groupId = (json["groupId"] as? String)?
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .nilIfEmpty
      .flatMap { Self.isValidName($0) ? $0 : nil }
    let label = (json["label"] as? String)?
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .nilIfEmpty
      .map { String($0.prefix(80)) }
    let catalogueId = (json["catalogueId"] as? String)?
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .lowercased()
      .nilIfEmpty
      .flatMap { Self.isValidName($0) ? $0 : nil }
    let whereScope = IntegrationWhereScope(json: json["where"] as? [String: Any])
    let projects = IntegrationProjectsScope(json: json["projects"] as? [String: Any])

    if transport == .stdio {
      guard let cmd = (json["command"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
            !cmd.isEmpty, cmd.count <= McpRegistryLimits.maxStringLength else {
        return nil
      }
      let args = Array((((json["args"] as? [Any]) ?? []).compactMap { $0 as? String })
        .filter { $0.count <= McpRegistryLimits.maxStringLength }
        .prefix(McpRegistryLimits.maxArgs))
      let envNames = Self.dedupeFieldNames(((json["envNames"] as? [Any]) ?? []).compactMap { $0 as? String })
      self.init(
        name: rawName, connectionId: connectionId, projectAccountId: projectAccountId,
        pendingSince: pendingSince, groupId: groupId,
        label: label, catalogueId: catalogueId, transport: .stdio,
        command: cmd, args: args, url: nil, envNames: envNames, headerNames: [],
        enabled: enabled, whereScope: whereScope, projects: projects
      )
    } else {
      guard let url = (json["url"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
            url.count <= McpRegistryLimits.maxStringLength,
            url.lowercased().hasPrefix("http://") || url.lowercased().hasPrefix("https://")
      else { return nil }
      let headerNames = Self.dedupeFieldNames(((json["headerNames"] as? [Any]) ?? []).compactMap { $0 as? String })
      self.init(
        name: rawName, connectionId: connectionId, projectAccountId: projectAccountId,
        pendingSince: pendingSince, groupId: groupId,
        label: label, catalogueId: catalogueId, transport: transport,
        command: nil, args: [], url: url, envNames: [], headerNames: headerNames,
        enabled: enabled, whereScope: whereScope, projects: projects
      )
    }
  }

  private static func dedupeFieldNames(_ list: [String]) -> [String] {
    var seen = Set<String>()
    var out: [String] = []
    for raw in list {
      let name = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      guard isValidFieldName(name), seen.insert(name).inserted else { continue }
      out.append(name)
      if out.count >= McpRegistryLimits.maxFieldNames { break }
    }
    return out
  }

  var json: [String: Any] {
    var out: [String: Any] = [
      "name": name,
      "transport": transport.rawValue,
      "envNames": transport == .stdio ? envNames : [],
      "headerNames": transport == .stdio ? [] : headerNames,
      "enabled": enabled,
    ]
    if let connectionId = connectionId?.trimmingCharacters(in: .whitespacesAndNewlines),
       Self.isValidName(connectionId) {
      out["connectionId"] = connectionId
      if let projectAccountId = projectAccountId?.trimmingCharacters(in: .whitespacesAndNewlines),
         Self.isValidProjectAccountId(projectAccountId, serverName: name) {
        out["projectAccountId"] = projectAccountId
      }
    }
    if !enabled, let pendingSince, pendingSince.isFinite {
      if pendingSince.rounded(.towardZero) == pendingSince,
         pendingSince >= -9_007_199_254_740_991,
         pendingSince <= 9_007_199_254_740_991 {
        out["pendingSince"] = Int64(pendingSince)
      } else {
        out["pendingSince"] = pendingSince
      }
    }
    if let groupId = groupId?.trimmingCharacters(in: .whitespacesAndNewlines),
       Self.isValidName(groupId) {
      out["groupId"] = groupId
    }
    if let label = label?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty {
      out["label"] = String(label.prefix(80))
    }
    if let catalogueId = catalogueId?.trimmingCharacters(in: .whitespacesAndNewlines),
       Self.isValidName(catalogueId) {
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

struct McpServiceGroup: Identifiable, Equatable {
  let serviceKey: String
  let displayName: String
  let servers: [McpRegistryServerItem]

  var id: String { serviceKey }
}

private extension String {
  var nilIfEmpty: String? { isEmpty ? nil : self }
}
