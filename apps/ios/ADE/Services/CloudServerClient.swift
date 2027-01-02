import Foundation

// The account server's ADE Cloud routes, called by the phone with its own
// account sign-in. No connected computer is needed: the phone reads the
// account's cloud lanes, their saved chats and their state here, and asks the
// server to wake a computer or to hold a message for one. The desktop and the
// web call the same routes (`apps/account-directory/src/cloud/contract.ts`,
// `apps/desktop/src/shared/cloudApiClient.ts`).
//
// Every decode is lenient: a field a newer server adds or changes drops alone.
// A new route that an older server does not have answers 404, which the
// caller treats as "use today's path", never as an empty list.

/// ADE Cloud as one machine (`apps/desktop/src/shared/adeCloudMachine.ts`).
/// Every account always has it. The person never sees a cloud computer's
/// own name or instance id; routing still names each lane's own computer.
enum ADECloudMachine {
  /// The reserved machine id the pickers use for "ADE Cloud".
  static let id = "__ade_cloud__"
  static let name = Brand.cloudName
  static let symbol = "cloud"
  /// Fleet keys of saved chats whose computer left the account.
  static let savedFleetKeyPrefix = "cloud-saved:"
}

/// The refusal codes the server sends with a sentence (`CLOUD_REFUSAL_CODES`
/// in contract.ts). The phone always shows the server's sentence; the code
/// only decides the state (for example "out of hours" keeps reading on).
enum CloudRefusalCode {
  static let botComputerGone = "bot_computer_gone"

  static let all: Set<String> = [
    "account_blocked", "out_of_hours", "over_plan_disk", "too_many_awake",
    "computer_deleting", "computer_deleted", "bot_computer_gone", "unavailable", "update_in_progress",
    "update_needed", "computer_busy", "creates_paused", "rate_limited",
    "needs_paid_plan", "disk_limit", "over_plan_limits", "git_credential_missing",
    "github_app_not_installed", "template_unset", "template_unavailable",
    "linear_needs_renewal", "plan_past_due", "too_many_messages", "message_taken",
    "computer_limit", "outside_agent_free_plan", "phone_needs_update", "phone_cant",
    "phone_busy", "phone_credits_out", "phone_not_on_account",
    // A held Free account's refusal, should a server send it apart from `out_of_hours`.
    "free_github_hold", "github_required", "free_plan_refused", "unverified_ip_rate_limited",
    // A cancel that went through while its computer's delete waits: the
    // server deletes it later (`CLOUD_LAUNCH_DELETE_OWED`).
    "computer_delete_owed",
    "mac_unsupported", "mac_busy", "computer_unavailable", "cloud_wake_thrash_guard",
  ]

  /// A delete that waited on the computer's saved work (`onlyIfRestedAt`)
  /// refused because the computer was used or woke since its work was read:
  /// nothing was deleted, and the person checks again. Not a failure.
  static let deleteWaits: Set<String> = [
    "work_changed", "computer_awake", "backup_not_current", "backup_never_saved",
  ]

  /// Nothing broke, and the same delete can work in a moment.
  static let tryAgain = "try_again"
  /// Its delete is under way already.
  static let deleting = "computer_deleting"

  /// The server couldn't save a copy of the lane's work first (`CLOUD_WORK_NOT_SAVED_CODE`):
  /// nothing was deleted, and the person may say to delete it without one.
  static let workNotSaved = "work_not_saved"

  /// Refusals of the Linear, Jira and limits routes (`CLOUD_INTEGRATION_ERROR_CODES`,
  /// `limits_changed`). Each comes with the sentence to show; none is a
  /// reason to stop other ADE Cloud work.
  static let reads: Set<String> = [
    "linear_not_connected", "linear_renewing", "jira_not_connected", "jira_refused", "jira_site_unsupported",
    "integration_failed", "limits_changed",
    // "Start with … instead" on a launch waiting on a sign-in.
    "launch_not_waiting", "free_models_unavailable", "free_models_consent",
  ]
}

/// One ADE Cloud computer as the account server lists it.
struct CloudServerInstance: Decodable, Equatable {
  let id: String
  let name: String?
  private(set) var status: String
  /// `status` is this phone's reading of the computer's own word (`goingToSleep`), not the account's.
  private(set) var saidItRests = false
  let pastDue: Bool
  /// The computer saves its work for an idle cleanup now: a wake is still
  /// needed even when `status` reads running (`idleSaving`, newer servers).
  let idleSaving: Bool
  let metadata: [String: String]
  /// Its lane's work as it last read it while awake (`laneWork`); nil before
  /// its first report and from older servers.
  let laneWork: CloudPhoneMachine.LaneWork?
  /// `vm` for a full computer; anything else is a standard one.
  let type: String?
  /// Its CPU, memory (GB) and disk (GB); nil when the server doesn't say.
  let resources: Resources?
  /// When it last did work, else when it was last awake (ms); when it was made (s).
  let lastActiveAt: Double?
  let created: Double?
  /// What uses its disk, as it last measured while awake.
  let diskUsage: CloudPhoneMachine.DiskUsage?
  /// The image it runs (`ade@N`), its channel's current image, and `updating`
  /// or `failed` while an update isn't settled. Older servers leave them out.
  let templateVersion: String?
  let targetTemplate: String?
  let updateState: String?
  /// The files git ignores on it, as it last read them: a delete loses them.
  /// Nil before its first read and from older servers.
  let ignoredFiles: CloudPhoneAccount.IdleCleanup.IgnoredFiles?
  /// `mac` on a DAEX Cloud Mac; nil on Linux and from an older server.
  let os: String?
  /// A Mac's own state; nil on Linux.
  let mac: CloudMacState?
  /// What the server refuses on this computer; empty allows everything.
  let unsupported: [String]
  /// Why it reads as it does (`statusReason`); `computer_unavailable` means no wake and no send now.
  let statusReason: StatusReason?
  /// Its lane backups (`backups`): `saved` while it rests with every lane's
  /// work saved, and `restedAt`, the rest those backups are from. A delete
  /// sends `restedAt` back (`onlyIfRestedAt`). Nil from an older server.
  let backups: Backups?
  /// What it used this billing period (`usedMilli`), in thousandths of a credit. Nil from an older server.
  let usedMilli: Int?
  /// It lost its DAEX sign-in, so nothing reaches it until it signs in again (`signedOut`). False from an older server.
  let signedOut: Bool
  /// The scout this computer was made for (`botId`); nil for any other.
  let botId: String?
  /// The chat borrowing this computer as a runner (`runnerChatId`); nil for any other, and always nil for a lane-owned runner.
  let runnerChatId: String?
  /// The lane that borrowed this computer as a shared runner (`runnerLaneId`); nil for chat-scoped or other computers.
  let runnerLaneId: String?
  /// Changes when a replacement takes over a borrowed runner's workspace (`runnerGeneration`); nil from older servers.
  let runnerGeneration: Int?
  /// The project origin the runner was started for (`runnerProjectOrigin`); nil otherwise.
  let runnerProjectOrigin: String?
  /// The cloud computers the borrowing chat itself lives on (`runnerChatInstanceIds`): empty on a person's own machine, nil when the server didn't say.
  let runnerChatInstanceIds: [String]?
  /// The chat that borrowed it runs on a cloud computer itself, so no ad pays for this one.
  var borrowedByCloudChat: Bool { runnerChatInstanceIds?.isEmpty == false }

  struct StatusReason: Decodable, Equatable {
    let code: String?
    let message: String?
  }

  struct Resources: Decodable, Equatable {
    let cpu: Int
    let memory: Double
    let disk: Double
  }

  struct Backups: Decodable, Equatable {
    let saved: Bool
    let restedAt: Double?

    private enum CodingKeys: String, CodingKey { case saved, restedAt }

    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      saved = c.lenient(Bool.self, forKey: .saved) ?? false
      restedAt = c.lenient(Double.self, forKey: .restedAt)
    }
  }

  /// The rest a delete may wait on (`onlyIfRestedAt`): only a computer that
  /// rests with every lane's work saved has one.
  var savedRestStamp: Double? {
    guard isResting, backups?.saved == true else { return nil }
    return backups?.restedAt
  }

  private enum CodingKeys: String, CodingKey {
    case id, name, status, pastDue, idleSaving, metadata, laneWork, type, resources, lastActiveAt, created, diskUsage
    case templateVersion, targetTemplate, updateState, ignoredFiles
    case os, mac, unsupported, statusReason, backups, usedMilli, signedOut, botId, runnerChatId, runnerLaneId, runnerGeneration, runnerProjectOrigin, runnerChatInstanceIds
  }

  init(
    id: String,
    name: String?,
    status: String,
    pastDue: Bool,
    idleSaving: Bool = false,
    metadata: [String: String],
    laneWork: CloudPhoneMachine.LaneWork? = nil,
    os: String? = nil,
    runnerChatId: String? = nil,
    runnerLaneId: String? = nil,
    runnerGeneration: Int? = nil,
    runnerProjectOrigin: String? = nil
  ) {
    self.id = id
    self.name = name
    self.status = status
    self.pastDue = pastDue
    self.idleSaving = idleSaving
    self.metadata = metadata
    self.laneWork = laneWork
    type = nil
    resources = nil
    lastActiveAt = nil
    created = nil
    diskUsage = nil
    templateVersion = nil
    targetTemplate = nil
    updateState = nil
    ignoredFiles = nil
    self.os = os
    mac = nil
    unsupported = []
    statusReason = nil
    backups = nil
    usedMilli = nil
    signedOut = false
    botId = nil
    let laneOwner = runnerLaneId.flatMap { nonEmptyTrimmed($0) }
    self.runnerLaneId = laneOwner
    self.runnerChatId = laneOwner == nil ? runnerChatId.flatMap { nonEmptyTrimmed($0) } : nil
    self.runnerGeneration = runnerGeneration
    self.runnerProjectOrigin = runnerProjectOrigin
    runnerChatInstanceIds = nil
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(String.self, forKey: .id)
    name = c.lenient(String.self, forKey: .name)
    status = c.lenient(String.self, forKey: .status) ?? ""
    pastDue = c.lenient(Bool.self, forKey: .pastDue) ?? false
    idleSaving = c.lenient(Bool.self, forKey: .idleSaving) ?? false
    metadata = c.lenient([String: String].self, forKey: .metadata) ?? [:]
    laneWork = c.lenient(CloudPhoneMachine.LaneWork.self, forKey: .laneWork)
    type = c.lenient(String.self, forKey: .type)
    resources = c.lenient(Resources.self, forKey: .resources)
    lastActiveAt = c.lenient(Double.self, forKey: .lastActiveAt)
    created = c.lenient(Double.self, forKey: .created)
    diskUsage = c.lenient(CloudPhoneMachine.DiskUsage.self, forKey: .diskUsage)
    templateVersion = c.lenient(String.self, forKey: .templateVersion)
    targetTemplate = c.lenient(String.self, forKey: .targetTemplate)
    updateState = c.lenient(String.self, forKey: .updateState)
    ignoredFiles = c.lenient(CloudPhoneAccount.IdleCleanup.IgnoredFiles.self, forKey: .ignoredFiles)
    os = c.lenient(String.self, forKey: .os)
    mac = os == "mac" ? c.lenient(CloudMacState.self, forKey: .mac) : nil
    unsupported = c.lenient([String].self, forKey: .unsupported) ?? []
    statusReason = c.lenient(StatusReason.self, forKey: .statusReason)
    backups = c.lenient(Backups.self, forKey: .backups)
    usedMilli = c.lenient(Int.self, forKey: .usedMilli)
    signedOut = c.lenient(Bool.self, forKey: .signedOut) ?? false
    botId = c.lenient(String.self, forKey: .botId)
    let laneOwner = c.lenient(String.self, forKey: .runnerLaneId).flatMap { nonEmptyTrimmed($0) }
    runnerLaneId = laneOwner
    // A lane-owned runner is never a chat's property. New servers omit `runnerChatId`; drop it if a mixed
    // build sends both so nothing infers lane ownership from a chat.
    runnerChatId = laneOwner == nil ? c.lenient(String.self, forKey: .runnerChatId).flatMap { nonEmptyTrimmed($0) } : nil
    runnerGeneration = c.lenient(Int.self, forKey: .runnerGeneration)
      ?? c.lenient(Double.self, forKey: .runnerGeneration).flatMap { $0.isFinite ? Int($0) : nil }
    runnerProjectOrigin = c.lenient(String.self, forKey: .runnerProjectOrigin).flatMap { nonEmptyTrimmed($0)?.lowercased() }
    runnerChatInstanceIds = c.lenient([String].self, forKey: .runnerChatInstanceIds)
  }

  var isMac: Bool { os == "mac" }
  /// True when a chat or lane borrowed this computer as a runner (`runnerChatId` or `runnerLaneId`).
  var isBorrowed: Bool { runnerChatId != nil || runnerLaneId != nil }
  /// True when a lane borrowed this computer rather than one legacy chat.
  var isLaneBorrowed: Bool { runnerLaneId != nil }
  /// A Mac saving its drive: the server reads it stopped, but it can't start until that ends.
  var macStopping: Bool { isMac && mac?.state == CloudMacPhase.stopping.rawValue }
  /// A Mac whose drive is gone: it can never start again (its saved work is in Lanes without a computer).
  var macDriveLost: Bool { isMac && mac?.failure == CloudMacPhase.driveLost.rawValue }
  /// The server can't wake or send to it now: its sentence (`CLOUD_COMPUTER_UNAVAILABLE_SENTENCE`), else nil.
  var unavailable: String? {
    guard statusReason?.code == "computer_unavailable" else { return nil }
    return statusReason?.message.flatMap { nonEmptyTrimmed($0) } ?? CloudMacWords.unavailableSentence
  }
  /// Whether the server lets this computer take `action` (the client never decides it).
  func allows(_ action: String) -> Bool { !unsupported.contains(action) }

  /// Its channel has a newer image and no update is under way: Update moves it there.
  var updateBehind: Bool {
    guard let target = targetTemplate.flatMap({ nonEmptyTrimmed($0) }) else { return false }
    return target != templateVersion && updateState != "updating"
  }

  private func fact(_ key: String) -> String? {
    metadata[key].flatMap { nonEmptyTrimmed($0) }
  }

  /// The ADE machine on it (`ade_machine_key`), once that machine joined.
  var machineKey: String? { fact("ade_machine_key") }
  /// The lane it was made for (`ade_lane_id`, `ade_lane_name`), if any.
  var laneId: String? { fact("ade_lane_id") }
  var laneName: String? { fact("ade_lane_name") }
  var laneBranch: String? { fact("ade_lane_branch") }
  /// The lane's project (`github.com/owner/repo`).
  var projectOrigin: String? { fact("ade_project_origin")?.lowercased() }
  var isAwake: Bool { status == "running" && !idleSaving }
  /// It uses credits now (the server's `isMeteredStatus`): not yet while it starts, no longer while it stops.
  var isCharged: Bool { status == "running" || status == "restarting" || status == "updating" }
  /// Already starting or updating: its ADE answers soon, with no wake of its own.
  var isComingUp: Bool { status == "starting" || status == "waking" || status == "updating" }
  /// Updating its image (manual, idle, or on wake).
  var isUpdating: Bool { status == "updating" || updateState == "updating" }
  var isGone: Bool { status == "deleted" }
  /// Asleep or stopped: not running, not coming up, not deleted. A computer
  /// going to sleep counts too (nothing dials it), see `isStopping`.
  var isResting: Bool { status != "running" && !isComingUp && !isGone }
  /// On its way to sleep (`stopping`): it reads "Going to sleep" and offers
  /// no wake until it rests (a Mac saving its drive is `macStopping`).
  var isStopping: Bool { status == "stopping" }

  /// This computer as it reads once it said itself that it goes to sleep,
  /// while the account still lists it running.
  func goingToSleep() -> CloudServerInstance {
    guard status == "running" else { return self }
    var next = self
    next.status = "stopping"
    next.saidItRests = true
    return next
  }

  /// Without the computer's own word, as the account last said it.
  func asAccountSaid() -> CloudServerInstance {
    guard saidItRests else { return self }
    var next = self
    next.status = "running"
    next.saidItRests = false
    return next
  }
}

// MARK: - Borrowed runner ownership and generations

/// Who owns a borrowed DAEX Cloud runner: one legacy chat, or a shared lane.
enum CloudRunnerOwnerKey: Hashable {
  case chat(String)
  case lane(String)
}

/// One owner and OS can have one active runner generation; an old one is replaced, never joined.
struct CloudRunnerSlotKey: Hashable {
  let owner: CloudRunnerOwnerKey
  let isMac: Bool
}

/// A lane id without another machine's `workRemoteLaneId` namespace.
func cloudPlainLaneId(_ raw: String?) -> String? {
  guard let trimmed = nonEmptyTrimmed(raw) else { return nil }
  return workParseRemoteLaneId(trimmed)?.laneId ?? trimmed
}

extension CloudServerInstance {
  /// The current owner of a borrowed runner, or nil when this computer was not borrowed.
  var runnerOwnerKey: CloudRunnerOwnerKey? {
    if let lane = cloudPlainLaneId(runnerLaneId) { return .lane(lane) }
    if let chat = nonEmptyTrimmed(runnerChatId) { return .chat(chat) }
    return nil
  }

  /// The owner-and-OS slot whose generation this runner belongs to.
  var runnerSlotKey: CloudRunnerSlotKey? {
    runnerOwnerKey.map { CloudRunnerSlotKey(owner: $0, isMac: isMac) }
  }
}

/// Keeps the newest live generation for each borrowed owner and OS. Deleted,
/// deleting, and failed rows never hide a live runner at a lower generation.
func cloudCurrentRunnerInstances(_ instances: [CloudServerInstance]) -> [CloudServerInstance] {
  var latest: [CloudRunnerSlotKey: Int] = [:]
  for instance in instances {
    guard let slot = instance.runnerSlotKey,
          !instance.isGone,
          instance.status != "deleting",
          instance.status != "failed",
          instance.status != "error" else { continue }
    let generation = instance.runnerGeneration ?? 0
    latest[slot] = max(latest[slot] ?? generation, generation)
  }
  return instances.filter { instance in
    guard let slot = instance.runnerSlotKey, let newest = latest[slot] else { return true }
    if instance.isGone || instance.status == "deleting" || instance.status == "failed" || instance.status == "error" {
      return false
    }
    return (instance.runnerGeneration ?? 0) == newest
  }
}

/// Whether this runner is owned by the given chat or lane.
/// Legacy rows match their borrowing chat (`runnerChatId`). Lane-owned rows
/// (`runnerLaneId`) match only a real lane, never a personal chat whose hidden
/// internal workspace shares the primary lane id, and never by a chat id.
func cloudRunnerIsOwned(
  by instance: CloudServerInstance,
  chatId: String?,
  laneId: String?,
  personalChat: Bool
) -> Bool {
  if instance.runnerLaneId != nil {
    guard !personalChat,
          let ownerLane = cloudPlainLaneId(instance.runnerLaneId),
          let lane = cloudPlainLaneId(laneId) else { return false }
    return ownerLane == lane
  }
  guard let ownerChat = nonEmptyTrimmed(instance.runnerChatId),
        let chat = nonEmptyTrimmed(chatId) else { return false }
  return ownerChat == chat
}

/// An eligible active runner for Pricing v3: awake, starting or restarting, never one that left.
func cloudRunnerIsActiveForAds(_ instance: CloudServerInstance) -> Bool {
  guard instance.isBorrowed, !instance.isGone, instance.status != "deleting",
        instance.status != "failed", instance.status != "error" else { return false }
  let active = instance.isAwake || instance.isComingUp || instance.status == "restarting"
  return active && !instance.idleSaving && !instance.isStopping
}

/// One active runner that can carry this session's message, start or card proof.
/// Prefers the runner most recently used by this session (`remoteWork`), then a
/// stable running/OS/id order. Personal chats only see their legacy chat runner.
func cloudActiveRunnerForSession(
  instances: [CloudServerInstance],
  chatId: String?,
  laneId: String?,
  personalChat: Bool,
  recentWork: [AgentChatRemoteWorkUse] = [],
  ownCloudInstanceId: String? = nil
) -> CloudServerInstance? {
  // A chat's own cloud computer covers itself; never also claim a borrowed runner for the same send.
  if nonEmptyTrimmed(ownCloudInstanceId) != nil { return nil }
  let unique = Dictionary(instances.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first }).values
  let owned = cloudCurrentRunnerInstances(Array(unique)).filter {
    cloudRunnerIsActiveForAds($0)
      && cloudRunnerIsOwned(by: $0, chatId: chatId, laneId: laneId, personalChat: personalChat)
  }
  guard !owned.isEmpty else { return nil }
  let ordered = owned.sorted { lhs, rhs in
    let lp = lhs.isAwake ? 0 : 1
    let rp = rhs.isAwake ? 0 : 1
    if lp != rp { return lp < rp }
    // A lane's shared runner wins over a legacy chat runner; then stable OS/generation/id order.
    let lLane = lhs.runnerLaneId != nil ? 0 : 1
    let rLane = rhs.runnerLaneId != nil ? 0 : 1
    if lLane != rLane { return lLane < rLane }
    if lhs.isMac != rhs.isMac { return !lhs.isMac }
    let lg = lhs.runnerGeneration ?? -1
    let rg = rhs.runnerGeneration ?? -1
    if lg != rg { return lg > rg }
    return lhs.id < rhs.id
  }
  // Most recently used by this session first; ties keep the stable order above.
  let recent = recentWork.enumerated().compactMap { index, use -> (key: String, at: Date, index: Int)? in
    guard let key = nonEmptyTrimmed(use.machineKey)?.lowercased(),
          let at = workParsedDate(use.lastStartedAt) else { return nil }
    return (key, at, index)
  }.sorted { $0.at != $1.at ? $0.at > $1.at : $0.index < $1.index }
  var seen = Set<String>()
  for entry in recent where seen.insert(entry.key).inserted {
    if let found = ordered.first(where: { runner in
      let keys = [runner.machineKey, runner.id].compactMap { nonEmptyTrimmed($0)?.lowercased() }
      return keys.contains(entry.key)
    }) {
      return found
    }
  }
  return ordered.first
}

/// Whether the computer that saved a chat still exists (`CloudChatComputer`).
struct CloudSavedChatComputer: Decodable, Equatable {
  let state: String
  let deletedAt: Double?
  let reason: String?
  /// A deleted computer's lane's last size: what a message that continues the
  /// chat makes (a size id, or `cloudMacSizeId`). Nil with `sizeIdKnown`: no
  /// lane or a size DAEX no longer offers, so the queue's default. An older
  /// server leaves it out (`sizeIdKnown` false).
  let sizeId: String?
  let sizeIdKnown: Bool
  /// That size's own id (`c-4x16`): the only name of a size with no tier. Nil from an older server.
  let shapeId: String?

  var isDeleted: Bool { state == "deleted" }
  /// The key the app names that size by (`cloudSizeKey`), or `cloudMacSizeId`.
  var sizeKey: String? { cloudSizeKey(shapeId: shapeId, sizeId: sizeId) }

  private enum CodingKeys: String, CodingKey { case state, deletedAt, reason, sizeId, shapeId }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    state = try c.decode(String.self, forKey: .state)
    deletedAt = c.lenient(Double.self, forKey: .deletedAt)
    reason = c.lenient(String.self, forKey: .reason)
    sizeIdKnown = c.contains(.sizeId)
    sizeId = c.lenient(String.self, forKey: .sizeId)
    shapeId = c.lenient(String.self, forKey: .shapeId)
  }
}

/// The server's saved copy of one chat of an ADE Cloud computer.
struct CloudSavedChatRow: Decodable, Equatable {
  let machineKey: String
  let chatId: String
  let instanceId: String?
  var title: String?
  let laneId: String?
  let laneName: String?
  let status: String?
  let toolType: String?
  let provider: String?
  let model: String?
  /// The repository (`github.com/owner/repo`).
  let projectKey: String?
  /// The computer's own id and folder for the project.
  let projectId: String?
  let projectRoot: String?
  let lastActivityAt: String?
  /// The newest part the server holds.
  let lastSeq: Int
  /// When the computer last saved it (ms).
  let updatedAt: Double
  /// Nil from an older server, or when the server has no row for the computer.
  let computer: CloudSavedChatComputer?
  /// The server sent `computer: null`: no ADE Cloud computer saved this copy
  /// (it moved with its lane to one of the person's own machines). False when
  /// an older server sends no field.
  let savedByNoCloudComputer: Bool
  /// The chat a subagent chat belongs to, and how it was made (newer servers).
  let parentChatId: String?
  let spawnKind: String?
  /// The transcript of a subagent inside a chat (`CLOUD_NATIVE_SUBAGENT_SPAWN_KIND`
  /// in the server's contract.ts): no chat of its own, so no list shows it.
  var isNativeSubagentCopy: Bool { spawnKind == "native_subagent" }
  /// The chat's composer settings as its computer last saved them (thinking
  /// level, Fast, preset, access mode). Nil from an older server or computer.
  let settings: [String: RemoteJSONValue]?
  /// The lane's color (`#rrggbb`) as its computer saved it, so a resting
  /// lane shows in its own color. Nil from an older server or computer, or
  /// anything that isn't a `#rrggbb` hex.
  let laneColor: String?
  /// ISO timestamp when this saved chat was settled (ADE-325), or nil.
  var settledAt: String?
  /// Pinned, and the ISO time a snooze ends. Older computers and servers leave them out.
  var pinned: Bool
  var snoozedUntil: String?
  /// The Workstream Group the chat is in. Nil for none, and when the row says
  /// nothing of one (`saysWorkGroup`): an older computer or server.
  var workGroup: SessionWorkGroup?
  var saysWorkGroup: Bool
  /// The chat's Lead role, so it stays a Lead at rest. Nil for none, and when
  /// the row says nothing of one (`saysLead`): an older computer or server.
  let lead: SessionLeadConfig?
  let saysLead: Bool
  /// When the chat started, its status note, and what a Lead at rest waits
  /// for. Older computers and servers leave them out.
  let startedAt: String?
  let statusNote: String?
  let restLine: String?
  /// A peer only: whether the person took it out from its parent.
  let reportingTakenOver: Bool?

  private enum CodingKeys: String, CodingKey {
    case machineKey, chatId, instanceId, title, laneId, laneName, status, toolType, provider, model
    case projectKey, projectId, projectRoot, lastActivityAt, lastSeq, updatedAt, computer, parentChatId, spawnKind, settings, laneColor, settledAt
    case pinned, snoozedUntil, workGroup, lead, startedAt, statusNote, restLine, reportingTakenOver
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    machineKey = try c.decode(String.self, forKey: .machineKey)
    chatId = try c.decode(String.self, forKey: .chatId)
    instanceId = c.lenient(String.self, forKey: .instanceId)
    title = c.lenient(String.self, forKey: .title)
    laneId = c.lenient(String.self, forKey: .laneId)
    laneName = c.lenient(String.self, forKey: .laneName)
    status = c.lenient(String.self, forKey: .status)
    toolType = c.lenient(String.self, forKey: .toolType)
    provider = c.lenient(String.self, forKey: .provider)
    model = c.lenient(String.self, forKey: .model)
    projectKey = c.lenient(String.self, forKey: .projectKey)
    projectId = c.lenient(String.self, forKey: .projectId)
    projectRoot = c.lenient(String.self, forKey: .projectRoot)
    lastActivityAt = c.lenient(String.self, forKey: .lastActivityAt)
    lastSeq = c.lenient(Int.self, forKey: .lastSeq) ?? 0
    updatedAt = c.lenient(Double.self, forKey: .updatedAt) ?? 0
    computer = c.lenient(CloudSavedChatComputer.self, forKey: .computer)
    savedByNoCloudComputer = c.contains(.computer) && ((try? c.decodeNil(forKey: .computer)) ?? false)
    parentChatId = c.lenient(String.self, forKey: .parentChatId)
    spawnKind = c.lenient(String.self, forKey: .spawnKind)
    settings = c.lenient([String: RemoteJSONValue].self, forKey: .settings)
    laneColor = cloudLaneColor(c.lenient(String.self, forKey: .laneColor))
    settledAt = c.lenient(String.self, forKey: .settledAt)
    pinned = c.lenient(Bool.self, forKey: .pinned) ?? false
    snoozedUntil = c.lenient(String.self, forKey: .snoozedUntil)
    workGroup = c.lenient(SessionWorkGroup.self, forKey: .workGroup)
    saysWorkGroup = c.contains(.workGroup)
    lead = c.lenient(SessionLeadConfig.self, forKey: .lead)
    // A role this version can't read says nothing: it is not "no Lead".
    saysLead = lead != nil || ((try? c.decodeNil(forKey: .lead)) ?? false)
    startedAt = c.lenient(String.self, forKey: .startedAt)
    statusNote = c.lenient(String.self, forKey: .statusNote)
    restLine = c.lenient(String.self, forKey: .restLine)
    reportingTakenOver = c.lenient(Bool.self, forKey: .reportingTakenOver)
  }
}

/// A change to a chat or CLI of a cloud computer that isn't awake
/// (`CloudSessionEdit` in contract.ts). Only what is set is sent.
enum CloudSessionEdit: Encodable, Equatable {
  case title(String)
  case pinned(Bool)
  /// Nil wakes a snoozed one.
  case snoozedUntil(String?)
  case settled(Bool)
  /// Nil takes it out of its Workstream Group.
  case workGroup(SessionWorkGroup?)
  /// `permanent`: its computer is deleted and the person was told this can't be undone.
  case deleted(permanent: Bool)

  private enum CodingKeys: String, CodingKey { case title, pinned, snoozedUntil, settled, workGroup, deleted, permanent }

  var isDelete: Bool {
    if case .deleted = self { return true }
    return false
  }

  func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    switch self {
    case .title(let title): try c.encode(title, forKey: .title)
    case .pinned(let pinned): try c.encode(pinned, forKey: .pinned)
    case .snoozedUntil(let until): try c.encode(until, forKey: .snoozedUntil)
    case .settled(let settled): try c.encode(settled, forKey: .settled)
    case .workGroup(let group): try c.encode(group, forKey: .workGroup)
    case .deleted(let permanent):
      try c.encode(true, forKey: .deleted)
      if permanent { try c.encode(true, forKey: .permanent) }
    }
  }
}

/// One change this phone made to a saved chat, as the chat's saved row shows it.
struct CloudSavedChatChange {
  let machineKey: String
  let chatId: String
  let edit: CloudSessionEdit
  /// What a `.settled` edit left on the row.
  let settledAt: String?

  func apply(to row: inout CloudSavedChatRow) {
    guard row.chatId == chatId, row.machineKey.lowercased() == machineKey.lowercased() else { return }
    switch edit {
    case .title(let title): row.title = title
    case .pinned(let pinned): row.pinned = pinned
    case .snoozedUntil(let until): row.snoozedUntil = until
    case .settled: row.settledAt = settledAt
    case .workGroup(let group):
      row.workGroup = group
      row.saysWorkGroup = true
    case .deleted: break
    }
  }
}

/// A lane color as a saved row carries it (`#rrggbb`, lower case), or nil.
/// The server checks it too; the phone never paints with an unchecked value.
func cloudLaneColor(_ value: String?) -> String? {
  guard let trimmed = value?.trimmingCharacters(in: .whitespaces), trimmed.count == 7, trimmed.first == "#" else { return nil }
  return trimmed.dropFirst().allSatisfy(\.isHexDigit) ? trimmed.lowercased() : nil
}

/// One page of a saved chat (`CloudChatTranscriptPage`): newest part first,
/// each part JSON lines of chat events.
struct CloudChatTranscriptPage: Decodable {
  struct Part: Decodable {
    let seq: Int
    let text: String
  }
  let parts: [Part]
  let hasMore: Bool
  let nextBefore: Int?

  private enum CodingKeys: String, CodingKey { case parts, hasMore, nextBefore }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    parts = c.lenient([Part].self, forKey: .parts) ?? []
    hasMore = c.lenient(Bool.self, forKey: .hasMore) ?? false
    nextBefore = c.lenient(Int.self, forKey: .nextBefore)
  }
}

/// A lane whose computer is gone while the lane stays (`CloudLaneWithoutComputer`).
/// One lane backup (`CloudLaneBackup` in contract.ts), as the phone shows and downloads it.
struct CloudLaneBackupRow: Decodable, Equatable, Identifiable {
  let machineKey: String
  let laneId: String
  let laneName: String?
  let branchRef: String?
  let commits: Int
  let files: Int
  let snapshotSha: String?
  let patchParts: Int
  let patchBytes: Int
  let savedAt: Double
  var id: String { "\(machineKey)/\(laneId)" }

  /// The same words as the desktop (`CloudLaneSavedWork.tsx`).
  var sentence: String {
    var parts: [String] = []
    if commits > 0 { parts.append("\(commits) \(commits == 1 ? "commit" : "commits")") }
    if snapshotSha != nil { parts.append(files > 0 ? "\(files) uncommitted \(files == 1 ? "file" : "files")" : "uncommitted changes") }
    let when = Date(timeIntervalSince1970: savedAt / 1000).formatted(date: .abbreviated, time: .shortened)
    return "\(Brand.cloudName) saved this lane's work that isn't on GitHub (\(parts.isEmpty ? "its changes" : parts.joined(separator: " and "))) on \(when)."
  }
}

private struct LaneBackupList: Decodable { let backups: [CloudLaneBackupRow] }

struct CloudLaneWithoutComputer: Decodable, Equatable, Identifiable {
  let laneId: String
  let laneName: String
  let projectOrigin: String?
  let branchRef: String?
  /// `freed`, `idle_cleanup`, `plan_limit` or `inactive`.
  let reason: String?
  /// The size the old computer had (`default` or `vm`, CPU, memory).
  let type: String?
  let cpu: Int?
  let memoryGb: Double?
  /// The old computer's machine key: the lane's saved chats are filed under it.
  let formerMachineKey: String?
  /// The old computer's instance id: a launch that made it is over.
  let formerInstanceId: String?
  /// When the computer went (ms).
  let since: Double?
  /// The lane's last size, which a message to its chat makes again: a size id or `mac`
  /// (sent only while the Mac switch reaches the account). Nil: a size with no tier
  /// (`shapeId` names it), or one DAEX no longer offers.
  let sizeId: String?
  /// The server sent `sizeId` (an older server doesn't: today's default stays).
  let sizeIdKnown: Bool
  /// That size's own id (`c-4x16`); nil for a Mac and from an older server.
  let shapeId: String?
  /// When the person archived the lane (ms). Nil: active, or an older server.
  let archivedAt: Double?

  var id: String { laneId }
  /// The key the app names that size by (`cloudSizeKey`), or `cloudMacSizeId`.
  var sizeKey: String? { cloudSizeKey(shapeId: shapeId, sizeId: sizeId) }
  /// The branch without its remote's name (`ade/x`, never `origin/ade/x`).
  var branchName: String? {
    guard let ref = branchRef.flatMap({ nonEmptyTrimmed($0) }) else { return nil }
    return ref.hasPrefix("origin/") ? String(ref.dropFirst("origin/".count)) : ref
  }

  private enum CodingKeys: String, CodingKey { case laneId, laneName, projectOrigin, branchRef, reason, type, cpu, memoryGb, formerMachineKey, formerInstanceId, since, sizeId, shapeId, archivedAt }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    laneId = try c.decode(String.self, forKey: .laneId)
    laneName = c.lenient(String.self, forKey: .laneName) ?? "Cloud lane"
    projectOrigin = c.lenient(String.self, forKey: .projectOrigin)?.lowercased()
    branchRef = c.lenient(String.self, forKey: .branchRef)
    reason = c.lenient(String.self, forKey: .reason)
    type = c.lenient(String.self, forKey: .type)
    cpu = c.lenient(Int.self, forKey: .cpu)
    memoryGb = c.lenient(Double.self, forKey: .memoryGb)
    formerMachineKey = c.lenient(String.self, forKey: .formerMachineKey)
    formerInstanceId = c.lenient(String.self, forKey: .formerInstanceId)
    since = c.lenient(Double.self, forKey: .since)
    sizeIdKnown = c.contains(.sizeId)
    sizeId = c.lenient(String.self, forKey: .sizeId).flatMap { nonEmptyTrimmed($0) }
    shapeId = c.lenient(String.self, forKey: .shapeId).flatMap { nonEmptyTrimmed($0) }
    archivedAt = c.lenient(Double.self, forKey: .archivedAt)
  }
}

/// What the account server did with an archive or a restore of a cloud lane.
enum CloudLaneArchiveAnswer: Equatable {
  case done
  /// The lane's computer is up: the change belongs there (`lanes.archive`).
  case awake
  /// An older server, or a lane it does not know.
  case unsupported
}

/// A message the server holds for an existing cloud chat until its computer
/// is up (`CloudChatQueuedMessage`, contract §3.1).
struct CloudChatQueuedMessage: Decodable, Equatable {
  let messageId: String
  let seq: Int?
  /// `queued`, `sending`, `waiting_for_sign_in`, `delivered`, `failed` or `cancelled`.
  let state: String
  let text: String?
  let signIn: CloudLaunchSignIn?
  let error: String?
  let createdAt: Double?
  let updatedAt: Double?

  private enum CodingKeys: String, CodingKey { case messageId, seq, state, text, signIn, error, createdAt, updatedAt }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    messageId = try c.decode(String.self, forKey: .messageId)
    seq = c.lenient(Int.self, forKey: .seq)
    state = c.lenient(String.self, forKey: .state) ?? "queued"
    text = c.lenient(String.self, forKey: .text)
    signIn = c.lenient(CloudLaunchSignIn.self, forKey: .signIn)
    error = c.lenient(String.self, forKey: .error)
    createdAt = c.lenient(Double.self, forKey: .createdAt)
    updatedAt = c.lenient(Double.self, forKey: .updatedAt)
  }

  init(messageId: String, state: String, text: String?, signIn: CloudLaunchSignIn? = nil, error: String? = nil) {
    self.messageId = messageId
    seq = nil
    self.state = state
    self.text = text
    self.signIn = signIn
    self.error = error
    createdAt = nil
    updatedAt = nil
  }

  /// Still on its way to the chat.
  var isOpen: Bool { state == "queued" || state == "sending" || state == "waiting_for_sign_in" }
  /// Open and not waiting for the person: the server moves it on its own.
  var isMoving: Bool { state == "queued" || state == "sending" }
}

/// The server's answer to a queued send: the message and what the wake did.
struct CloudChatQueueResult: Decodable {
  struct Wake: Decodable {
    /// `awake`, `waking` or `launching` (the computer was deleted: a new one forks the chat).
    let state: String
    let launchId: String?
  }
  let message: CloudChatQueuedMessage
  let wake: Wake?
}

/// One lane computer's live facts (`GET /cloud/instances/:id/status`,
/// `CloudComputerStatus` in `cloud/contract.ts`). Reading it never wakes the
/// computer. Every field is optional, so a partial answer still reads.
struct CloudComputerLiveStatus: Decodable, Equatable {
  struct Activity: Decodable, Equatable {
    let busy: Bool?
    let sleepsAt: Double?
    let runningAgents: Int?
  }
  struct Disk: Decodable, Equatable {
    let usedBytes: Double?
    let limitBytes: Double?
  }
  /// The server's verdict per resource (`healthy`, `pressure`, `critical`); any may be nil.
  struct Verdicts: Decodable, Equatable {
    let cpu: String?
    let memory: String?
    let disk: String?
    let overall: String?

    private enum CodingKeys: String, CodingKey { case cpu, memory, disk, overall }

    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      cpu = c.lenient(String.self, forKey: .cpu)
      memory = c.lenient(String.self, forKey: .memory)
      disk = c.lenient(String.self, forKey: .disk)
      overall = c.lenient(String.self, forKey: .overall)
    }
  }

  /// One reading of a history: when (ms) and its value.
  struct Sample: Decodable, Equatable {
    let at: Double
    let value: Double
  }

  /// CPU use now (percent of all cores), its cores and its recent history.
  struct Cpu: Decodable, Equatable {
    let percent: Double?
    let cores: Int?
    let history: [Sample]

    private enum CodingKeys: String, CodingKey { case percent, cores, history }

    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      percent = c.lenient(Double.self, forKey: .percent).flatMap { $0.isFinite ? $0 : nil }
      cores = c.lenient(Int.self, forKey: .cores)
      history = cloudLiveSamples(c, forKey: .history)
    }
  }

  /// Memory in use now (bytes), its limit and its recent history (bytes).
  struct MemoryUsage: Decodable, Equatable {
    let usedBytes: Double?
    let limitBytes: Double?
    let history: [Sample]

    private enum CodingKeys: String, CodingKey { case usedBytes, limitBytes, history }

    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      usedBytes = c.lenient(Double.self, forKey: .usedBytes)
      limitBytes = c.lenient(Double.self, forKey: .limitBytes)
      history = cloudLiveSamples(c, forKey: .history)
    }
  }

  /// What this run cost so far and its rate now, in thousandths of a credit.
  struct RunCost: Decodable, Equatable {
    let accruedMilli: Double?
    let rateMilliPerHour: Double?
    /// The server estimated it (the meter has not settled yet).
    let estimated: Bool

    private enum CodingKeys: String, CodingKey { case accruedMilli, rateMilliPerHour, estimated }

    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      accruedMilli = c.lenient(Double.self, forKey: .accruedMilli).flatMap { $0.isFinite && $0 >= 0 ? $0 : nil }
      rateMilliPerHour = c.lenient(Double.self, forKey: .rateMilliPerHour).flatMap { $0.isFinite && $0 >= 0 ? $0 : nil }
      estimated = c.lenient(Bool.self, forKey: .estimated) ?? false
    }
  }

  let status: String?
  /// When this stretch awake began (ms); nil while it rests.
  let awakeSince: Double?
  let activity: Activity?
  /// Restarts by itself since `awakeSince`; nil when ADE can't tell.
  let restarts: Int?
  /// `healthy`, `pressure` or `critical`; nil when the provider has no verdict.
  let memory: String?
  let outOfMemory: Bool?
  let disk: Disk?
  /// Newer servers only; each is nil from an older one.
  let verdicts: Verdicts?
  let cpu: Cpu?
  let memoryUsage: MemoryUsage?
  let runCost: RunCost?

  private enum CodingKeys: String, CodingKey {
    case status, awakeSince, activity, restarts, memory, outOfMemory, disk
    case verdicts, cpu, memoryUsage, runCost
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    status = c.lenient(String.self, forKey: .status)
    awakeSince = c.lenient(Double.self, forKey: .awakeSince)
    activity = c.lenient(Activity.self, forKey: .activity)
    restarts = c.lenient(Int.self, forKey: .restarts)
    memory = c.lenient(String.self, forKey: .memory)
    outOfMemory = c.lenient(Bool.self, forKey: .outOfMemory)
    disk = c.lenient(Disk.self, forKey: .disk)
    verdicts = c.lenient(Verdicts.self, forKey: .verdicts)
    cpu = c.lenient(Cpu.self, forKey: .cpu)
    memoryUsage = c.lenient(MemoryUsage.self, forKey: .memoryUsage)
    runCost = c.lenient(RunCost.self, forKey: .runCost)
  }
}

/// One history entry, nil when it is shaped differently.
private struct CloudLiveLossySample: Decodable {
  let sample: CloudComputerLiveStatus.Sample?
  init(from decoder: Decoder) throws {
    sample = try? CloudComputerLiveStatus.Sample(from: decoder)
  }
}

/// A history's samples, oldest first; a bad entry is dropped, not the whole list.
private func cloudLiveSamples<K: CodingKey>(_ c: KeyedDecodingContainer<K>, forKey key: K) -> [CloudComputerLiveStatus.Sample] {
  let rows = c.lenient([CloudLiveLossySample].self, forKey: key) ?? []
  return rows.compactMap(\.sample).filter { $0.at.isFinite && $0.value.isFinite }.sorted { $0.at < $1.at }
}

/// `POST /cloud/instances/:id/mac-view`'s answer (`CloudMacViewLink`): NoMac's page for the
/// Mac's screen, ready to embed, and when it ends (ms).
struct CloudMacViewLink: Decodable, Equatable {
  let url: String
  let expiresAt: Double
  let control: Bool

  private enum CodingKeys: String, CodingKey { case url, expiresAt, control }

  init(url: String, expiresAt: Double, control: Bool) {
    self.url = url
    self.expiresAt = expiresAt
    self.control = control
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    url = try c.decode(String.self, forKey: .url)
    expiresAt = try c.decode(Double.self, forKey: .expiresAt)
    control = c.lenient(Bool.self, forKey: .control) ?? false
  }
}

/// Only NoMac's Mac viewer goes in the Cloud Mac's web view: https, the exact host, `/mac/view/…`.
func cloudMacViewURLAllowed(_ url: URL) -> Bool {
  cloudIsNoMacPage(url)
    && url.port == nil
    && url.user == nil
    && url.path.hasPrefix("/mac/view/")
    && url.path.count > "/mac/view/".count
}

/// The account server's ADE Cloud routes: one bearer, a 12-second timeout
/// (a wake waits longer), one retry after a 401 with a fresh token.
struct CloudServerClient {
  enum Failure: Error, Equatable {
    /// 404: the account has no ADE Cloud, the row is gone, or (on a new
    /// route) the server is older than this app. A caller of a new route
    /// falls back to today's path on it.
    case noAccess
    case unauthorized
    /// The server refused the action and said why (`account_blocked`,
    /// `out_of_hours`, `too_many_awake`, …). `message` is the sentence to show.
    /// `github`: the one-tap way out of a GitHub access refusal, when the server sent one.
    case refused(code: String, message: String, github: CloudGitHubRefusalAction? = nil)
    /// A new computer past the plan's computers (`computer_limit`, 403):
    /// what the limit card shows, with the server's sentence.
    case computerLimit(CloudComputerLimit)
    /// An invite code the server would not add (`invite_refused`): its
    /// `CloudInviteRefusalReason` and the sentence to show. Checked before the
    /// status, since `unknown_code` answers 404.
    case inviteRefused(reason: String, message: String)
    case server(Int, message: String?)
    case transport
    case unreadable

    /// No answer or a server fault, not a refusal: the same request can work a moment later.
    var isLostAnswer: Bool {
      switch self {
      case .transport: true
      case .server(let status, _): status >= 500
      default: false
      }
    }
  }

  var baseURL: URL
  /// The bearer. Every copy of this client shares it, so a token refreshed
  /// after a 401 serves the requests that follow: a poll loop reuses one
  /// client, and a stale token there made every poll a 401, a refresh and a
  /// second send.
  var token: String {
    get { tokenStore.value }
    nonmutating set { tokenStore.value = newValue }
  }
  var refreshToken: (() async -> String?)?
  var session: URLSession = .adeAccount
  private let tokenStore: TokenStore

  init(baseURL: URL, token: String, refreshToken: (() async -> String?)? = nil, session: URLSession = .adeAccount) {
    self.baseURL = baseURL
    self.tokenStore = TokenStore(token)
    self.refreshToken = refreshToken
    self.session = session
  }

  private final class TokenStore: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: String
    init(_ token: String) { stored = token }
    var value: String {
      get { lock.withLock { stored } }
      set { lock.withLock { stored = newValue } }
    }
  }

  private struct InstanceList: Decodable { let data: [CloudServerInstance] }
  private struct ChatList: Decodable {
    let chats: [CloudSavedChatRow]
    let nextCursor: String?
  }
  private struct LanesWithoutComputer: Decodable { let lanes: [CloudLaneWithoutComputer] }
  private struct CloudPhoneStopAnswer: Decodable { let stopped: Bool }
  private struct QueuedMessageList: Decodable { let messages: [CloudChatQueuedMessage] }

  /// Combined cold-launch / foreground payload from `GET /cloud/bootstrap`.
  struct Bootstrap: Decodable {
    let machines: AccountMachineList
    let account: CloudPhoneAccount
    let instances: [CloudServerInstance]?
    let instancesError: Bool

    private enum CodingKeys: String, CodingKey { case machines, account, instances, instancesError }

    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      let decodedMachines = try c.decode(AccountMachinesResponse.self, forKey: .machines)
      machines = AccountMachineList(
        machines: decodedMachines.machines,
        forgotten: decodedMachines.forgotten,
        removed: decodedMachines.removed,
        wipes: decodedMachines.wipes
      )
      account = try c.decode(CloudPhoneAccount.self, forKey: .account)
      instances = c.lenient(InstanceList.self, forKey: .instances)?.data
      instancesError = c.lenient(Bool.self, forKey: .instancesError) ?? false
    }
  }

  /// Combined conditional read (`GET /cloud/bootstrap`), collapsing machines +
  /// account + instances into 1 Worker call. Returns `nil` on HTTP 404 (older Worker)
  /// so callers fall back to the 3 individual routes.
  func bootstrap(includeInstances: Bool = true) async throws -> Bootstrap? {
    let query = includeInstances ? [] : [URLQueryItem(name: "instances", value: "0")]
    do {
      return try decode(Bootstrap.self, from: try await send("GET", "cloud/bootstrap", query: query, conditional: true))
    } catch Failure.noAccess {
      return nil
    }
  }

  /// The account's invite summary (`GET /cloud/referrals`).
  func referral() async throws -> CloudPhoneReferral {
    try decode(CloudPhoneReferral.self, from: try await send("GET", "cloud/referrals"))
  }

  /// Enters an invite for the account (`POST /cloud/referrals/redeem`, a
  /// pasted link or the bare code): accepted, or the server's refusal and why.
  /// Throws only when there was no answer to read.
  func redeemInvite(_ code: String) async throws -> CloudPhoneInviteOutcome {
    struct Accepted: Decodable {
      let result: String
      let rewarded: Bool?
      let referral: CloudPhoneReferral?
    }
    do {
      let body = try JSONSerialization.data(withJSONObject: ["code": code])
      let accepted = try decode(Accepted.self, from: try await send("POST", "cloud/referrals/redeem", body: body))
      guard accepted.result == "accepted" else { throw Failure.unreadable }
      return CloudPhoneInviteOutcome(ok: true, rewarded: accepted.rewarded ?? false, referral: accepted.referral, reason: nil, message: nil)
    } catch Failure.inviteRefused(let reason, let message) {
      return CloudPhoneInviteOutcome(ok: false, rewarded: nil, referral: nil, reason: reason, message: message)
    }
  }

  func instances() async throws -> [CloudServerInstance] {
    try decode(InstanceList.self, from: try await send("GET", "cloud/instances")).data
  }

  /// The saved chats, newest first, one page at a time. `project` narrows
  /// them to one repository (`github.com/owner/repo`), `machine` to one
  /// machine key.
  func savedChatsPage(project: String? = nil, machine: String? = nil, cursor: String? = nil, limit: Int = 200) async throws -> (chats: [CloudSavedChatRow], nextCursor: String?) {
    var query = [URLQueryItem(name: "limit", value: String(limit))]
    if let project { query.append(URLQueryItem(name: "project", value: project)) }
    if let machine { query.append(URLQueryItem(name: "machine", value: machine)) }
    if let cursor { query.append(URLQueryItem(name: "cursor", value: cursor)) }
    let page = try decode(ChatList.self, from: try await send("GET", "cloud/chats", query: query))
    return (page.chats, page.nextCursor.flatMap { nonEmptyTrimmed($0) })
  }

  /// The saved chats, page by page, up to `maxPages` pages (so one account
  /// with a very long history can't hold the phone in one read).
  func savedChats(project: String? = nil, maxPages: Int = 5) async throws -> [CloudSavedChatRow] {
    var all: [CloudSavedChatRow] = []
    var cursor: String?
    for _ in 0..<maxPages {
      let page = try await savedChatsPage(project: project, cursor: cursor)
      all += page.chats
      guard let next = page.nextCursor, next != cursor else { break }
      cursor = next
    }
    return all
  }

  /// One page of a saved chat, newest first. `limit` parts (one part can be
  /// megabytes, so the phone asks for one at a time).
  func transcriptPage(machineKey: String, chatId: String, before: Int? = nil, limit: Int = 1) async throws -> CloudChatTranscriptPage {
    var query = [URLQueryItem(name: "limit", value: String(limit))]
    if let before { query.append(URLQueryItem(name: "before", value: String(before))) }
    return try decode(
      CloudChatTranscriptPage.self,
      from: try await send("GET", "cloud/chats/\(segment(machineKey))/\(segment(chatId))", query: query, timeout: 30)
    )
  }

  /// One proof picture a saved chat cited, or a still of a cited video
  /// (`GET /cloud/chats/:m/:c/proof/:artifact`), read with no wake. Nil when
  /// none was saved (or an older server). The bytes are checked again here:
  /// only WebP, PNG, JPEG and GIF are kept.
  func savedChatProof(machineKey: String, chatId: String, artifactId: String) async throws -> CloudSavedChatProof? {
    let data: Data
    let response: HTTPURLResponse
    do {
      (data, response) = try await sendResponse(
        "GET",
        "cloud/chats/\(segment(machineKey))/\(segment(chatId))/proof/\(segment(artifactId))",
        timeout: 30
      )
    } catch Failure.noAccess {
      return nil
    }
    guard cloudSavedChatProofIsPicture(data) else { return nil }
    let source = response.value(forHTTPHeaderField: "X-ADE-Proof-Source") == "video" ? CloudSavedChatProof.Source.video : .image
    return CloudSavedChatProof(data: data, source: source)
  }

  func account() async throws -> CloudPhoneAccount {
    try decode(CloudPhoneAccount.self, from: try await send("GET", "cloud/account", conditional: true))
  }

  /// A tester picks who runs their ADE Cloud iPhones (`POST /cloud/phone/provider`):
  /// `auto`, `nomac` or `revyl`. 403 `phone_not_on_account` for anyone not on the beta list.
  func setPhoneProvider(_ provider: String) async throws {
    let body = try JSONSerialization.data(withJSONObject: ["provider": provider])
    _ = try await send("POST", "cloud/phone/provider", body: body)
  }

  /// A signed NoMac link to a running DAEX Cloud Mac's screen (`POST /cloud/instances/:id/mac-view`),
  /// watch only unless `control`. Starts nothing. Nil from an older server without the route (404):
  /// the viewer keeps its own video. 409 `mac_not_running` / `not_a_mac` come back as `.refused`.
  func macView(instanceId: String, control: Bool) async throws -> CloudMacViewLink? {
    let body = try JSONSerialization.data(withJSONObject: ["control": control])
    do {
      return try decode(CloudMacViewLink.self, from: try await send("POST", "cloud/instances/\(segment(instanceId))/mac-view", body: body, timeout: 20))
    } catch Failure.noAccess {
      return nil
    }
  }

  /// The account's phone as the account server knows it (`GET /cloud/phone`), with no
  /// computer: the cloud iPhone sheet's read when the chat's computer can't answer.
  func phoneState() async throws -> CloudIphoneStatus {
    try decode(CloudIphoneStatus.self, from: try await send("GET", "cloud/phone", timeout: 20))
  }

  /// Stops the account's phone (`DELETE /cloud/phone`), which the server always allows.
  /// With `phoneId`, only that phone: false when it is no longer the live one.
  @discardableResult
  func stopPhone(phoneId: String?) async throws -> Bool {
    let query = phoneId.map { [URLQueryItem(name: "phoneId", value: $0)] } ?? []
    return try decode(CloudPhoneStopAnswer.self, from: try await send("DELETE", "cloud/phone", query: query, timeout: 30)).stopped
  }

  func lanesWithoutComputer() async throws -> [CloudLaneWithoutComputer] {
    try decode(LanesWithoutComputer.self, from: try await send("GET", "cloud/lanes/without-computer")).lanes
  }

  /// Stops listing a lane kept without a computer and deletes its saved work
  /// (`DELETE /cloud/lanes/without-computer/:lane`). Its chats are deleted on
  /// their own (`deleteSavedChats`); its branch stays on GitHub.
  func forgetLaneWithoutComputer(laneId: String) async throws {
    _ = try await send("DELETE", "cloud/lanes/without-computer/\(segment(laneId))")
  }

  /// Archives or restores a cloud lane that nothing runs for now (`POST /cloud/lanes/archived/:lane`).
  /// It wakes nothing. The server saves the lane's work and frees its computer by itself.
  func setLaneArchived(laneId: String, archived: Bool) async throws -> CloudLaneArchiveAnswer {
    do {
      _ = try await send(
        "POST", "cloud/lanes/archived/\(segment(laneId))",
        body: try JSONEncoder().encode(["archived": archived]), timeout: 60
      )
      return .done
    } catch Failure.noAccess {
      return .unsupported
    } catch Failure.refused(code: "computer_awake", message: _, github: _) {
      return .awake
    }
  }

  /// Whether the server keeps a copy of a deleted lane's work for 30 days (`GET /cloud/lanes/deleted`); an older one has no such list.
  func keepsDeletedLanes() async -> Bool {
    (try? await send("GET", "cloud/lanes/deleted", timeout: 30)) != nil
  }

  /// The lane's saved work that isn't on GitHub (`laneBackups.ts`), newest first. Reads with no wake and no hours.
  func laneBackups(laneId: String) async throws -> [CloudLaneBackupRow] {
    try decode(LaneBackupList.self, from: try await send("GET", "cloud/backups", query: [URLQueryItem(name: "laneId", value: laneId)], timeout: 30)).backups
  }

  /// The backup's patch, every part, in a file in the app's temporary folder to share or save. The phone never gets the bundle.
  func laneBackupPatchFile(_ backup: CloudLaneBackupRow) async throws -> URL {
    var bytes = Data()
    for part in 1...max(1, backup.patchParts) {
      bytes.append(try await send("GET", "cloud/backups/\(segment(backup.machineKey))/\(segment(backup.laneId))/patch/\(part)", timeout: 120))
    }
    guard bytes.count == backup.patchBytes else { throw Failure.unreadable }
    let name = (backup.laneName ?? backup.branchRef ?? "lane").replacingOccurrences(of: "[^A-Za-z0-9._-]+", with: "-", options: .regularExpression)
    // Its own folder per download: two lanes with one name never share a file.
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let url = folder.appendingPathComponent("\(name.prefix(60))-saved-work.patch")
    try bytes.write(to: url, options: [.atomic, .completeFileProtection])
    return url
  }

  /// Every saved lane work the account keeps (`GET /cloud/backups`), newest first.
  func allLaneBackups() async throws -> [CloudLaneBackupRow] {
    try decode(LaneBackupList.self, from: try await send("GET", "cloud/backups", timeout: 30)).backups
  }

  /// The person's delete of one lane's saved work (`POST /cloud/backups/:m/:lane/forget`).
  /// The server refuses it (409 `backup_computer_live`) while the lane's computer exists.
  func forgetLaneBackup(_ backup: CloudLaneBackupRow) async throws {
    _ = try await send("POST", "cloud/backups/\(segment(backup.machineKey))/\(segment(backup.laneId))/forget", body: Data("{}".utf8), timeout: 30)
  }

  /// How long a delete may save the work first (`CLOUD_SAVE_FIRST_TIMEOUT_MS`).
  static let saveFirstTimeout: TimeInterval = 7 * 60

  /// Deletes a lane's computer, and with it the lane and its saved work
  /// (`DELETE /cloud/instances/:id`, a person's delete: no `who`). Needs no
  /// wake. With `keepLaneBranch` the server keeps the lane as a lane without
  /// a computer on that branch (a free, `reason: "freed"`).
  /// `keepLane`: the lane and its chats stay as a lane without a computer.
  /// With no branch the server takes the lane's branch from its own row.
  /// `onlyIfRestedAt`: the rest the person's look at its saved work read
  /// (`savedRestStamp`); the server deletes only while the computer still
  /// rests from it, else refuses with one of `CloudRefusalCode.deleteWaits`.
  /// When `withoutCopy` is false, asks the server to save a 30-day copy first
  /// (`saveFirst: true`) and refuses with `CloudRefusalCode.workNotSaved` if it
  /// can't; `withoutCopy: true` confirms deleting anyway with the same `onlyIfRestedAt`.
  func deleteInstance(_ instanceId: String, keepLaneBranch: String? = nil, keepLane: Bool = false, keepChats: Bool = false, onlyIfRestedAt: Double? = nil, withoutCopy: Bool = false) async throws {
    let keeps = keepLane || keepLaneBranch != nil
    var payload: [String: Any] = ["reason": keeps ? "freed" : "user"]
    if keeps { payload["keepLane"] = ["branchRef": keepLaneBranch.map { $0 as Any } ?? NSNull()] }
    if !keeps, keepChats { payload["keepChats"] = true }
    // The server compares the stamp exactly: a whole number goes as one.
    if !keeps, let onlyIfRestedAt, onlyIfRestedAt.isFinite {
      payload["onlyIfRestedAt"] = onlyIfRestedAt.rounded() == onlyIfRestedAt ? Int64(onlyIfRestedAt) as Any : onlyIfRestedAt
    }
    if !keeps {
      payload[withoutCopy ? "withoutCopy" : "saveFirst"] = true
    }
    let body = try JSONSerialization.data(withJSONObject: payload)
    _ = try await send("DELETE", "cloud/instances/\(segment(instanceId))", body: body, timeout: (!keeps && !withoutCopy) ? Self.saveFirstTimeout : 60)
  }

  /// One computer of the account (`GET /cloud/instances/:id`); `.noAccess` once it is gone.
  func instance(_ instanceId: String) async throws -> CloudServerInstance {
    try decode(CloudServerInstance.self, from: try await send("GET", "cloud/instances/\(segment(instanceId))"))
  }

  /// `GET /cloud/instances/:id/status`: the computer's live facts, without
  /// waking it. `.noAccess` (404) on a server older than the route.
  func computerStatus(instanceId: String) async throws -> CloudComputerLiveStatus {
    try decode(CloudComputerLiveStatus.self, from: try await send("GET", "cloud/instances/\(segment(instanceId))/status"))
  }

  /// `POST /cloud/instances/:id/sleep`: it uses no hours until it wakes. Answers its status.
  @discardableResult
  func sleep(instanceId: String) async throws -> String {
    status(of: try await send("POST", "cloud/instances/\(segment(instanceId))/sleep", body: Data("{}".utf8), timeout: 180), or: "sleeping")
  }

  /// A person's resize (`POST /cloud/instances/:id/resize`): the computer
  /// restarts at that CPU and memory. No CPU or memory keeps the size the
  /// server has (a disk-only grow); `computerIdle` says its work is saved,
  /// which a disk grow of a running computer needs. Answers its status.
  @discardableResult
  /// `shapeId` is the size's own id and wins on the server; one that knows no
  /// shapes reads `cpu` and `memory`.
  func resize(instanceId: String, cpu: Int?, memoryGb: Double?, shapeId: String? = nil, diskGb: Int? = nil, computerIdle: Bool = false) async throws -> String {
    var payload: [String: Any] = [:]
    if let shapeId { payload["shapeId"] = shapeId }
    if let cpu { payload["cpu"] = cpu }
    if let memoryGb { payload["memory"] = memoryGb.rounded() == memoryGb ? Int(memoryGb) as Any : memoryGb }
    if let diskGb { payload["disk"] = diskGb }
    if computerIdle { payload["computerIdle"] = true }
    let body = try JSONSerialization.data(withJSONObject: payload)
    return status(of: try await send("POST", "cloud/instances/\(segment(instanceId))/resize", body: body, timeout: 180), or: "updating")
  }

  /// Runs a shell command on the computer (`POST /cloud/instances/:id/exec`),
  /// as the desktop does for a lane's push and save. Pass `onlyIfRunning: true`
  /// so a computer that just went to sleep returns 409 instead of waking.
  func exec(
    instanceId: String,
    command: String,
    timeoutMs: Int,
    onlyIfRunning: Bool = false
  ) async throws -> CloudExecResult {
    var payload: [String: Any] = ["command": command, "timeoutMs": timeoutMs]
    if onlyIfRunning { payload["onlyIfRunning"] = true }
    let body = try JSONSerialization.data(withJSONObject: payload)
    return try decode(
      CloudExecResult.self,
      from: try await send("POST", "cloud/instances/\(segment(instanceId))/exec", body: body, timeout: TimeInterval(timeoutMs) / 1000 + 10)
    )
  }

  /// `{ status }` of a lifecycle answer, or `fallback` when it says none.
  private func status(of data: Data, or fallback: String) -> String {
    struct Answer: Decodable { let status: String? }
    return (try? JSONDecoder().decode(Answer.self, from: data))?.status.flatMap { nonEmptyTrimmed($0) } ?? fallback
  }

  /// Deletes the saved chats of one lane of a computer (`DELETE /cloud/chats/:m/lanes/:lane`).
  /// `ended`: the chats themselves are over, not only this copy, so the server deletes the computers they borrowed too.
  func deleteSavedChats(machineKey: String, laneId: String, ended: Bool) async throws {
    _ = try await send("DELETE", "cloud/chats/\(segment(machineKey))/lanes/\(segment(laneId))", query: ended ? [URLQueryItem(name: "ended", value: "1")] : [], timeout: 30)
  }

  /// Deletes one saved chat of a computer (`DELETE /cloud/chats/:m/:chat`).
  /// A chat with no saved copy (404) is already gone.
  func deleteSavedChat(machineKey: String, chatId: String) async throws {
    do {
      _ = try await send("DELETE", "cloud/chats/\(segment(machineKey))/\(segment(chatId))", timeout: 30)
    } catch Failure.noAccess {
      return
    }
  }

  /// Response from `POST /cloud/chats/:m/settle` (ADE-325).
  struct SavedChatsSettleResult: Decodable {
    let ok: Bool
    let chatIds: [String]
    let settledAt: String?
  }

  /// Settles or unsettles saved chats on the account server without waking a computer (`POST /cloud/chats/:m/settle`).
  func settleSavedChats(machineKey: String, chatIds: [String], settled: Bool) async throws -> SavedChatsSettleResult {
    struct RequestBody: Encodable {
      let chatIds: [String]
      let settled: Bool
    }
    let body = try JSONEncoder().encode(RequestBody(chatIds: chatIds, settled: settled))
    let data = try await send("POST", "cloud/chats/\(segment(machineKey))/settle", body: body, timeout: 30)
    return try JSONDecoder().decode(SavedChatsSettleResult.self, from: data)
  }

  /// Changes sessions of a computer that isn't awake (`POST /cloud/chats/:m/edits`):
  /// the account shows it now, and the computer does it at its next wake.
  /// Answers the ids it changed.
  func editSavedSessions(machineKey: String, sessionIds: [String], edit: CloudSessionEdit) async throws -> [String] {
    struct RequestBody: Encodable {
      let sessionIds: [String]
      let edit: CloudSessionEdit
    }
    struct Answer: Decodable { let sessionIds: [String] }
    let body = try JSONEncoder().encode(RequestBody(sessionIds: sessionIds, edit: edit))
    let data = try await send("POST", "cloud/chats/\(segment(machineKey))/edits", body: body, timeout: 30)
    return try JSONDecoder().decode(Answer.self, from: data).sessionIds
  }

  /// Wakes (or starts) a computer. Answers its status: `running` once up (or `updating` when updating on wake).
  @discardableResult
  func start(instanceId: String, wakeReason: String? = nil) async throws -> String {
    var payload: [String: String] = ["clientSurface": "ios"]
    if let wakeReason, !wakeReason.isEmpty { payload["wakeReason"] = wakeReason }
    let body = try JSONSerialization.data(withJSONObject: payload)
    return status(of: try await send("POST", "cloud/instances/\(segment(instanceId))/start", body: body, timeout: 180), or: "running")
  }

  /// A person's update (`POST /cloud/instances/:id/update`): the computer
  /// moves to its channel's image and restarts on it. It wakes a sleeping one.
  func update(instanceId: String) async throws {
    _ = try await send("POST", "cloud/instances/\(segment(instanceId))/update", body: Data(#"{"reason":"manual"}"#.utf8), timeout: 120)
  }

  /// "Keep it": the idle cleanup's clock starts again, with no wake.
  func keep(instanceId: String) async throws {
    _ = try await send("POST", "cloud/instances/\(segment(instanceId))/keep", body: Data("{}".utf8))
  }

  /// Holds a message for an existing cloud chat and wakes its computer. The
  /// same `messageId` again answers the same message (the client's send id).
  /// `size` (`cloudSizeFields`): the size of the new computer when the chat's computer
  /// was deleted; the server ignores it for a computer that is still there.
  func queueMessage(machineKey: String, chatId: String, messageId: String, text: String, attachments: [[String: Any]] = [], size: [String: String] = [:], compactFirst: Bool? = nil, picks: CloudChatPicks? = nil) async throws -> CloudChatQueueResult {
    var payload: [String: Any] = ["messageId": messageId, "text": text]
    if !attachments.isEmpty { payload["attachments"] = attachments }
    // The chat's provider, and a model only when the person picked one: the
    // computer applies a sent model as a pick (as the desktop's queue send).
    if let provider = picks?.provider { payload["provider"] = provider }
    if let modelId = picks?.modelId { payload["modelId"] = modelId }
    // Level and Fast picked since the last send (`CloudChatMessageSettings`),
    // and this message's own "compact first"; an older server drops them.
    var settings: [String: Any] = [:]
    if let effort = picks?.reasoningEffort { settings["reasoningEffort"] = effort }
    if let fast = picks?.fastMode { settings["fastMode"] = fast }
    if let compactFirst { settings["compactFirst"] = compactFirst }
    if !settings.isEmpty { payload["settings"] = settings }
    payload.merge(size) { _, asked in asked }
    let body = try JSONSerialization.data(withJSONObject: payload)
    return try decode(
      CloudChatQueueResult.self,
      from: try await send("POST", "cloud/chats/\(segment(machineKey))/\(segment(chatId))/messages", query: Self.signInStepQuery, body: body, timeout: 30)
    )
  }

  /// The chat's open and recent held messages.
  func queuedMessages(machineKey: String, chatId: String) async throws -> [CloudChatQueuedMessage] {
    try decode(
      QueuedMessageList.self,
      from: try await send("GET", "cloud/chats/\(segment(machineKey))/\(segment(chatId))/messages", query: Self.signInStepQuery)
    ).messages
  }

  /// Cancels a held message while it still waits.
  func cancelQueuedMessage(machineKey: String, chatId: String, messageId: String) async throws {
    _ = try await send("DELETE", "cloud/chats/\(segment(machineKey))/\(segment(chatId))/messages/\(segment(messageId))", query: Self.signInStepQuery)
  }

  // MARK: Moves to the other kind (standard ↔ full computer)

  private struct MoveList: Decodable { let moves: [CloudServerMove] }

  /// Starts a move the account server runs (`POST /cloud/instances/:id/move`):
  /// a new computer of the other kind, the old one's files copied over, the
  /// old one deleted. The same `moveId` again answers the same move, so a
  /// lost answer is safe to send again. A server older than the route answers
  /// 404 (`.noAccess`): only ADE on a computer can move it then.
  /// `size` (`cloudSizeFields`): the new computer's size.
  /// `request`: the agent's size request the move answers, kept on its record
  /// so the desktop and ADE Web tell that chat how it ended.
  func startMove(instanceId: String, to kind: String, size: [String: String], moveId: String, request: CloudMoveChatRequest? = nil) async throws -> CloudServerMove {
    var payload: [String: Any] = ["moveId": moveId, "to": kind]
    payload.merge(size) { _, asked in asked }
    if let request {
      payload["requestId"] = request.requestId
      payload["requestedByChat"] = request.chatSessionId
      payload["requestedByChatPin"] = request.pin
    }
    let body = try JSONSerialization.data(withJSONObject: payload)
    return try decode(
      CloudServerMove.self,
      from: try await send("POST", "cloud/instances/\(segment(instanceId))/move", body: body, timeout: 30, resendOnLostConnection: true)
    )
  }

  /// One move (`GET /cloud/moves/:moveId`); `.noAccess` once the server keeps it no more.
  func move(_ moveId: String) async throws -> CloudServerMove {
    try decode(CloudServerMove.self, from: try await send("GET", "cloud/moves/\(segment(moveId))"))
  }

  /// The account's moves: running ones and those that ended in the last day.
  func moves() async throws -> [CloudServerMove] {
    try decode(MoveList.self, from: try await send("GET", "cloud/moves")).moves
  }

  /// Cancels a move before its copy starts (`DELETE /cloud/moves/:moveId`);
  /// the server refuses it later, with its sentence.
  func cancelMove(_ moveId: String) async throws {
    _ = try await send("DELETE", "cloud/moves/\(segment(moveId))", timeout: 30)
  }

  /// Frees a computer on the account server (`POST /cloud/instances/:id/free`):
  /// it pushes every lane's work, checks it again and deletes the computer,
  /// keeping its lane, with no app open. Followed here until it ends (or 15
  /// minutes). Nil from a server older than the route, so the caller runs it.
  func freeOnServer(instanceId: String) async -> CloudComputerOutcome? {
    var free: CloudServerFree
    do {
      let body = try JSONSerialization.data(withJSONObject: ["freeId": UUID().uuidString.lowercased()])
      free = try decode(CloudServerFree.self, from: try await send("POST", "cloud/instances/\(segment(instanceId))/free", body: body, timeout: 30))
    } catch Failure.noAccess {
      // The computer was read just before: a 404 is a server with no such route.
      return nil
    } catch {
      return CloudComputerOutcome(ok: false, message: cloudServerFailureMessage(error))
    }
    let deadline = Date().addingTimeInterval(15 * 60)
    while !["done", "failed", "cancelled"].contains(free.state) {
      if Date() > deadline || Task.isCancelled {
        return CloudComputerOutcome(ok: false, message: "Freeing the computer is taking a while. \(Brand.cloudName) goes on with it; check again in a few minutes.")
      }
      try? await Task.sleep(nanoseconds: 2_000_000_000)
      if let read = try? decode(CloudServerFree.self, from: try await send("GET", "cloud/frees/\(segment(free.freeId))")) { free = read }
    }
    if free.state == "done" { return CloudComputerOutcome(ok: true, message: free.message) }
    return CloudComputerOutcome(ok: false, message: free.error ?? free.message)
  }

  /// One path segment, with `/` encoded too. Every route file uses it.
  func segment(_ value: String) -> String {
    value.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? value
  }

  /// An answer's body as `T`; a body this app can't read is `.unreadable`.
  func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
    do { return try JSONDecoder().decode(type, from: data) } catch { throw Failure.unreadable }
  }

  /// One call to the account server; `CloudLaunchContract.swift` adds the launch routes.
  func send(
    _ method: String,
    _ path: String,
    query: [URLQueryItem] = [],
    headers: [String: String] = [:],
    body: Data? = nil,
    contentType: String = "application/json",
    timeout: TimeInterval = 12,
    resendOnLostConnection: Bool = false,
    conditional: Bool = false
  ) async throws -> Data {
    try await sendResponse(
      method, path, query: query, headers: headers, body: body, contentType: contentType,
      timeout: timeout, resendOnLostConnection: resendOnLostConnection, conditional: conditional
    ).0
  }

  /// `send`, with the answer's headers (a proof picture's source).
  func sendResponse(
    _ method: String,
    _ path: String,
    query: [URLQueryItem] = [],
    headers: [String: String] = [:],
    body: Data? = nil,
    contentType: String = "application/json",
    timeout: TimeInterval = 12,
    resendOnLostConnection: Bool = false,
    conditional: Bool = false
  ) async throws -> (Data, HTTPURLResponse) {
    var components = URLComponents(url: baseURL.appendingPathComponent(path), resolvingAgainstBaseURL: false)
    if !query.isEmpty { components?.queryItems = query }
    guard let url = components?.url else { throw Failure.transport }
    let correlationID = UUID().uuidString.lowercased()
    func once(_ bearer: String) async throws -> (
      data: Data,
      http: HTTPURLResponse,
      conditionalLookup: AccountConditionalETagCache.ConditionalLookup?
    ) {
      var request = URLRequest(url: url)
      request.httpMethod = method
      for (headerName, headerValue) in headers {
        request.setValue(headerValue, forHTTPHeaderField: headerName)
      }
      request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
      request.setValue("application/json", forHTTPHeaderField: "Accept")
      request.setValue(correlationID, forHTTPHeaderField: "X-ADE-Correlation-ID")
      // Every call says this build knows Pricing v3: without it the server
      // answers as it does an older build (no `pricing`, Free's old ad rules).
      request.setValue(cloudPricingVersion, forHTTPHeaderField: cloudPricingHeader)
      let conditionalLookup = AccountConditionalETagCache.shared.prepare(
        request: &request,
        bearerToken: bearer,
        enabled: conditional
      )
      if let body {
        request.httpBody = body
        request.setValue(contentType, forHTTPHeaderField: "Content-Type")
      }
      request.timeoutInterval = timeout
      request.cachePolicy = .reloadIgnoringLocalCacheData
      do {
        let (data, response): (Data, URLResponse)
        do {
          (data, response) = try await session.data(for: request)
        } catch let error as URLError where resendOnLostConnection && error.code == .networkConnectionLost {
          // A kept-alive connection the server already closed fails at once
          // (-1005). A caller whose route is safe to send twice sends it once
          // more, on a new connection.
          (data, response) = try await session.data(for: request)
        }
        guard let http = response as? HTTPURLResponse else { throw Failure.transport }
        return (data, http, conditionalLookup)
      } catch let failure as Failure {
        throw failure
      } catch {
        throw Failure.transport
      }
    }
    var attempt = try await once(token)
    if attempt.http.statusCode == 401, let refreshToken,
       let fresh = await refreshToken().flatMap({ nonEmptyTrimmed($0) }) {
      attempt = try await once(fresh)
      // The fresh token serves this client's next requests too.
      if attempt.http.statusCode != 401 { tokenStore.value = fresh }
    }
    if attempt.http.statusCode == 304,
       let cachedData = AccountConditionalETagCache.shared.recordNotModified(attempt.conditionalLookup) {
      return (cachedData, attempt.http)
    }
    if (200..<300).contains(attempt.http.statusCode) {
      AccountConditionalETagCache.shared.recordSuccess(
        http: attempt.http,
        data: attempt.data,
        lookup: attempt.conditionalLookup
      )
      return (attempt.data, attempt.http)
    }
    throw cloudServerFailure(status: attempt.http.statusCode, body: attempt.data)
  }
}

/// A saved chat's proof picture as the account server keeps it.
struct CloudSavedChatProof: Equatable {
  enum Source: Equatable {
    case image
    /// A still of a video: the video plays only from the computer.
    case video
  }
  let data: Data
  let source: Source
}

/// Whether bytes are a WebP, PNG, JPEG or GIF by their first bytes (the server's own check).
func cloudSavedChatProofIsPicture(_ data: Data) -> Bool {
  let bytes = [UInt8](data.prefix(12))
  func ascii(_ start: Int, _ text: String) -> Bool {
    let expected = Array(text.utf8)
    return bytes.count >= start + expected.count && Array(bytes[start..<(start + expected.count)]) == expected
  }
  if bytes.count >= 8 && bytes[0..<8] == [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] { return true }
  if bytes.count >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF { return true }
  if ascii(0, "GIF87a") || ascii(0, "GIF89a") { return true }
  return ascii(0, "RIFF") && ascii(8, "WEBP")
}

/// The failure for one error answer. A 403 or 402 with a refusal code is the
/// server saying no to the action (blocked, out of hours, over the plan), not
/// a bad sign-in: its sentence is shown as it is. Only a 401, or a 403 with
/// no refusal code, is a sign-in problem.
func cloudServerFailure(status: Int, body: Data) -> CloudServerClient.Failure {
  /// `{ error: { code, message } }` (`cloud/http.ts` `fail`).
  struct ErrorBody: Decodable {
    struct Detail: Decodable {
      let code: String?
      let message: String?
      let reason: String?
      /// A GitHub access refusal's way out (`github_app_not_installed`, `git_credential_missing`).
      let installUrl: String?
      let actionLabel: String?
    }
    let error: Detail?
    let message: String?
  }
  let decoded = try? JSONDecoder().decode(ErrorBody.self, from: body)
  let detail = decoded?.error
  let code = detail?.code.flatMap { nonEmptyTrimmed($0) }
  let message = (detail?.message ?? decoded?.message).flatMap { nonEmptyTrimmed($0) }
  if code == "invite_refused" {
    return .inviteRefused(reason: detail?.reason.flatMap { nonEmptyTrimmed($0) } ?? "refused", message: message ?? "That invite code can't be added.")
  }
  if status == 401 { return .unauthorized }
  if status == 404 { return .noAccess }
  if code == CloudComputerLimit.code {
    return .computerLimit(CloudComputerLimit(refusal: body, message: message))
  }
  if let code, CloudRefusalCode.all.contains(code) || CloudRefusalCode.reads.contains(code) || CloudRefusalCode.deleteWaits.contains(code)
    || code == CloudRefusalCode.workNotSaved || code == CloudRefusalCode.tryAgain || code == CloudRefusalCode.deleting {
    let github = CloudGitHubRefusalAction(
      code: code,
      reason: detail?.reason.flatMap { nonEmptyTrimmed($0) },
      installUrl: detail?.installUrl.flatMap { nonEmptyTrimmed($0) },
      actionLabel: detail?.actionLabel.flatMap { nonEmptyTrimmed($0) },
      message: message
    )
    return .refused(code: code, message: message ?? "\(Brand.cloudName) can't do that right now.", github: github)
  }
  if status == 403 { return message.map { .refused(code: code ?? "forbidden", message: $0) } ?? .unauthorized }
  if status == 429 { return .refused(code: code ?? "rate_limited", message: message ?? "Too many requests right now. Try again in a moment.") }
  return .server(status, message: message)
}

/// The one-tap way out of a GitHub access refusal on a cloud start: either
/// connecting the account's GitHub App via in-app OAuth (`git_credential_missing`)
/// or opening the targeted GitHub install/repo-picker page (`github_app_not_installed`,
/// `repo_not_selected`).
struct CloudGitHubRefusalAction: Equatable {
  enum Kind: Equatable {
    case connectOAuth(allowSwitch: Bool = false)
    case openInstallURL(URL)
  }

  let label: String
  let kind: Kind

  /// Targeted GitHub page for install/manage actions (or fallback install URL).
  var url: URL {
    switch kind {
    case .openInstallURL(let url): return url
    case .connectOAuth: return adeGitHubAppInstallURL
    }
  }

  static let codes: Set<String> = ["github_app_not_installed", "git_credential_missing", "github_required", "free_github_hold", "unverified_ip_rate_limited"]
  private static let switchableCodes: Set<String> = ["github_required", "free_github_hold", "unverified_ip_rate_limited"]

  init(label: String, kind: Kind) {
    self.label = label
    self.kind = kind
  }

  init(label: String, url: URL) {
    self.label = label
    self.kind = .openInstallURL(url)
  }

  /// Nil for a refusal that isn't about GitHub access.
  init?(code: String, reason: String?, installUrl: String?, actionLabel: String?, message: String? = nil) {
    guard Self.codes.contains(code) else { return nil }
    if code == "free_github_hold",
       reason == "checking" || message?.localizedCaseInsensitiveContains("checking your github") == true {
      return nil
    }
    let parsedURL = installUrl
      .flatMap { URL(string: $0) }
      .flatMap { $0.scheme == "https" && $0.host == "github.com" ? $0 : nil }
    let opensInstallPage = code == "github_app_not_installed"
      || reason == "app_not_installed"
      || reason == "repo_not_selected"
    if opensInstallPage {
      let defaultLabel = reason == "repo_not_selected" ? "Select repo on GitHub" : "Install on GitHub"
      self.init(label: actionLabel ?? defaultLabel, kind: .openInstallURL(parsedURL ?? adeGitHubAppInstallURL))
    } else {
      self.init(label: actionLabel ?? "Connect GitHub", kind: .connectOAuth(allowSwitch: Self.switchableCodes.contains(code)))
    }
  }
}

/// A move of a computer to the other kind, as the account server runs it
/// (`CloudMoveRecord`). `message` is the one sentence to show; a state this
/// app doesn't know shows only that sentence and counts as still running.
/// A free the account server runs (`CloudFreeRecord`).
struct CloudServerFree: Decodable, Equatable {
  let freeId: String
  let instanceId: String
  /// `checking`, `pushing`, `deleting`, `done`, `failed`, `cancelled`.
  let state: String
  let message: String
  let error: String?
  let laneKept: Bool?
}

/// The agent's size request a move answers, as the move's record keeps it:
/// the card's id, the asking chat, and that chat's pin
/// (`SyncService.cloudTierRequestChat`).
struct CloudMoveChatRequest {
  let requestId: String
  let chatSessionId: String
  let pin: [String: String]
}

struct CloudServerMove: Decodable, Equatable, Identifiable {
  let moveId: String
  let sourceInstanceId: String
  let sourceName: String?
  let targetInstanceId: String?
  /// `standard` or `full`.
  let to: String
  /// Nil beside `shapeId` for a size with no tier.
  let sizeId: String?
  let shapeId: String?
  let state: String
  let message: String
  let approvalUrl: String?
  let error: String?
  let sourceDeleted: Bool?
  /// The server's step; `undo` while a failed move still settles.
  let step: String?
  let createdAt: Double?
  let updatedAt: Double?
  /// The account machine keys of the old computer and the new one (nil until that one signed in).
  let sourceMachineKey: String?
  let targetMachineKey: String?
  /// Whether the server still takes a cancel; nil when it didn't say.
  let cancellable: Bool?

  var id: String { moveId }

  private enum CodingKeys: String, CodingKey {
    case moveId, sourceInstanceId, sourceName, targetInstanceId, to, sizeId, shapeId, state, message, approvalUrl, error, sourceDeleted, step, createdAt, updatedAt
    case sourceMachineKey, targetMachineKey, cancellable
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    moveId = try c.decode(String.self, forKey: .moveId)
    sourceInstanceId = c.lenient(String.self, forKey: .sourceInstanceId) ?? ""
    sourceName = c.lenient(String.self, forKey: .sourceName).flatMap { nonEmptyTrimmed($0) }
    targetInstanceId = c.lenient(String.self, forKey: .targetInstanceId).flatMap { nonEmptyTrimmed($0) }
    to = c.lenient(String.self, forKey: .to) ?? ""
    sizeId = c.lenient(String.self, forKey: .sizeId).flatMap { nonEmptyTrimmed($0) }
    shapeId = c.lenient(String.self, forKey: .shapeId).flatMap { nonEmptyTrimmed($0) }
    state = c.lenient(String.self, forKey: .state) ?? ""
    message = c.lenient(String.self, forKey: .message).flatMap { nonEmptyTrimmed($0) } ?? ""
    approvalUrl = c.lenient(String.self, forKey: .approvalUrl).flatMap { nonEmptyTrimmed($0) }
    error = c.lenient(String.self, forKey: .error).flatMap { nonEmptyTrimmed($0) }
    sourceDeleted = c.lenient(Bool.self, forKey: .sourceDeleted)
    step = c.lenient(String.self, forKey: .step)
    createdAt = c.lenient(Double.self, forKey: .createdAt)
    updatedAt = c.lenient(Double.self, forKey: .updatedAt)
    sourceMachineKey = c.lenient(String.self, forKey: .sourceMachineKey).flatMap { nonEmptyTrimmed($0) }
    targetMachineKey = c.lenient(String.self, forKey: .targetMachineKey).flatMap { nonEmptyTrimmed($0) }
    cancellable = c.lenient(Bool.self, forKey: .cancellable)
  }

  /// Done, failed or cancelled: nothing more happens to it.
  var isFinished: Bool { state == "done" || state == "failed" || state == "cancelled" }
  /// It failed, and the server hasn't settled which computer stays yet (`UNDO_STEP`).
  var isUndoing: Bool { state == "failed" && step == "undo" }
  /// Finished, and which computer stays is known: only now is there an end to act on or tell.
  var isSettled: Bool { isFinished && !isUndoing }
  /// It failed after the old computer was deleted (from elsewhere), so the server
  /// kept the new one, with the files that arrived (`keepTarget`): its id.
  var keptTargetId: String? { state == "failed" && isSettled && sourceDeleted == true ? targetInstanceId : nil }
  /// It failed with no new computer to go on to.
  var failedForGood: Bool { state == "failed" && isSettled && keptTargetId == nil }
  /// It ended on the new computer: done, or failed with only that one left.
  var landed: Bool { state == "done" || keptTargetId != nil }
  /// The key of the size it moves to (`cloudSizeKey`).
  var sizeKey: String? { cloudSizeKey(shapeId: shapeId, sizeId: sizeId) }
  /// The server still lets the person cancel it: its copy hasn't started.
  var canCancel: Bool { cancellable ?? (state == "making" || state == "joining" || state == "needs_approval") }
  /// The approval page, when the new computer waits for the person.
  var approval: URL? {
    guard state == "needs_approval", let approvalUrl, let url = URL(string: approvalUrl),
          url.scheme?.lowercased() == "https" else { return nil }
    return url
  }
  var toFull: Bool { to == "full" }
  /// "a full computer", "a standard computer".
  var kindWords: String { toFull ? "a full computer" : "a standard computer" }
  /// Whether it moves this computer, from it or onto it.
  func involves(_ instanceId: String) -> Bool { sourceInstanceId == instanceId || targetInstanceId == instanceId }
}

/// The move a computer is part of (from it or onto it): one that isn't settled first, else the newest.
func cloudMove(of instanceId: String, in moves: some Sequence<CloudServerMove>) -> CloudServerMove? {
  let mine = moves.filter { $0.involves(instanceId) }
    .sorted { ($0.createdAt ?? 0, $0.moveId) > ($1.createdAt ?? 0, $1.moveId) }
  return mine.first { !$0.isSettled } ?? mine.first
}

/// Where the asking chat is before its computer changes (`SyncService.cloudTierRequestChat`).
struct CloudTierRequestChat: Equatable {
  /// Its DAEX Cloud computer's account machine key.
  let machineKey: String
  /// Empty for a personal chat: its machine finds it by its id alone.
  let projectId: String
  let rootPath: String
  /// The chat as a move's record keeps it; nil where it can't be named so, like a personal chat.
  let pin: [String: String]?
}

/// The asking chat once its own computer moved: it went along, so from the move's end on it is
/// reached on the new computer, never the deleted one (desktop's `cloudTierRequestChatMachineKey`).
struct CloudTierRequestMovedChat: Equatable {
  private let targetMachineKey: String?
  private let targetInstanceId: String?
  let projectId: String
  let rootPath: String

  /// `sourceKey` is the old computer's own machine key, for a move's record without one. Nil while the
  /// move runs or settles, when the old computer stays, and for a chat on another computer.
  init?(_ move: CloudServerMove, sourceKey: String?, chat: CloudTierRequestChat?) {
    guard move.landed, let chat else { return nil }
    let chatKey = chat.machineKey.lowercased()
    guard chatKey == (move.sourceMachineKey ?? sourceKey)?.lowercased() || chatKey == move.targetMachineKey?.lowercased() else { return nil }
    targetMachineKey = move.targetMachineKey
    targetInstanceId = move.targetInstanceId
    projectId = chat.projectId
    rootPath = chat.rootPath
  }

  /// The new computer's account machine key: the move's, else its row's in the account's computers.
  func machineKey(in computers: [CloudServerInstance]) -> String? {
    targetMachineKey ?? computers.first { $0.id == targetInstanceId }?.machineKey
  }
}

/// How the change an agent asked for ended, as its chat is told
/// (`cloudTierRequestEndArgs`): `online`, `failed` or `cancelled`.
struct CloudTierRequestEnd: Equatable {
  let outcome: String
  /// A failed change's reason.
  var error: String? = nil
  /// A failed move that left only the new computer: there is nothing to retry.
  var keptTarget = false

  /// The end's fields of `cloud.tier_request_answer`. An older machine ignores `keptTarget`.
  var fields: [String: Any] {
    var out: [String: Any] = ["outcome": outcome]
    if outcome == "failed", let error, !error.isEmpty { out["error"] = error }
    if keptTarget { out["keptTarget"] = true }
    return out
  }
}

extension CloudTierRequestEnd {
  /// A move's end; nil while it runs, and while the server still settles which computer a failed one leaves.
  init?(_ move: CloudServerMove) {
    guard move.isSettled else { return nil }
    self.init(
      outcome: move.state == "done" ? "online" : move.state,
      // Both are the server's words: never a purchase on the phone (App Store 3.1.1).
      error: move.state == "failed" ? cloudPhoneWords(move.error) ?? cloudPhoneWords(move.message) : nil,
      keptTarget: move.keptTargetId != nil
    )
  }
}

extension CloudServerInstance {
  /// It has this size's CPU and memory now.
  func hasSize(_ tier: CloudPhoneTier) -> Bool {
    resources.map { $0.cpu == tier.cpu && $0.memory == tier.memoryGb } ?? false
  }
}

/// A resize the server took, followed until the computer has the new CPU and memory (and runs again,
/// when it was awake): then it is online. The system can suspend the app for longer than the whole
/// wait, so it failed only by a read made after the time was up, and one that answered: the first
/// ones after an unlock often can't connect. By then a restarted computer may have gone to sleep again.
@MainActor
func cloudWaitForSize(
  _ tier: CloudPhoneTier,
  wasAwake: Bool,
  maxSeconds: Double = 10 * 60,
  now: () -> Date = { Date() },
  pause: () async -> Void,
  read: () async -> CloudServerInstance?
) async -> CloudTierRequestEnd {
  let since = now()
  var lateUnanswered = 0
  while true {
    let late = now().timeIntervalSince(since) >= maxSeconds
    let box = await read()
    if let box, box.hasSize(tier),
       !wasAwake || box.status == "running" || (late && (box.status == "sleeping" || box.status == "stopped")) {
      return CloudTierRequestEnd(outcome: "online")
    }
    if late {
      if box == nil { lateUnanswered += 1 }
      if box != nil || lateUnanswered > 5 {
        return CloudTierRequestEnd(outcome: "failed", error: "It isn't back on \(tier.label) after \(Int(maxSeconds / 60)) minutes. Check it on the \(Brand.cloudName) page")
      }
    }
    await pause()
  }
}

/// What `POST /cloud/instances/:id/exec` answered. An answer missing a part reads as a failed run.
struct CloudExecResult: Decodable {
  let exitCode: Int
  let stdout: String
  let stderr: String

  private enum CodingKeys: String, CodingKey { case exitCode, stdout, stderr }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    exitCode = c.lenient(Int.self, forKey: .exitCode) ?? -1
    stdout = c.lenient(String.self, forKey: .stdout) ?? ""
    stderr = c.lenient(String.self, forKey: .stderr) ?? ""
  }
}

// MARK: - A computer's lane steps, from the phone alone

// The desktop's steps for one ADE Cloud computer (`cloudLaneLife.ts`,
// `cloudMachines.ts`, `cloudDiskUsage.ts`), run with the phone's own sign-in
// through the same account-server routes, so a phone with no computer of the
// person's own frees a lane, changes its size and clears its caches the same
// way, in the same words. Account-level: each names a computer of the
// account by its ADE Cloud id, never a pin.

/// How one of these steps went: whether it did it, and the sentence to show.
struct CloudComputerOutcome {
  let ok: Bool
  let message: String
  /// "Sign in again": the page where the person approves the computer.
  var approvalUrl: URL? = nil
}

/// Commits and pushes every project's lanes on the computer (`ade cloud
/// push-work`), or only reads what isn't pushed (`ade cloud work-state`,
/// never `push-work --check`: an older ADE ignores the flag and pushes). ADE
/// on a computer that just started answers a few seconds after the start.
func cloudPushWorkCommand(check: Bool) -> String {
  [
    #"export PATH="$ADE_HOME/bin:$PATH""#,
    #"i=0; until ade projects list --json >/dev/null 2>&1 || [ "$i" -ge 25 ]; do sleep 1; i=$((i+1)); done"#,
    check ? "ade cloud work-state --json" : "ade cloud push-work --json",
  ].joined(separator: "\n")
}

/// Stops running turns and agent CLIs and writes the saved chat copy, before a restart (`prepareStopCommand`).
let cloudPrepareStopCommand = #"export PATH="$ADE_HOME/bin:$PATH""# + "\nade cloud prepare-stop --timeout 40"

/// A disk grow's save (the server's `prepareStopCommand` with `diskGrow`): it
/// keeps running turns, so they continue after the restart; a DAEX there
/// older than `--disk-grow` stops them, as before. The id is reduced to a shell word.
func cloudDiskGrowPrepareCommand(gb: Int, growId: String) -> String {
  let id = String(growId.filter { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" }.prefix(80))
  return #"export PATH="$ADE_HOME/bin:$PATH""# + "\nade cloud prepare-stop --timeout 40 --disk-grow \(gb) --grow-id \(id.isEmpty ? "job" : id) || ade cloud prepare-stop --timeout 40"
}

/// What keeps the computer awake, as its brain wrote it (`KEEP_AWAKE_STATE_COMMAND`).
let cloudKeepAwakeStateCommand = #"cat "$ADE_HOME/cloud/keep-awake.json" 2>/dev/null"#

/// The caches ADE may clear (`CLOUD_CLEARABLE_CACHES`), each inside the home
/// folder, never through a link: package and tool caches and Docker's build
/// cache. Never a repository, a dependency folder, an image or an emulator,
/// and never the browsers and ADE kept in `.cache` (`KEEP_IN_CACHES`). The
/// disk's last measure is dropped, so the computer measures again at its next
/// idle step. Prints the disk's used KB before and after.
let cloudClearCachesCommand = """
home="$HOME"
used() { df -Pk "$home" 2>/dev/null | awk 'NR==2 {print $3}'; }
before=$(used)
for folder in .cache .npm/_cacache .local/share/pnpm/store .pnpm-store .bun/install/cache .yarn/berry/cache .gradle/caches .cargo/registry/cache; do
  full="$home/$folder"
  { [ -d "$full" ] && [ ! -L "$full" ]; } || continue
  for entry in "$full"/* "$full"/.[!.]* "$full"/..?*; do
    { [ -e "$entry" ] || [ -L "$entry" ]; } || continue
    case "${entry##*/}" in ms-playwright|puppeteer|ade) continue ;; esac
    rm -rf -- "$entry"
  done
done
docker builder prune --force >/dev/null 2>&1 || true
rm -f "$ADE_HOME/cloud/disk-usage.json"
after=$(used)
printf '{"beforeKb":%s,"afterKb":%s}\\n' "${before:-null}" "${after:-null}"
"""

extension CloudServerClient {
  /// Bounded so a frozen push can't outlast the short wake it runs in (`PUSH_ALL_WORK_TIMEOUT_MS`).
  static let pushWorkTimeoutMs = 3 * 60_000

  /// Wakes (or starts) a computer, trying again for a few seconds while it is
  /// still changing state (`wakeThroughTransition`). The server's refusals
  /// (out of hours, blocked, too many awake) are not tried again.
  func wakeThroughTransition(instanceId: String, wakeReason: String = "manual_wake") async throws {
    let deadline = Date().addingTimeInterval(15)
    while true {
      do {
        try await start(instanceId: instanceId, wakeReason: wakeReason)
        return
      } catch Failure.server(let status, _) where (status == 409 || status >= 500) && Date() < deadline {
        try await Task.sleep(for: .milliseconds(500))
      }
    }
  }

  /// How often "Sign in again" asks how far the computer is, and how long
  /// (`signInCloudComputer`, `shared/cloudMachineActions.ts`).
  static let signInAskEvery: Duration = .seconds(4)
  static let signInWait: TimeInterval = 8 * 60
  /// Asks in a row that may get no answer before it gives up: the computer signs in without them.
  static let signInLostAsks = 5

  /// "Sign in again" (`POST /cloud/instances/:id/sign-in`): the same request,
  /// asked again until it is in, wakes the computer, hands it a new sign-in
  /// and says how far it is. DAEX on it restarts. Only the first ask wakes it
  /// (`started` on the others), so one that is put to sleep meanwhile stays so.
  func signInComputer(instanceId: String) async throws -> CloudComputerOutcome {
    struct Answer: Decodable {
      let state: String
      let approvalUrl: String?
    }
    var lost = 0
    let deadline = Date().addingTimeInterval(Self.signInWait)
    var started = false
    while Date() < deadline {
      if started { try await Task.sleep(for: Self.signInAskEvery) }
      let ask = Data((started ? "{\"started\":true}" : "{}").utf8)
      let data: Data
      do {
        data = try await send("POST", "cloud/instances/\(segment(instanceId))/sign-in", body: ask, timeout: 180)
        lost = 0
        started = true
      } catch let failure as Failure where started && lost < Self.signInLostAsks && failure.isLostAnswer {
        lost += 1
        continue
      }
      guard let answer = try? JSONDecoder().decode(Answer.self, from: data) else { throw Failure.unreadable }
      if answer.state == "done" {
        return CloudComputerOutcome(ok: true, message: "Signed in to \(Brand.name) again.")
      }
      if answer.state == "needs_approval", let url = answer.approvalUrl.flatMap(URL.init(string:)) {
        return CloudComputerOutcome(ok: true, message: "Approve its sign-in on the page, and it signs in on its own.", approvalUrl: url)
      }
    }
    return CloudComputerOutcome(ok: false, message: "It hasn't signed in yet. Try again in a few minutes.")
  }

  /// How long a command waits for a DAEX Cloud Mac it just started, and how
  /// often it reads it (the desktop's `waitForStartedMac`).
  static let macStartWait: TimeInterval = 6 * 60
  static let macStartReadNanoseconds: UInt64 = 5_000_000_000

  /// Why a command didn't run on a Mac it started: the sentence to show.
  struct MacStartRefusal: Error { let message: String }

  /// After a start for a command: a Mac runs one only once it reads
  /// `running`, and the server never starts one for it, so the command waits
  /// here, up to `macStartWait`. Any other computer (told by its id, with no
  /// read) answers at once. A read that fails, or a state from before this
  /// start, is read again; only a failed start ends the wait early. When no
  /// read answered at all, it says the state couldn't be read, never that
  /// the Mac is still starting.
  func waitForStartedMac(instanceId: String) async throws {
    guard instanceId.range(of: "^mac[0-9a-f]{32}$", options: .regularExpression) != nil else { return }
    let deadline = Date().addingTimeInterval(Self.macStartWait)
    let minutes = Int(Self.macStartWait / 60)
    var everRead = false
    while true {
      try Task.checkCancellation()
      let read = try? await instance(instanceId)
      if read != nil { everRead = true }
      if read?.status == "running" { return }
      if let mac = read?.mac, mac.startFailed == true {
        throw MacStartRefusal(message: "The Mac didn't start, so nothing was run." + (mac.message.map { " \($0)" } ?? ""))
      }
      if Date() >= deadline {
        throw MacStartRefusal(message: everRead
          ? "\(Brand.name) started the Mac, but it didn't finish starting within \(minutes) minutes, so nothing was run. It is still starting: try again in a minute."
          : "\(Brand.name) started the Mac, but couldn't read its state for \(minutes) minutes, so nothing was run. Check the Mac in \(Brand.cloudName), then try again.")
      }
      try await Task.sleep(nanoseconds: Self.macStartReadNanoseconds)
    }
  }

  /// Runs push-work on the computer (`runPushWork`): it wakes a resting
  /// computer, which uses hours, and waits for a Mac it started to run.
  /// Its tally, or nil with why.
  func runPushWork(instanceId: String, check: Bool) async -> (tally: CloudPushWorkTally?, error: String?) {
    do {
      try await wakeThroughTransition(instanceId: instanceId)
      try await waitForStartedMac(instanceId: instanceId)
      let ran = try await exec(instanceId: instanceId, command: cloudPushWorkCommand(check: check), timeoutMs: Self.pushWorkTimeoutMs)
      if ran.exitCode == 0, let tally = CloudPushWorkTally(stdout: ran.stdout) { return (tally, nil) }
      let unknown = "\(ran.stderr)\n\(ran.stdout)".range(of: #"unknown (cloud )?command|method not found|can't read this computer's work"#, options: [.regularExpression, .caseInsensitive]) != nil
      if check, ran.exitCode != 0, unknown { return (nil, "This computer's \(Brand.name) is too old to say what isn't pushed.") }
      return (nil, "\(Brand.name) couldn't read this computer's work.")
    } catch let refusal as MacStartRefusal {
      return (nil, refusal.message)
    } catch {
      return (nil, cloudServerFailureMessage(error))
    }
  }

  /// Whether any lane's work is only on the computer (`workState`): nil when it can't say.
  func workState(instanceId: String) async -> (unpushed: Bool?, unpushedLanes: [CloudPushWorkLane], message: String?) {
    let ran = await runPushWork(instanceId: instanceId, check: true)
    guard let tally = ran.tally else { return (nil, [], ran.error ?? "\(Brand.name) couldn't read this computer's work.") }
    guard tally.lanes != nil else { return (nil, [], "This computer's \(Brand.name) is too old to say what isn't pushed.") }
    let left = tally.leftLanes
    if let github = cloudPushWorkGithubMessage(left, kept: false) { return (nil, left, github) }
    if tally.failed > 0 { return (nil, left, "\(Brand.name) couldn't read every project on this computer.") }
    return (!left.isEmpty, left, nil)
  }

  enum AgentWork { case idle, busy, setup, unknown }

  /// Whether the agent's work keeps the computer busy, from its keep-awake
  /// facts (`agentWork`): asleep counts as idle; facts it can't read are unknown.
  func agentWork(instanceId: String) async throws -> AgentWork {
    guard try await instance(instanceId).status == "running" else { return .idle }
    guard let read = try? await exec(instanceId: instanceId, command: cloudKeepAwakeStateCommand, timeoutMs: 30_000),
          let data = read.stdout.trimmingCharacters(in: .whitespacesAndNewlines).data(using: .utf8),
          let state = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return .unknown }
    // A person watching a tool, or a timer due soon, is not the agent's work.
    let reasons = (state["reasons"] as? [Any] ?? []).compactMap { $0 as? String }
    let working = reasons.filter { $0 != "in_use" && $0 != "schedule" }
    guard state["busy"] as? Bool == true, !working.isEmpty else { return .idle }
    // Only the lane's setup (a launch still cloning, or waiting for a provider sign-in) is not an agent's work.
    let setup: Set<String> = ["setup", "lane_setup", "first_clone", "lane_launch"]
    return working.allSatisfy { setup.contains($0) } ? .setup : .busy
  }

  /// Deletes a computer and waits until the server confirms it is gone (a 404
  /// or `deleted`), as `cloudMachines.run("delete")` does. A repeat delete's
  /// 404 is what a delete wants. False when the delete was taken but isn't
  /// finished yet.
  func deleteInstanceConfirmed(_ instanceId: String, keepLaneBranch: String? = nil, keepLane: Bool = false, keepChats: Bool = false, onlyIfRestedAt: Double? = nil, withoutCopy: Bool = false) async throws -> Bool {
    do {
      try await deleteInstance(instanceId, keepLaneBranch: keepLaneBranch, keepLane: keepLane, keepChats: keepChats, onlyIfRestedAt: onlyIfRestedAt, withoutCopy: withoutCopy)
    } catch Failure.noAccess {
      // Already gone.
    }
    return await isGoneSoon(instanceId)
  }

  /// Whether a computer whose delete got no answer goes in the next half minute.
  func isGoneSoon(_ instanceId: String) async -> Bool {
    for attempt in 0..<15 {
      do {
        if try await instance(instanceId).isGone { return true }
      } catch Failure.noAccess {
        return true
      } catch {
        // Read again on the next round.
      }
      if attempt < 14, (try? await Task.sleep(for: .seconds(2))) == nil { return false }
    }
    return false
  }

  /// "Keep the lane, free its computer" (`freeLane`): refused while the agent
  /// works; the work (archived lanes too) is pushed and checked again, and
  /// anything left keeps the computer. Then the computer goes and the server
  /// keeps the lane, with its chats, as a lane without a computer: the next
  /// message makes a new computer on the same branch.
  func freeLane(instanceId: String) async -> CloudComputerOutcome {
    func fail(_ message: String) -> CloudComputerOutcome { CloudComputerOutcome(ok: false, message: message) }
    let box: CloudServerInstance
    do {
      box = try await instance(instanceId)
    } catch Failure.noAccess {
      return fail("\(Brand.cloudName) has no such computer.")
    } catch {
      return fail(cloudServerFailureMessage(error))
    }
    guard let laneId = box.laneId, box.laneName != nil else {
      return fail("This computer wasn't made for one lane, so there is no lane to keep. Delete it, or keep it.")
    }
    // ADE's server runs the free itself (it goes on with the app closed); an older server runs it from here.
    if let onServer = await freeOnServer(instanceId: instanceId) { return onServer }
    // A running agent could write again after its lane was pushed.
    let work: AgentWork
    do {
      work = try await agentWork(instanceId: instanceId)
    } catch {
      return fail(cloudServerFailureMessage(error))
    }
    if work == .setup { return fail("This lane is still being set up. Finish signing in, or cancel the setup, then free the computer.") }
    if work == .busy { return fail("The agent is still working. Stop it or wait, then free the computer.") }
    if work == .unknown { return fail("\(Brand.name) couldn't tell whether the agent is still working, so the computer stays. Try again in a moment.") }
    let ran = await runPushWork(instanceId: instanceId, check: false)
    guard let tally = ran.tally else {
      return fail("\(Brand.name) couldn't push this lane's work, so the computer stays: \(cloudWithoutStop(ran.error ?? "no answer")).")
    }
    let left = tally.leftLanes
    if tally.failed > 0 || !left.isEmpty || (tally.lanes == nil && tally.skipped > 0) {
      if let github = cloudPushWorkGithubMessage(left, kept: true) { return fail(github) }
      let names = left.map(\.shownName).filter { !$0.isEmpty }
      return fail("\(Brand.name) couldn't push all work on this computer\(names.isEmpty ? "" : " (\(names.joined(separator: ", ")))"), so it stays. Open the lane to see why, then try again.")
    }
    // Read once more after the push: anything new or unknown keeps the computer.
    let after = await workState(instanceId: instanceId)
    if after.unpushed != false {
      let names = after.unpushedLanes.map(\.shownName).filter { !$0.isEmpty }
      return fail(after.unpushed == true
        ? "Work changed on this computer while \(Brand.name) pushed it\(names.isEmpty ? "" : " (\(names.joined(separator: ", ")))"), so it stays. Try again."
        : "\(Brand.name) couldn't confirm all work is on GitHub, so the computer stays: \(cloudWithoutStop(after.message ?? "no answer")).")
    }
    let ownLane = tally.lanes?.first { $0.laneId == laneId } ?? tally.lanes?.first { !$0.primary }
    guard let branchRef = nonEmptyTrimmed(ownLane?.branchRef) ?? box.laneBranch else {
      return fail(tally.lanes != nil && ownLane == nil ? cloudLaneNotOnComputerMessage : "\(Brand.name) couldn't tell which branch this lane is on, so the computer stays.")
    }
    // A refusal (the server couldn't read the lane, or knows none) deleted
    // nothing: its sentence is shown as it is, and the lane is not freed.
    do {
      guard try await deleteInstanceConfirmed(instanceId, keepLaneBranch: branchRef) else {
        return fail("\(Brand.cloudName) took the delete but hasn't finished it yet. Check again in a minute; if the computer is still there, delete it again.")
      }
    } catch {
      return fail(cloudServerFailureMessage(error))
    }
    let kept = (try? await lanesWithoutComputer())?.contains { $0.laneId == laneId } == true
    // The computer is gone but an older server didn't keep the lane.
    return CloudComputerOutcome(ok: true, message: kept
      ? "The work is on GitHub and the computer is removed. The next message makes a new computer on the same branch."
      : "The work is on GitHub and the computer is removed. Start a new lane on its branch to go on.")
  }

  /// A size change in place, now (`changeTier` with `timing: "now"`, kind
  /// `resize`): running turns stop and the chats' saved copy is written, then
  /// the computer restarts at the new CPU and memory. A computer that was
  /// awake and comes back asleep is woken, as the desktop's wait does. A
  /// change to the other kind (standard ↔ full) is a move to a new computer
  /// (`startMove`), never this. `fromKey` is the size a request says it has,
  /// for a computer whose row names no kind (`cloudSizeKindNow`).
  func changeSize(instanceId: String, to tier: CloudPhoneTier, fromKey: String? = nil) async -> CloudComputerOutcome {
    func fail(_ message: String) -> CloudComputerOutcome { CloudComputerOutcome(ok: false, message: message) }
    let box: CloudServerInstance
    do {
      box = try await instance(instanceId)
    } catch Failure.noAccess {
      return fail("\(Brand.cloudName) has no such computer.")
    } catch {
      return fail(cloudServerFailureMessage(error))
    }
    guard !box.isMac, let kind = cloudSizeKindNow(computerType: box.type, fromKey: fromKey) else {
      return fail(box.isMac ? CloudMacWords.unsupportedSentence("resize") : cloudUnknownKindSentence)
    }
    guard kind == tier.kind else { return fail(cloudPhoneKindChangeReason(to: tier)) }
    guard let current = box.resources, current.cpu > 0, current.memory > 0 else {
      return fail("\(Brand.cloudName) didn't say how big this computer is, so \(Brand.name) can't resize it.")
    }
    if current.cpu == tier.cpu && current.memory == tier.memoryGb { return fail("It's already \(tier.label).") }
    let wasAwake = box.status == "running"
    if wasAwake {
      // Stops what still runs and writes the saved chat copy, so the chats
      // read the same while the computer restarts. A save that fails goes on:
      // the person chose to restart now.
      do {
        _ = try await exec(instanceId: instanceId, command: cloudPrepareStopCommand, timeoutMs: 90_000, onlyIfRunning: true)
      } catch {
        CrashReporting.capture(error, context: ["area": "cloud.change_size_prepare_stop"])
      }
    }
    do {
      var status = try await resize(instanceId: instanceId, cpu: tier.cpu, memoryGb: tier.memoryGb, shapeId: tier.shapeId)
      // A resize leaves it asleep on some sizes: wake it, as a send would.
      if wasAwake, status == "sleeping" || status == "stopped" {
        status = (try? await start(instanceId: instanceId, wakeReason: "manual_wake")) ?? status
      }
      return CloudComputerOutcome(ok: true, message: status == "running"
        ? "Resized to \(tier.label). \(Brand.name) on it is starting again."
        : "Resizing to \(tier.label). It is back in a few minutes.")
    } catch {
      return fail(cloudServerFailureMessage(error))
    }
  }

  /// Grows a Linux computer's disk to `toGb` (`POST /cloud/instances/:id/resize`
  /// with only `disk` and `computerIdle`). An awake one saves its chats first,
  /// as a size change does. Either way it is started after the grow, as
  /// desktop's grow job does. The disk never shrinks.
  func growDisk(instanceId: String, toGb: Int) async -> CloudComputerOutcome {
    func fail(_ message: String) -> CloudComputerOutcome { CloudComputerOutcome(ok: false, message: message) }
    let box: CloudServerInstance
    do {
      box = try await instance(instanceId)
    } catch Failure.noAccess {
      return fail("\(Brand.cloudName) has no such computer.")
    } catch {
      return fail(cloudServerFailureMessage(error))
    }
    if let disk = box.resources?.disk, Double(toGb) <= disk { return fail("Its disk is already \(cloudGbText(disk)) GB.") }
    let wasAwake = box.status == "running"
    let growId = String(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(16))
    if wasAwake {
      // Saves the chats and notes the restart as a disk grow, so running turns
      // continue after it (an older DAEX there stops them, as before).
      do {
        let ran = try await exec(
          instanceId: instanceId,
          command: cloudDiskGrowPrepareCommand(gb: toGb, growId: growId),
          timeoutMs: 90_000,
          onlyIfRunning: true
        )
        if ran.exitCode != 0 {
          CrashReporting.breadcrumb("cloud.disk_grow", message: "prepare_failed", data: ["exitCode": "\(ran.exitCode)"])
        }
      } catch {
        // The grow goes on (the person chose to restart now, as desktop's job
        // does); a save that could not run is reported once per grow.
        CrashReporting.capture(error, context: ["area": "cloud.disk_grow.prepare"])
      }
    }
    do {
      var status = try await resize(instanceId: instanceId, cpu: nil, memoryGb: nil, diskGb: toGb, computerIdle: true)
      if status == "sleeping" || status == "stopped" || status == "asleep" {
        do {
          status = try await start(instanceId: instanceId, wakeReason: "manual_wake")
        } catch {
          // The disk grew; only the start after it failed.
          CrashReporting.breadcrumb("cloud.disk_grow", message: "start_failed", data: ["error": CrashReporting.redactedErrorDescription(error)])
          return CloudComputerOutcome(ok: true, message: "Its disk is \(toGb) GB now. It didn't start again: wake it to use it.")
        }
      }
      return CloudComputerOutcome(ok: true, message: status == "running"
        ? "Its disk is \(toGb) GB now."
        : "Growing its disk to \(toGb) GB. It is back in a few minutes.")
    } catch {
      if wasAwake {
        let clearCmd = #"f="$ADE_HOME/cloud/disk-grow.json"; grep -q '"jobId":"\#(growId)"' "$f" 2>/dev/null && rm -f "$f"; true"#
        do {
          _ = try await exec(instanceId: instanceId, command: clearCmd, timeoutMs: 20_000, onlyIfRunning: true)
        } catch {
          CrashReporting.capture(error, context: ["area": "cloud.grow_disk_clear_note"])
        }
      }
      return fail(cloudServerFailureMessage(error))
    }
  }

  /// Clears a computer's caches (`clearCloudDiskCaches`). With `wake`, it wakes
  /// a resting computer first, which uses credits (the computer page says so in
  /// its confirm); without it, a computer that is not running is left asleep and
  /// nothing is cleared. Answers how much it freed.
  func clearCaches(instanceId: String, wake: Bool = true) async -> CloudComputerOutcome {
    do {
      if wake {
        try await wakeThroughTransition(instanceId: instanceId)
      } else if try await instance(instanceId).status != "running" {
        return CloudComputerOutcome(ok: false, message: "It went to sleep, so nothing was cleared. Wake it first.")
      }
      let ran = try await exec(instanceId: instanceId, command: cloudClearCachesCommand, timeoutMs: 5 * 60_000, onlyIfRunning: !wake)
      guard ran.exitCode == 0 else { return CloudComputerOutcome(ok: false, message: "\(Brand.name) couldn't clear this computer's caches. Try again.") }
      let line = ran.stdout.split(separator: "\n").last.map(String.init) ?? ""
      let sizes = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any]
      let before = (sizes?["beforeKb"] as? NSNumber)?.doubleValue
      let after = (sizes?["afterKb"] as? NSNumber)?.doubleValue
      let freedGb = before.flatMap { b in after.map { max(0, (b - $0) / (1024 * 1024)) } } ?? 0
      return CloudComputerOutcome(ok: true, message: "Freed \(cloudGb(freedGb)).")
    } catch {
      return CloudComputerOutcome(ok: false, message: cloudServerFailureMessage(error))
    }
  }
}

/// A sentence without its last full stop, to go inside another one.
func cloudWithoutStop(_ text: String) -> String {
  text.hasSuffix(".") ? String(text.dropLast()) : text
}

/// Why the phone can't move a computer to the other kind on an account
/// server older than the move route (its POST answers 404): there only ADE
/// on a computer makes the new computer and copies the files (`moveCloudMachine`).
func cloudPhoneKindChangeReason(to tier: CloudPhoneTier) -> String {
  tier.full
    ? "Moving to a full computer makes a new computer; start it from \(Brand.name) on a computer."
    : "Moving to a standard computer makes a new computer; start it from \(Brand.name) on a computer."
}
