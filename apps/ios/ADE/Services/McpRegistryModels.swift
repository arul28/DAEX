import Foundation

// MARK: - Wire models (mirrors `apps/desktop/src/shared/mcpRegistry.ts` & `whereScope.ts`)

enum McpRegistryLimits {
  /// Mirrors `MCP_REGISTRY_LIMITS.maxServers` in `apps/desktop/src/shared/mcpRegistry.ts`.
  static let maxServers = 32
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

enum IntegrationWhereMode: String, Codable, Equatable, Hashable {
  case everywhere
  case only
  case except
}

struct IntegrationWhereScope: Codable, Equatable, Hashable {
  static let cloudKey = ADECloudMachine.id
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
    let rawMachines = (json["machines"] as? [String]) ?? []
    self.init(mode: rawMode, machines: rawMachines)
  }

  var json: [String: Any] {
    ["mode": whereMode.rawValue, "machines": machines]
  }

  var isEverywhere: Bool {
    whereMode == .everywhere || (whereMode == .except && machines.isEmpty)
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

  /// Mirrors desktop `McpComputersGrid.tsx`'s `allDefaultChecked`:
  /// true when `whereMode == .everywhere`, or when the selected keys equal the
  /// set of non-`keptSeparate` default machines.
  func isAllDefault(in options: [IntegrationMachineOption]) -> Bool {
    if whereMode == .everywhere { return true }
    let defaultKeys = options.filter { !$0.keptSeparate }.map(\.key)
    guard !defaultKeys.isEmpty else { return false }
    let checked = Set(options.filter { allowsMachine($0) }.map(\.key))
    return checked.count == defaultKeys.count && defaultKeys.allSatisfy { checked.contains($0) }
  }

  /// Toggles one computer (or DAEX Cloud) cleanly: selecting every default
  /// (non-`keptSeparate`) computer collapses to `.everywhere`; unchecking from
  /// `.everywhere` switches to `.only` with the remaining computers so newly
  /// added computers don't silently get restricted credentials (matching desktop
  /// `McpComputersGrid.tsx`).
  func toggling(_ machineKey: String, allOptions: [IntegrationMachineOption]) -> IntegrationWhereScope {
    let defaultKeys = allOptions.filter { !$0.keptSeparate }.map(\.key)
    let allKeys = allOptions.map(\.key)
    var nextSelected = Set(allOptions.filter { allowsMachine($0) }.map(\.key))
    if nextSelected.contains(machineKey) {
      nextSelected.remove(machineKey)
    } else {
      nextSelected.insert(machineKey)
    }
    let ordered = allKeys.filter { nextSelected.contains($0) }
    // Preserve any machine keys not currently in `allOptions` if we were already in `only` mode.
    let extra = whereMode == .only ? machines.filter { !allKeys.contains($0) && $0 != machineKey } : []
    let matchesAllDefault =
      extra.isEmpty
        && !defaultKeys.isEmpty
        && ordered.count == defaultKeys.count
        && defaultKeys.allSatisfy { nextSelected.contains($0) }
    if matchesAllDefault {
      return .everywhere
    }
    return IntegrationWhereScope(whereMode: .only, machines: ordered + extra)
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
    switch whereMode {
    case .everywhere:
      return "All computers"
    case .only:
      if machines.isEmpty { return "No computers" }
      if machines == [Self.cloudKey] { return "\(Brand.cloudName) only" }
      if machines.count == 1, let first = machines.first {
        return namesByKey[first] ?? "1 computer"
      }
      if allowsCloud {
        return "\(machines.count) (incl. Cloud)"
      }
      return "\(machines.count) computers"
    case .except:
      if machines == [Self.cloudKey] { return "Except \(Brand.cloudName)" }
      if machines.count == 1, let first = machines.first {
        return "Except \(namesByKey[first] ?? "1 computer")"
      }
      return "All except \(machines.count)"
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

enum IntegrationProjectsMode: String, Codable, Equatable, Hashable {
  case all
  case only
  case except
}

struct IntegrationProjectsScope: Codable, Equatable, Hashable {
  static let all = IntegrationProjectsScope(projectsMode: .all, projects: [], personalChats: true)

  var projectsMode: IntegrationProjectsMode
  var projects: [String]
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
      self.personalChats = personalChats ?? false
    case .except:
      self.projectsMode = clean.isEmpty ? .all : .except
      self.projects = clean
      self.personalChats = personalChats ?? true
    case .all:
      self.projectsMode = .all
      self.projects = []
      self.personalChats = personalChats ?? true
    }
  }

  init(mode: String, projects: [String] = [], personalChats: Bool? = nil) {
    let parsed = IntegrationProjectsMode(rawValue: mode) ?? .all
    self.init(projectsMode: parsed, projects: projects, personalChats: personalChats)
  }

  init?(json: [String: Any]?) {
    guard let json, let rawMode = json["mode"] as? String else { return nil }
    let rawProjects = (json["projects"] as? [String]) ?? []
    let rawPersonal = json["personalChats"] as? Bool
    self.init(mode: rawMode, projects: rawProjects, personalChats: rawPersonal)
  }

  var json: [String: Any] {
    [
      "mode": projectsMode.rawValue,
      "projects": projects,
      "personalChats": allowsPersonalChats,
    ]
  }

  var allowsPersonalChats: Bool {
    personalChats ?? (projectsMode != .only)
  }

  var isAll: Bool {
    projectsMode == .all && allowsPersonalChats
  }

  func summary(knownProjects: [AccountProject]) -> String {
    let names = Dictionary(uniqueKeysWithValues: knownProjects.map { ($0.repoKey.lowercased(), $0.name) })
    let personal = allowsPersonalChats
    switch projectsMode {
    case .all:
      return personal ? "All projects" : "All projects, no personal chats"
    case .except:
      let base: String
      if projects.isEmpty {
        base = "All projects"
      } else if projects.count == 1, let first = projects.first {
        base = "All except \(names[first.lowercased()] ?? Self.shortRepoName(first))"
      } else {
        base = "All except \(projects.count) projects"
      }
      return personal ? base : "\(base), no personal chats"
    case .only:
      if projects.isEmpty {
        return personal ? "Personal chats only" : "No projects"
      }
      let base: String
      if projects.count == 1, let first = projects.first {
        base = "Only \(names[first.lowercased()] ?? Self.shortRepoName(first))"
      } else {
        base = "Only \(projects.count) projects"
      }
      return personal ? "\(base) + personal chats" : base
    }
  }

  private static func shortRepoName(_ key: String) -> String {
    let trimmed = key.replacingOccurrences(of: "repo:", with: "")
    return trimmed.split(separator: "/").last.map(String.init) ?? trimmed
  }

  private static func dedupe(_ list: [String]) -> [String] {
    var seen = Set<String>()
    var out: [String] = []
    for raw in list {
      let lower = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      guard !lower.isEmpty, seen.insert(lower).inserted else { continue }
      out.append(lower)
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

struct McpRegistryServerItem: Identifiable, Equatable {
  var name: String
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

  var displayName: String {
    if let label = label?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty {
      return "\(name) · \(label)"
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

  static func isValidName(_ raw: String) -> Bool {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed.count <= 64, let first = trimmed.unicodeScalars.first else { return false }
    guard isAsciiAlphaNum(first) else { return false }
    return trimmed.unicodeScalars.allSatisfy { isAsciiAlphaNum($0) || $0 == "_" || $0 == "-" }
  }

  static func isValidFieldName(_ raw: String) -> Bool {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed.count <= 128 else { return false }
    return trimmed.unicodeScalars.allSatisfy { isAsciiAlphaNum($0) || $0 == "_" || $0 == "-" }
  }

  private static func isAsciiAlphaNum(_ scalar: UnicodeScalar) -> Bool {
    (scalar >= "A" && scalar <= "Z")
      || (scalar >= "a" && scalar <= "z")
      || (scalar >= "0" && scalar <= "9")
  }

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
    let label = (json["label"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
    let catalogueId = (json["catalogueId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().nilIfEmpty
    let whereScope = IntegrationWhereScope(json: json["where"] as? [String: Any])
    let projects = IntegrationProjectsScope(json: json["projects"] as? [String: Any])

    if transport == .stdio {
      guard let cmd = (json["command"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !cmd.isEmpty else {
        return nil
      }
      let args = (json["args"] as? [String]) ?? []
      let envNames = ((json["envNames"] as? [String]) ?? []).filter(Self.isValidFieldName)
      self.init(
        name: rawName, label: label, catalogueId: catalogueId, transport: .stdio,
        command: cmd, args: args, url: nil, envNames: envNames, headerNames: [],
        enabled: enabled, whereScope: whereScope, projects: projects
      )
    } else {
      guard let url = (json["url"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
            url.lowercased().hasPrefix("http://") || url.lowercased().hasPrefix("https://")
      else { return nil }
      let headerNames = ((json["headerNames"] as? [String]) ?? []).filter(Self.isValidFieldName)
      self.init(
        name: rawName, label: label, catalogueId: catalogueId, transport: transport,
        command: nil, args: [], url: url, envNames: [], headerNames: headerNames,
        enabled: enabled, whereScope: whereScope, projects: projects
      )
    }
  }

  var json: [String: Any] {
    var out: [String: Any] = [
      "name": name,
      "transport": transport.rawValue,
      "envNames": transport == .stdio ? envNames : [],
      "headerNames": transport == .stdio ? [] : headerNames,
      "enabled": enabled,
    ]
    if let label = label?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty {
      out["label"] = String(label.prefix(80))
    }
    if let catalogueId = catalogueId?.trimmingCharacters(in: .whitespacesAndNewlines), !catalogueId.isEmpty {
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
