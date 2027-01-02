import Foundation

// The account server's launch contract as the phone reads it
// (`apps/account-directory/src/cloud/contract.ts`): a launch's record, its
// stages, held messages and sign-ins, the catalog, and the client calls.

struct CloudLaunchStage: Decodable, Equatable {
  let id: String
  let status: String
  let detail: String?
  let error: String?

  private enum CodingKeys: String, CodingKey { case id, status, detail, error }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(String.self, forKey: .id)
    status = c.lenient(String.self, forKey: .status) ?? "pending"
    detail = c.lenient(String.self, forKey: .detail)
    error = c.lenient(String.self, forKey: .error)
  }
}

/// A message of a chat launch (`GET /cloud/launches/:id/messages`). Row 1 is
/// the first message; the rest are what the person sent before the chat ran.
struct CloudLaunchMessage: Decodable, Equatable, Identifiable {
  var id: String { messageId }
  let messageId: String
  let seq: Int
  let text: String
  /// `queued`, `sending`, `delivered` or `failed`.
  let state: String
  let error: String?
  /// ms since 1970.
  let createdAt: Double?

  private enum CodingKeys: String, CodingKey { case messageId, seq, text, state, error, createdAt }

  init(messageId: String, seq: Int, text: String, state: String, error: String? = nil, createdAt: Double?) {
    self.messageId = messageId
    self.seq = seq
    self.text = text
    self.state = state
    self.error = error
    self.createdAt = createdAt
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    messageId = try c.decode(String.self, forKey: .messageId)
    seq = c.lenient(Int.self, forKey: .seq) ?? 1
    text = c.lenient(String.self, forKey: .text) ?? ""
    state = c.lenient(String.self, forKey: .state) ?? "queued"
    error = c.lenient(String.self, forKey: .error)
    createdAt = c.lenient(Double.self, forKey: .createdAt)
  }
}

/// What a launch waiting on a provider sign-in shows (`waiting_for_sign_in`).
struct CloudLaunchSignIn: Decodable, Equatable {
  let providerInstanceId: String?
  let provider: String
  let label: String
  /// `device`, `url_paste`, `api_key` or `desktop`.
  let kind: String
  let jobId: String?
  let url: String?
  let userCode: String?
  /// The sign-in takes a pasted code now. False while the page is not ready, and
  /// once a code is in. A server that doesn't say: true for `url_paste`.
  let needsPastedCode: Bool
  let signInId: String?
  /// One sentence from the computer: also why the link or the code changed.
  let reason: String?
  /// When the wait ends (ms since 1970); the launch fails after it. Nil from an older computer.
  let expiresAt: Double?
  /// The server says DAEX Free Models reach this account and the chat can
  /// switch to one: the "Start with … instead" button. Nil hides it.
  let freeModel: FreeModel?
  /// The account has DAEX on a computer of its own: the "Share my sign-ins" line.
  let ownComputer: Bool
  /// The server's line about what the wait costs. Nil, or a nil sentence, shows nothing.
  let charge: Charge?

  // Charge and explanatory copy can change during the same sign-in, and so can
  // `needsPastedCode`: a code that goes in must not clear its own answer.
  var attemptIdentity: [String?] {
    [provider, providerInstanceId, kind, signInId, jobId, url, userCode, expiresAt.map { String($0) }]
  }

  struct FreeModel: Decodable, Equatable {
    let modelId: String
    let label: String
  }

  struct Charge: Decodable, Equatable {
    let free: Bool
    let sentence: String?

    private enum CodingKeys: String, CodingKey { case free, sentence }

    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      free = c.lenient(Bool.self, forKey: .free) ?? false
      sentence = c.lenient(String.self, forKey: .sentence).flatMap { nonEmptyTrimmed($0) }
    }
  }

  private enum CodingKeys: String, CodingKey {
    case providerInstanceId, provider, label, kind, jobId, url, userCode, needsPastedCode, signInId, reason, expiresAt, freeModel, ownComputer, charge
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    providerInstanceId = c.lenient(String.self, forKey: .providerInstanceId).flatMap { nonEmptyTrimmed($0) }
    provider = c.lenient(String.self, forKey: .provider) ?? ""
    label = c.lenient(String.self, forKey: .label) ?? ""
    kind = c.lenient(String.self, forKey: .kind) ?? "device"
    jobId = c.lenient(String.self, forKey: .jobId)
    url = c.lenient(String.self, forKey: .url)
    userCode = c.lenient(String.self, forKey: .userCode)
    needsPastedCode = c.lenient(Bool.self, forKey: .needsPastedCode) ?? (kind == "url_paste")
    signInId = c.lenient(String.self, forKey: .signInId)
    reason = c.lenient(String.self, forKey: .reason).flatMap { nonEmptyTrimmed($0) }
    expiresAt = c.lenient(Double.self, forKey: .expiresAt)
    freeModel = c.lenient(FreeModel.self, forKey: .freeModel).flatMap {
      nonEmptyTrimmed($0.modelId) != nil && nonEmptyTrimmed($0.label) != nil ? $0 : nil
    }
    ownComputer = c.lenient(Bool.self, forKey: .ownComputer) ?? false
    charge = c.lenient(Charge.self, forKey: .charge)
  }
}

/// Only the account server can offer continuation of this unstarted CLI.
/// Keep the plan, lane, machine and provider login fixed across sign-in.
struct CloudCliRecovery: Hashable {
  struct Login: Decodable, Hashable {
    let provider: String
    let providerInstanceId: String?
  }
  let launchId: String
  let instanceId: String
  let laneId: String
  let machineKey: String
  let origin: String
  let modelId: String?
  let login: Login
  static let action = "chat.resumeCloudCliSignIn"
}

/// One launch (`CloudLaunchRecord`, or the summary `GET /cloud/launches?active=1` lists).
struct CloudLaunchRecord: Decodable, Equatable {
  let launchId: String
  var state: String
  /// `chat`, `lane`, `bot` or `machine`; nil from an older server.
  let kind: String?
  /// The scout id for a `kind == "bot"` launch; nil for other launches or older servers.
  let botId: String?
  let projectOrigin: String?
  let laneId: String?
  let laneName: String?
  let instanceId: String?
  let stages: [CloudLaunchStage]
  let sessionId: String?
  let error: String?
  let signIn: CloudLaunchSignIn?
  let machineKey: String?
  let retainedCliSignIn: CloudCliRecovery.Login?
  /// The chat's provider and model: on a summary, or in the record's request.
  let provider: String?
  let modelId: String?
  let prompt: String?
  /// The first message's files by name, as the start sent them: what its
  /// bubble shows on a device that holds no copy of them.
  let requestFiles: [AgentChatFileRef]
  /// The start as the server keeps it: a Retry from any device sends it again.
  let request: RemoteJSONValue?
  /// `needs_approval`: the page that confirms the computer's sign-in to the account.
  let approvalUrl: String?
  /// `mac` while the launch makes a DAEX Cloud Mac; nil on Linux and from an older server.
  let os: String?
  /// While making on a Mac: the queue or the start, with the server's sentence.
  let mac: CloudMacState?
  /// When the server took the start (ms since 1970); nil from an older server.
  let createdAt: Double?
  /// The server's sentence after a launch that failed or was cancelled in its
  /// sign-in step ("Nothing was charged for the wait."). Nil from an older server.
  let endNote: String?
  /// Someone used the launch's computer before its chat started (a terminal,
  /// another chat): a cancel deletes that work too. Nil from an older server.
  let computerInUse: Bool?
  /// A cancel kept the computer because someone used it (`error` says so);
  /// nil when it was deleted, and from an older server.
  let keptComputerId: String?
  /// It ended because its computer went away: `failed` when nobody deleted it
  /// (Retry makes a new one), else its lane was deleted (`laneDeleted`). Nil
  /// from an older server.
  let computerDeleted: Bool?
  /// The computer its lane was on last is deleted, by the `person` or by something `other`. Only on a launch read by
  /// its id, after it ended. Nil while that computer is there.
  let computerDeletedBy: String?
  /// The size its computer is now (`small`, `medium`, ...): a Medium once the
  /// server started a default Small bigger (`autoSize`). Nil from an older server.
  let sizeId: String?
  /// The size's own id when it has no tier (`c-4x16`); `sizeId` is then only the nearest tier.
  let shapeId: String?
  /// Why the computer is bigger than the size the start asked for; nil when it isn't.
  let autoSize: CloudLaunchAutoSize?
  /// The same for a computer moved up to a size with no tier; `autoSize` is then nil.
  let autoSizeShape: CloudLaunchAutoSizeShape?
  /// Per-repo warm snapshot status from the account server (warm hit vs cold eligible first launch).
  let snapshot: CloudLaunchSnapshotInfo?

  private enum CodingKeys: String, CodingKey {
    case launchId, state, kind, bot, projectOrigin, laneId, laneName, instanceId, stages, sessionId, error, signIn, provider, modelId, request, approval, createdAt, endNote, computerInUse, keptComputerId, computerDeleted, computerDeletedBy
    case os, mac, sizeId, shapeId, autoSize, autoSizeShape, snapshot, machineKey, retainedCliSignIn
  }
  private struct BotRef: Decodable { let botId: String? }
  private struct Approval: Decodable { let url: String? }
  private struct Request: Decodable {
    struct Chat: Decodable {
      struct File: Decodable { let name: String? }
      let provider: String?
      let modelId: String?
      let prompt: String?
      let attachments: [File]?
    }
    let chat: Chat?
    let cli: Chat?
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    launchId = try c.decode(String.self, forKey: .launchId)
    state = c.lenient(String.self, forKey: .state) ?? "making"
    let launch = c.lenient(Request.self, forKey: .request)
    let wireKind = c.lenient(String.self, forKey: .kind)
    let summaryProvider = c.lenient(String.self, forKey: .provider)
    machineKey = nonEmptyTrimmed(c.lenient(String.self, forKey: .machineKey))
    retainedCliSignIn = wireKind == "lane" && launch?.chat == nil
      ? c.lenient(CloudCliRecovery.Login.self, forKey: .retainedCliSignIn) : nil
    kind = launch?.cli != nil || (wireKind == "lane" && (summaryProvider != nil || retainedCliSignIn != nil)) ? "cli" : wireKind
    botId = c.lenient(BotRef.self, forKey: .bot)?.botId.flatMap { nonEmptyTrimmed($0) }
    projectOrigin = c.lenient(String.self, forKey: .projectOrigin)
    laneId = c.lenient(String.self, forKey: .laneId)
    laneName = c.lenient(String.self, forKey: .laneName)
    instanceId = c.lenient(String.self, forKey: .instanceId)
    stages = c.lenient([CloudLaunchStage].self, forKey: .stages) ?? []
    sessionId = c.lenient(String.self, forKey: .sessionId)
    error = c.lenient(String.self, forKey: .error)
    signIn = c.lenient(CloudLaunchSignIn.self, forKey: .signIn)
    // `request` twice: its chat fields for the row, and all of it, as sent, for a Retry.
    let opening = launch?.chat ?? launch?.cli
    provider = summaryProvider ?? opening?.provider
    modelId = c.lenient(String.self, forKey: .modelId) ?? opening?.modelId
    prompt = opening?.prompt
    requestFiles = (opening?.attachments ?? []).compactMap { file in
      file.name.flatMap { nonEmptyTrimmed($0) }.map { AgentChatFileRef(path: $0, type: "file") }
    }
    request = c.lenient(RemoteJSONValue.self, forKey: .request)
    approvalUrl = c.lenient(Approval.self, forKey: .approval)?.url
    createdAt = c.lenient(Double.self, forKey: .createdAt)
    endNote = c.lenient(String.self, forKey: .endNote).flatMap { nonEmptyTrimmed($0) }
    computerInUse = c.lenient(Bool.self, forKey: .computerInUse)
    keptComputerId = c.lenient(String.self, forKey: .keptComputerId).flatMap { nonEmptyTrimmed($0) }
    computerDeleted = c.lenient(Bool.self, forKey: .computerDeleted)
    computerDeletedBy = c.lenient(String.self, forKey: .computerDeletedBy)
    os = c.lenient(String.self, forKey: .os)
    mac = os == "mac" ? c.lenient(CloudMacState.self, forKey: .mac) : nil
    sizeId = c.lenient(String.self, forKey: .sizeId).flatMap { nonEmptyTrimmed($0) }
    shapeId = c.lenient(String.self, forKey: .shapeId).flatMap { nonEmptyTrimmed($0) }
    autoSize = c.lenient(CloudLaunchAutoSize.self, forKey: .autoSize)
    autoSizeShape = c.lenient(CloudLaunchAutoSizeShape.self, forKey: .autoSizeShape)
    snapshot = c.lenient(CloudLaunchSnapshotInfo.self, forKey: .snapshot)
  }

  /// The key of the size its computer is (`cloudSizeKey`).
  var sizeKey: String? { cloudSizeKey(shapeId: shapeId ?? autoSizeShape?.shapeId, sizeId: sizeId) }
  /// Why the computer is bigger than the size asked for, in the server's words; nil when it isn't.
  var autoSizeNote: String? { autoSizeShape.flatMap { nonEmptyTrimmed($0.note) } ?? autoSize?.sentence }

  var cliRecovery: CloudCliRecovery? {
    guard let login = retainedCliSignIn, kind == "cli", state == "failed", os != "mac",
          computerInUse == true, !computerGone, !agentBegan, sessionId == nil,
          login.provider == provider, ["claude", "codex"].contains(login.provider),
          login.providerInstanceId == nil || nonEmptyTrimmed(login.providerInstanceId) != nil,
          let instanceId = nonEmptyTrimmed(instanceId), let laneId = nonEmptyTrimmed(laneId),
          let machineKey, let projectOrigin = nonEmptyTrimmed(projectOrigin) else { return nil }
    return CloudCliRecovery(launchId: launchId, instanceId: instanceId, laneId: laneId,
      machineKey: machineKey.lowercased(), origin: AccountProject.normalizeCloudOrigin(projectOrigin),
      modelId: modelId, login: login)
  }

  /// Still on its way to a running chat.
  var inProgress: Bool {
    ["draft", "making", "joining", "needs_approval", "joined", "waiting_for_sign_in"].contains(state)
  }
  /// Failed, or cancelled from some device.
  var failed: Bool { state == "failed" || state == "cancelled" }
  var cancelled: Bool { state == "cancelled" }
  /// Desktop `cloudLaunchComputerGone`: the server says so. A list that leaves the computer out proves nothing. A launch
  /// that the person cancelled is only cancelled, although its computer went with it.
  var computerGone: Bool { computerDeleted == true || (computerDeletedBy != nil && (state != "cancelled" || agentStarted)) }
  /// Its lane was deleted, before or after the agent started: nothing failed, and nothing is left to open.
  var laneDeleted: Bool { computerGone && (state != "failed" || agentStarted) }
  /// Desktop `cloudLaunchAgentStarted`: the agent took its first message.
  var agentStarted: Bool { state == "done" || stages.contains { $0.id == "agent" && ($0.status == "done" || $0.status == "warning") } }
  /// Its agent had begun, on a computer that is gone or still there: no prompt runs twice, so it has no Retry.
  var retryRefused: Bool { state == "failed" && (agentBegan || retainedCliSignIn != nil) }
  /// Desktop `cloudLaunchAgentBegan`: the prompt may have reached the agent.
  var agentBegan: Bool { stages.contains { $0.id == "agent" && $0.status != "pending" && $0.status != "skipped" } }
  /// The computer runs it: a chat launch's chat, a lane launch's lane.
  var reachedRunning: Bool { state == "running" || state == "done" }
  /// Waits for the person: the computer's sign-in to confirm, or the provider's.
  var waitsForPerson: Bool { state == "needs_approval" || state == "waiting_for_sign_in" }
  /// The server still keeps messages for its chat (`addLaunchMessage`): no
  /// chat yet, and the launch is open.
  var takesMessages: Bool {
    sessionId == nil && !["draft", "done", "failed", "cancelled", "retrying"].contains(state)
  }
}

/// Where the Retry of a failed launch goes, by the server's answer to it (desktop `cloudLaunchRetryRoute`). Every app
/// reads the launch first: only the server knows if the prompt went out, and if another device was first.
enum CloudLaunchRetryRoute: Equatable {
  /// It goes on (another device was first), or it ended: the card takes that answer, and nothing starts.
  case follow
  /// Its agent may have taken the prompt, or the server has no such launch any more.
  case refused
  /// The server makes a new computer, or starts what it only has as a draft.
  case server
}

/// `held`: the launch as this phone has it. `server`: as the server has it now; nil when it has none.
func cloudLaunchRetryRoute(held: CloudLaunchRecord, server: CloudLaunchRecord?) -> CloudLaunchRetryRoute {
  // A start that made no computer can have no launch there.
  guard let server else { return held.instanceId == nil ? .server : .refused }
  if server.state == "draft" { return .server }
  if server.laneDeleted || server.state != "failed" { return .follow }
  if let before = held.instanceId, let now = server.instanceId, before != now { return .follow }
  return server.retryRefused ? .refused : .server
}

/// For all that a launch had to send when it ended with its computer (`LAUNCH_CHECK_THE_CHAT` on the desktop). It never
/// says that nothing was sent: an answer from there can be lost.
let cloudLaunchCheckTheChat = "Check the chat, and send it again if it isn't there."
/// Desktop `CLOUD_LAUNCH_UNKNOWN_SENTENCE`, word for word.
let cloudLaunchUnknownSentence = "\(Brand.cloudName) no longer has this launch. Check the chat, and send the prompt in a new chat if it isn't there."

/// Per-repo warm snapshot metadata on a cloud launch (`CloudLaunchSnapshotInfo` in contract.ts).
struct CloudLaunchSnapshotInfo: Decodable, Equatable {
  let used: Bool
  let eligible: Bool
  let buildQueued: Bool

  /// True ONLY on a cold eligible first launch (never on a warm snapshot-born launch).
  var showsFirstLaunchNotice: Bool { !used && eligible && buildQueued }

  private enum CodingKeys: String, CodingKey { case used, eligible, buildQueued }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    used = c.lenient(Bool.self, forKey: .used) ?? false
    eligible = c.lenient(Bool.self, forKey: .eligible) ?? false
    buildQueued = c.lenient(Bool.self, forKey: .buildQueued) ?? false
  }
}

/// First-launch free-snapshot notice (`LaneSetupCard` on desktop).
let cloudFirstLaunchSnapshotNotice = "Next launch here will be faster"
/// Warm snapshot label (`CLOUD_WARM_SNAPSHOT_LABEL` in contract.ts).
let cloudWarmSnapshotLabel = "Warm snapshot"

/// Why a launch's computer is bigger than the size it asked for
/// (`CloudLaunchAutoSize` in contract.ts).
struct CloudLaunchAutoSize: Decodable, Equatable {
  let from: String
  let to: String
  /// `remembered`: this repo's setup needed more memory before. `setup_memory`: this launch's setup did.
  let why: String

  /// The server's own words for it (`cloudAutoSizeSentence`; change both together).
  var sentence: String { cloudAutoSizeSentence(why) }
}

/// Why a launch's computer is a size with no tier (`autoSizeShape`): setup
/// needed more than 8 GB, so the server started or moved it at 16 GB.
struct CloudLaunchAutoSizeShape: Decodable, Equatable {
  let shapeId: String
  /// The server's sentence, ready to show.
  let note: String
}

/// `CLOUD_AUTO_SIZE`: the first step a default-size launch takes on its own.
private let cloudAutoSizeFromMemoryGb = 4
private let cloudAutoSizeToLabel = "Medium"

/// `cloudAutoSizeSentence` in contract.ts: the same words on the server, the
/// computer, the CLI and the apps. `checking` and `moving` are a setup that
/// is moving it now.
func cloudAutoSizeSentence(_ why: String) -> String {
  let gb = cloudAutoSizeFromMemoryGb, to = cloudAutoSizeToLabel
  switch why {
  case "remembered": return "\(to): this repo's setup needed more than \(gb) GB before."
  case "checking": return "Setup needed more than this computer's memory. \(Brand.name) is checking whether it can move it to \(to)…"
  case "moving": return "Setup needed more than \(gb) GB, so \(Brand.name) is moving this computer to \(to), which uses credits. It restarts for a moment, then setup runs again."
  default: return "Setup needed more than \(gb) GB, so \(Brand.name) moved this computer to \(to), which uses credits."
  }
}

struct CloudCatalogModel: Decodable, Equatable, Hashable {
  let id: String
  let displayName: String
  /// The efforts the model takes (`chat.effort`); empty when it has none.
  let reasoningTiers: [String]
  let defaultReasoningEffort: String?
  /// The model has a fast mode (`chat.fast`).
  let fast: Bool
  /// A free model's Free page group and tag (`CloudCatalogModel.free`); nil when the model is not free.
  let free: CloudCatalogFree?

  var credentialId: String? = nil
  /// The saved API connection that serves the model; `displayName` may be a nickname.
  var apiConnectionName: String? = nil
  /// That connection's key passed its test.
  var apiKeyTested = false

  private enum CodingKeys: String, CodingKey {
    case id, displayName, reasoningTiers, defaultReasoningEffort, fast, free, credentialId, apiConnectionName, apiKeyTested
  }

  init(id: String, displayName: String, reasoningTiers: [String], defaultReasoningEffort: String?, fast: Bool, free: CloudCatalogFree?, credentialId: String? = nil, apiConnectionName: String? = nil, apiKeyTested: Bool = false) {
    self.id = id
    self.displayName = displayName
    self.reasoningTiers = reasoningTiers
    self.defaultReasoningEffort = defaultReasoningEffort
    self.fast = fast
    self.free = free
    self.credentialId = credentialId
    self.apiConnectionName = apiConnectionName
    self.apiKeyTested = apiKeyTested
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(String.self, forKey: .id)
    displayName = c.lenient(String.self, forKey: .displayName) ?? id
    reasoningTiers = c.lenient([String].self, forKey: .reasoningTiers) ?? []
    defaultReasoningEffort = c.lenient(String.self, forKey: .defaultReasoningEffort)
    fast = c.lenient(Bool.self, forKey: .fast) ?? false
    free = c.lenient(CloudCatalogFree.self, forKey: .free)
    credentialId = nonEmptyTrimmed(c.lenient(String.self, forKey: .credentialId))
    apiConnectionName = nonEmptyTrimmed(c.lenient(String.self, forKey: .apiConnectionName))
    apiKeyTested = c.lenient(Bool.self, forKey: .apiKeyTested) ?? false
  }
}

/// `free` on a `/cloud/models` model: `{ source, badge }`, badge `free` or `ad-supported`.
struct CloudCatalogFree: Decodable, Equatable, Hashable {
  let source: String
  let badge: String

  /// The Free page row; nil for a badge this app doesn't know.
  var entry: WorkFreeModelEntry? {
    WorkFreeModelBadge(rawValue: badge).map { WorkFreeModelEntry(source: source, badge: $0) }
  }
}

struct CloudCatalogProvider: Decodable, Equatable {
  let provider: String
  let label: String
  /// `device`, `url_paste`, `terminal`, `api_key` or `desktop`.
  let remoteSignIn: String
  let defaultModelId: String?
  let models: [CloudCatalogModel]

  private enum CodingKeys: String, CodingKey { case provider, label, remoteSignIn, defaultModelId, models }

  init(provider: String, label: String, remoteSignIn: String, defaultModelId: String?, models: [CloudCatalogModel]) {
    self.provider = provider
    self.label = label
    self.remoteSignIn = remoteSignIn
    self.defaultModelId = defaultModelId
    self.models = models
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    provider = try c.decode(String.self, forKey: .provider)
    label = c.lenient(String.self, forKey: .label) ?? provider
    remoteSignIn = c.lenient(String.self, forKey: .remoteSignIn) ?? "device"
    defaultModelId = c.lenient(String.self, forKey: .defaultModelId)
    models = c.lenient([CloudCatalogModel].self, forKey: .models) ?? []
  }
}

struct CloudModelCatalog: Decodable, Equatable {
  /// Changes with the list; absent from an older server.
  let version: String?
  let providers: [CloudCatalogProvider]

  /// Not read yet: a picker given this reads ADE Cloud's list itself.
  static let pending = CloudModelCatalog(version: nil, providers: [])
}

/// A subscription saved once for every Cloud computer (desktop `PlanProvider`
/// in `shared/providerPlans.ts`). The account server has one switch for each.
/// Unread, or from an older server, it is off: the subscription runs in the CLI
/// only and each computer signs in by itself.
enum CloudPlanProvider: String, CaseIterable, Identifiable {
  case claude, codex

  var id: String { rawValue }
  /// The main account's row in the sign-in list.
  var mainId: String { self == .claude ? "claude-setup" : "codex-plan" }
  /// "Claude" or "ChatGPT": who the person signs in to.
  var accountName: String { self == .claude ? "Claude" : "ChatGPT" }

  /// The saved account that signs in this account of a Cloud computer: the
  /// main one for the computer's own account, or the added one with the same
  /// id. Nil for an account someone made on that computer.
  func savedId(for instanceId: String?) -> String? {
    guard let instanceId, instanceId != rawValue else { return mainId }
    return CloudPlanAccount.provider(of: instanceId) == self ? instanceId : nil
  }
}

/// An added Claude or ChatGPT account (desktop `PlanAccount`). Its id is also
/// the account's id on every Cloud computer. `name`: what the person called it
/// (Claude), or its ChatGPT email.
struct CloudPlanAccount: Decodable, Equatable, Identifiable {
  let id: String
  let name: String
  /// ChatGPT ended the sign-in: nothing runs on it until the person signs in again.
  let needsSignIn: Bool

  private enum CodingKeys: String, CodingKey { case id, name, needsSignIn }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(String.self, forKey: .id)
    name = c.lenient(String.self, forKey: .name) ?? ""
    needsSignIn = c.lenient(Bool.self, forKey: .needsSignIn) ?? false
  }

  /// The main account and the ones a person adds (`MAX_PLAN_ACCOUNTS`).
  static let limit = 10
  static func provider(of id: String) -> CloudPlanProvider? {
    CloudPlanProvider.allCases.first { id.range(of: "\\A\($0.rawValue)-cloud-[a-z0-9]{8}\\z", options: .regularExpression) != nil }
  }
  static func newId(_ provider: CloudPlanProvider) -> String {
    "\(provider.rawValue)-cloud-" + String((0..<8).map { _ in "abcdefghijklmnopqrstuvwxyz0123456789".randomElement()! })
  }
}

/// A ChatGPT sign-in for every Cloud computer, asked for by this phone
/// (`CodexPlanSignIn`): the person types `userCode` at `verificationUrl`.
struct CodexPlanSignIn: Decodable, Equatable {
  let signInId: String
  let userCode: String
  let verificationUrl: String
  let intervalSec: Double
}

/// What came of it (`CodexPlanSignInStatus`). `accountId` with `done`: the
/// account that now holds the sign-in, which is another one when that ChatGPT
/// account was already saved.
struct CodexPlanSignInStatus: Decodable, Equatable {
  let state: String
  let accountId: String?
  let message: String?
}

/// One sign-in the account vault keeps for ADE Cloud. Never its value.
struct CloudAccountSignIn: Decodable, Equatable, Identifiable {
  let id: String
  let label: String
  let providers: [String]
  let keyName: String
  let keyUrl: String?
  let saved: Bool
  /// When the account saved it (ms); nil when it has none, or the server doesn't know.
  let savedAt: Double?
  /// A selection expires when the key is replaced, even when its eligibility stays the same.
  let keyVersion: String?
  /// Separate opt-in for new interactive Cloud chats. Nil from an older server.
  let useForCloudChats: Bool?
  /// When the provider refused the key. Verification or replacement clears it. Nil from an older server.
  let rejectedAt: String?
  /// The server's verdict: a chat with no picked key may run on it. Nil from an older server.
  let eligibleForAutomaticUse: Bool?
  /// The server's verdict: a chat that picks this key may run on it. Nil from an older server.
  let eligibleForExplicitUse: Bool?
  /// Only on a subscription's row (`CloudPlanProvider`): the account server's switch for it.
  let enabled: Bool?
  /// Only there: the accounts added next to the main one.
  let accounts: [CloudPlanAccount]
  /// Only on `codex-plan`: the main account's ChatGPT email, and whether ChatGPT ended its sign-in.
  let name: String?
  let needsSignIn: Bool

  /// What this key can do for a new chat (see `keyState`).
  var keyState: CloudSignInKeyState {
    guard saved else { return .absent }
    if rejectedAt != nil { return .rejected }
    if eligibleForExplicitUse == false { return .unknown }
    // A legacy signed-out preference never grants Cloud billing.
    if useForCloudChats == true && eligibleForAutomaticUse != false { return .automatic }
    return .explicit
  }

  private enum CodingKeys: String, CodingKey {
    case id, label, providers, keyName, keyUrl, saved, savedAt, keyVersion, useForCloudChats, rejectedAt, eligibleForAutomaticUse, eligibleForExplicitUse, enabled, accounts, name, needsSignIn
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(String.self, forKey: .id)
    label = c.lenient(String.self, forKey: .label) ?? id
    providers = c.lenient([String].self, forKey: .providers) ?? []
    enabled = c.lenient(Bool.self, forKey: .enabled)
    let planId = id
    accounts = (c.lenient([CloudPlanAccount].self, forKey: .accounts) ?? []).filter { CloudPlanAccount.provider(of: $0.id)?.mainId == planId }
    name = c.lenient(String.self, forKey: .name).flatMap { nonEmptyTrimmed($0) }
    needsSignIn = c.lenient(Bool.self, forKey: .needsSignIn) ?? false
    keyName = c.lenient(String.self, forKey: .keyName) ?? "API key"
    keyUrl = c.lenient(String.self, forKey: .keyUrl)
    saved = c.lenient(Bool.self, forKey: .saved) ?? false
    savedAt = c.lenient(Double.self, forKey: .savedAt)
    keyVersion = c.lenient(String.self, forKey: .keyVersion)
    useForCloudChats = c.lenient(Bool.self, forKey: .useForCloudChats)
    rejectedAt = c.lenient(String.self, forKey: .rejectedAt).flatMap { nonEmptyTrimmed($0) }
    eligibleForAutomaticUse = c.lenient(Bool.self, forKey: .eligibleForAutomaticUse)
    eligibleForExplicitUse = c.lenient(Bool.self, forKey: .eligibleForExplicitUse)
  }
}

/// What a saved DAEX Cloud key can do for a new chat (desktop `readCloudKeys`'s status, the server's `eligibleFor…` verdicts).
enum CloudSignInKeyState: Equatable {
  /// Saved, and a chat that picks no key may run on it.
  case automatic
  /// Saved, for a chat that picks it only ("manual only").
  case explicit
  /// The provider refused it: no chat runs on it.
  case rejected
  /// Not saved.
  case absent
  /// The account's sign-ins weren't read (or the vault didn't answer): nothing is known.
  case unknown
}

/// Opaque vault revision only. Matches the account server's isCloudKeyVersion.
struct CloudKeyVersion: Equatable, Sendable {
  let value: String
  /// A revision alone asks Cloud to recheck automatic billing. Only an
  /// explicit choice authorizes this one start or model switch.
  func launchFields(explicit: Bool) -> [String: String] {
    var fields = ["expectedCloudKeyVersion": value]
    if explicit { fields["credentialId"] = "default" }
    return fields
  }
  init?(_ raw: String?) {
    guard let raw, [32, 36, 70].contains(raw.utf8.count),
          raw.range(of: #"\A(?:[a-f0-9]{32}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|vault:[a-f0-9]{64})\z"#,
                    options: .regularExpression) != nil else { return nil }
    value = raw
  }
}

extension CloudAccountSignIns {
  func planRow(_ plan: CloudPlanProvider) -> CloudAccountSignIn? { signIns.first { $0.id == plan.mainId } }
  /// The account server's switch. A server that leaves the row out reads as off.
  func planOn(_ provider: String?) -> Bool {
    provider.flatMap(CloudPlanProvider.init(rawValue:)).flatMap(planRow)?.enabled == true
  }
  /// Whether the main or an added account (`id`) is saved.
  func planSaved(_ plan: CloudPlanProvider, id: String) -> Bool {
    let row = planRow(plan)
    return id == plan.mainId ? row?.saved == true : row?.accounts.contains { $0.id == id } == true
  }
  /// Whether a saved subscription can start a chat on a new Cloud computer
  /// (`savedPlanRuns`): its switch is on and a saved sign-in still works.
  func planRuns(_ plan: CloudPlanProvider) -> Bool {
    guard let row = planRow(plan), row.enabled == true else { return false }
    return (row.saved && !row.needsSignIn) || row.accounts.contains { !$0.needsSignIn }
  }

  /// Whether a new Cloud computer starts signed in to this account. True when
  /// the account server doesn't say.
  func newComputerSignsIn(_ provider: String, selectionId: String) -> Bool {
    guard !unknown, !carried.isEmpty else { return true }
    if let plan = CloudPlanProvider(rawValue: provider), planOn(provider),
       let saved = plan.savedId(for: String(selectionId.dropFirst("account:".count))), planSaved(plan, id: saved) {
      let row = planRow(plan)
      let ended = saved == plan.mainId ? row?.needsSignIn == true : row?.accounts.first { $0.id == saved }?.needsSignIn == true
      if !ended { return true }
    }
    guard carriedOn?.enabled ?? true else { return false }
    return (carriedOn?.providers[provider] ?? carried[provider]) == true
  }

  /// A fresh explicit choice must name exactly one usable credential revision.
  func launchKeyVersion(_ id: String) -> CloudKeyVersion? {
    guard !unknown, ["claude", "codex", "antigravity", "grok"].contains(id) else { return nil }
    let rows = signIns.filter { $0.id == id }
    guard rows.count == 1, let row = rows.first, row.saved, row.rejectedAt == nil,
          row.eligibleForExplicitUse == true else { return nil }
    return CloudKeyVersion(row.keyVersion)
  }

  func launchKeyState(_ id: String) -> CloudSignInKeyState {
    let state = keyState(id)
    guard state == .automatic || state == .explicit else { return state }
    guard launchKeyVersion(id) != nil else { return .unknown }
    if state == .automatic, signIns.first(where: { $0.id == id })?.eligibleForAutomaticUse != true {
      return .explicit
    }
    return state
  }

  /// The key state of the sign-in `id` (`codex`, `claude`, ...). `.unknown` while the vault didn't answer.
  func keyState(_ id: String) -> CloudSignInKeyState {
    guard !unknown else { return .unknown }
    return signIns.first { $0.id == id }?.keyState ?? .absent
  }
}

struct CloudAccountSignIns: Decodable, Equatable {
  let signIns: [CloudAccountSignIn]
  /// The vault didn't answer: `saved` may be wrong.
  let unknown: Bool
  /// Eligible sign-ins shared with DAEX Cloud, by provider. Antigravity stays
  /// false for older clients. Empty when the server left the field out.
  let carried: [String: Bool]
  /// Of `carried`, what reaches DAEX Cloud (`CloudCarriedSignInsOn`): nil from
  /// a server that leaves it out, which reads every carried sign-in as on.
  let carriedOn: CloudCarriedSignInsOn?

  private enum CodingKeys: String, CodingKey { case signIns, unknown, carried, carriedOn }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    signIns = c.lenient([CloudAccountSignIn].self, forKey: .signIns) ?? []
    unknown = c.lenient(Bool.self, forKey: .unknown) ?? false
    carried = c.lenient([String: Bool].self, forKey: .carried) ?? [:]
    carriedOn = c.lenient(CloudCarriedSignInsOn.self, forKey: .carriedOn)
  }
}

/// `carriedOn` of `GET /cloud/sign-ins`: `enabled` false when all of DAEX
/// Cloud's sign-ins are switched off; `providers` the providers with a carried
/// sign-in still on for DAEX Cloud.
struct CloudCarriedSignInsOn: Decodable, Equatable {
  let enabled: Bool
  let providers: [String: Bool]

  private enum CodingKeys: String, CodingKey { case enabled, providers }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    enabled = c.lenient(Bool.self, forKey: .enabled) ?? true
    providers = c.lenient([String: Bool].self, forKey: .providers) ?? [:]
  }
}

private struct CloudSignInCodeStatus: Decodable {
  let state: String?
  let reason: String?
  /// `refused` or `accepted`; nil from an older server.
  let verdict: String?
}

/// What came of a code sent for a sign-in on the computer.
enum CloudSignInCodeOutcome: Equatable {
  static let refusalFallback = "The code didn't work. Open the page again for a new one."

  /// The provider refused it: the sentence to show.
  case refused(String)
  /// The provider took it and DAEX finishes the sign-in, or it is done.
  case accepted
  /// Sent, with no verdict yet (an older server): the chat starts when the sign-in is done.
  case sent
}

// MARK: - Client

extension CloudServerClient {
  private struct LaunchList: Decodable { let launches: [CloudLaunchRecord] }

  /// The query field `CLOUD_LAUNCH_ZEN_QUERY` in the server's contract.
  static let cloudLaunchZenQuery = "zenFreeModel"
  /// The query field `CLOUD_LAUNCH_CODEX_TERMINAL_QUERY` in the server's contract.
  static let cloudLaunchCodexTerminalQuery = "codexTerminal"
  /// The query field `CLOUD_LAUNCH_ANTIGRAVITY_REMOTE_QUERY` in the server's contract.
  static let cloudLaunchAntigravityRemoteQuery = "antigravityRemote"
  /// The sign-in steps this app can show: Codex's private terminal and
  /// Antigravity's Google page with a pasted code. Without a field, the server
  /// sends that step as one for the desktop. Chat message calls send them too:
  /// a queued message can wait on a launch's sign-in step.
  static let signInStepQuery = [
    URLQueryItem(name: cloudLaunchCodexTerminalQuery, value: "1"),
    URLQueryItem(name: cloudLaunchAntigravityRemoteQuery, value: "1"),
  ]

  /// The query field `CLOUD_KNOWN_FREE_MODELS_QUERY` in the server's contract:
  /// the DAEX Free Models this app knows. The server leaves any other out.
  private static var knownFreeModels: URLQueryItem {
    URLQueryItem(name: "knownFreeModels", value: workAdeFreeModels.map(\.alias).joined(separator: ","))
  }

  /// Launch records and queued messages can carry a pinned connection. The
  /// worker requires CLOUD_CONNECTION_FEATURE on both reads and claims.
  private static func launchQuery(_ extra: URLQueryItem...) -> [URLQueryItem] {
    extra + [
      URLQueryItem(name: "direct_connections", value: "1"),
      URLQueryItem(name: cloudLaunchZenQuery, value: "1"),
      knownFreeModels,
    ] + signInStepQuery
  }

  func modelCatalog() async throws -> CloudModelCatalog {
    // This app knows free models (their Free page and consent): the server lists them only for an app that says so.
    try decode(CloudModelCatalog.self, from: try await send("GET", "cloud/models", query: [URLQueryItem(name: "freeModels", value: "1"), Self.knownFreeModels]))
  }

  /// A file the first message names, sent before the start (raw bytes). The
  /// same `fileId` again replaces it.
  func uploadLaunchFile(launchId: String, fileId: String, data: Data, contentType: String) async throws -> Int {
    struct Uploaded: Decodable { let sizeBytes: Int }
    let answer = try await send(
      "PUT",
      "cloud/launches/\(segment(launchId))/files/\(segment(fileId))",
      body: data,
      contentType: contentType,
      timeout: 120
    )
    return try decode(Uploaded.self, from: answer).sizeBytes
  }

  /// 201 for a new launch; the same `launchId` again answers the same launch.
  func startLaunch(_ body: RemoteJSONValue) async throws -> CloudLaunchRecord {
    let data = try JSONEncoder().encode(body)
    // The server makes the computer before it answers and gives its provider up to 5 minutes;
    // a client that gives up sooner asks again into `create_in_progress` (the desktop and web wait 6 minutes too).
    return try decode(CloudLaunchRecord.self, from: try await send("POST", "cloud/launches", query: Self.launchQuery(), body: data, timeout: 360, resendOnLostConnection: true))
  }

  /// Stops a launch before its agent starts; the server refuses once it has (`launch_started`).
  /// A computer someone used stays (`keptComputerId`) unless `deleteComputer`: sent only after
  /// the person confirmed a cancel whose warning said that work goes too.
  func cancelLaunch(_ launchId: String, deleteComputer: Bool = false) async throws -> CloudLaunchRecord {
    let query = deleteComputer ? Self.launchQuery(URLQueryItem(name: "deleteComputer", value: "1")) : Self.launchQuery()
    return try decode(CloudLaunchRecord.self, from: try await send("DELETE", "cloud/launches/\(segment(launchId))", query: query))
  }

  func launch(_ launchId: String) async throws -> CloudLaunchRecord {
    try decode(CloudLaunchRecord.self, from: try await send("GET", "cloud/launches/\(segment(launchId))", query: Self.launchQuery()))
  }

  /// A chat launch's messages, in order (row 1 is the first message).
  func launchMessages(_ launchId: String) async throws -> [CloudLaunchMessage] {
    struct List: Decodable { let messages: [CloudLaunchMessage] }
    return try decode(List.self, from: try await send("GET", "cloud/launches/\(segment(launchId))/messages", query: Self.launchQuery())).messages
  }

  /// Only the computer delivering a queued message claims it. Reading a
  /// launch on the phone must leave its messages untouched.
  func claimLaunchMessage(_ launchId: String, messageId: String, claimId: String) async throws -> CloudLaunchMessage {
    let data = try JSONEncoder().encode(["claimId": claimId])
    return try decode(CloudLaunchMessage.self, from: try await send(
      "POST", "cloud/launches/\(segment(launchId))/messages/\(segment(messageId))/claim",
      query: Self.launchQuery(), body: data
    ))
  }

  /// A message for a chat launch whose chat doesn't run yet. The same
  /// `messageId` again is the same message; once the chat runs the server
  /// refuses with `chat_ready`.
  func addLaunchMessage(_ launchId: String, messageId: String, text: String) async throws -> CloudLaunchMessage {
    let data = try JSONSerialization.data(withJSONObject: ["messageId": messageId, "text": text])
    return try decode(
      CloudLaunchMessage.self,
      from: try await send("POST", "cloud/launches/\(segment(launchId))/messages", body: data, resendOnLostConnection: true)
    )
  }

  /// The account's launches still in progress, and failures of the last day.
  func activeLaunches() async throws -> [CloudLaunchRecord] {
    try decode(LaunchList.self, from: try await send("GET", "cloud/launches", query: Self.launchQuery(URLQueryItem(name: "active", value: "1")))).launches
  }

  /// One scout's newest live or recently failed `kind: "bot"` launch.
  /// Filters to `kind == "bot"` so an older server that ignores `botId` never
  /// leaks unrelated chat or lane launches onto the scout's screen.
  func activeBotLaunches(botId: String) async throws -> [CloudLaunchRecord] {
    let query = Self.launchQuery(
      URLQueryItem(name: "active", value: "1"),
      URLQueryItem(name: "botId", value: botId)
    )
    let launches = try decode(LaunchList.self, from: try await send("GET", "cloud/launches", query: query)).launches
    return launches.filter { $0.kind == "bot" && ($0.botId == nil || $0.botId == botId) }
  }

  func accountSignIns() async throws -> CloudAccountSignIns {
    try decode(CloudAccountSignIns.self, from: try await send("GET", "cloud/sign-ins"))
  }

  func saveAccountSignIn(_ signInId: String, key: String, name: String? = nil) async throws -> CloudAccountSignIns {
    var body = ["key": key]
    if let name { body["name"] = name }
    let data = try JSONSerialization.data(withJSONObject: body)
    return try decode(CloudAccountSignIns.self, from: try await send("PUT", "cloud/sign-ins/\(segment(signInId))", body: data))
  }

  func removeAccountSignIn(_ signInId: String) async throws -> CloudAccountSignIns {
    try decode(CloudAccountSignIns.self, from: try await send("DELETE", "cloud/sign-ins/\(segment(signInId))"))
  }

  /// The code to type at ChatGPT for the account `accountId`. Asked again while
  /// it is open, the same code comes back.
  func startCodexPlanSignIn(_ accountId: String) async throws -> CodexPlanSignIn {
    try decode(CodexPlanSignIn.self, from: try await send("POST", "cloud/sign-ins/\(segment(accountId))/sign-in"))
  }

  func readCodexPlanSignIn(_ accountId: String, signInId: String) async throws -> CodexPlanSignInStatus {
    try decode(CodexPlanSignInStatus.self, from: try await send("POST", "cloud/sign-ins/\(segment(accountId))/sign-in/\(segment(signInId))"))
  }

  /// A code pasted from the provider's page, for a sign-in on the computer:
  /// an account call by the launch's computer and the sign-in's job, with no
  /// pin. The server waits a few seconds for the provider's verdict.
  func sendSignInCode(instanceId: String, jobId: String, code: String) async throws -> CloudSignInCodeOutcome {
    let data = try JSONSerialization.data(withJSONObject: ["code": code])
    let status = try decode(
      CloudSignInCodeStatus.self,
      from: try await send("POST", "cloud/instances/\(segment(instanceId))/sign-ins/\(segment(jobId))/code", body: data, timeout: 100)
    )
    if status.state == "failed" || status.verdict == "refused" {
      return .refused(status.reason.flatMap { nonEmptyTrimmed($0) } ?? CloudSignInCodeOutcome.refusalFallback)
    }
    return status.state == "done" || status.verdict == "accepted" ? .accepted : .sent
  }

  /// "Start with … instead": the launch waiting on a sign-in starts its chat
  /// on the free model the server offered (a DAEX Free Model, else OpenCode
  /// Zen's), on the same computer (`POST /cloud/launches/:id/free-model`).
  /// An account call, with no pin.
  /// Refusals: `launch_not_waiting`, `free_models_unavailable`, `free_models_consent`.
  func switchLaunchModel(_ launchId: String, provider: String, modelId: String, expectedCloudKeyVersion: CloudKeyVersion? = nil) async throws -> CloudLaunchRecord {
    var fields = ["provider": provider, "modelId": modelId]
    for (key, value) in expectedCloudKeyVersion?.launchFields(explicit: true) ?? [:] { fields[key] = value }
    let body = try JSONEncoder().encode(fields)
    return try decode(CloudLaunchRecord.self, from: try await send("POST", "cloud/launches/\(segment(launchId))/model", query: Self.launchQuery(), body: body))
  }

  /// `modelId`: the free model the button named, so no other one starts.
  func startLaunchOnFreeModel(_ launchId: String, modelId: String) async throws -> CloudLaunchRecord {
    try decode(CloudLaunchRecord.self, from: try await send("POST", "cloud/launches/\(segment(launchId))/free-model", query: Self.launchQuery(), body: try JSONEncoder().encode(["modelId": modelId])))
  }

}

/// One plain sentence for a failed account-server call.
func cloudServerFailureMessage(_ error: Error) -> String {
  switch error as? CloudServerClient.Failure {
  case .noAccess: return "\(Brand.cloudName) isn't open for this account."
  case .unauthorized: return "Sign in to \(Brand.name) again, then try again."
  case .refused(let code, let message, _):
    return cloudFreeGithubHoldRefusal(code: code) ?? cloudPhoneWords(message) ?? "\(Brand.cloudName) couldn't do that right now."
  case .computerLimit(let limit): return limit.headline
  case .inviteRefused(_, let message):
    return cloudPhoneWords(message) ?? "\(Brand.cloudName) couldn't do that right now."
  case .server(_, let message?):
    return cloudPhoneWords(message) ?? "\(Brand.cloudName) couldn't do that right now."
  case .server(let status, nil): return "\(Brand.cloudName) answered with an error (\(status)). Try again soon."
  case .transport: return "\(Brand.cloudName) didn't answer. Check the connection, then try again."
  case .unreadable: return "\(Brand.cloudName) sent an answer this app can't read. Update \(Brand.name), then try again."
  case nil: return error.localizedDescription
  }
}
