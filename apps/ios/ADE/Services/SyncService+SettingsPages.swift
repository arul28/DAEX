import Foundation

// The reads and writes behind Settings › Chat, Providers, Integrations and
// Lanes. Each goes to the connected machine's brain through a remote command
// the phone may call (`syncRemoteCommandService.ts`), and the project-scoped
// ones act on the phone's active project there, the same values the desktop
// Settings page for that tab reads and writes.

// MARK: - Writes

/// How a settings write ended: applied on the machine, or held in the phone's
/// queue (an offline write of a queueable command) to apply when it is back.
enum SettingsWriteOutcome: Equatable {
  case applied
  case queued
}

// MARK: - Project chat settings (`projectConfig.get` / `ai.updateConfig`)

/// One boolean of `ai.chat` in the project's `local.yaml`, with the same
/// default the desktop's `useChatConfigToggle` gives it.
enum SettingsChatKey: String, CaseIterable {
  case codexPromptSuggestionsEnabled
  case promptSuggestionsEnabled
  case smartDecisionsEnabled
  case smartChatStatusEnabled
  case smartPlainTerminalsEnabled
  case smartSettleNudgeEnabled
  case smartPaletteEnabled
  case smartLaneEmojiEnabled
  case jevZenCreditEnabled
  case claudePluginUiEnabled
  case scheduledWorkPaused
  case autoAllowAskUser
  case piExtensionsEnabled
  case sendOnEnter

  /// On unless saved as false (true), or off unless saved as true (false).
  var defaultOn: Bool {
    switch self {
    case .promptSuggestionsEnabled, .jevZenCreditEnabled, .claudePluginUiEnabled, .scheduledWorkPaused:
      return false
    default:
      return true
    }
  }

  /// Read from this machine's own `local.yaml` only, as the brain does.
  var localOnly: Bool { self == .jevZenCreditEnabled }
}

/// Jev's model and effort hint (`ai.chat.modelHintMode`).
enum SettingsModelHintMode: String, CaseIterable {
  case modelAndEffort = "model_and_effort"
  case effortOnly = "effort_only"
  case off

  var title: String {
    switch self {
    case .modelAndEffort: return "Model and effort"
    case .effortOnly: return "Effort only"
    case .off: return "Off"
    }
  }
}

/// Per-project auto-compaction preferences for one provider (`ProviderCompactionSettings`).
/// Preserves every raw JSON field (`atTokens`, `subagentAtTokens`, `reserveTokens`,
/// `keepRecentTokens`, explicit `null`s, and future keys) so changing `idleMode`
/// on iOS never wipes desktop-configured compaction fields.
struct SettingsProjectCompaction: Equatable {
  var rawFields: [String: RemoteJSONValue]

  var idleMode: String? {
    get {
      if case .string(let value) = rawFields["idleMode"] { return value }
      return nil
    }
    set {
      if let newValue {
        rawFields["idleMode"] = .string(newValue)
      } else {
        rawFields.removeValue(forKey: "idleMode")
      }
    }
  }

  init(rawFields: [String: RemoteJSONValue] = [:]) {
    self.rawFields = rawFields
  }

  init?(raw: Any) {
    guard case .object(let fields) = RemoteJSONValue.fromJSONObject(raw) else { return nil }
    self.rawFields = fields
  }

  var commandPayload: [String: Any] {
    rawFields.mapValues(\.jsonObjectValue)
  }
}

/// The parts of `projectConfig.get` the Settings pages show: `ai.chat` as the
/// brain sees it (shared, then local) and as this machine's local file has it,
/// plus the providers switched off for this project and per-project compaction.
struct SettingsProjectChatConfig: Equatable {
  var effective: [String: Bool] = [:]
  var local: [String: Bool] = [:]
  var modelHintMode: SettingsModelHintMode = .modelAndEffort
  var disabledProviders: Set<String> = []
  var compaction: [String: SettingsProjectCompaction] = [:]

  func isOn(_ key: SettingsChatKey) -> Bool {
    let saved = (key.localOnly ? local : effective)[key.rawValue]
    return key.defaultOn ? saved != false : saved == true
  }

  /// The value a successful save leaves, so a page can keep one snapshot.
  mutating func set(_ key: SettingsChatKey, _ value: Bool) {
    if key.localOnly {
      local[key.rawValue] = value
    } else {
      effective[key.rawValue] = value
      local[key.rawValue] = value
    }
  }

  init() {}

  init(snapshot raw: Any) {
    let root = raw as? [String: Any]
    func chat(_ layer: String) -> [String: Any] {
      ((root?[layer] as? [String: Any])?["ai"] as? [String: Any])?["chat"] as? [String: Any] ?? [:]
    }
    func booleans(_ values: [String: Any]) -> [String: Bool] {
      values.compactMapValues { $0 as? Bool }
    }
    let effectiveChat = chat("effective")
    effective = booleans(effectiveChat)
    local = booleans(chat("local"))
    modelHintMode = (effectiveChat["modelHintMode"] as? String).flatMap(SettingsModelHintMode.init(rawValue:)) ?? .modelAndEffort
    let ai = (root?["effective"] as? [String: Any])?["ai"] as? [String: Any]
    disabledProviders = Set(((ai?["disabledProviders"] as? [Any]) ?? []).compactMap { ($0 as? String)?.lowercased() })
    if let rawCompaction = ai?["compaction"] as? [String: Any] {
      var parsed: [String: SettingsProjectCompaction] = [:]
      for (key, value) in rawCompaction {
        if let entry = SettingsProjectCompaction(raw: value) {
          parsed[key.lowercased()] = entry
        }
      }
      compaction = parsed
    }
  }
}

// MARK: - Providers (`ai.getStatus`)

/// The slice of `AiSettingsStatus` (desktop `shared/types/config.ts`) the
/// provider list reads. Every field is optional: an older brain omits some.
struct SettingsAiStatus: Decodable, Equatable {
  struct ClaudeAvailability: Decodable, Equatable {
    struct Binary: Decodable, Equatable {
      var present: Bool?
    }
    struct Auth: Decodable, Equatable {
      var ready: Bool?
    }
    var binary: Binary?
    var auth: Auth?
  }

  struct AvailableProviders: Decodable, Equatable {
    var claude: ClaudeAvailability?
  }

  struct Connection: Decodable, Equatable {
    var authAvailable: Bool?
    var runtimeDetected: Bool?
    var runtimeAvailable: Bool?
    var blocker: String?
    var accountEmail: String?
    /// The host's sign-in word (`signed-in`, `signed-out`, `unknown`); an older host sends none.
    var signInState: String?
    var runtimeVersion: String?
  }

  struct ModelDescriptor: Decodable, Equatable, Identifiable {
    var id: String
    var label: String
    var description: String?
    var isDefault: Bool?

    private enum CodingKeys: String, CodingKey {
      case id, label, description, isDefault = "default"
    }
  }

  struct PiInstallation: Decodable, Equatable {
    var installed: Bool?
    var sdkAvailable: Bool?
  }

  var availableProviders: AvailableProviders?
  var providerConnections: [String: Connection]?
  var models: [String: [ModelDescriptor]]?
  var opencodeBinaryInstalled: Bool?
  var opencodeInventoryError: String?
  var piInstallation: PiInstallation?

  /// The providers found on the machine and how many of them are signed in,
  /// as the desktop's General page counts them. Nil when the machine sent no
  /// connections.
  var signInCounts: (detected: Int, signedIn: Int)? {
    guard let providerConnections else { return nil }
    let detected = providerConnections.values.filter { $0.runtimeDetected == true }
    return (detected.count, detected.filter { $0.runtimeAvailable == true }.count)
  }
}

// MARK: - Integrations

/// `github.getStatus`, the fields the Integrations card shows.
struct SettingsGitHubAccountCredentials: Decodable, Equatable {
  var patFromAccount: Bool?
  var ghFromAccount: Bool?
  var ghSharedFromHere: Bool?
  var ghRemovedFromAccount: Bool?
  var ghOffHere: Bool?
  var ghAvailableInAccount: Bool?
  var patOffHere: Bool?
  var patAvailableInAccount: Bool?
  var isCloudComputer: Bool?
}

struct SettingsGitHubStatus: Decodable, Equatable {
  var connected: Bool?
  var userLogin: String?
  var authSource: String?
  var writeAuthSource: String?
  var credentialStoreUnreadable: Bool?
  /// Present when ADE found a token but could not finish checking it (a JSON
  /// null decodes as nil).
  var authFailure: RemoteJSONValue?
  var repo: GitHubRepoRef?
  var accountCredentials: SettingsGitHubAccountCredentials?

  var needsAttention: Bool {
    credentialStoreUnreadable == true || authFailure != nil
  }
}

/// `jira.getConnectionStatus`, the fields the Integrations card and the Jira
/// page show. The account server's answer has only the first two.
struct SettingsJiraStatus: Decodable, Equatable {
  struct Account: Decodable, Equatable {
    var displayName: String?
  }
  struct Problem: Decodable, Equatable {
    var message: String?
  }

  var connected: Bool
  var siteUrl: String?
  var email: String?
  var account: Account?
  /// Present when the saved connection failed its last check.
  var error: Problem?
  /// Where the computer keeps the connection. Nil from an older one.
  var credentialStorage: LinearConnectionStatus.CredentialStorage?

  /// "acme.atlassian.net".
  var siteHost: String? {
    let host = (siteUrl ?? "")
      .replacingOccurrences(of: "https://", with: "")
      .replacingOccurrences(of: "http://", with: "")
      .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    return host.isEmpty ? nil : host
  }
}

/// `appStoreConnect.getStatus`: the account's App Store Connect teams/keys, never the key itself.
struct SettingsAppStoreConnectStatus: Decodable, Equatable {
  var connected: Bool
  var keyId: String?
  var issuerId: String?
  var keyName: String?
  var teamName: String?
  var verifiedAt: String?
  /// "account" (synced to the chosen computers) or "device" (that computer only).
  var storage: String?
  /// The account has a key, but the connected computer is not one that gets it.
  var offHere: Bool?
  /// Which computers get the key; nil is all of them.
  var `where`: Where?
  /// Connected Apple Developer teams (nil on older desktop runtimes).
  var teams: [Team]?
  var projectTeams: [String: String]?
  /// Lightweight visible app count from the last check, when known.
  var appsCount: Int?

  struct Where: Decodable, Equatable {
    var mode: String
    var machines: [String]
  }

  struct Team: Decodable, Equatable, Identifiable {
    var id: String
    var teamName: String?
    var keyId: String
    var issuerId: String
    var keyName: String?
    var verifiedAt: String?
    var isDefault: Bool
  }
}

/// `appStoreConnect.listApps`: the default team's apps (reads only, never the key).
struct SettingsAppStoreConnectApps: Decodable, Equatable {
  var teamId: String?
  var teamName: String?
  var apps: [App]

  struct App: Decodable, Equatable, Identifiable {
    var id: String
    var name: String
    var bundleId: String?
  }
}

/// `appStoreConnect.appStatus`: where one app stands with Apple, and Apple's next step in plain words.
struct SettingsAppStoreConnectAppStatus: Decodable, Equatable {
  var appId: String
  /// "green", "yellow", "red" or "unknown".
  var health: String
  var nextAction: String?
  var appStore: Stage?
  var testflight: TestFlight?
  var latestBuild: Build?

  struct Stage: Decodable, Equatable {
    var version: String?
    var state: String?
  }

  struct TestFlight: Decodable, Equatable {
    var state: String?
  }

  struct Build: Decodable, Equatable {
    var version: String?
    var buildNumber: String?
    var processingState: String?
    var expired: Bool?
  }
}

/// `machine_stats.get`, the fast system readings for Settings › Machines.
struct SettingsMachineStats: Decodable, Equatable {
  struct Cpu: Decodable, Equatable {
    var busyPercent: Double?
    var cores: Int?
    var model: String?
  }
  struct Memory: Decodable, Equatable {
    var totalBytes: Double?
    var availableBytes: Double?
  }
  struct Disk: Decodable, Equatable {
    var freeBytes: Double?
    var totalBytes: Double?
  }
  struct Xcode: Decodable, Equatable {
    var version: String?
    var simulators: Int?
    var bootedSimulators: Int?
  }

  var osName: String?
  var arch: String?
  var cpu: Cpu?
  var memory: Memory?
  var disk: Disk?
  var xcode: Xcode?
}

// MARK: - SyncService

private let settingsStatusTimeout: UInt64 = 35_000_000_000

extension SyncService {
  /// A settings write: never disconnects on a slow answer, and a write that
  /// already reached the machine is not queued again behind the person's back.
  private func sendSettingsWrite(action: String, args: [String: Any]) async throws -> SettingsWriteOutcome {
    let response = try await sendCommand(
      action: action,
      args: args,
      disconnectOnTimeout: false,
      attemptedLiveFailurePolicy: .preserveForManualRetry
    )
    return isQueued(response) ? .queued : .applied
  }

  /// The phone's answer for a command it held to send later.
  private func isQueued(_ response: Any) -> Bool {
    (response as? [String: Any])?["queued"] as? Bool == true
  }

  // Chat

  /// `getFastModeEnabled` with a failed read (nil) told apart from "off".
  func readFastModeEnabled() async -> Bool? {
    guard supportsRemoteAction("chat.getFastModeEnabled") else { return false }
    let raw = try? await sendCommand(action: "chat.getFastModeEnabled", args: [:])
    return (raw as? [String: Any])?["enabled"] as? Bool
  }

  func fetchProjectChatConfig() async throws -> SettingsProjectChatConfig {
    let raw = try await sendCommand(action: "projectConfig.get", args: [:], disconnectOnTimeout: false)
    if isQueued(raw) { throw QueuedRemoteCommandError(action: "projectConfig.get") }
    return SettingsProjectChatConfig(snapshot: raw)
  }

  /// Merges `values` into the project's `ai.chat`, as the desktop's
  /// `ai.updateConfig({ chat: { … } })` does.
  func updateProjectChatConfig(_ values: [String: Any]) async throws -> SettingsWriteOutcome {
    try await sendSettingsWrite(action: "ai.updateConfig", args: ["chat": values])
  }

  /// This machine's OpenCode Zen sign-in for Jev (`ai.jevStatus`). Nil when
  /// the machine has no Jev, predates the command, or did not answer: the
  /// desktop hides Smart decisions in all three cases.
  func fetchJevZenState() async -> String? {
    guard supportsRemoteAction("ai.jevStatus") else { return nil }
    guard let raw = try? await sendCommand(action: "ai.jevStatus", args: [:], disconnectOnTimeout: false),
          !isQueued(raw),
          let payload = raw as? [String: Any]
    else { return nil }
    return payload["zen"] as? String
  }

  // Providers

  /// `ai.getStatus` can take up to the host's 30 s budget; the phone waits a
  /// little longer so the host's own timeout message arrives first.
  ///
  /// The machine files `ai.getStatus` under a project, but the providers it
  /// reports are the machine's own (`machineWideTarget`). Passing `force: true`
  /// asks the host to re-probe providers instead of returning cached status.
  func fetchAiSettingsStatus(force: Bool = false) async throws -> SettingsAiStatus {
    let fallback = machineWideTarget
    return try await sendDecodableCommand(
      action: "ai.getStatus",
      args: force ? ["force": true] : [:],
      disconnectOnTimeout: false,
      timeoutNanoseconds: settingsStatusTimeout,
      targetProjectId: fallback?.id,
      targetProjectRootPath: fallback?.rootPath,
      as: SettingsAiStatus.self
    )
  }

  /// Turns a provider off or on for the active project (`ai.updateConfig({ disabledProviders })`).
  func setProjectProviderDisabled(
    _ providerId: String,
    disabled: Bool,
    currentDisabled: Set<String>
  ) async throws -> SettingsWriteOutcome {
    var next = currentDisabled
    let key = providerId.lowercased()
    if disabled {
      next.insert(key)
    } else {
      next.remove(key)
    }
    return try await sendSettingsWrite(
      action: "ai.updateConfig",
      args: ["disabledProviders": Array(next).sorted()]
    )
  }

  // Machine stats (`machine_stats.get`)

  func fetchMachineStats(fleetKey: String? = nil) async throws -> SettingsMachineStats {
    if let fleetKey, fleetKey != workspaceMachineKey {
      guard let connection = machineFleet?.connection(for: fleetKey) else {
        throw NSError(domain: "ADE", code: 15, userInfo: [NSLocalizedDescriptionKey: "Machine is not connected."])
      }
      guard connection.supportsAction("machine_stats.get") else {
        throw NSError(domain: "ADE", code: 16, userInfo: [NSLocalizedDescriptionKey: "Machine does not report system stats."])
      }
      let raw = try await connection.sendCommand(
        action: "machine_stats.get",
        args: [:],
        projectId: nil,
        projectRootPath: nil,
        timeoutNanoseconds: 10_000_000_000
      )
      let data = try adeJSONData(withJSONObject: raw)
      return try JSONDecoder().decode(SettingsMachineStats.self, from: data)
    }
    guard supportsRemoteAction("machine_stats.get") else {
      throw NSError(domain: "ADE", code: 16, userInfo: [NSLocalizedDescriptionKey: "Machine does not report system stats."])
    }
    return try await sendDecodableCommand(
      action: "machine_stats.get",
      args: [:],
      disconnectOnTimeout: false,
      timeoutNanoseconds: 10_000_000_000,
      as: SettingsMachineStats.self
    )
  }

  /// The project to name on a machine-wide read the brain files under a
  /// project (`ai.getStatus`, `usage.getAdeStats`) while the phone's active
  /// project cannot carry it: none, as on the hub, or one kept after it closed
  /// on the machine. Only one already open there: naming a closed one would
  /// make the brain start that project just to answer.
  var machineWideTarget: MobileProjectSummary? {
    if activeProject?.isOpen == true { return nil }
    return projects.first { $0.isOpen == true && $0.isAvailable }
  }

  // Integrations

  func fetchGitHubSettingsStatus() async throws -> SettingsGitHubStatus {
    try await sendDecodableCommand(
      action: "github.getStatus",
      args: [:],
      disconnectOnTimeout: false,
      timeoutNanoseconds: settingsStatusTimeout,
      as: SettingsGitHubStatus.self
    )
  }

  func setGitHubAccountCredentialOnComputer(kind: String, enabled: Bool) async throws -> SettingsGitHubStatus {
    try await sendDecodableCommand(
      action: "github.setAccountCredentialOnComputer",
      args: ["kind": kind, "enabled": enabled],
      disconnectOnTimeout: false,
      timeoutNanoseconds: settingsStatusTimeout,
      as: SettingsGitHubStatus.self
    )
  }

  func fetchAppStoreConnectStatus() async throws -> SettingsAppStoreConnectStatus {
    try await sendDecodableCommand(
      action: "appStoreConnect.getStatus",
      args: [:],
      disconnectOnTimeout: false,
      timeoutNanoseconds: settingsStatusTimeout,
      as: SettingsAppStoreConnectStatus.self
    )
  }

  /// Checks the key with Apple on the connected computer, then saves it to
  /// the account. The `.p8` text goes to that computer once and never back.
  func connectAppStoreConnect(keyId: String, issuerId: String, privateKeyPem: String, keyName: String?) async throws -> SettingsAppStoreConnectStatus {
    var args: [String: Any] = ["keyId": keyId, "issuerId": issuerId, "privateKeyPem": privateKeyPem]
    if let keyName { args["keyName"] = keyName }
    return try await sendDecodableCommand(
      action: "appStoreConnect.connect",
      args: args,
      disconnectOnTimeout: false,
      timeoutNanoseconds: 160_000_000_000,
      as: SettingsAppStoreConnectStatus.self
    )
  }

  /// Asks Apple again with the saved key. The first check on that computer
  /// downloads asc, so it gets longer than a status read.
  func verifyAppStoreConnect() async throws -> SettingsAppStoreConnectStatus {
    try await sendDecodableCommand(
      action: "appStoreConnect.verify",
      args: [:],
      disconnectOnTimeout: false,
      timeoutNanoseconds: 160_000_000_000,
      as: SettingsAppStoreConnectStatus.self
    )
  }

  /// The team's apps. The computer asks Apple (and may fetch asc first), so it gets a check's time.
  func fetchAppStoreConnectApps() async throws -> SettingsAppStoreConnectApps {
    try await sendDecodableCommand(
      action: "appStoreConnect.listApps",
      args: [:],
      disconnectOnTimeout: false,
      timeoutNanoseconds: 160_000_000_000,
      as: SettingsAppStoreConnectApps.self
    )
  }

  func fetchAppStoreConnectAppStatus(appId: String, teamId: String?) async throws -> SettingsAppStoreConnectAppStatus {
    var args: [String: Any] = ["appId": appId]
    if let teamId { args["teamId"] = teamId }
    return try await sendDecodableCommand(
      action: "appStoreConnect.appStatus",
      args: args,
      disconnectOnTimeout: false,
      timeoutNanoseconds: 160_000_000_000,
      as: SettingsAppStoreConnectAppStatus.self
    )
  }

  func disconnectAppStoreConnect() async throws -> SettingsAppStoreConnectStatus {
    try await sendDecodableCommand(
      action: "appStoreConnect.disconnect",
      args: [:],
      disconnectOnTimeout: false,
      timeoutNanoseconds: settingsStatusTimeout,
      as: SettingsAppStoreConnectStatus.self
    )
  }

  func fetchJiraSettingsStatus() async throws -> SettingsJiraStatus {
    try await sendDecodableCommand(
      action: "jira.getConnectionStatus",
      args: [:],
      disconnectOnTimeout: false,
      timeoutNanoseconds: settingsStatusTimeout,
      as: SettingsJiraStatus.self
    )
  }

  /// The computer checks the token with Jira, then keeps it for the open
  /// project. The token goes to that computer once and never back.
  func connectJira(siteUrl: String, email: String, apiToken: String) async throws -> SettingsJiraStatus {
    func trimmed(_ value: String) -> String { value.trimmingCharacters(in: .whitespacesAndNewlines) }
    return try await changeJira(
      "jira.connect", args: ["siteUrl": trimmed(siteUrl), "email": trimmed(email), "apiToken": trimmed(apiToken)]
    )
  }

  func disconnectJira() async throws -> SettingsJiraStatus {
    try await changeJira("jira.disconnect")
  }

  /// Only live: a token never waits in the outbox, and a late disconnect could
  /// remove a newer connection.
  private func changeJira(_ action: String, args: [String: Any] = [:]) async throws -> SettingsJiraStatus {
    try requireInvokableRemoteAction(action)
    return try await sendDecodableCommand(
      action: action,
      args: args,
      disconnectOnTimeout: false,
      timeoutNanoseconds: settingsStatusTimeout,
      queueWhenOffline: false,
      as: SettingsJiraStatus.self
    )
  }

  // Lanes

  /// Saves only the fields given; the brain merges them into the rest.
  func saveNewLaneDefaults(start: LaneStart? = nil, branchPattern: String? = nil) async throws -> SettingsWriteOutcome {
    var defaults: [String: Any] = [:]
    if let start { defaults["start"] = start.commandPayload }
    if let branchPattern { defaults["branchPattern"] = branchPattern }
    return try await sendSettingsWrite(action: "lanes.setNewLaneDefaults", args: ["defaults": defaults])
  }

  /// Nil clears the default template.
  func setDefaultLaneTemplate(_ templateId: String?) async throws -> SettingsWriteOutcome {
    try await sendSettingsWrite(
      action: "lanes.setDefaultTemplate",
      args: ["templateId": templateId.map { $0 as Any } ?? NSNull()]
    )
  }

  /// Creates or updates a lane template (`lanes.saveTemplate`), preserving all
  /// existing desktop-configured fields (`envFiles`, `docker`, `dependencies`,
  /// `mountPoints`, `copyPaths`, `portRange`, `envVars`, etc.) on edits.
  func saveLaneTemplate(
    existing: LaneTemplate?,
    id: String,
    name: String,
    description: String?,
    setupCommands: [String]
  ) async throws -> SettingsWriteOutcome {
    var template: [String: Any] = (existing?.rawFields ?? [:]).mapValues(\.jsonObjectValue)
    template["id"] = id
    template["name"] = name
    if let description = description?.trimmingCharacters(in: .whitespacesAndNewlines), !description.isEmpty {
      template["description"] = description
    } else {
      template.removeValue(forKey: "description")
    }
    let cleanedCommands = setupCommands
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
    let existingCommands = existing?.setupScriptCommands ?? []
    if existing == nil || cleanedCommands != existingCommands {
      var scriptObj = template["setupScript"] as? [String: Any] ?? [:]
      scriptObj.removeValue(forKey: "command")
      if !cleanedCommands.isEmpty {
        // Each array element runs as an individual fail-fast shell invocation
        // while keeping multiline shell blocks intact inside their own element.
        scriptObj["commands"] = cleanedCommands
        template["setupScript"] = scriptObj
      } else {
        scriptObj.removeValue(forKey: "commands")
        if scriptObj.isEmpty {
          template.removeValue(forKey: "setupScript")
        } else {
          template["setupScript"] = scriptObj
        }
      }
    }
    return try await sendSettingsWrite(
      action: "lanes.saveTemplate",
      args: ["template": template]
    )
  }

  /// Removes a lane template (`lanes.deleteTemplate`).
  func deleteLaneTemplate(_ templateId: String) async throws -> SettingsWriteOutcome {
    try await sendSettingsWrite(
      action: "lanes.deleteTemplate",
      args: ["templateId": templateId]
    )
  }

  /// Updates per-project auto-compaction settings for a single provider
  /// (`ai.updateConfig({ compaction: { [providerId]: ... } })`). Sends only the
  /// changed provider key so sibling providers' compaction config is never overwritten.
  func setProjectProviderCompaction(
    _ providerId: String,
    settings: SettingsProjectCompaction
  ) async throws -> SettingsWriteOutcome {
    try await sendSettingsWrite(
      action: "ai.updateConfig",
      args: ["compaction": [providerId.lowercased(): settings.commandPayload]]
    )
  }

  // Account & Host Diagnostics

  func fetchConnectionRoutes(refresh: Bool = false) async throws -> SettingsConnectionRoutes {
    try await sendDecodableCommand(
      action: "account.getConnectionRoutes",
      args: refresh ? ["refresh": true] : [:],
      disconnectOnTimeout: false,
      timeoutNanoseconds: 10_000_000_000,
      as: SettingsConnectionRoutes.self
    )
  }

  func fetchGitHubRequestBudget() async throws -> SettingsGitHubBudget {
    try await sendDecodableCommand(
      action: "github.getRequestBudget",
      args: [:],
      disconnectOnTimeout: false,
      timeoutNanoseconds: 10_000_000_000,
      as: SettingsGitHubBudget.self
    )
  }

  func fetchSearchIndexStatus() async throws -> SettingsSearchIndexStatus? {
    let raw = try await sendCommand(
      action: "search.indexStatus",
      args: [:],
      disconnectOnTimeout: false,
      timeoutNanoseconds: 10_000_000_000
    )
    if raw is NSNull { return nil }
    let data = try adeJSONData(withJSONObject: raw)
    return try JSONDecoder().decode(SettingsSearchIndexStatus.self, from: data)
  }

  func fetchProxyStatus() async throws -> SettingsProxyStatus {
    try await sendDecodableCommand(
      action: "proxy.status",
      args: [:],
      disconnectOnTimeout: false,
      timeoutNanoseconds: 10_000_000_000,
      as: SettingsProxyStatus.self
    )
  }
}

// MARK: - Host connection routes & diagnostics models

struct SettingsConnectionRoutes: Decodable, Equatable {
  /// Mirrors `MachineTailscaleStatus` in `apps/desktop/src/shared/types/account.ts`.
  struct Tailscale: Decodable, Equatable {
    var state: String?
    var dnsName: String?
    var readError: String?
  }
  struct Tailnet: Decodable, Equatable {
    var observed: Bool?
    var published: Bool?
    var error: String?
  }
  struct Relay: Decodable, Equatable {
    var enabled: Bool?
    var observed: Bool?
    var connected: Bool?
    var error: String?
  }

  var machineKey: String?
  var checkedAt: String?
  var tailscale: Tailscale?
  var tailnet: Tailnet?
  var relay: Relay?
}

struct SettingsGitHubBudget: Decodable, Equatable {
  var pausedUntil: String?
  var failureKind: String?
  var retryAt: String?
}

struct SettingsSearchIndexStatus: Decodable, Equatable {
  var ready: Bool?
  var docCount: Int?
  var pendingSources: Int?
  var backfillComplete: Bool?
  var lastUpdatedAt: String?
}

struct SettingsProxyStatus: Decodable, Equatable {
  var installed: Bool?
  var running: Bool?
  var port: Int?
  var version: String?
}

// MARK: - Canonical Account Settings Client (`/attention/account/settings`)

/// Single canonical client for `/attention/account/settings` (used by SpendCap,
/// PR settings, and other account-synced preferences). Handles pagination,
/// bearer auth + 401 refresh, post-await `isPairingCommitAuthorized`, and typed errors.
struct AccountSettingsClient {
  enum ClientError: LocalizedError, Equatable {
    case signedOut
    case unsupported
    case refused(String)
    case transport

    var errorDescription: String? {
      switch self {
      case .signedOut: return "Sign in to change account settings."
      case .unsupported: return "Account settings aren't available on this build."
      case .refused(let message): return message
      case .transport: return "Couldn't reach \(Brand.name). Check your connection and try again."
      }
    }
  }

  private static let isoFormatter: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f
  }()

  var session: URLSession = .adeAccount

  /// Reads every non-deleted setting under `scope`, paging until complete.
  @MainActor
  func readAll(scope: String = "all") async throws -> [String: Any] {
    guard let base = AccountConfig.attentionRelayBaseURL else { throw ClientError.unsupported }
    var out: [String: Any] = [:]
    var cursor: String?
    for _ in 0..<20 {
      var components = URLComponents(url: settingsURL(base), resolvingAgainstBaseURL: false)
      var items = [URLQueryItem(name: "scope", value: scope)]
      if let cursor { items.append(URLQueryItem(name: "since", value: cursor)) }
      components?.queryItems = items
      guard let url = components?.url else { throw ClientError.transport }
      let data = try await send(url: url, method: "GET", body: nil)
      let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
      let rows = (object?["settings"] as? [[String: Any]]) ?? []
      for row in rows {
        guard let key = row["key"] as? String else { continue }
        if (row["deleted"] as? Bool) == true {
          out.removeValue(forKey: key)
        } else if let value = row["value"] {
          out[key] = value
        }
      }
      let truncated = (object?["truncated"] as? Bool) == true
      let next = object?["cursor"] as? String
      guard truncated, let next, !next.isEmpty, next != cursor else { break }
      cursor = next
    }
    return out
  }

  /// Reads one key under `scope`.
  @MainActor
  func read(scope: String, key: String) async throws -> Any? {
    try await readAll(scope: scope)[key]
  }

  /// Writes one setting under `scope`.
  @MainActor
  func write(scope: String = "all", key: String, value: Any) async throws {
    guard let base = AccountConfig.attentionRelayBaseURL else { throw ClientError.unsupported }
    let body = try adeJSONData(withJSONObject: [
      "deviceId": AccountService.shared.attentionDeviceId,
      "settings": [[
        "scope": scope,
        "key": key,
        "value": value,
        "changedAt": Self.isoFormatter.string(from: Date()),
      ]],
    ])
    _ = try await send(url: settingsURL(base), method: "PUT", body: body)
  }

  /// Deletes one setting under `scope`.
  @MainActor
  func delete(scope: String, key: String) async throws {
    guard let base = AccountConfig.attentionRelayBaseURL else { throw ClientError.unsupported }
    var segment = CharacterSet.urlPathAllowed
    segment.remove("/")
    guard let scopeSegment = scope.addingPercentEncoding(withAllowedCharacters: segment),
          let keySegment = key.addingPercentEncoding(withAllowedCharacters: segment),
          let url = URL(string: "\(settingsURL(base).absoluteString)/\(scopeSegment)/\(keySegment)")
    else { throw ClientError.transport }
    _ = try await send(url: url, method: "DELETE", body: nil)
  }

  private func settingsURL(_ base: URL) -> URL {
    base.appendingPathComponent("attention").appendingPathComponent("account").appendingPathComponent("settings")
  }

  /// Authenticated account request with 401 refresh and post-await owner check.
  @MainActor
  func send(url: URL, method: String, body: Data?) async throws -> Data {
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
      if body != nil { req.setValue("application/json", forHTTPHeaderField: "Content-Type") }
      req.setValue(UUID().uuidString.lowercased(), forHTTPHeaderField: "X-ADE-Correlation-ID")
      req.timeoutInterval = 12
      req.cachePolicy = .reloadIgnoringLocalCacheData
      do {
        let (data, response) = try await urlSession.data(for: req)
        guard let http = response as? HTTPURLResponse else { throw ClientError.transport }
        return (data, http)
      } catch let error as ClientError {
        throw error
      } catch {
        throw ClientError.transport
      }
    }
    var (data, http) = try await request(pairing.token)
    if http.statusCode == 401,
       account.isPairingCommitAuthorized(pairing.authorization),
       let fresh = try? await account.freshRelaySession(expectedAuthorization: pairing.authorization).token,
       !fresh.isEmpty {
      (data, http) = try await request(fresh)
    }
    guard account.isPairingCommitAuthorized(pairing.authorization) else {
      throw ClientError.signedOut
    }
    if (200..<300).contains(http.statusCode) { return data }
    if http.statusCode == 401 || http.statusCode == 403 { throw ClientError.signedOut }
    if http.statusCode == 404 { throw ClientError.unsupported }
    if let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
       let msg = (obj["message"] as? String) ?? (obj["error"] as? String),
       !msg.isEmpty {
      throw ClientError.refused(msg)
    }
    throw ClientError.transport
  }
}
