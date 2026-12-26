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

enum IntegrationWhereMode: String, Codable, Equatable, Hashable, CaseIterable {
  case everywhere
  case except
  case only

  var segmentLabel: String {
    switch self {
    case .everywhere: return "All"
    case .except: return "All except"
    case .only: return "Only"
    }
  }
}

struct IntegrationWhereScope: Codable, Equatable, Hashable {
  static let cloudKey = ADECloudMachine.id
  /// Sentinel key used by pre-scope provider logins (`WHERE_AS_BEFORE_KEY` in `whereScope.ts`).
  static let asBeforeKey = "__as_before__"
  static let everywhere = IntegrationWhereScope(whereMode: .everywhere, machines: [])

  var whereMode: IntegrationWhereMode
  var machines: [String]

  /// Wire-compatible string form (`"everywhere" | "only" | "except"`).
  var mode: String { whereMode.rawValue }

  private enum CodingKeys: String, CodingKey {
    case whereMode = "mode"
    case machines
  }

  init(whereMode: IntegrationWhereMode = .everywhere, machines: [String] = []) {
    let clean = Self.dedupe(machines)
    switch whereMode {
    case .only:
      self.whereMode = .only
      self.machines = clean
    case .except:
      if clean.isEmpty {
        self.whereMode = .everywhere
        self.machines = []
      } else {
        self.whereMode = .except
        self.machines = clean
      }
    case .everywhere:
      self.whereMode = .everywhere
      self.machines = []
    }
  }

  init(mode: String, machines: [String] = []) {
    let parsed = IntegrationWhereMode(rawValue: mode) ?? .everywhere
    self.init(whereMode: parsed, machines: machines)
  }

  init?(json: [String: Any]?) {
    guard let json, let rawMode = json["mode"] as? String else { return nil }
    let rawMachines = Self.dedupe((json["machines"] as? [Any] ?? []).compactMap { $0 as? String })
    if rawMode == "except", rawMachines.count > McpRegistryLimits.maxWhereMachines {
      self.init(whereMode: .only, machines: [])
    } else {
      self.init(mode: rawMode, machines: Array(rawMachines.prefix(McpRegistryLimits.maxWhereMachines)))
    }
  }

  var json: [String: Any] {
    ["mode": whereMode.rawValue, "machines": machines]
  }

  var isEverywhere: Bool {
    whereMode == .everywhere || (whereMode == .except && realMachineKeys.isEmpty)
  }

  /// Keys excluding sentinel markers such as `__as_before__`.
  var realMachineKeys: [String] {
    machines.filter { $0 != Self.asBeforeKey }
  }

  func allowsMachine(_ key: String, keptSeparate: Bool = false) -> Bool {
    switch whereMode {
    case .only:
      return machines.contains(key)
    case .except:
      return !keptSeparate && !machines.contains(key)
    case .everywhere:
      return !keptSeparate
    }
  }

  func allowsMachine(_ machine: IntegrationMachineOption) -> Bool {
    allowsMachine(machine.key, keptSeparate: machine.keptSeparate)
  }

  var allowsCloud: Bool {
    allowsMachine(Self.cloudKey)
  }

  func selectedCount(in options: [IntegrationMachineOption]) -> Int {
    options.filter { allowsMachine($0) }.count
  }

  /// True only when current AND future computers are included (`.everywhere`).
  /// A `.only` scope that happens to list every current computer still excludes
  /// future computers, so it must NOT report as all default computers.
  func isAllDefault(in _: [IntegrationMachineOption]) -> Bool {
    isEverywhere
  }

  /// Keys referenced by this scope that are not in the currently loaded machine options.
  func unknownMachineKeys(in options: [IntegrationMachineOption]) -> [String] {
    guard !options.isEmpty else { return [] }
    let known = Set(options.map(\.key))
    return realMachineKeys.filter { $0 != Self.cloudKey && !known.contains($0) }
  }

  /// Strictest `IntegrationWhereScope` allowing a computer only when BOTH `a`
  /// and `b` allow it (mirrors `intersectWhereScopes` in desktop `whereScope.ts`).
  static func intersecting(
    _ a: IntegrationWhereScope?,
    _ b: IntegrationWhereScope?
  ) -> IntegrationWhereScope {
    let left = a ?? .everywhere
    let right = b ?? .everywhere
    if left.isEverywhere { return right }
    if right.isEverywhere { return left }
    switch (left.whereMode, right.whereMode) {
    case (.only, .only):
      let allowed = Set(right.machines)
      return IntegrationWhereScope(whereMode: .only, machines: left.machines.filter { allowed.contains($0) })
    case (.only, .except):
      let blocked = Set(right.machines)
      return IntegrationWhereScope(whereMode: .only, machines: left.machines.filter { !blocked.contains($0) })
    case (.except, .only):
      let blocked = Set(left.machines)
      return IntegrationWhereScope(whereMode: .only, machines: right.machines.filter { !blocked.contains($0) })
    case (.except, .except):
      return IntegrationWhereScope(whereMode: .except, machines: left.machines + right.machines)
    default:
      return right
    }
  }

  func summary(machines options: [IntegrationMachineOption]) -> String {
    if isEverywhere { return "All computers" }
    let namesByKey = Dictionary(uniqueKeysWithValues: options.map { ($0.key, $0.name) })
    func resolveName(_ key: String) -> String {
      if let known = namesByKey[key] { return known }
      if key == Self.cloudKey { return Brand.cloudName }
      return "Removed computer"
    }
    let keys = realMachineKeys
    switch whereMode {
    case .everywhere:
      return "All computers"
    case .only:
      if keys.isEmpty { return "No computers" }
      if keys.count == 1, let first = keys.first {
        return "Only \(resolveName(first))"
      }
      return "Only \(keys.count) computers"
    case .except:
      if keys.isEmpty { return "All computers" }
      if keys.count == 1, let first = keys.first {
        return "All except \(resolveName(first))"
      }
      return "All except \(keys.count) computers"
    }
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

enum IntegrationProjectsMode: String, Codable, Equatable, Hashable, CaseIterable {
  case all
  case except
  case only

  var segmentLabel: String {
    switch self {
    case .all: return "All"
    case .except: return "All except"
    case .only: return "Only"
    }
  }
}

struct IntegrationProjectsScope: Codable, Equatable, Hashable {
  /// Default for new direct MCP connections: all current & future projects,
  /// without explicitly promising personal chat availability.
  static let all = IntegrationProjectsScope(projectsMode: .all, projects: [], personalChats: nil)

  var projectsMode: IntegrationProjectsMode
  var projects: [String]
  /// Preserved verbatim across round trips (`nil` = omitted on wire, defaulting to `mode != .only`).
  var personalChats: Bool?

  /// Wire-compatible string form (`"all" | "only" | "except"`).
  var mode: String { projectsMode.rawValue }

  private enum CodingKeys: String, CodingKey {
    case projectsMode = "mode"
    case projects
    case personalChats
  }

  init(projectsMode: IntegrationProjectsMode = .all, projects: [String] = [], personalChats: Bool? = nil) {
    let clean = Self.dedupe(projects)
    switch projectsMode {
    case .only:
      self.projectsMode = .only
      self.projects = clean
      self.personalChats = personalChats
    case .except:
      self.projectsMode = clean.isEmpty ? .all : .except
      self.projects = clean
      self.personalChats = personalChats
    case .all:
      self.projectsMode = .all
      self.projects = []
      self.personalChats = personalChats
    }
  }

  init(mode: String, projects: [String] = [], personalChats: Bool? = nil) {
    let parsed = IntegrationProjectsMode(rawValue: mode) ?? .all
    self.init(projectsMode: parsed, projects: projects, personalChats: personalChats)
  }

  init?(json: [String: Any]?) {
    guard let json, let rawMode = json["mode"] as? String else { return nil }
    let rawProjects = Self.dedupe((json["projects"] as? [Any] ?? []).compactMap { $0 as? String })
    if rawMode == "except", rawProjects.count > McpRegistryLimits.maxProjectScopeKeys {
      self.init(projectsMode: .only, projects: [], personalChats: false)
    } else {
      self.init(mode: rawMode, projects: Array(rawProjects.prefix(McpRegistryLimits.maxProjectScopeKeys)), personalChats: json["personalChats"] as? Bool)
    }
  }

  var json: [String: Any] {
    var out: [String: Any] = [
      "mode": projectsMode.rawValue,
      "projects": projects,
    ]
    if let personalChats {
      out["personalChats"] = personalChats
    }
    return out
  }

  var allowsPersonalChats: Bool {
    personalChats ?? (projectsMode != .only)
  }

  var isAll: Bool {
    projectsMode == .all && allowsPersonalChats
  }

  /// True when this scope matches the default "all projects" with no explicit
  /// `personalChats` value that must be preserved on wire.
  var isOmissibleDefault: Bool {
    projectsMode == .all && personalChats == nil
  }

  /// Mirrors `normalizeProjectScopeKey` in `apps/account-directory/src/whereScope.ts`.
  static func normalizeProjectKey(_ raw: String) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return "" }
    let lower = trimmed.lowercased()
    if lower.hasPrefix("local:") {
      var rest = String(trimmed.dropFirst("local:".count))
        .replacingOccurrences(of: "\\", with: "/")
        .lowercased()
      while rest.hasSuffix("/") { rest.removeLast() }
      return rest.isEmpty ? "" : "local:\(rest)"
    }
    return lower
  }

  /// Mirrors `projectsAllowsProject` in `apps/account-directory/src/whereScope.ts`.
  func allowsProject(keys projectKeys: [String], isPersonalChat: Bool = false) -> Bool {
    if isPersonalChat {
      return allowsPersonalChats
    }
    if projectsMode == .all {
      return true
    }
    let normalizedKeys = projectKeys.map(Self.normalizeProjectKey).filter { !$0.isEmpty }
    if normalizedKeys.isEmpty {
      return projectsMode == .except
    }
    let listed = normalizedKeys.contains { projects.contains($0) }
    return projectsMode == .only ? listed : !listed
  }

  func allowsProject(_ project: AccountProject) -> Bool {
    allowsProject(keys: project.mcpScopeKeys)
  }

  /// Keys stored in `projects` that do not match any known account project (or its aliases).
  func unknownProjectKeys(in knownProjects: [AccountProject]) -> [String] {
    let known = Set(knownProjects.flatMap(\.mcpScopeKeys))
    return projects.filter { !known.contains($0) }
  }

  func summary(knownProjects: [AccountProject], includePersonalChats: Bool = true) -> String {
    var namesByKey: [String: String] = [:]
    for project in knownProjects {
      for key in project.mcpScopeKeys where namesByKey[key] == nil {
        namesByKey[key] = project.shownName
      }
    }
    func resolveName(_ key: String) -> String {
      namesByKey[Self.normalizeProjectKey(key)] ?? "Removed project"
    }
    let personal = allowsPersonalChats
    let base: String
    switch projectsMode {
    case .all:
      base = "All projects"
    case .except:
      if projects.isEmpty {
        base = "All projects"
      } else if projects.count == 1, let first = projects.first {
        base = "All except \(resolveName(first))"
      } else {
        base = "All except \(projects.count) projects"
      }
    case .only:
      if projects.isEmpty {
        return (includePersonalChats && personal) ? "Personal chats only" : "No projects"
      }
      if projects.count == 1, let first = projects.first {
        base = "Only \(resolveName(first))"
      } else {
        base = "Only \(projects.count) projects"
      }
    }

    guard includePersonalChats else { return base }
    if projectsMode == .only {
      return personal ? "\(base) + personal chats" : base
    }
    return personal ? base : "\(base), no personal chats"
  }

  private static func dedupe(_ list: [String]) -> [String] {
    var seen = Set<String>()
    var out: [String] = []
    for raw in list {
      let normalized = Self.normalizeProjectKey(raw)
      guard !normalized.isEmpty, seen.insert(normalized).inserted else { continue }
      out.append(normalized)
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
  let keptSeparate: Bool

  var id: String { key }

  init(
    key: String,
    name: String,
    subtitle: String,
    symbol: String,
    isCloud: Bool,
    online: Bool,
    keptSeparate: Bool = false
  ) {
    self.key = key
    self.name = name
    self.subtitle = subtitle
    self.symbol = symbol
    self.isCloud = isCloud
    self.online = online
    self.keptSeparate = keptSeparate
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

/// Settings needed to review one project. No machine or vault lookup.
struct McpProjectSnapshot: Equatable {
  let servers: [McpRegistryServerItem]
  let access: McpProjectAccess
  let off: Set<String>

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
      return choice.contains(server.effectiveConnectionId)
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
    if !normalized.isEmpty { return normalized }
    if storageKind == "local", let copy = copies.first {
      return IntegrationProjectsScope.normalizeProjectKey("local:\(copy.machineKey):\(copy.checkoutId)")
    }
    return ""
  }

  /// Every scope key this project can match (primary key, rename aliases, and
  /// local checkout/path keys for legacy local scopes).
  var mcpScopeKeys: [String] {
    var seen = Set<String>()
    var keys: [String] = []
    func push(_ raw: String) {
      let normalized = IntegrationProjectsScope.normalizeProjectKey(raw)
      guard !normalized.isEmpty, seen.insert(normalized).inserted else { return }
      keys.append(normalized)
    }
    push(repoKey)
    for alias in aliases { push(alias) }
    if storageKind == "local" {
      for copy in copies {
        push("local:\(copy.machineKey):\(copy.checkoutId)")
        if !copy.rootPath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          push("local:\(copy.rootPath)")
        }
      }
    }
    return keys
  }

  /// Canonical settings row where this project's `mcp.access` rule is written.
  var mcpAccessRow: McpAccessRow? {
    mcpReadAccessRows.first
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

  /// Mirrors `mcpConnectionId` in `apps/desktop/src/shared/mcpProjectAccess.ts`.
  var effectiveConnectionId: String {
    if let connectionId = connectionId?.trimmingCharacters(in: .whitespacesAndNewlines),
       Self.isValidName(connectionId) {
      return connectionId
    }
    return "legacy:\(name)"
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
        name: rawName, connectionId: connectionId, pendingSince: pendingSince, groupId: groupId,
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
        name: rawName, connectionId: connectionId, pendingSince: pendingSince, groupId: groupId,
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

// MARK: - Account machine list for scope pickers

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
