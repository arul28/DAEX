import Foundation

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

  /// Adds one computer (or `DAEX Cloud` via `cloudKey`) to this scope without
  /// widening any other restrictions.
  func addingMachine(_ key: String) -> IntegrationWhereScope {
    let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return self }
    switch whereMode {
    case .everywhere:
      return self
    case .only:
      return IntegrationWhereScope(whereMode: .only, machines: machines + [trimmed])
    case .except:
      let remaining = machines.filter { $0 != trimmed }
      return IntegrationWhereScope(whereMode: remaining.isEmpty ? .everywhere : .except, machines: remaining)
    }
  }

  /// Concise summary for provider API key cards (e.g. "All computers",
  /// "MacBook + DAEX Cloud", "Only MacBook").
  func providerKeyWhereSummary(machines options: [IntegrationMachineOption]) -> String {
    if isEverywhere { return "All computers" }
    let namesByKey = Dictionary(uniqueKeysWithValues: options.map { ($0.key, $0.name) })
    func resolveName(_ key: String) -> String {
      if let known = namesByKey[key] { return known }
      if key == Self.cloudKey { return Brand.cloudName }
      return "Removed computer"
    }
    let keys = realMachineKeys
    if whereMode == .only, keys.count == 2 {
      return "\(resolveName(keys[0])) + \(resolveName(keys[1]))"
    }
    return summary(machines: options)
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
    guard !knownProjects.isEmpty else { return [] }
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
      namesByKey[Self.normalizeProjectKey(key)] ?? (knownProjects.isEmpty ? String(key.split(separator: "/").last ?? "Project") : "Removed project")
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
  let deviceId: String?

  var id: String { key }

  init(
    key: String,
    name: String,
    subtitle: String,
    symbol: String,
    isCloud: Bool,
    online: Bool,
    keptSeparate: Bool = false,
    deviceId: String? = nil
  ) {
    self.key = key
    self.name = name
    self.subtitle = subtitle
    self.symbol = symbol
    self.isCloud = isCloud
    self.online = online
    self.keptSeparate = keptSeparate
    self.deviceId = deviceId
  }
}

extension IntegrationMachineOption {
  /// One of the person's own computers, as the account directory lists it.
  init(key: String, machine: AccountMachine) {
    let subtitle: String = {
      let plat = (machine.platform ?? "").lowercased()
      if plat.contains("darwin") || plat.contains("mac") { return machine.online ? "Mac · Online" : "Mac" }
      if plat.contains("win") { return machine.online ? "Windows · Online" : "Windows" }
      if plat.contains("linux") { return machine.online ? "Linux · Online" : "Linux" }
      return machine.online ? "Online" : "Computer"
    }()
    self.init(
      key: key,
      name: machine.displayName,
      subtitle: subtitle,
      symbol: machineDeviceSymbol(deviceType: machine.deviceType, platform: machine.platform),
      isCloud: false,
      online: machine.online,
      keptSeparate: machine.keptSeparate == true,
      deviceId: machine.deviceId
    )
  }
}

extension IntegrationWhereScope {
  /// "All computers" never reaches a computer that is kept separate: only a
  /// list that names it does, so adding it one tap at a time changes nothing.
  func needsExplicitName(for machineKey: String?, in machines: [IntegrationMachineOption]) -> Bool {
    guard whereMode != .only, let machineKey else { return false }
    return machines.contains { $0.key == machineKey && $0.keptSeparate }
  }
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
    own.append(IntegrationMachineOption(key: key, machine: machine))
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
