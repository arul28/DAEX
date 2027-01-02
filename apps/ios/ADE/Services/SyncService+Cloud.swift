import Foundation
import OSLog

let cloudServerLog = Logger(subsystem: "com.ade.ios", category: "cloud")

// The phone's ADE Cloud page talks to whichever ADE machine it is connected to,
// through `cloud.read` and `cloud.write`: the same actions as
// `ade cloud` (apps/desktop/src/main/services/adeCloud/cloudAgentActions.ts).
// ADE Cloud access, the hours and the limits are the account's, so every machine answers
// the same. The phone is the person's own client, so nothing raises a card.

/// The rows of the cloud computers this phone holds no link to, kept until what
/// they are built from changes. The fleet asks for them each time any computer
/// changes, several times a second while chats run.
@MainActor
final class CloudSavedRosters {
  struct Inputs: Equatable {
    var chats: [CloudSavedChatRow] = []
    /// Lanes the lists leave out, as a computer's own roster does.
    var archivedLaneIds: Set<String> = []
    var instances: [CloudServerInstance] = []
    var overviews: [String: CloudProjectOverview] = [:]
    var scoutChatIds: Set<String> = []
  }

  private(set) var inputs = Inputs()
  /// Every computer with a saved chat or a lane, sorted.
  private(set) var machineKeys: [String] = []
  private(set) var chatsByMachine: [String: [CloudSavedChatRow]] = [:]
  private(set) var computers: [String: CloudServerInstance] = [:]
  /// Those of `computers` made for one lane.
  private(set) var laneComputers: [String: CloudServerInstance] = [:]
  /// Lowercased, as the two reads can differ in case.
  private(set) var cloudKeys: Set<String> = []
  private(set) var sessionsByMachine: [String: [CloudSessionRow]] = [:]
  /// Filled as each computer is asked for.
  var projectsByMachine: [String: [RemoteRosterProject]] = [:]

  func update(_ next: Inputs) {
    let changed = next != inputs
    // Kept also when equal: comparing a value with its own copy is free.
    inputs = next
    guard changed else { return }
    chatsByMachine = Dictionary(grouping: next.chats, by: \.machineKey)
    computers = [:]
    laneComputers = [:]
    cloudKeys = []
    for computer in next.instances {
      guard let key = computer.machineKey else { continue }
      cloudKeys.insert(key.lowercased())
      if computers[key] == nil { computers[key] = computer }
      if computer.laneId != nil, computer.projectOrigin != nil { laneComputers[key] = computer }
    }
    sessionsByMachine = Dictionary(grouping: next.overviews.values.flatMap(\.sessions)) { $0.machineKey.lowercased() }
      .mapValues { $0.sorted { $0.updatedAt > $1.updatedAt } }
    machineKeys = Set(chatsByMachine.keys).union(laneComputers.keys).sorted()
    projectsByMachine = [:]
  }
}

/// What a computer's own read (`GET /cloud/instances/:id`) said of it.
enum CloudInstanceOwnRead: Equatable {
  /// Its answer; `deleted` is gone.
  case found(CloudServerInstance)
  /// 404.
  case gone
  /// No answer: nothing is known.
  case unknown
}

/// The computers a new list leaves the phone with. The server's list can
/// answer without a computer for a few seconds, so one list never forgets
/// one: each earlier computer it leaves out stays until its own read answers
/// 404 or deleted (a failed read keeps it). One the list names as deleted
/// goes. The desktop, brain and web hold them the same way.
func cloudInstancesAfterList(
  previous: [CloudServerInstance],
  listed: [CloudServerInstance],
  ownRead: @escaping @Sendable (String) async -> CloudInstanceOwnRead
) async -> [CloudServerInstance] {
  var kept = listed.filter { !$0.isGone }
  let named = Set(listed.map(\.id))
  let missing = previous.filter { !named.contains($0.id) }
  guard !missing.isEmpty else { return kept }
  let outcomes = await withTaskGroup(of: (Int, CloudInstanceOwnRead).self) { group in
    for (index, old) in missing.enumerated() {
      group.addTask { (index, await ownRead(old.id)) }
    }
    var results = Array<CloudInstanceOwnRead?>(repeating: nil, count: missing.count)
    for await (index, outcome) in group {
      results[index] = outcome
    }
    return results
  }
  for (index, old) in missing.enumerated() {
    switch outcomes[index] ?? .unknown {
    case .found(let fresh): if !fresh.isGone { kept.append(fresh) }
    case .gone: continue
    // A sleep the computer announced can be called off: its word goes back
    // on (`markAnnouncedCloudRests`) only while the announcement stands.
    case .unknown: kept.append(old.asAccountSaid())
    }
  }
  return kept
}

/// A computer that said itself that it goes to sleep, as the account reads it
/// once that sleep is done (seconds later), or as it runs when the sleep was
/// called off. A start sent before that does nothing, and the sleep then wins.
/// Ends early when the computer is back on its link (`isBack`). Nil when it is gone.
@MainActor
func cloudInstanceAfterAnnouncedSleep(
  _ announced: CloudServerInstance,
  pause: () async -> Void,
  isBack: () -> Bool,
  ownRead: (String) async -> CloudInstanceOwnRead
) async -> CloudServerInstance? {
  var box = announced
  for _ in 0..<15 where box.isAwake || box.isStopping {
    await pause()
    if isBack() { break }
    switch await ownRead(box.id) {
    case .found(let fresh): box = fresh
    case .gone: return nil
    case .unknown: continue
    }
  }
  return box.isGone ? nil : box
}

struct CloudPhoneSleep: Decodable, Equatable {
  let state: String
  let afterMinutes: Int?

  var label: String {
    switch state {
    case "auto": return "after \(afterMinutes ?? 10) min idle"
    case "never": return "never"
    default: return "once \(Brand.name) on it updates"
    }
  }
}

struct CloudPhoneAccess: Decodable {
  let enabled: Bool
}

struct CloudPhoneMachine: Decodable, Identifiable, Equatable, Hashable {
  /// A computer's CPU, memory and disk (`resources`), from the full list.
  struct Resources: Decodable, Equatable {
    let cpu: Int
    let memoryGb: Double
    let diskGb: Double
  }

  /// The lane a computer was made for (`lane`), from the full list.
  struct Lane: Decodable, Equatable {
    let laneId: String
    let laneName: String
    let projectOrigin: String?
  }

  /// What uses its disk, as it last measured itself while awake (`diskUsage`).
  /// Codable: a direct read hands the account server's copy to the page.
  struct DiskUsage: Codable, Equatable {
    struct Part: Codable, Equatable {
      let kind: String
      let label: String
      let gb: Double
      let clearable: Bool?
    }
    let totalGb: Double
    let measuredAt: Double
    let items: [Part]
  }

  /// Its lane's work as it last read it while awake (`laneWork`).
  struct LaneWork: Decodable, Equatable {
    let unpushed: Bool?
    let prState: String?
    /// When the computer read it (ms since 1970); an older server leaves it out.
    let checkedAt: Double?

    private enum CodingKeys: String, CodingKey { case unpushed, prState, checkedAt }

    init(unpushed: Bool?, prState: String?, checkedAt: Double? = nil) {
      self.unpushed = unpushed
      self.prState = prState
      self.checkedAt = checkedAt
    }

    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      unpushed = c.lenient(Bool.self, forKey: .unpushed)
      prState = c.lenient(String.self, forKey: .prState)
      checkedAt = c.lenient(Double.self, forKey: .checkedAt).flatMap { $0.isFinite && $0 > 0 ? $0 : nil }
    }
  }

  let instanceId: String
  let name: String?
  let machineKey: String?
  let state: String
  let type: String?
  /// "Small · 2 CPU · 4 GB": the summary list's own words (an older brain).
  let size: String?
  /// The VM-era shape id (`shape` in the summary, `shapeId` in the full list).
  let shape: String?
  /// How fast this size uses hours, compared with a Small computer.
  let hoursRate: Double?
  let sleep: CloudPhoneSleep?
  let pastDue: Bool?
  let resources: Resources?
  let lane: Lane?
  let lastActiveAtMs: Double?
  let createdAtMs: Double?
  let diskUsage: DiskUsage?
  let laneWork: LaneWork?
  let diskFull: String?
  /// `mac` on a DAEX Cloud Mac (`CloudInstance.os`); nil on Linux and from an older server.
  let os: String?
  /// A Mac's own state (queue, start, drive); nil on Linux.
  let mac: CloudMacState?
  /// What the server refuses on this computer (`CloudInstance.unsupported`); empty allows everything.
  let unsupported: [String]
  /// The server can't wake or send to it now (`statusReason` `computer_unavailable`): its sentence.
  let unavailable: String?
  /// It lost its DAEX sign-in, so nothing reaches it until it signs in again (`CloudMachine.signedOut`).
  let signedOut: Bool
  /// What it used this billing period (`usedMilli`), in thousandths of a credit. Nil from an older server.
  let usedMilli: Int?
  /// True while the computer is updating its image (including on wake).
  let updating: Bool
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
  /// The scout this computer was made for (`CloudMachine.botId`): it goes with that scout, never on its own. Nil for any other, and from an older machine.
  let botId: String?
  /// The chat that borrowed it runs on a cloud computer itself, so no ad pays for this one.
  var borrowedByCloudChat: Bool { runnerChatInstanceIds?.isEmpty == false }

  private enum CodingKeys: String, CodingKey {
    case instanceId, name, machineKey, state, type, size, shape, shapeId, hoursRate, sleep, pastDue
    case resources, lane, lastActiveAtMs, createdAtMs, diskUsage, laneWork, diskFull
    case os, mac, unsupported, unavailable, signedOut, usedMilli, updating, runnerChatId, runnerLaneId, runnerGeneration, runnerProjectOrigin, runnerChatInstanceIds, botId
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    instanceId = try c.decode(String.self, forKey: .instanceId)
    name = try c.decodeIfPresent(String.self, forKey: .name)
    machineKey = try c.decodeIfPresent(String.self, forKey: .machineKey)
    state = try c.decode(String.self, forKey: .state)
    type = try c.decodeIfPresent(String.self, forKey: .type)
    size = c.lenient(String.self, forKey: .size)
    shape = c.lenient(String.self, forKey: .shape) ?? c.lenient(String.self, forKey: .shapeId)
    hoursRate = c.lenient(Double.self, forKey: .hoursRate)
    sleep = c.lenient(CloudPhoneSleep.self, forKey: .sleep)
    pastDue = c.lenient(Bool.self, forKey: .pastDue)
    // The full list's parts are each optional: one a newer brain shapes
    // differently drops alone instead of failing the whole page.
    resources = c.lenient(Resources.self, forKey: .resources)
    lane = c.lenient(Lane.self, forKey: .lane)
    lastActiveAtMs = c.lenient(Double.self, forKey: .lastActiveAtMs)
    createdAtMs = c.lenient(Double.self, forKey: .createdAtMs)
    diskUsage = c.lenient(DiskUsage.self, forKey: .diskUsage)
    laneWork = c.lenient(LaneWork.self, forKey: .laneWork)
    diskFull = c.lenient(String.self, forKey: .diskFull)
    os = c.lenient(String.self, forKey: .os)
    mac = os == "mac" ? c.lenient(CloudMacState.self, forKey: .mac) : nil
    unsupported = c.lenient([String].self, forKey: .unsupported) ?? []
    unavailable = c.lenient(String.self, forKey: .unavailable).flatMap { nonEmptyTrimmed($0) }
    signedOut = c.lenient(Bool.self, forKey: .signedOut) ?? false
    usedMilli = c.lenient(Int.self, forKey: .usedMilli)
    updating = c.lenient(Bool.self, forKey: .updating) ?? false
    let laneOwner = c.lenient(String.self, forKey: .runnerLaneId).flatMap { nonEmptyTrimmed($0) }
    runnerLaneId = laneOwner
    // A lane-owned runner is never a chat's property; drop a mixed/legacy chat id if both arrive.
    runnerChatId = laneOwner == nil ? c.lenient(String.self, forKey: .runnerChatId).flatMap { nonEmptyTrimmed($0) } : nil
    runnerGeneration = c.lenient(Int.self, forKey: .runnerGeneration)
      ?? c.lenient(Double.self, forKey: .runnerGeneration).flatMap { $0.isFinite ? Int($0) : nil }
    runnerProjectOrigin = c.lenient(String.self, forKey: .runnerProjectOrigin).flatMap { nonEmptyTrimmed($0)?.lowercased() }
    runnerChatInstanceIds = c.lenient([String].self, forKey: .runnerChatInstanceIds)
    botId = c.lenient(String.self, forKey: .botId).flatMap { nonEmptyTrimmed($0) }
  }

  var id: String { instanceId }
  /// A DAEX Cloud Mac: its words say start and stop, never wake and sleep.
  var isMac: Bool { os == "mac" }
  /// True when a chat or lane borrowed this computer as a runner (`runnerChatId` or `runnerLaneId`).
  var isBorrowed: Bool { runnerChatId != nil || runnerLaneId != nil }
  /// True when a lane borrowed this computer rather than one legacy chat.
  var isLaneBorrowed: Bool { runnerLaneId != nil }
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
  /// Where the Mac is, from the server's `mac` state; nil on Linux.
  var macPhase: CloudMacPhase? { isMac ? CloudMacPhase(mac, state: state) : nil }
  /// Whether the server lets this computer take `action` (the client never decides it).
  func allows(_ action: String) -> Bool { !unsupported.contains(action) }
  var displayName: String {
    if let laneName = lane?.laneName, !laneName.isEmpty { return laneName }
    if isBorrowed { return isMac ? "Borrowed Mac" : "Borrowed computer" }
    // The name DAEX gives a computer with no lane, under either product name, is no name.
    if let name, !name.isEmpty, name != "\(Brand.cloudName) computer", name != "\(Brand.formerName) Cloud computer" { return name }
    return "Computer \(instanceId.prefix(6))"
  }
  /// Display title for the cloud dashboard and detail page: for a borrowed computer,
  /// uses the borrowing chat's or lane's title when known, else "Borrowed Mac" / "Borrowed computer".
  func displayName(chatTitle: String?) -> String {
    if isBorrowed {
      if let title = nonEmptyTrimmed(chatTitle) { return title }
      return isMac ? "Borrowed Mac" : "Borrowed computer"
    }
    return displayName
  }
  var isVM: Bool { type == "vm" }
  var isAwake: Bool { state == "running" }
  var isAsleep: Bool { state == "asleep" || state == "stopped" }
  var isMoving: Bool { state == "starting" || state == "stopping" || state == "deleting" }
  /// A computer the account pays for that holds no lane (made before lanes
  /// had their own computer). Only the full list says; the summary has no lanes.
  var noLane: Bool { lane == nil && !isBorrowed && resources != nil }

  var stateLabel: String {
    if unavailable != nil, !isAwake { return CloudMacWords.unavailableLabel }
    if signedOut { return CloudMacWords.signedOutLabel }
    if let macPhase { return macPhase.label }
    if updating && !isAwake { return "Updating" }
    switch state {
    case "running": return "Awake"
    case "asleep", "stopped": return "Asleep"
    case "starting", "stopping", "deleting": return "Changing"
    default: return "Needs a look"
    }
  }

  static func == (lhs: Self, rhs: Self) -> Bool {
    lhs.instanceId == rhs.instanceId && lhs.state == rhs.state && lhs.name == rhs.name
      && lhs.shape == rhs.shape && lhs.hoursRate == rhs.hoursRate && lhs.sleep == rhs.sleep
      && lhs.resources == rhs.resources && lhs.lane == rhs.lane && lhs.lastActiveAtMs == rhs.lastActiveAtMs
      && lhs.diskUsage == rhs.diskUsage && lhs.laneWork == rhs.laneWork
      && lhs.os == rhs.os && lhs.mac == rhs.mac && lhs.unsupported == rhs.unsupported && lhs.unavailable == rhs.unavailable
      && lhs.signedOut == rhs.signedOut
      && lhs.usedMilli == rhs.usedMilli && lhs.updating == rhs.updating
      && lhs.runnerChatId == rhs.runnerChatId && lhs.runnerLaneId == rhs.runnerLaneId
      && lhs.runnerGeneration == rhs.runnerGeneration && lhs.runnerProjectOrigin == rhs.runnerProjectOrigin
      && lhs.runnerChatInstanceIds == rhs.runnerChatInstanceIds && lhs.botId == rhs.botId
  }

  func hash(into hasher: inout Hasher) { hasher.combine(instanceId) }
}

/// Keeps the newest live borrowed-runner generation per owner and OS for the phone's
/// computer models, matching `cloudCurrentRunnerInstances` on the account rows.
func cloudCurrentRunnerMachines(_ machines: [CloudPhoneMachine]) -> [CloudPhoneMachine] {
  func isTerminal(_ state: String) -> Bool {
    state == "deleted" || state == "deleting" || state == "failed" || state == "error"
  }
  var latest: [CloudRunnerSlotKey: Int] = [:]
  for machine in machines {
    guard let slot = machine.runnerSlotKey, !isTerminal(machine.state) else { continue }
    let generation = machine.runnerGeneration ?? 0
    latest[slot] = max(latest[slot] ?? generation, generation)
  }
  return machines.filter { machine in
    guard let slot = machine.runnerSlotKey, let newest = latest[slot] else { return true }
    if isTerminal(machine.state) { return false }
    return (machine.runnerGeneration ?? 0) == newest
  }
}

/// The DAEX Cloud Mac offer (`catalog.mac`, `CloudMacOffer`): sent only while
/// the server's switch reaches the account. With no offer, nothing about a
/// Mac shows. Every number here is the catalog's, never the phone's.
struct CloudMacOffer: Decodable, Equatable {
  /// A provider that doesn't run on a Mac in a chat, a CLI session or both, with the server's sentence.
  struct Provider: Decodable, Equatable {
    let provider: String
    let chat: Bool
    let cli: Bool
    let sentence: String?
  }
  let label: String?
  let cpu: Int
  let memoryGb: Double
  let driveGb: Double
  /// What a running Mac uses each minute, in thousandths of a credit (full price).
  let creditMilliPerMinute: Double
  /// Pricing v3 only: what it uses each minute at the price with ads. Nil: one price.
  let adCreditMilliPerMinute: Double?
  /// A Mac stops this many minutes after its work stops; an older server leaves it out.
  let stopAfterIdleMinutes: Int?
  let summary: String?
  let keeps: String?
  let providers: [Provider]

  private enum CodingKeys: String, CodingKey { case label, cpu, memoryGb, driveGb, creditMilliPerMinute, adCreditMilliPerMinute, stopAfterIdleMinutes, summary, keeps, providers }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    label = c.lenient(String.self, forKey: .label).flatMap { nonEmptyTrimmed($0) }
    cpu = try c.decode(Int.self, forKey: .cpu)
    memoryGb = try c.decode(Double.self, forKey: .memoryGb)
    driveGb = try c.decode(Double.self, forKey: .driveGb)
    creditMilliPerMinute = try c.decode(Double.self, forKey: .creditMilliPerMinute)
    adCreditMilliPerMinute = c.lenient(Double.self, forKey: .adCreditMilliPerMinute)
    stopAfterIdleMinutes = c.lenient(Double.self, forKey: .stopAfterIdleMinutes).flatMap { $0.isFinite && $0 >= 1 ? Int($0.rounded()) : nil }
    summary = c.lenient(String.self, forKey: .summary).flatMap { nonEmptyTrimmed($0) }
    keeps = c.lenient(String.self, forKey: .keeps).flatMap { nonEmptyTrimmed($0) }
    providers = c.lenient([Provider].self, forKey: .providers) ?? []
  }
}

/// A Mac's state beside its status (`CloudMacState`): `queued`, `starting`,
/// `running`, `stopping`, `stopped`, with why a start failed and its drive.
struct CloudMacState: Codable, Equatable {
  struct Drive: Codable, Equatable {
    /// While it runs: the drive as this run's brain last reported it (bytes). The server sends it only from this run.
    struct Live: Codable, Equatable {
      let usedBytes: Double
      let totalBytes: Double
    }
    let sizeGb: Double
    let usedGb: Double?
    let savedAt: Double?
    var live: Live? = nil
  }
  let state: String
  let since: Double?
  let message: String?
  let startFailed: Bool?
  /// `queue_expired`, `unavailable` or `drive_lost`, set exactly when `startFailed` is.
  let failure: String?
  let drive: Drive?

  private enum CodingKeys: String, CodingKey { case state, since, message, startFailed, failure, drive }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    state = try c.decode(String.self, forKey: .state)
    since = c.lenient(Double.self, forKey: .since)
    message = c.lenient(String.self, forKey: .message).flatMap { nonEmptyTrimmed($0) }
    startFailed = c.lenient(Bool.self, forKey: .startFailed)
    failure = c.lenient(String.self, forKey: .failure)
    drive = c.lenient(Drive.self, forKey: .drive)
  }
}

/// The account's plan, hours, disk, computers and catalog (`account` in
/// `cloud.read list`; the server's `CloudAccountState`). Every part past the
/// plan and hours is optional: an older server leaves it out, and the page
/// leaves out what it can't say.
struct CloudPhoneAccount: Decodable, Equatable {
  struct Hours: Decodable, Equatable {
    let includedMilli: Int
    let leftMilli: Int
    /// Used this period; nil from a payload that leaves it out.
    let usedMilli: Int?
    let state: String
  }

  struct ExtraHours: Decodable, Equatable {
    let available: Bool
    let enabled: Bool
    let usedMilli: Int?
  }

  struct Disk: Decodable, Equatable {
    let usedGb: Double
    let limitGb: Double?
  }

  /// How many cloud computers the account has (asleep or not) and how many
  /// are awake. `limit` is the plan's computer limit (read it through
  /// `CloudPhoneAccount.computerLimit`); `nextPlan` is the next plan up and
  /// its limit (`CloudNextPlan`), nil on Max. The same object a
  /// `computer_limit` refusal carries.
  struct Computers: Decodable, Equatable {
    let total: Int
    let awake: Int
    let limit: Int?
    let nextPlan: CloudComputerLimit.NextPlan?

    private enum CodingKeys: String, CodingKey { case total, awake, limit, nextPlan }

    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      total = try c.decode(Int.self, forKey: .total)
      awake = try c.decode(Int.self, forKey: .awake)
      limit = c.lenient(Int.self, forKey: .limit)
      nextPlan = c.lenient(CloudComputerLimit.NextPlan.self, forKey: .nextPlan)
    }
  }

  /// The ADE Cloud iPhone's access for this account (`CloudAccountPhone`):
  /// `on`, else nothing of it shows. Older servers sent `soon`.
  struct Phone: Decodable, Equatable {
    let access: String
    /// The credits the iPhone used this period, in thousandths. The
    /// computers' share is the rest of `hours.usedMilli`. Nil from an older
    /// server.
    let creditsUsedMilli: Int?
    /// A tester's pick of who runs their phones (`auto`, `nomac`, `revyl`):
    /// sent only to accounts on the iPhone's beta list, which may change it
    /// (`POST /cloud/phone/provider`). Nil for everyone else.
    let providerChoice: String?

    private enum CodingKeys: String, CodingKey { case access, creditsUsedMilli, providerChoice }

    init(access: String, creditsUsedMilli: Int? = nil, providerChoice: String? = nil) {
      self.access = access
      self.creditsUsedMilli = creditsUsedMilli
      self.providerChoice = providerChoice
    }

    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      access = try c.decode(String.self, forKey: .access)
      creditsUsedMilli = c.lenient(Int.self, forKey: .creditsUsedMilli)
      providerChoice = c.lenient(String.self, forKey: .providerChoice).flatMap { nonEmptyTrimmed($0) }
    }
  }

  /// Credits (`CloudAccountState.credits`): `hours` is one balance of
  /// credits, in thousandths (a Medium computer uses one an hour), and the
  /// ADE Cloud iPhone draws from it at `phoneMilliPerMinute` a minute.
  struct Credits: Decodable, Equatable {
    let phoneMilliPerMinute: Int
  }

  struct RecentUse: Decodable, Equatable {
    let days: Double
    let usedMilli: Double
  }

  struct Billing: Decodable, Equatable {
    /// When this period began (ms); the plan confirmation keys on it.
    let periodStart: Double?
    let periodEnd: Double
    let cancelAtPeriodEnd: Bool?
    let nextPlanId: String?
    let notice: String?
  }

  struct EarnedHours: Decodable, Equatable {
    let leftMilli: Int
    let usedThisPeriodMilli: Int?
  }

  struct FreePlan: Decodable, Equatable {
    let state: String
    let sentence: String?
    /// The free plan's GitHub rules (`CloudFreePlanGithub`); older servers leave it out.
    let github: FreePlanGithub?

    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      state = try c.decode(String.self, forKey: .state)
      sentence = c.lenient(String.self, forKey: .sentence)
      github = c.lenient(FreePlanGithub.self, forKey: .github)
    }

    private enum CodingKeys: String, CodingKey { case state, sentence, github }
  }

  /// Why the free plan has no hours under its GitHub rules: `no_github`,
  /// `too_new` (free hours start at `oldEnoughAt`, ms), `used` (that GitHub
  /// account gives another ADE account its free plan), `checking`; `ok` when
  /// nothing is held. Every field optional, so a newer server never breaks it.
  struct FreePlanGithub: Decodable, Equatable {
    let state: String?
    let oldEnoughAt: Double?
    let githubLogin: String?
    /// A card saved with no charge starts the free credits now (`too_new` only).
    let canUnlockWithCard: Bool?
  }

  /// What goes over a cheaper plan's limits (`CloudPlanCleanup`). ADE frees
  /// nothing on its own: the person picks on the desktop. `startsAt`: when a
  /// waiting cheaper plan starts (nil once it is in force, when no new
  /// computer can be made). `freeing`: ADE is freeing the person's pick now.
  struct PlanCleanup: Decodable, Equatable {
    struct Freeing: Decodable, Equatable {
      let instanceIds: [String]?
    }
    let planId: String?
    let sentence: String?
    let startsAt: Double?
    let freeing: Freeing?
  }

  /// What a cheaper plan's limits freed and kept (`CloudPlanCleanupDone`, no
  /// sentence: the phone builds it as `planCleanupDoneSentence` does).
  struct PlanCleanupDone: Decodable, Equatable {
    struct Freed: Decodable, Equatable {
      let name: String
      let branch: String?
      /// The computer held a lane, which ADE kept; nil (an older server) reads as no.
      let laneKept: Bool?
      /// False when the person chose to delete it without pushing; nil (an older server) reads as pushed.
      let pushed: Bool?
    }
    struct Kept: Decodable, Equatable {
      let name: String
    }
    let at: Double
    let planId: String
    let freed: [Freed]
    let kept: [Kept]
  }

  /// Timed wake-ups this period cancelled (`CloudTimedWakesCancelled`, no
  /// sentence: the phone builds it as `timedWakesCancelledSentence` does).
  struct TimedWakesCancelled: Decodable, Equatable {
    let at: Double
    let count: Int
    /// `out_of_hours`, or `over_plan_disk` from a server before Pricing v2.
    let reason: String
  }

  /// A computer the idle cleanup warned about, or kept because its work
  /// couldn't be saved (`CloudIdleCleanupEntry`).
  struct IdleCleanup: Decodable, Equatable {
    struct IgnoredFiles: Decodable, Equatable {
      let paths: [String]
      let more: Int
      let rebuildable: Int?
      /// Some lane couldn't be read, so there may be more than listed.
      let incomplete: Bool?
    }
    struct Held: Decodable, Equatable {
      let at: Double
      let reason: String
      /// When ADE tries again; an older server leaves it out (`deletesAt` then).
      let retryAt: Double?
      /// What ends the hold (`CloudIdleHeldKind`): the server decides it. An
      /// older server leaves it out; missing or unknown reads as `open_once`.
      let kind: String?
    }
    let instanceId: String
    let name: String?
    /// A computer a chat borrowed, as a sentence names it. An older server leaves it out.
    let borrowed: String?
    let deletesAt: Double
    let laneName: String?
    let branch: String?
    let idleDays: Int?
    /// The plan's usual days, where a big disk made this computer's fewer.
    let usualDays: Int?
    /// The big disk's size: what it holds outside the lane's folder isn't saved.
    let bigDiskGb: Double?
    /// A timer woke it or will, and on the plan that isn't use. An older server leaves it out.
    let timersDontCount: Bool?
    /// A scout's own computer: what the scout is lives in the account. An older server leaves it out.
    struct Scout: Decodable, Equatable {
      let name: String?
    }
    let scout: Scout?
    let ignoredFiles: IgnoredFiles?
    let deleteEvenIfUnsaved: Bool?
    let held: Held?

    private enum CodingKeys: String, CodingKey {
      case instanceId, name, borrowed, deletesAt, laneName, branch, idleDays, usualDays, bigDiskGb, timersDontCount, scout, ignoredFiles, deleteEvenIfUnsaved, held
    }

    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      instanceId = try c.decode(String.self, forKey: .instanceId)
      deletesAt = try c.decode(Double.self, forKey: .deletesAt)
      name = c.lenient(String.self, forKey: .name)
      borrowed = c.lenient(String.self, forKey: .borrowed)
      laneName = c.lenient(String.self, forKey: .laneName)
      branch = c.lenient(String.self, forKey: .branch)
      idleDays = c.lenient(Int.self, forKey: .idleDays)
      usualDays = c.lenient(Int.self, forKey: .usualDays)
      bigDiskGb = c.lenient(Double.self, forKey: .bigDiskGb)
      timersDontCount = c.lenient(Bool.self, forKey: .timersDontCount)
      scout = c.lenient(Scout.self, forKey: .scout)
      ignoredFiles = c.lenient(IgnoredFiles.self, forKey: .ignoredFiles)
      deleteEvenIfUnsaved = c.lenient(Bool.self, forKey: .deleteEvenIfUnsaved)
      held = c.lenient(Held.self, forKey: .held)
    }

    var displayName: String {
      if let laneName, !laneName.isEmpty { return laneName }
      if let borrowed, !borrowed.isEmpty { return borrowed }
      if let name, !name.isEmpty { return name }
      return "Computer \(instanceId.prefix(6))"
    }
  }

  /// What one plan includes. The price is in the payload but the phone never
  /// shows it (App Store rule: the iPhone app does not sell plans). `diskGb`
  /// is for older builds only and is not read.
  struct PlanFacts: Decodable, Equatable {
    /// A month's hours for the sizes bigger than Small, in thousandths of a
    /// Medium-hour. Small computers never use them.
    let includedMilli: Int
    /// How many cloud computers the plan allows, asleep or not.
    let computerLimit: Int?
    /// Extra hours past the plan are sold on it (never shown as a price).
    let extraHourCents: Double?
  }

  struct Catalog: Decodable, Equatable {
    struct Plans: Decodable, Equatable {
      let free: PlanFacts
      let paid: PlanFacts
      let plus: PlanFacts?
      let pro: PlanFacts?
      let max: PlanFacts?
    }
    struct Size: Decodable, Equatable {
      /// The size's own id (`c-4x16`), as a request's `shapeId` names it. Nil from an older server.
      let id: String?
      /// Whether an app lists it for a new computer or a change. Nil from an
      /// older server: the rows with a `tier` are the ones to list.
      let offered: Bool?
      /// Only for computers that already run at it.
      let legacy: Bool?
      let type: String
      let cpu: Int
      let memoryGb: Double
      let multiplierMilli: Int
      let tier: String?
      let label: String?
      let diskMaxGb: Double?
      /// Pricing v3: this size's ad price, in the unit of `multiplierMilli`
      /// (the full price). Nil while Pricing v3 doesn't reach the account.
      let adMultiplierMilli: Int?
    }
    /// Pricing v3: the iPhone's full and ad rate, in thousandths a minute.
    struct PhoneRates: Decodable, Equatable {
      let milliPerMinute: Int
      let adMilliPerMinute: Int
    }
    let plans: Plans
    let sizes: [Size]
    /// Pricing v3: shown credits = milli / 1000 x `creditScale`. Nil: the old unit.
    let creditScale: Int?
    let phone: PhoneRates?
    /// Pricing v3: Free's Small full rate an hour for this account, whatever
    /// the viewer's plan (the Free plan card's Small line); 0 while Small on
    /// Free is free. Nil from older servers.
    let freeSmallMilli: Int?
    /// The DAEX Cloud Mac offer; nil (or a rate of 0) shows no Mac anywhere.
    let mac: CloudMacOffer?
    /// A disk grows in steps of this many GB. Nil from an older server.
    let diskStepGb: Int?

    private enum CodingKeys: String, CodingKey { case plans, sizes, creditScale, phone, freeSmallMilli, mac, diskStepGb }

    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      plans = try c.decode(Plans.self, forKey: .plans)
      sizes = try c.decode([Size].self, forKey: .sizes)
      creditScale = try c.decodeIfPresent(Int.self, forKey: .creditScale)
      phone = try c.decodeIfPresent(PhoneRates.self, forKey: .phone)
      freeSmallMilli = try c.decodeIfPresent(Int.self, forKey: .freeSmallMilli)
      mac = c.lenient(CloudMacOffer.self, forKey: .mac).flatMap { $0.creditMilliPerMinute > 0 ? $0 : nil }
      diskStepGb = c.lenient(Int.self, forKey: .diskStepGb).flatMap { $0 > 0 ? $0 : nil }
    }
  }

  let plan: String
  /// The plan whose rules apply now (`rules`): a past_due account pays for a
  /// plan but runs on Free's until a paid invoice. Nil from an older server.
  let rules: String?
  let planId: String?
  let hours: Hours
  let extraHours: ExtraHours?
  let disk: Disk?
  let computers: Computers?
  let recentUse: RecentUse?
  let billing: Billing?
  let catalog: Catalog?
  let earnedHours: EarnedHours?
  let freePlan: FreePlan?
  let freeGithubGate: String?
  let planCleanup: PlanCleanup?
  let planCleanupDone: PlanCleanupDone?
  let timedWakesCancelled: TimedWakesCancelled?
  /// The idle cleanup's warnings; an older server sends the 30-day list's
  /// entries, which decode with only an id and a date.
  let dueForDeletion: [IdleCleanup]
  let referral: CloudPhoneReferral?
  /// `var` so a read that started before a provider pick keeps the pick (`AccountCloudStore.setPhoneProvider`).
  var phone: Phone?
  /// The iPhone's rate of the credits (`CloudBalanceWords`). Always credits:
  /// absent (an older server) reads as one credit a minute.
  let credits: Credits?
  /// Sponsored cards in this account's ADE Cloud chats (`CloudSponsoredState`).
  /// Absent while the server's switch doesn't reach the account: nothing
  /// shows. A consent answer replaces it (`AccountCloudStore.noteSponsored`).
  var sponsored: CloudSponsoredState?
  /// ADE Free Models (`CloudFreeModelsState`), on any plan and machine. Absent
  /// while the server's switch or key is off: no ADE Free Model shows. A
  /// consent answer replaces it (`AccountCloudStore.noteFreeModels`).
  var freeModels: CloudFreeModelsState?
  /// Pricing v3 (`CloudPricingState`): the ad price, what each computer and
  /// the iPhone cost now, and the ads switch. Absent while Pricing v3 doesn't
  /// reach the account (or the read came without the phone's header): every
  /// screen is today's. Only the phone's own read has it for this phone's
  /// country; a consent answer is followed by a new read.
  var pricing: CloudPricingState?
  /// Timed, routed, and sidebar sponsored card rules (`CloudSponsoredCardRules`).
  var sponsoredCards: CloudSponsoredCardRules?

  private enum CodingKeys: String, CodingKey {
    case plan, rules, planId, hours, extraHours, disk, computers, recentUse, billing, catalog
    case earnedHours, freePlan, freeGithubGate, planCleanup, planCleanupDone, timedWakesCancelled, dueForDeletion, referral, phone, credits, sponsored, freeModels, pricing, sponsoredCards
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    plan = try c.decode(String.self, forKey: .plan)
    rules = c.lenient(String.self, forKey: .rules)
    planId = c.lenient(String.self, forKey: .planId)
    hours = try c.decode(Hours.self, forKey: .hours)
    extraHours = c.lenient(ExtraHours.self, forKey: .extraHours)
    disk = c.lenient(Disk.self, forKey: .disk)
    computers = c.lenient(Computers.self, forKey: .computers)
    recentUse = c.lenient(RecentUse.self, forKey: .recentUse)
    billing = c.lenient(Billing.self, forKey: .billing)
    catalog = c.lenient(Catalog.self, forKey: .catalog)
    earnedHours = c.lenient(EarnedHours.self, forKey: .earnedHours)
    freePlan = c.lenient(FreePlan.self, forKey: .freePlan)
    freeGithubGate = c.lenient(String.self, forKey: .freeGithubGate)
    planCleanup = c.lenient(PlanCleanup.self, forKey: .planCleanup)
    planCleanupDone = c.lenient(PlanCleanupDone.self, forKey: .planCleanupDone)
    timedWakesCancelled = c.lenient(TimedWakesCancelled.self, forKey: .timedWakesCancelled)
    dueForDeletion = c.lenient([IdleCleanup].self, forKey: .dueForDeletion) ?? []
    referral = c.lenient(CloudPhoneReferral.self, forKey: .referral)
    phone = c.lenient(Phone.self, forKey: .phone)
    // A rate of 0 or less is no rate: read as absent (one credit a minute) rather than divide by it.
    credits = c.lenient(Credits.self, forKey: .credits).flatMap { $0.phoneMilliPerMinute > 0 ? $0 : nil }
    sponsored = c.lenient(CloudSponsoredState.self, forKey: .sponsored)
    freeModels = c.lenient(CloudFreeModelsState.self, forKey: .freeModels)
    pricing = c.lenient(CloudPricingState.self, forKey: .pricing)
    sponsoredCards = c.lenient(CloudSponsoredCardRules.self, forKey: .sponsoredCards)
  }

  /// The free plan's rules apply now: its holds and its pause at run-out.
  /// `rules`, else the stored plan on an older server. Not "pays nothing":
  /// that is `plan`.
  var freeRulesApply: Bool { (rules ?? plan) == "free" }

  /// The plan's computer limit (`docs/features/ade-cloud/README.md`, "Plans, credits and sizes").
  var computerLimit: Int? {
    guard let limit = computers?.limit, limit > 0 else { return nil }
    return limit
  }

  /// Every cloud computer the plan allows is taken: a new lane is refused.
  var atComputerLimit: Bool {
    guard let limit = computerLimit, let total = computers?.total else { return false }
    return total >= limit
  }

  /// The ADE Cloud iPhone is on for this account. Anything else (`off`, an
  /// older server's `soon`, no answer) shows nothing of it.
  var phoneOn: Bool { phone?.access == "on" }

  /// Out of credits for this period, as the server counts it.
  var outOfHours: Bool { hours.state == "zero" }

  /// The account counts in credits: one balance the ADE Cloud iPhone draws from too.
  var usesCredits: Bool { credits != nil }

  /// `free`, `plus`, `pro` or `max` (`cloudPlanIdOf`): a paid account of an older server is Plus.
  var currentPlanId: String {
    if plan == "free" { return "free" }
    if let planId, planId == "pro" || planId == "max" { return planId }
    return "plus"
  }
}

/// The account's invite link and what it earned (`CloudReferralSummary`).
/// The code and link are the person's own, shown to them to share; they never
/// go to analytics.
struct CloudPhoneReferral: Decodable, Equatable {
  let code: String
  let link: String
  let friendsJoined: Int
  let rewardsPaid: Int
  let rewardsLeft: Int
  let rewardLimit: Int
  let rewardMilli: Int
  let hoursEarnedMilli: Int
  /// May still enter someone's code (no referrer yet, inside the window).
  let canEnterCode: Bool
  let enterCodeUntil: Double?
  let hasReferrer: Bool
  /// `pending`, `rewarded` or `refused` once this account entered a code.
  let referredState: String?
  /// The promo code the account used; nil for none, or an older server.
  let promo: CloudPhonePromoUse?

  /// The "Have a promo code?" line shows only while the account may still add a code: one of either kind.
  var offersCodeBox: Bool { canEnterCode && !hasReferrer && promo == nil && !pastCodeDeadline }
  var pastCodeDeadline: Bool { enterCodeUntil.map { $0 <= Date().timeIntervalSince1970 * 1000 } ?? false }
}

/// The promo code an account used (`CloudPromoUse`): `pending` until the
/// account first uses DAEX Cloud, then `paid`, or `refused`.
struct CloudPhonePromoUse: Decodable, Equatable {
  let code: String
  let milli: Int
  let state: String

  /// The credits as a reward, or nil when the code can't pay. `words` gives the
  /// amount at the account's credit scale; without it the amount is left out.
  func reward(_ words: CloudBalanceWords?) -> PromoRewardWords? {
    state == "refused" ? nil : PromoRewardWords(credits: words?.number(milli), paid: state == "paid")
  }

  /// The state is part of it: a page still showing "waiting" never hides that the code paid.
  var noticeKey: String { "\(code):\(state)" }

  /// Why a refused code can't pay (`cloudPromoNotice`, adeCloud.ts).
  static let refusal = "Your computer already got free credits"
}

/// A promo code's reward in the words every surface shows (the desktop's
/// `promoRewardWords`, promoReward.ts; change both together).
struct PromoRewardWords: Equatable {
  let title: String
  /// One short line, or nil once it is paid.
  let when: String?

  /// `credits` is nil while the amount isn't known.
  init(credits: String?, paid: Bool = false) {
    let amount = credits.map { "\($0) free credits" } ?? "Free credits"
    title = paid ? "\(amount) added" : amount
    when = paid ? nil : "Added on your first cloud use"
  }
}

/// `invite_redeem`'s answer: accepted (and whether both got their hours at
/// once), or refused with the server's reason and its sentence to show.
struct CloudPhoneInviteOutcome: Decodable {
  let ok: Bool
  let rewarded: Bool?
  let referral: CloudPhoneReferral?
  let reason: String?
  let message: String?
  /// The account's credit scale, for a promo code's amount; not in the answer.
  var words: CloudBalanceWords? = nil

  private enum CodingKeys: String, CodingKey { case ok, rewarded, referral, reason, message }
}

struct CloudPhoneList: Decodable {
  let machines: [CloudPhoneMachine]
  let runningCount: Int?
  let account: CloudPhoneAccount?
}

/// The account's saved always-allow rules, as a connected computer answers them
/// (`cloud.read limits`; the name dates from when agent limits sat beside them).
struct CloudAlwaysAllowed: Decodable, Equatable {
  let alwaysAllow: [CloudAgentAlwaysAllowRule]

  private enum CodingKeys: String, CodingKey { case alwaysAllow }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    alwaysAllow = (try? c.decodeIfPresent([CloudAgentAlwaysAllowRule].self, forKey: .alwaysAllow)) ?? []
  }
}

/// Any answer: the write's own result isn't read, only that it worked.
struct CloudPhoneAck: Decodable {
  init(from decoder: Decoder) throws {}
}

@MainActor
extension SyncService {
  /// The connected machine can run the ADE Cloud page.
  var cloudSupported: Bool { supportsRemoteAction("cloud.read") }

  func cloudRead<T: Decodable>(_ action: String, args: [String: Any] = [:], as type: T.Type) async throws -> T {
    try await sendDecodableCommand(action: "cloud.read", args: ["action": action, "args": args], as: type)
  }

  /// Writes that wait on the provider (a wake, a resize restart) take longer than an ordinary command.
  func cloudWrite<T: Decodable>(_ action: String, args: [String: Any] = [:], as type: T.Type) async throws -> T {
    try await sendDecodableCommand(
      action: "cloud.write",
      args: ["action": action, "args": args],
      timeoutNanoseconds: 120 * 1_000_000_000,
      as: type
    )
  }

  /// The person's answer to an agent's size request card, and later how the
  /// change ended (`cloud.tier_request_answer`), on the CHAT's own machine:
  /// that machine marks the card answered for every surface and tells the
  /// agent. Routed by the chat (`chatCommandScope`), never the workspace owner.
  /// `moved`: the chat went with its computer to a new one, and hears it there.
  func answerCloudTierRequest(
    chatSessionId: String,
    requestId: String,
    answer: String,
    end: CloudTierRequestEnd? = nil,
    moved: CloudTierRequestMovedChat? = nil
  ) async throws {
    var args: [String: Any] = ["chatSessionId": chatSessionId, "requestId": requestId, "answer": answer]
    if let end { args.merge(end.fields) { _, field in field } }
    let movedFleetKey: String?
    if let moved {
      movedFleetKey = try await connectMovedChatComputer(moved)
    } else {
      movedFleetKey = nil
      try await wakeCloudComputerForChat(sessionId: chatSessionId)
    }
    if let botId = botChatId(for: chatSessionId) {
      let seatProjectId = botTierRequestScopeProjectId(for: botId)
      let homeFleetKey = movedFleetKey
        ?? BotsStore.shared.bot(botId).flatMap { botHomeView($0).fleetKey }
        ?? remoteChatMachineKey(sessionId: chatSessionId)
      // A scout with a project's CTO seat keeps its chat in that project; any other has no project,
      // so its home takes the answer as one of the scout's own commands.
      let ownScope = seatProjectId == Self.botsScopeProjectId
      let projectId = ownScope ? "" : seatProjectId
      let targetProjectId: String?
      if let homeFleetKey, homeFleetKey != workspaceMachineKey {
        targetProjectId = syncFleetMarkedProjectId(machineKey: homeFleetKey, projectId: projectId)
      } else {
        targetProjectId = nonEmptyTrimmed(projectId)
      }
      _ = try await sendDecodableCommand(
        action: ownScope ? "bots.toolCall" : "cloud.write",
        args: ownScope
          ? ["botId": botId, "action": "cloud.answerTierRequest", "args": args]
          : ["action": "tier_request_answer", "args": args],
        timeoutNanoseconds: 30 * 1_000_000_000,
        targetProjectId: targetProjectId,
        targetProjectRootPath: nil,
        fallbackToActiveProjectScope: false,
        keepsProjectForRuntimeAction: true,
        as: CloudPhoneAck.self
      )
      return
    }
    let scope: (projectId: String?, rootPath: String?)
    if let moved, let movedFleetKey {
      scope = (syncFleetMarkedProjectId(machineKey: movedFleetKey, projectId: moved.projectId), nonEmptyTrimmed(moved.rootPath))
    } else {
      scope = chatCommandScope(for: chatSessionId)
    }
    _ = try await sendDecodableCommand(
      action: "cloud.write",
      args: ["action": "tier_request_answer", "args": args],
      timeoutNanoseconds: 30 * 1_000_000_000,
      targetProjectId: scope.projectId,
      targetProjectRootPath: scope.rootPath,
      // A moved personal chat has no project: never the one open here.
      fallbackToActiveProjectScope: moved == nil,
      // `cloud.write` is machine-wide, but the card is read from the chat's project there.
      keepsProjectForRuntimeAction: true,
      as: CloudPhoneAck.self
    )
  }

  /// The fleet key of the new computer a chat moved to, connected (paired and woken when needed).
  private func connectMovedChatComputer(_ moved: CloudTierRequestMovedChat) async throws -> String {
    guard let machineKey = moved.machineKey(in: cloudServerInstances) else {
      throw NSError(domain: "ADE", code: 47, userInfo: [NSLocalizedDescriptionKey: "The new computer isn't connected yet."])
    }
    let fleetKey = cloudFleetKey(accountMachineKey: machineKey)
    let connected = fleetKey == workspaceMachineKey ? connectionState == .connected : machineFleet?.hasLink(fleetKey) == true
    if connected { return fleetKey }
    guard await wakeCloudComputer(fleetKey: fleetKey, reason: .userCommand) else {
      throw NSError(domain: "ADE", code: 47, userInfo: [
        NSLocalizedDescriptionKey: cloudWakeFailure(fleetKey: fleetKey) ?? "The new computer isn't connected yet.",
      ])
    }
    return fleetKey
  }

  /// The asking chat on its ADE Cloud computer; nil for a chat on none. Its
  /// `pin` is how a move's record keeps it (`requestedByChatPin`): a
  /// saved-chat pin that names that computer by its account key
  /// (`cloud-saved:<key>`), as the desktop and ADE Web read it. Whoever
  /// follows the move there tells the chat on the new computer, after the
  /// phone closes too. No pin for a chat with no project.
  func cloudTierRequestChat(sessionId: String) -> CloudTierRequestChat? {
    guard let key = chatThreadKey(for: sessionId), isCloudFleetKey(key.machineKey),
          let accountKey = cloudAccountMachineKey(fleetKey: key.machineKey).flatMap({ nonEmptyTrimmed($0) }) else { return nil }
    let botId = botChatId(for: sessionId)
    let projectId: String
    let rootPath: String
    if let botId {
      projectId = botTierRequestScopeProjectId(for: botId)
      rootPath = ""
    } else {
      switch key.scope {
      case .crossProject(let id, let root): (projectId, rootPath) = (id, root)
      case .project(let id): (projectId, rootPath) = (id, activeProjectRootPath ?? "")
      case .personal: (projectId, rootPath) = ("", "")
      }
    }
    let named = botId != nil || (nonEmptyTrimmed(projectId) != nil && nonEmptyTrimmed(rootPath) != nil)
    return CloudTierRequestChat(
      machineKey: accountKey,
      projectId: projectId,
      rootPath: rootPath,
      pin: named ? ["kind": "remote", "targetId": "cloud-saved:\(accountKey)", "projectId": projectId, "rootPath": rootPath] : nil
    )
  }

  /// Whether the account pays for ADE Cloud, or nil while that can't be read
  /// (ADE Cloud is off for the account, an older machine, no connection).
  /// One account read, no computers: the CTO's home chooser needs only the
  /// plan to word its one ADE Cloud row.
  func readCloudPlanIsPaid() async -> Bool? {
    guard cloudAvailable, cloudSupported, connectionState == .connected else { return nil }
    guard let account = try? await cloudRead("hours", as: CloudPhoneAccount.self) else { return nil }
    return account.currentPlanId != "free"
  }

  /// Whether ADE Cloud exists for this account: the connected machine's answer
  /// from the server. Off the list, on an older machine, or with no answer,
  /// it's no, and every cloud entry on the phone is gone.
  /// An answer that lands after the phone left that machine is dropped: the
  /// read the new connection starts decides.
  func refreshCloudAvailability() async {
    guard cloudSupported else {
      cloudAvailable = false
      return
    }
    let host = activeHostProfile?.hostIdentity
    let access = try? await cloudRead("access", as: CloudPhoneAccess.self)
    let enabled = access?.enabled ?? false
    guard isAttached, activeHostProfile?.hostIdentity == host else { return }
    cloudAvailable = enabled
    if let access { CloudAccessMemory.note(access.enabled) }
    // Which computers are ADE Cloud ones: their work always lists. A clear
    // "no access" empties the list; no answer keeps the saved one.
    if enabled {
      if let list = try? await cloudRead("list", as: CloudPhoneList.self),
         isAttached, activeHostProfile?.hostIdentity == host {
        setCloudMachines(list.machines)
      }
    } else if access != nil {
      setCloudMachines([])
    }
  }

  /// Wakes the cloud box behind an account machine before the phone dials
  /// it. The phone asks the account server itself. Only when it cannot reach
  /// the server does it ask a connected computer to: each one of those that
  /// does not answer costs up to two minutes. `name` is the computer's name
  /// for the failure message. A computer that lost its DAEX sign-in is refused, awake or not:
  /// nothing reaches it before "Sign in again".
  func wakeCloudMachineIfNeeded(machineKey: String?, name: String, reason: CloudWakeReason) async -> CloudWakeResult {
    guard let machineKey = syncNonEmpty(machineKey) else { return .skipped }
    cloudServerLog.notice("ADE_SYNC_TRACE cloud_wake request reason=\(reason.rawValue, privacy: .public) machine=\(machineKey.prefix(8), privacy: .public)")
    let direct = await wakeCloudMachineThroughServer(machineKey: machineKey, name: name, reason: reason, waitsForSleep: true)
    guard case .unreachable(let message) = direct else { return direct }
    // Each way is tried in turn: a computer that could not send it (an
    // older one, one whose own server call failed) leaves it to the next.
    if cloudSupported, connectionState == .connected,
       let list = try? await cloudRead("list", as: CloudPhoneList.self),
       let box = list.machines.first(where: { $0.machineKey == machineKey }) {
      if box.signedOut { return .failed(CloudMacWords.signedOutConnect) }
      if box.isAwake { return .started }
      if (try? await cloudWrite("wake", args: ["machine": box.instanceId], as: CloudPhoneAck.self)) != nil {
        noteCloudWakeRequested(accountMachineKey: machineKey)
        return .started
      }
    }
    if let fleet = machineFleet,
       let connection = fleet.liveMachineKeys.lazy
         .compactMap({ fleet.connection(for: $0) })
         .first(where: { $0.isLive && $0.supportsAction("cloud.read") && $0.supportsAction("cloud.write") }),
       let raw = try? await connection.sendCommand(
         action: "cloud.read",
         args: ["action": "list", "args": [String: Any]()],
         projectId: nil,
         projectRootPath: nil
       ),
       let list = machineConnectionDecode(raw, as: CloudPhoneList.self),
       let box = list.machines.first(where: { $0.machineKey == machineKey }) {
      if box.signedOut { return .failed(CloudMacWords.signedOutConnect) }
      if box.isAwake { return .started }
      if (try? await connection.sendCommand(
        action: "cloud.write",
        args: ["action": "wake", "args": ["machine": box.instanceId]],
        projectId: nil,
        projectRootPath: nil,
        timeoutNanoseconds: 120 * 1_000_000_000
      )) != nil {
        noteCloudWakeRequested(accountMachineKey: machineKey)
        return .started
      }
    }
    return .failed(message)
  }

  /// A computer's own word over its link that it goes to sleep (`cloud_rest`),
  /// or its hello that it is up. The account's list says the same only a few
  /// seconds later. Without this mark the phone dialed the sleeping computer
  /// over and over and said it could not be reached.
  func noteCloudRestAnnounced(fleetKey: String, goingAway: SyncHostLiveGoingAway?) {
    guard isCloudFleetKey(fleetKey),
          let accountKey = cloudAccountMachineKey(fleetKey: fleetKey)?.lowercased() else { return }
    guard goingAway?.reason == .cloudRest else {
      // It answered, so a mark from before is over. A dropped link says nothing.
      if cloudRestAnnouncedAt.removeValue(forKey: accountKey) != nil { refreshCloudServerIfStale(force: true) }
      return
    }
    guard cloudRestAnnouncedAt[accountKey] == nil else { return }
    let announcedAt = Date()
    cloudRestAnnouncedAt[accountKey] = announcedAt
    markAnnouncedCloudRests(newList: false)
    machineFleet?.cloudServerChanged()
    objectWillChange.send()
    // The announcement is good for a minute (a sleep can be called off). Then
    // the account's list decides, and a computer that stayed up is dialed.
    // A list that can't be read decides nothing: the mark stays another minute.
    Task { @MainActor [weak self] in
      while true {
        try? await Task.sleep(for: .seconds(syncHostGoingAwayExpirySeconds))
        guard let self, self.cloudRestAnnouncedAt[accountKey] == announcedAt else { return }
        self.cloudRestAnnouncedAt[accountKey] = nil
        await self.refreshCloudServerInstances()
        guard self.cloudServerLastReadFailed else { break }
        guard self.cloudRestAnnouncedAt[accountKey] == nil else { return }
        self.cloudRestAnnouncedAt[accountKey] = announcedAt
      }
      if self?.workspaceMachineKey == fleetKey { self?.workspaceMachineMayAnswer() }
    }
  }

  /// Computers that announced their sleep read `stopping` while the account's
  /// list still says running. Once the list says so itself, the mark is done:
  /// a later "running" there is a real wake. `newList` is false for the list
  /// from before the announcement, which ends no mark.
  func markAnnouncedCloudRests(newList: Bool = true) {
    let next = cloudServerInstances.map { box in
      guard let key = box.machineKey?.lowercased(), cloudRestAnnouncedAt[key] != nil else { return box }
      if newList, box.status != "running", !box.saidItRests { cloudRestAnnouncedAt[key] = nil }
      return box.goingToSleep()
    }
    if next != cloudServerInstances { cloudServerInstances = next }
  }

  /// Single wake chokepoint for a DAEX Cloud computer on this phone. Every
  /// explicit Wake/Start/Try again button, user message fallback, or user
  /// command that needs a resting cloud computer goes through here with a
  /// typed `CloudWakeReason`. Reading, browsing, focusing, or tapping cards
  /// must never call this.
  @discardableResult
  func wakeCloudComputer(
    fleetKey: String,
    reason: CloudWakeReason,
    timeout: Duration? = nil,
    notePersonStart: Bool? = nil
  ) async -> Bool {
    cloudServerLog.notice("ADE_SYNC_TRACE cloud_wake chokepoint reason=\(reason.rawValue, privacy: .public) projectLink=\(fleetKey == self.workspaceMachineKey, privacy: .public)")
    if notePersonStart ?? (reason == .userButton) {
      await cloudNotePersonStart(fleetKey: fleetKey, sync: self)
    }
    if fleetKey == workspaceMachineKey {
      if reason == .userButton {
        return await wakeWorkspaceCloudMachineForPerson(reason: reason)
      }
      return await wakeWorkspaceCloudMachineIfAsleep(reason: reason)
    }
    return await machineFleet?.connect(
      machineKey: fleetKey,
      timeout: timeout ?? cloudWakeWait(fleetKey: fleetKey),
      wake: true,
      wakeReason: reason
    ) ?? false
  }

  /// Whether `fleetKey` names a resting DAEX Cloud computer that is not live
  /// and not actively waking. Shared across `SyncService`, `MachineFleet`, and
  /// resting-row checks so all surfaces agree.
  func isCloudFleetMachineResting(_ fleetKey: String) -> Bool {
    guard isCloudFleetKey(fleetKey),
          !wakingCloudMachineKeys.contains(fleetKey),
          !(fleetKey == workspaceMachineKey && connectionState == .connected),
          machineFleet?.hasLink(fleetKey) != true
    else { return false }
    if let instance = cloudServerInstance(fleetKey: fleetKey) {
      return instance.isResting || instance.isGone
    }
    if let key = cloudAccountMachineKey(fleetKey: fleetKey)?.lowercased(), cloudRestAnnouncedAt[key] != nil { return true }
    return cloudServerReadFinished && !cloudServerLastReadFailed
  }

  /// Whether `accountMachineKey` names a DAEX Cloud computer that is currently
  /// at rest (asleep, stopped, or deleted) with no live link on this phone.
  func isCloudMachineResting(accountMachineKey: String) -> Bool {
    let key = accountMachineKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !key.isEmpty else { return false }
    let fleetKey = cloudFleetKey(accountMachineKey: key)
    if (fleetKey == workspaceMachineKey && connectionState == .connected) || machineFleet?.hasLink(fleetKey) == true { return false }
    if wakingCloudMachineKeys.contains(fleetKey) { return false }
    if let instance = cloudServerInstances.first(where: { $0.machineKey?.lowercased() == key }) {
      return instance.isResting || instance.isGone
    }
    if cloudRestAnnouncedAt[key] != nil { return true }
    if cloudSavedChats.contains(where: { $0.machineKey.lowercased() == key && $0.computer?.isDeleted == true }) {
      return true
    }
    guard cloudServerReadFinished && !cloudServerLastReadFailed else { return false }
    if isADECloudMachineKey(key) || isCloudFleetKey(fleetKey) { return true }
    if cloudSavedChats.contains(where: { $0.machineKey.lowercased() == key }) { return true }
    return false
  }

}

/// Why a DAEX Cloud computer is allowed to wake from this phone. Reading,
/// opening, browsing, or focusing never carry a wake reason.
enum CloudWakeReason: String, Equatable {
  case userMessage = "user_message"
  case userButton = "user_button"
  case userCommand = "user_command"
}

// MARK: - ADE Cloud straight from the account server

/// How a wake of an ADE Cloud computer went.
/// What the account says about a computer that changes when it comes up: its
/// last heartbeat and the addresses it published. A pairing that failed is
/// worth another try once either one moves.
struct CloudPairingSignal: Equatable {
  let lastSeenAt: Double?
  let endpoints: [AccountMachineEndpoint]

  init(_ machine: AccountMachine) {
    lastSeenAt = machine.lastSeenAt
    endpoints = machine.reachableEndpoints
  }
}

enum CloudWakeResult: Equatable {
  /// It is awake, coming up, or the start was sent.
  case started
  /// It cannot wake now; the message says why, in words for the person.
  case failed(String)
  /// The phone could not ask the account server at all; the message says so.
  case unreachable(String)
  /// Not a cloud computer, or the account changed meanwhile: nothing to say.
  case skipped
}

// The phone asks the account server itself, with its own account sign-in,
// for what a sleeping ADE Cloud computer cannot answer: the computers
// (`GET /cloud/instances`), their saved chats (`GET /cloud/chats`) and a wake
// (`POST /cloud/instances/:id/start`). The desktop uses the same routes. No
// connected computer is needed, so the work of a computer this phone never
// connected to still lists, and opening it wakes the computer.

// `CloudServerInstance`, `CloudSavedChatRow` and `CloudServerClient` live in
// `CloudServerClient.swift`.

@MainActor
extension SyncService {
  private static let cloudRosterISOFormatter = ISO8601DateFormatter()

  /// How often the phone asks the account server at most. Asked when the
  /// account's machine list loads (sign-in, the app coming back to the
  /// front), never on a timer.
  static let cloudServerReadFloor: TimeInterval = 30

  /// A client for the account server with this phone's sign-in, or nil when
  /// signed out or not configured.
  func cloudServerClient() async -> CloudServerClient? {
    guard let baseURL = AccountConfig.directoryBaseURL else { return nil }
    let account = AccountService.shared
    guard let session = await account.pairingSession() else { return nil }
    return CloudServerClient(baseURL: baseURL, token: session.token, refreshToken: {
      guard account.isPairingCommitAuthorized(session.authorization) else { return nil }
      return try? await account.freshRelaySession(expectedAuthorization: session.authorization).token
    })
  }

  /// What one machine's saved chats say about a chat a link names (reads
  /// only, no wake): the chat's saved copy, and the server's own answer about
  /// the machine's computer from the first row that names one. Up to 3 pages
  /// of 200, stopping at the chat. The cached `cloudSavedChats` may not be
  /// read yet on a cold start from a link, so this asks the server itself.
  func cloudSavedChatLookup(machineKey: String, chatId: String) async -> CloudSavedChatLookup {
    guard let client = await cloudServerClient() else { return CloudSavedChatLookup(copy: nil, computerDeleted: nil, failed: true) }
    var copy: CloudSavedChatRow?
    var computerDeleted: Bool?
    var cursor: String?
    do {
      for _ in 0..<3 {
        let page = try await client.savedChatsPage(machine: machineKey, cursor: cursor)
        for row in page.chats {
          if computerDeleted == nil, let computer = row.computer { computerDeleted = computer.isDeleted }
          if copy == nil, row.chatId == chatId { copy = row }
        }
        guard copy == nil, let next = page.nextCursor, next != cursor else { break }
        cursor = next
      }
    } catch CloudServerClient.Failure.noAccess {
      return CloudSavedChatLookup(copy: nil, computerDeleted: nil, failed: false)
    } catch {
      cloudServerLog.error("cloud_server read=chats machine failed error=\(String(describing: error), privacy: .public)")
      return CloudSavedChatLookup(copy: nil, computerDeleted: nil, failed: true)
    }
    return CloudSavedChatLookup(copy: copy, computerDeleted: computerDeleted, failed: false)
  }

  /// Forgets the last account's ADE Cloud computers and saved chats (an
  /// account change), so the next account reads its own at once.
  func clearCloudServerCache() {
    cloudServerReadTask?.cancel()
    cloudServerReadTask = nil
    cloudServerReadAt = nil
    cloudServerReadCompletedAt = nil
    bootstrappedCloudInstances = nil
    bootstrappedCloudInstancesAt = nil
    cloudJoinedKeysAsked = []
    cloudServerReadFinished = false
    cloudServerLastReadFailed = false
    cloudComputersKnown = false
    cloudServerInstances = []
    unlistedBorrowers = [:]
    unlistedBorrowersAsked = []
    cloudSavedChats = []
    cloudDeletedLaneTicks = [:]
    cloudLaneArchiveEdits = [:]
    cloudSavedChatChanges = []
    accountSessionEdits = AccountSessionEdits()
    sessionEditOrder.forget()
    cloudDeletesWaiting = [:]
    // The last account's chat launches from this phone go too.
    AccountCloudLaunchStore.shared.reset()
    // And its ADE Cloud account state, held messages and saved transcripts.
    AccountCloudStore.shared.reset()
    CloudIphoneLiveStore.shared.clear()
    WorkChatDeviceSourcesStore.shared.clearAll()
    WorkChatToolHoldsStore.shared.clearAll()
    // And its saved Git summaries, CLI and shell copies, and Linear answers.
    CloudAtRestStore.shared.reset()
    AccountLinearCache.shared.reset()
    // And its scouts (the registry is the account's).
    BotsStore.shared.reset()
    // And what it answered to Verify.
    VerifyFeedbackStore.shared.reset()
    // An account project scope is the last account's project.
    clearAccountProjectScope()
    // The last account's ADE Cloud computers and wake messages go too.
    setCloudMachines([])
    cloudAccountMachineKeys = nil
    cloudAccountKeyByFleetKey = [:]
    DeletedWorkspaceCloudComputer.left = []
    clearCloudWakeFailures()
  }

  /// Seeds fresh cloud instances returned by `GET /cloud/bootstrap` so the
  /// immediate follow-up `readCloudServer()` skips a duplicate `GET /cloud/instances`.
  func seedBootstrappedCloudInstances(
    _ instances: [CloudServerInstance]?,
    instancesError: Bool,
    owner: AccountPairingAuthorization
  ) {
    guard AccountService.shared.isPairingCommitAuthorized(owner) else { return }
    guard !instancesError, let instances else { return }
    bootstrappedCloudInstances = instances
    bootstrappedCloudInstancesAt = Date()
  }

  /// Reads the account's ADE Cloud computers and their saved chats from the
  /// account server, unless it was read in the last 30 seconds.
  func refreshCloudServerIfStale(force: Bool = false) {
    guard cloudServerReadTask == nil, AccountService.shared.isSignedIn else { return }
    let latestMark = [cloudServerReadAt, cloudServerReadCompletedAt].compactMap { $0 }.max()
    if !force, let at = latestMark, Date().timeIntervalSince(at) < Self.cloudServerReadFloor { return }
    cloudServerReadAt = Date()
    cloudServerReadTask = Task { @MainActor [weak self] in
      await self?.readCloudServer(force: force)
      // A cancelled read (an account change) leaves a newer read in place.
      if !Task.isCancelled {
        self?.cloudServerReadCompletedAt = Date()
        self?.cloudServerReadTask = nil
      }
    }
  }

  /// Reads the account's ADE Cloud computers and state now and waits for the answer (a launch's new computer, a
  /// rate the server just moved); a read already out ends first, since it may predate the change.
  func refreshCloudServerInstances() async {
    // A read already out may have started before the launch: let it end, then read again.
    await cloudServerReadTask?.value
    refreshCloudServerIfStale(force: true)
    await cloudServerReadTask?.value
  }

  /// The server deleted this lane and its saved chats: they leave the lists
  /// now, and a read that started before the delete can't bring them back.
  /// `onlyChats`: a move deleted only these saved chats (by chat id) of the
  /// lane's computer `machineKey`; the lane's other saved chats stay listed.
  func noteCloudLaneDeleted(_ laneId: String, onlyChats: Set<String>? = nil, machineKey: String? = nil) {
    cloudLaneDeleteTick &+= 1
    let gone: (CloudSavedChatRow) -> Bool
    if let onlyChats {
      for chatId in onlyChats {
        cloudDeletedLaneTicks[Self.deletedChatKey(machineKey: machineKey, chatId: chatId)] = cloudLaneDeleteTick
      }
      gone = { row in onlyChats.contains(row.chatId) && (machineKey == nil || row.machineKey == machineKey) }
    } else {
      cloudDeletedLaneTicks[laneId] = cloudLaneDeleteTick
      gone = { $0.laneId == laneId }
    }
    guard cloudSavedChats.contains(where: gone) else { return }
    cloudSavedChats.removeAll(where: gone)
    objectWillChange.send()
    resolveCloudMachineKeys()
  }

  /// Settles or unsettles a saved DAEX Cloud chat on the account server when
  /// its computer is deleted or not connected (ADE-325), without waking it.
  /// Returns `true` when handled via the account server.
  func settleSavedCloudChatIfApplicable(sessionId: String, settled: Bool) async throws -> Bool {
    // A saved CLI or shell settles as an edit: `/settle` takes chats only.
    if cloudSessionCopyRef(rowId: sessionId) != nil {
      return try await editSavedCloudSession(sessionId, .settled(settled))
    }
    if remoteChatConnection(for: sessionId)?.isLive == true { return false }
    guard let index = cloudSavedChats.firstIndex(where: { $0.chatId == sessionId }) else { return false }
    let row = cloudSavedChats[index]
    let machineKey = row.machineKey
    // If a live connected machine owns this chat right now, let the live RPC path handle it.
    // `workspaceMachineKey` is a fleet key (`machine:<device>`); the row carries the
    // account machine key, so compare through the account key.
    let computerDeleted = row.computer?.isDeleted == true
    let workspaceAccountKey = workspaceMachineKey.flatMap { cloudAccountMachineKey(fleetKey: $0) }
    let hasLiveHost = !computerDeleted
      && workspaceAccountKey?.lowercased() == machineKey.lowercased()
      && connectionState == .connected
    if hasLiveHost { return false }
    let owner = AccountService.shared.currentPairingAuthorization
    let number = sessionEditOrder.take()
    guard let client = await cloudServerClient() else { return false }
    let result = try await client.settleSavedChats(machineKey: machineKey, chatIds: [sessionId], settled: settled)
    try requireStillSignedIn(as: owner)
    if result.chatIds.contains(sessionId) {
      guard sessionEditOrder.shows(number, .settledAt, for: sessionId) else { return true }
      showOnSavedCloudChat(CloudSavedChatChange(machineKey: machineKey, chatId: sessionId, edit: .settled(settled), settledAt: result.settledAt))
      showAccountEdit(.settled(settled), for: sessionId, on: machineKey)
      objectWillChange.send()
      resolveCloudMachineKeys()
      return true
    }
    // The account named no change: already in the asked-for state, or the row
    // moved. Only an already-asked-for row is handled here; otherwise the live
    // command gets its chance rather than reporting a settle that never landed.
    let already = settled ? row.settledAt != nil : row.settledAt == nil
    if already, sessionEditOrder.shows(number, .settledAt, for: sessionId) {
      showAccountEdit(.settled(settled), for: sessionId, on: machineKey)
    }
    return already
  }

  /// The saved session a Work row names while its DAEX Cloud computer has no
  /// live link to this phone (asleep, stopped or deleted). Nil for any other row.
  func savedCloudSession(_ rowId: String) -> (accountKey: String, sessionId: String)? {
    if let copy = cloudSessionCopyRef(rowId: rowId) { return (copy.machineKey, copy.sessionId) }
    guard let key = chatThreadKey(for: rowId),
          let accountKey = savedCloudChatAccountKey(forThreadKey: key) else { return nil }
    return (accountKey, key.sessionId)
  }

  /// Why a Work row's own computer can't take a change now; nil when it can.
  /// Prefer `cloudSessionRest(for:)` when a `TerminalSessionSummary` is on hand
  /// so unrouted cross-machine rows resolve against their own machine rather
  /// than falling back to `workspaceMachineKey`.
  func cloudSessionRest(_ rowId: String) -> CloudSessionRest? {
    guard let saved = savedCloudSession(rowId) else { return nil }
    let fleetKey = cloudFleetKey(accountMachineKey: saved.accountKey)
    return fleetKey.hasPrefix(ADECloudMachine.savedFleetKeyPrefix) ? .deleted : .asleep
  }

  /// Why `session`'s own computer can't take a change now; nil when it can.
  /// Resolves against the session's own fleet key (from its namespaced lane id,
  /// active route, or workspace owner) so unrouted cross-machine or resting
  /// Cloud rows never inherit `workspaceMachineKey`.
  func cloudSessionRest(for session: TerminalSessionSummary) -> CloudSessionRest? {
    if let copy = cloudSessionCopyRef(rowId: session.id) {
      let fleetKey = cloudFleetKey(accountMachineKey: copy.machineKey)
      return fleetKey.hasPrefix(ADECloudMachine.savedFleetKeyPrefix) ? .deleted : .asleep
    }
    guard let machineKey = workParseRemoteLaneId(session.laneId)?.machineKey
      ?? remoteChatMachineKey(sessionId: session.id)
      ?? workspaceMachineKey,
      isCloudFleetKey(machineKey)
    else { return nil }
    if machineKey == workspaceMachineKey {
      guard connectionState != .connected else { return nil }
    } else if machineFleet?.connection(for: machineKey)?.isLive == true {
      return nil
    }
    guard let accountKey = cloudAccountMachineKey(fleetKey: machineKey) else { return nil }
    let fleetKey = cloudFleetKey(accountMachineKey: accountKey)
    return fleetKey.hasPrefix(ADECloudMachine.savedFleetKeyPrefix) ? .deleted : .asleep
  }

  /// Deletes, renames, pins, groups, snoozes or settles a session whose computer isn't
  /// awake, through the account: every device shows it now, and the computer
  /// does the same at its next wake. Nothing wakes here. False when the
  /// session's own computer takes the change (it is live, or not a cloud one).
  func editSavedCloudSession(_ rowId: String, _ edit: CloudSessionEdit) async throws -> Bool {
    guard let saved = savedCloudSession(rowId) else { return false }
    let owner = AccountService.shared.currentPairingAuthorization
    let number = sessionEditOrder.take()
    guard let client = await cloudServerClient() else {
      throw NSError(domain: "ADE", code: 48, userInfo: [NSLocalizedDescriptionKey: cloudSignInProblem("change this while its computer is asleep")])
    }
    let changed = try await client.editSavedSessions(machineKey: saved.accountKey, sessionIds: [saved.sessionId], edit: edit)
    try requireStillSignedIn(as: owner)
    // A delete the server found nothing for is already done.
    guard edit.isDelete || changed.contains(saved.sessionId) else {
      throw NSError(domain: "ADE", code: 49, userInfo: [NSLocalizedDescriptionKey: "\(Brand.cloudName) has no saved copy of this. Wake its computer and try again."])
    }
    guard sessionEditOrder.shows(number, edit, for: saved.sessionId) else { return true }
    showSavedCloudSessionEdit(accountKey: saved.accountKey, sessionId: saved.sessionId, edit)
    showAccountEdit(edit, for: saved.sessionId, on: saved.accountKey)
    return true
  }

  /// For an answer that came after a wait. Signed out or another account since
  /// `owner`: nothing of it may show or stay on this phone, so it throws, and
  /// the screen that asked stops there too.
  func requireStillSignedIn(as owner: AccountPairingAuthorization?) throws {
    if let owner, AccountService.shared.isPairingCommitAuthorized(owner) { return }
    throw NSError(domain: "ADE", code: 50, userInfo: [NSLocalizedDescriptionKey: "The account changed before this finished."])
  }

  /// Why this phone can't ask the account server itself. A sign-in it has but
  /// can't renew now (no connection), or is still restoring after a launch, is
  /// not a missing one.
  func cloudSignInProblem(_ purpose: String) -> String {
    let account = AccountService.shared
    let isRestoring = account.showsSignedIn && !account.isSignedIn
    return account.currentPairingAuthorization == nil && !isRestoring
      ? "Sign in to \(Brand.name) to \(purpose)."
      : "\(Brand.name) couldn't check your sign-in. Check the connection and try again."
  }

  /// The delete form of `editSavedCloudSession`. Every screen asks first when
  /// the session's computer is gone, since its saved copy is all there is.
  /// `permanent`: the person was told it can't be undone and said yes. Without
  /// it, a computer deleted in the meantime makes the account refuse.
  func deleteSavedCloudSession(_ rowId: String, permanent: Bool) async throws -> Bool {
    try await editSavedCloudSession(rowId, .deleted(permanent: permanent))
  }

  /// Shows a change the account took on this phone's saved chat now, and on a list read that is already on its way.
  private func showOnSavedCloudChat(_ change: CloudSavedChatChange) {
    cloudLaneDeleteTick &+= 1
    cloudSavedChatChanges.append((cloudLaneDeleteTick, change))
    for index in cloudSavedChats.indices { change.apply(to: &cloudSavedChats[index]) }
  }

  private func showSavedCloudSessionEdit(accountKey: String, sessionId: String, _ edit: CloudSessionEdit) {
    let settledAt = edit == .settled(true) ? Self.cloudRosterISOFormatter.string(from: Date()) : nil
    if edit.isDelete {
      // Only hide descendants that actually cascade on the account server:
      // same machineKey or deleted computers (never protected descendants on other sleeping computers).
      let liveCloudMachineKeys = Set(cloudServerInstances.compactMap { $0.machineKey?.lowercased() })
      let gone = cloudSavedChatFamily(
        sessionId,
        chats: cloudSavedChats,
        cascadeMachineKey: accountKey,
        liveMachineKeys: liveCloudMachineKeys
      )
      for id in gone { cloudDeletesWaiting[id] = CloudDeleteWaiting(accountKey: accountKey) }
      for id in gone { CloudAtRestStore.shared.updateSession(machineKey: accountKey, sessionId: id) { _ in nil } }
      noteCloudLaneDeleted("", onlyChats: gone)
    } else {
      showOnSavedCloudChat(CloudSavedChatChange(machineKey: accountKey, chatId: sessionId, edit: edit, settledAt: settledAt))
      CloudAtRestStore.shared.updateSession(machineKey: accountKey, sessionId: sessionId) { row in
        var row = row
        switch edit {
        case .title(let title): row.title = title
        case .pinned(let pinned): row.pinned = pinned
        case .snoozedUntil(let until): row.snoozedUntil = until
        case .settled: row.settledAt = settledAt
        case .workGroup(let group): row.workGroup = group
        case .deleted: return nil
        }
        return row
      }
    }
    objectWillChange.send()
    machineFleet?.cloudServerChanged()
  }

  /// The sessions deleted here while their computer rested that a list must
  /// leave out: a woken computer still lists one for the moment before it does
  /// the delete, so it stays hidden for the computer's first minute back.
  func cloudDeletesToHide(now: Date = Date()) -> Set<String> {
    for (sessionId, waiting) in cloudDeletesWaiting {
      let fleetKey = cloudFleetKey(accountMachineKey: waiting.accountKey)
      // The socket, not the presented link: a computer that slept while the app
      // was away has not answered yet, and its first minute has not begun.
      let live = fleetKey == workspaceMachineKey ? connectionState == .connected : machineFleet?.hasLink(fleetKey) == true
      guard live else { continue }
      let backSince = waiting.backSince ?? now
      cloudDeletesWaiting[sessionId] = now.timeIntervalSince(backSince) < 60
        ? CloudDeleteWaiting(accountKey: waiting.accountKey, backSince: backSince)
        : nil
    }
    return Set(cloudDeletesWaiting.keys)
  }

  /// The `cloudDeletedLaneTicks` key of one deleted saved chat; lane keys are plain lane ids.
  private static func deletedChatKey(machineKey: String?, chatId: String) -> String {
    "chat:\(machineKey ?? "")/\(chatId)"
  }

  /// The newest delete that covers the row: its lane's, or its own chat's
  /// (by machine, or with no machine). An older lane delete must not hide a
  /// newer chat delete.
  private func deletedTick(of row: CloudSavedChatRow) -> UInt64? {
    [
      row.laneId.flatMap { cloudDeletedLaneTicks[$0] },
      cloudDeletedLaneTicks[Self.deletedChatKey(machineKey: row.machineKey, chatId: row.chatId)],
      cloudDeletedLaneTicks[Self.deletedChatKey(machineKey: nil, chatId: row.chatId)],
    ].compactMap { $0 }.max()
  }

  private nonisolated static func fetchCloudInstances(client: CloudServerClient) async -> [CloudServerInstance]? {
    do {
      return try await client.instances()
    } catch CloudServerClient.Failure.noAccess {
      return []
    } catch {
      // No answer (a server with no provider, the network): the saved chats
      // still list; the last list stays for a wake.
      cloudServerLog.error("cloud_server read=instances failed error=\(String(describing: error), privacy: .public)")
      return nil
    }
  }

  private nonisolated static func fetchCloudSavedChats(client: CloudServerClient) async -> [CloudSavedChatRow]? {
    do {
      return try await client.savedChats()
    } catch CloudServerClient.Failure.noAccess {
      return []
    } catch {
      cloudServerLog.error("cloud_server read=chats failed error=\(String(describing: error), privacy: .public)")
      return nil
    }
  }

  private func noteCloudComputersKnown(_ known: Bool) {
    guard cloudComputersKnown != known else { return }
    objectWillChange.send()
    cloudComputersKnown = known
  }

  private func readCloudServer(force: Bool) async {
    guard let owner = AccountService.shared.currentPairingAuthorization,
          let client = await cloudServerClient() else {
      // Signed out there is nothing to read; signed in, the list was not read.
      // An account change cancels this read: it says nothing about the next account.
      if !Task.isCancelled, AccountService.shared.isSignedIn {
        cloudServerLastReadFailed = true
        noteCloudComputersKnown(false)
      }
      return
    }
    // Lanes deleted and chats changed after this tick are newer than this read's answer.
    let startTick = cloudLaneDeleteTick
    let instancesReadStartedAt = Date()
    let seededInstances: [CloudServerInstance]?
    if !force,
       let seeded = bootstrappedCloudInstances,
       let seededAt = bootstrappedCloudInstancesAt,
       Date().timeIntervalSince(seededAt) < 10 {
      seededInstances = seeded
      bootstrappedCloudInstances = nil
      bootstrappedCloudInstancesAt = nil
    } else {
      seededInstances = nil
      if force {
        bootstrappedCloudInstances = nil
        bootstrappedCloudInstancesAt = nil
      }
    }
    let origin = cloudProjectOrigin
    // Run all independent cloud reads in parallel (1 wave instead of 3 serial waves):
    // account state (access/account/lanesWithoutComputer), instances (when not
    // already seeded by `/cloud/bootstrap`), saved chats, and the open project's
    // at-rest overview.
    async let accountState: Void = AccountCloudStore.shared.refresh(client: client, owner: owner, force: force)
    async let instancesTask: [CloudServerInstance]? = {
      if let seededInstances { return seededInstances }
      return await Self.fetchCloudInstances(client: client)
    }()
    async let chatsTask: [CloudSavedChatRow]? = Self.fetchCloudSavedChats(client: client)
    // A lane just archived or restored is read back at once, in its own project.
    let archiveOrigins = Set(cloudLaneArchiveEdits.values.compactMap(\.origin))
    async let overviewTask: Set<String> = {
      var read = Set<String>()
      for origin in archiveOrigins.union([origin].compactMap { $0 }) {
        if await CloudAtRestStore.shared.refreshOverview(origin: origin, client: client, force: archiveOrigins.contains(origin)) { read.insert(origin) }
      }
      return read
    }()
    // Which saved chats are a scout's (`knownIdentitySessionIds`).
    async let scoutsTask: Void = BotsStore.shared.loadOnce()
    let (instances, chats, readOrigins, _, _) = await (instancesTask, chatsTask, overviewTask, accountState, scoutsTask)
    if !Task.isCancelled,
       AccountService.shared.isPairingCommitAuthorized(owner),
       let currentOrigin = cloudProjectOrigin,
       currentOrigin != origin {
      await CloudAtRestStore.shared.refreshOverview(origin: currentOrigin, client: client)
    }
    if seededInstances == nil,
       instances != nil,
       let seededAt = bootstrappedCloudInstancesAt,
       seededAt <= instancesReadStartedAt {
      bootstrappedCloudInstances = nil
      bootstrappedCloudInstancesAt = nil
    }
    // An account switch while it read: the answer is the old account's.
    guard !Task.isCancelled, AccountService.shared.isPairingCommitAuthorized(owner) else { return }
    let restingFocusedKey = workspaceMachineKey.flatMap { isCloudFleetMachineResting($0) ? $0 : nil }
    let previousReadFailed = cloudServerLastReadFailed
    let nextReadFailed = instances == nil
    cloudServerLastReadFailed = nextReadFailed
    if nextReadFailed { noteCloudComputersKnown(false) }
    if instances != nil, !cloudServerReadFinished {
      // Views that tell own computers from cloud ones read again now. A
      // failed read leaves it unset: an unknown computer is not yet the
      // person's own.
      cloudServerReadFinished = true
      objectWillChange.send()
    } else if nextReadFailed != previousReadFailed {
      objectWillChange.send()
    }
    if let instances {
      let kept = await cloudInstancesAfterList(previous: cloudServerInstances, listed: instances) { id in
        await Self.cloudOwnRead(client, instanceId: id)
      }
      guard !Task.isCancelled, AccountService.shared.isPairingCommitAuthorized(owner) else { return }
      cloudServerInstances = kept
      noteCloudComputersKnown(true)
      // Note these computers as ADE Cloud: every machine row names them "ADE Cloud".
      CloudLaneComputerLabels.noteServerInstances(cloudServerInstances)
      // The workspace cloud computer is no longer on the account server (not
      // listed, or kept as deleted after its own read): the
      // account's machine list still names it until it reads again, and that
      // read is how the phone leaves it (`resolveCloudMachineKeys`).
      if let workspaceLinkKey = workspaceMachineKey, isCloudFleetKey(workspaceLinkKey),
         cloudServerInstance(fleetKey: workspaceLinkKey)?.isGone ?? true,
         AccountService.shared.machine(forFleetKey: workspaceLinkKey) != nil,
         // Once per gone computer: a list that still names it never loops the reads.
         cloudJoinedKeysAsked.insert("gone:\(workspaceLinkKey)").inserted {
        Task { await AccountService.shared.loadMachines() }
      }
      // A computer joined the account since its machine list was read (a
      // queue's new computer for a deleted one's lane): without that list its
      // chats read as a deleted computer's. Read it again, once per computer.
      let account = AccountService.shared
      if account.machinesState == .loaded {
        let joined = cloudJoinedMachineKeys(kept, accountMachineKeys: account.machines.map(\.machineKey)).subtracting(cloudJoinedKeysAsked)
        if !joined.isEmpty {
          cloudJoinedKeysAsked.formUnion(joined)
          Task { await AccountService.shared.loadMachines() }
        }
      }
    }
    if let chats {
      cloudSavedChats = chats.filter { row in
        guard !row.isNativeSubagentCopy else { return false }
        guard let tick = deletedTick(of: row) else { return true }
        return tick <= startTick
      }
      // The deletes and changes this read started after are the server's answer now.
      cloudDeletedLaneTicks = cloudDeletedLaneTicks.filter { $0.value > startTick }
      cloudSavedChatChanges = cloudSavedChatChanges.filter { $0.tick > startTick }
      for (_, change) in cloudSavedChatChanges {
        for index in cloudSavedChats.indices { change.apply(to: &cloudSavedChats[index]) }
      }
      if let machineKey = workspaceMachineKey.flatMap({ cloudAccountMachineKey(fleetKey: $0) }) {
        showAccountChanges(
          in: cloudSavedChats,
          openMachineKey: machineKey,
          live: canSendLiveRequests(),
          resting: isCloudMachineResting(accountMachineKey: machineKey)
        )
      }
    }
    guard instances != nil || chats != nil else { return }
    if instances != nil, !AccountCloudStore.shared.lanesWithoutComputerUnread {
      dropCloudLaneArchiveEdits(readIn: readOrigins, startedAt: startTick)
    }
    readUnlistedBorrowers()
    // Every computer that saves chats is an ADE Cloud computer: its work
    // always lists. A connected computer's cloud list says the same.
    // `resolveCloudMachineKeys` adds the computers named here to the list.
    if instances?.isEmpty == true, chats?.isEmpty == true, cloudAccountMachineKeys == nil {
      setCloudMachines([])
    } else {
      resolveCloudMachineKeys()
    }
    machineFleet?.cloudServerChanged()
    updateWorkspaceMachineListing()
    // It woke somewhere else since the last list: dial it now. Only on that
    // change, so a computer that is up but does not answer is not dialed after
    // each read.
    if instances != nil, let restingFocusedKey, restingFocusedKey == workspaceMachineKey,
       !isCloudFleetMachineResting(restingFocusedKey) {
      workspaceMachineMayAnswer()
    }
    probeWorkspaceLinkIfCloudComputerRests()
    leaveDeletedWorkspaceCloudComputer()
  }

  /// Every fleet key that has left this phone's ADE Cloud computer set (a
  /// deleted computer, or one before this build). Only grows (capped): the
  /// live set drops a deleted computer, and this is how the phone still knows
  /// the workspace owner was one.
  static let seenCloudFleetKeysDefaultsKey = "ade.cloudFleetKeysSeen.v1"

  func rememberSeenCloudFleetKeys(_ keys: Set<String>) {
    guard !keys.isEmpty else { return }
    var seen = UserDefaults.standard.stringArray(forKey: Self.seenCloudFleetKeysDefaultsKey) ?? []
    let fresh = keys.subtracting(seen).sorted()
    guard !fresh.isEmpty else { return }
    seen.append(contentsOf: fresh)
    // Bounded, but never past the workspace owner: it is the one the
    // deleted-computer check needs.
    if seen.count > 500 {
      let projectLink = workspaceMachineKey.flatMap { seen.contains($0) ? $0 : nil }
      seen = Array(seen.suffix(500))
      if let projectLink, !seen.contains(projectLink) { seen.append(projectLink) }
    }
    UserDefaults.standard.set(seen, forKey: Self.seenCloudFleetKeysDefaultsKey)
  }

  /// Drops fleet keys the server shows are the person's own machines from
  /// the seen record. True when one was there.
  @discardableResult
  func forgetSeenCloudFleetKeys(_ keys: Set<String>) -> Bool {
    guard !keys.isEmpty else { return false }
    let seen = UserDefaults.standard.stringArray(forKey: Self.seenCloudFleetKeysDefaultsKey) ?? []
    let kept = seen.filter { !keys.contains($0) }
    guard kept.count != seen.count else { return false }
    UserDefaults.standard.set(kept, forKey: Self.seenCloudFleetKeysDefaultsKey)
    return true
  }

  /// The workspace owner was an ADE Cloud computer the account has since
  /// deleted: this phone saw it as one, and the account's computers no
  /// longer include it. Its cached lanes and chats belong to a computer
  /// that is gone, so they are not listed.
  var workspaceIsDeletedCloudComputer: Bool {
    guard let workspaceLinkKey = workspaceMachineKey, !cloudMachineFleetKeys.contains(workspaceLinkKey) else { return false }
    return (UserDefaults.standard.stringArray(forKey: Self.seenCloudFleetKeysDefaultsKey) ?? []).contains(workspaceLinkKey)
  }

  /// The deleted workspace computers this launch has left. Once left (and no
  /// longer linked), `forgetDeletedCloudComputerPairings` forgets that pairing
  /// too, workspace or not.
  @MainActor enum DeletedWorkspaceCloudComputer { static var left: Set<String> = [] }

  /// The project open on this phone was on an ADE Cloud computer the account
  /// has since deleted (its lane was deleted, here or on another device). A
  /// cold start restored it with its cached lanes, which read as if it were
  /// only offline: show the Hub instead, where the project opens elsewhere.
  /// Checked on every account list and cloud read, so a check that cannot
  /// tell yet (still connected, list not loaded) is simply made again. An
  /// offline computer of the person's own is never left this way (it was
  /// never an ADE Cloud computer).
  func leaveDeletedWorkspaceCloudComputer() {
    let account = AccountService.shared
    guard let workspaceLinkKey = workspaceMachineKey,
          account.machinesState == .loaded,
          account.machine(forFleetKey: workspaceLinkKey) == nil,
          workspaceIsDeletedCloudComputer
    else { return }
    // The relay can hold a deleted computer's link half-open: prove it is
    // gone first. The drop calls this again.
    if connectionState == .connected {
      probeWorkspaceLinkIfCloudComputerRests()
      return
    }
    // Once per computer per launch: a person who opens it again stays.
    guard DeletedWorkspaceCloudComputer.left.insert(workspaceLinkKey).inserted else { return }
    // Deleting one computer cannot select an unrelated checkout.
    if !projectHubPresented, activeAccountProjectId == nil { showProjectHub() }
    forgetDeletedCloudComputerPairings()
  }

  /// One computer's own read (`GET /cloud/instances/:id`): 404 is gone; no
  /// answer is unknown.
  static func cloudOwnRead(_ client: CloudServerClient, instanceId: String) async -> CloudInstanceOwnRead {
    do {
      return .found(try await client.instance(instanceId))
    } catch CloudServerClient.Failure.noAccess {
      return .gone
    } catch {
      cloudServerLog.error("cloud_server read=instance failed error=\(String(describing: error), privacy: .public)")
      return .unknown
    }
  }

  /// Wakes an ADE Cloud computer through the account server, with no other
  /// computer: finds it by its machine key and asks the server to start it.
  /// `name` is the computer's name for the failure message. `waitsForSleep`:
  /// a computer that just said it goes to sleep is started once it sleeps; a
  /// caller without it asks again each round.
  func wakeCloudMachineThroughServer(machineKey: String, name: String, reason: CloudWakeReason, waitsForSleep: Bool = false) async -> CloudWakeResult {
    cloudServerLog.notice("ADE_SYNC_TRACE cloud_wake server reason=\(reason.rawValue, privacy: .public) machine=\(machineKey.prefix(8), privacy: .public)")
    guard let client = await cloudServerClient(),
          let owner = AccountService.shared.currentPairingAuthorization
    else { return .unreachable(cloudSignInProblem("wake \(name)")) }
    var listed = false
    let previous = cloudServerInstances
    do {
      let instances = try await client.instances()
      listed = true
      // A list without it is not its delete: the earlier list's copy stays
      // until its own read answers 404 or deleted, and it wakes from there.
      let kept = await cloudInstancesAfterList(previous: previous, listed: instances) { id in
        await Self.cloudOwnRead(client, instanceId: id)
      }
      // An account change while it read: the list is the old account's.
      guard AccountService.shared.isPairingCommitAuthorized(owner) else { return .skipped }
      cloudServerInstances = kept
      var found = kept.first { $0.machineKey == machineKey }
      let justSlept = waitsForSleep && previous.contains { $0.machineKey == machineKey && $0.saidItRests }
      if justSlept, let box = found {
        let fleetKey = cloudFleetKey(accountMachineKey: machineKey)
        let isBack = { (fleetKey == self.workspaceMachineKey && self.connectionState == .connected) || self.machineFleet?.hasLink(fleetKey) == true }
        var looks = 0
        found = await cloudInstanceAfterAnnouncedSleep(box, pause: {
          looks += 1
          // A sleep that was called off opens the computer's link again: try it.
          if looks.isMultiple(of: 5) { await self.retryCloudLinkDuringFreeze(fleetKey: fleetKey, accountMachineKey: machineKey) }
          try? await Task.sleep(for: .seconds(1))
        }, isBack: isBack) { await Self.cloudOwnRead(client, instanceId: $0) }
        guard AccountService.shared.isPairingCommitAuthorized(owner) else { return .skipped }
        if isBack() { return .started }
        // Not back and not asleep: this sleep takes longer. Nothing was started,
        // and its word goes back on, so the next try waits for the sleep again.
        if found?.isAwake == true {
          noteCloudRestAnnounced(fleetKey: fleetKey, goingAway: SyncHostLiveGoingAway(reason: .cloudRest, announcedAt: Date()))
          return .failed("\(name) is still going to sleep. Try again in a few seconds.")
        }
      }
      guard let box = found else {
        return .failed("\(name) is no longer on this account's \(Brand.cloudName).")
      }
      // A wake never brings back a lost DAEX sign-in: the person signs it in again.
      if box.signedOut { return .failed(CloudMacWords.signedOutConnect) }
      if box.isAwake || box.isComingUp { return .started }
      // The server refuses a suspended computer itself.
      if box.pastDue { return .failed("\(name) can't wake: the \(Brand.cloudName) bill is past due.") }
      let startsUntil = Date().addingTimeInterval(justSlept ? 15 : 0)
      while true {
        do {
          try await client.start(instanceId: box.id, wakeReason: reason.rawValue)
          break
        } catch let startFailure as CloudServerClient.Failure {
          // Reconcile lost/timed-out wake answers (e.g. a slow wake-update) against the computer's live state.
          let retryable: Bool
          switch startFailure {
          case .transport, .server(524, _), .refused("try_again", _, _): retryable = true
          default: retryable = false
          }
          if retryable, case .found(let after) = await Self.cloudOwnRead(client, instanceId: box.id), after.isAwake || after.isComingUp {
            noteCloudWakeRequested(accountMachineKey: machineKey)
            return .started
          }
          // One that fell asleep a moment ago can refuse until that sleep is over
          // (`try_again` and its like arrive as `.server`).
          var passes = retryable
          if case .server = startFailure { passes = true }
          guard passes, Date() < startsUntil else { throw startFailure }
          try? await Task.sleep(for: .seconds(1))
          guard AccountService.shared.isPairingCommitAuthorized(owner) else { return .skipped }
        }
      }
      noteCloudWakeRequested(accountMachineKey: machineKey)
      return .started
    } catch let failure as CloudServerClient.Failure {
      switch failure {
      case .noAccess:
        // After a good list, a 404 is the computer, not the account.
        return .failed(listed
          ? "\(name) is no longer on this account's \(Brand.cloudName)."
          : "This account has no \(Brand.cloudName) access, so \(name) can't wake.")
      case .unauthorized: return .failed("\(Brand.cloudName) did not accept this sign-in. Sign in again to wake \(name).")
      // The server said no and why (blocked, out of hours, too many awake): its sentence, sanitized for iPhone.
      case .refused(let code, let message, _):
        return .failed(cloudFreeGithubHoldRefusal(code: code) ?? cloudPhoneWords(message) ?? "\(Brand.cloudName) could not wake \(name).")
      case .computerLimit(let limit): return .failed(limit.headline)
      case .inviteRefused(_, let message):
        return .failed(cloudPhoneWords(message) ?? "\(Brand.cloudName) could not wake \(name).")
      case .transport:
        // After a good list the start was asked for: another way would ask twice.
        let message = "\(Brand.cloudName) did not answer. Check the connection and try again."
        return listed ? .failed(message) : .unreachable(message)
      case .unreadable: return .failed("\(Brand.cloudName) sent an answer this app can't read.")
      case .server(let status, let message):
        return .failed(cloudPhoneWords(message) ?? "\(Brand.cloudName) could not wake \(name) (error \(status)).")
      }
    } catch {
      return .failed("\(Brand.cloudName) did not answer. Check the connection and try again.")
    }
  }

  // MARK: Rows of a computer this phone holds no link to

  /// The fleet key and name of each ADE Cloud computer with saved chats or a
  /// lane that this phone has no connection to, with the rows its saved
  /// copies give. `skip` holds the keys the fleet already lists.
  func restingCloudMachineRows(skip: Set<String>) -> [(fleetKey: String, name: String, projects: [RemoteRosterProject])] {
    // Indexed once per pass: an account with hundreds of cloud lanes must
    // not scan every list for every computer.
    var accountByKey: [String: AccountMachine] = [:]
    for machine in AccountService.shared.machines { accountByKey[machine.machineKey] = machine }
    let saved = currentCloudSavedRosters()
    var out: [(fleetKey: String, name: String, projects: [RemoteRosterProject])] = []
    for machineKey in saved.machineKeys {
      // Only an ADE Cloud computer, live or deleted. A copy that moved to one
      // of the person's own machines (a lane moved off a sleeping computer)
      // has no computer on the server (`computer: null`): its machine lists
      // its own lanes, and a machine removed from the account is not a
      // deleted ADE Cloud computer. An older server sends no field and
      // decides nothing here.
      let rows = saved.chatsByMachine[machineKey]
      guard saved.cloudKeys.contains(machineKey.lowercased())
        || rows?.allSatisfy(\.savedByNoCloudComputer) != true
      else { continue }
      let fleetKey: String
      if let machine = accountByKey[machineKey], let deviceId = nonEmptyTrimmed(machine.deviceId) {
        fleetKey = HiddenMachineStore.fleetKey(deviceId: deviceId)
        guard !HiddenMachineStore.shared.isHidden(identity: deviceId.lowercased()) else { continue }
      } else {
        // A computer that left the account (deleted): its saved chats still
        // list, read from the server, and a send continues them on a new
        // computer through the server's queue.
        guard rows?.isEmpty == false else { continue }
        fleetKey = cloudSavedFleetKey(accountMachineKey: machineKey)
      }
      guard !skip.contains(fleetKey), fleetKey != workspaceMachineKey else { continue }
      let projects = cloudSavedRosterProjects(machineKey: machineKey, from: saved)
      guard !projects.isEmpty else { continue }
      // ADE Cloud is one machine to the person: never a computer's own name.
      out.append((fleetKey, ADECloudMachine.name, projects))
    }
    return out
  }

  /// Every lane the phone lists for a repository: the open project's
  /// (when it is that repository) and each other machine's, ADE Cloud's
  /// resting lanes too. A new ADE Cloud lane picks a color none of them uses:
  /// its computer holds only that lane, so only a list of them all can tell
  /// the colors apart.
  func listedLanes(forOrigin origin: String) async -> [LaneSummary] {
    guard let identity = workRepoIdentity(originUrl: origin) else { return [] }
    let originHost = workRepoHost(originUrl: origin)
    var identities: Set<String> = [identity]
    if originHost == "github.com",
       let project = AccountProjectStore.shared.liveProjects.first(where: { accountProjectGitHubIdentities($0).contains(identity) }) {
      identities.formUnion(accountProjectGitHubIdentities(project))
    }
    var out: [LaneSummary] = []
    for machine in machineFleet?.listedMachines ?? [] {
      for project in machine.projects {
        if let projectIdentity = workRepoIdentity(originUrl: project.repoOriginUrl),
           identities.contains(projectIdentity),
           (projectIdentity == identity || workRepoHost(originUrl: project.repoOriginUrl) == originHost) {
          out.append(contentsOf: project.lanes.map { $0.asLaneSummary() })
        }
      }
    }
    if let activeProject,
       // A project DAEX hosts has no owner and name, only its address.
       let activeIdentity = workRepoIdentity(owner: activeProject.repoOwner, name: activeProject.repoName)
         ?? workRepoIdentity(originUrl: rosterProject(for: activeProject)?.repoOriginUrl),
       identities.contains(activeIdentity) {
      out.append(contentsOf: (try? await fetchLanes()) ?? [])
    }
    return out
  }

  /// The open project's cloud lanes, one row each, for a new chat on an
  /// existing cloud lane. Ids are namespaced to each lane's own computer
  /// (`workRemoteLaneId`). A cloud computer's main checkout is left out.
  func cloudLanesForActiveProject() -> [LaneSummary] {
    var seen = Set<String>()
    var out: [LaneSummary] = []
    for repo in listedRemoteReposForActiveProject() where isCloudFleetKey(repo.machineKey) {
      for lane in repo.lanes where lane.laneType != "primary" && lane.id != "saved-chats" {
        guard seen.insert(lane.id).inserted else { continue }
        var summary = lane.asLaneSummary()
        summary.id = workRemoteLaneId(machineKey: repo.machineKey, laneId: lane.id)
        out.append(summary)
      }
    }
    return out
  }

  /// Before opening a chat a launch just started: the server's list and the
  /// account's machines, both fresh. The launch made a new computer, and a
  /// machine list from before it would route the chat to a "deleted" copy.
  func readCloudForLaunchedChat() async {
    async let machines: Void = AccountService.shared.loadMachines()
    // A read already out may have started before the launch: it ends, then a new one runs.
    await refreshCloudServerInstances()
    await machines
  }

  /// The gate for a launch's new computer. The chat a cloud launch started
  /// runs on its lane's new computer, which this phone never paired, and its
  /// project copy is not in the account list read at the last foreground.
  /// So the gate reads the account again (each read started after the launch
  /// ran), pairs the computer once, keeps it in the connected set, and waits
  /// for a live link that reaches that very computer and for its roster to
  /// list the chat in the tabs' project. A launched computer is a fleet
  /// machine: it never becomes the workspace owner (`loadProfile` skips cloud
  /// pairings). Each end is a named outcome the launch page shows with a
  /// button; no wait is silent. `wake`: the person tapped Wake, so an asleep
  /// computer is woken and given the time it needs to start. `onPhase` says
  /// what the gate waits on now.
  func connectLaunchedCloudComputer(
    instanceId: String,
    chatId: String?,
    origin: String?,
    wake: Bool = false,
    wakeReason: CloudWakeReason = .userCommand,
    expectedCli: CloudCliRecovery? = nil,
    onPhase: @escaping @MainActor (CloudLaunchConnectPhase) -> Void = { _ in }
  ) async -> CloudLaunchConnectOutcome {
    onPhase(.reading)
    async let projects: Void = AccountProjectStore.shared.refresh()
    let readAnswered = await readCloudForPull()
    await projects
    guard let accountKey = cloudServerInstances.first(where: { $0.id == instanceId })?.machineKey else {
      let outcome: CloudLaunchConnectOutcome = readAnswered ? .computerGone : .accountUnread
      cloudServerLog.notice("cloud_launch connect=launched_computer outcome=\(outcome.traceName, privacy: .public)")
      return outcome
    }
    resolveCloudMachineKeys()
    let fleetKey = cloudFleetKey(accountMachineKey: accountKey)
    // A fleet key can be resolved again during the pull. Check the exact
    // instance the wake would reach before requesting any billable work.
    if let expectedCli {
      guard !Task.isCancelled, readAnswered, accountKey.lowercased() == expectedCli.machineKey,
            let instance = cloudServerInstance(fleetKey: fleetKey), instance.id == expectedCli.instanceId,
            !instance.isGone, instance.laneId == nil || instance.laneId == expectedCli.laneId,
            AccountCloudLaunchStore.shared.entries.contains(where: { $0.record?.cliRecovery == expectedCli && !$0.expired }),
            !AccountCloudLaunchStore.shared.isReplaced(expectedCli.launchId, instances: cloudServerInstances)
      else { return .accountUnread }
    }
    let launchProject = accountProject(forLaunchOrigin: origin)
    // The fleet never dials the workspace owner. A launch's computer is not
    // made the workspace owner by this build, so only a computer the person
    // workspace themselves (or that an older build promoted) gets here: its own
    // link carries it, dialed once as the person's request, with no project
    // switch and no change to the session's automatic reconnects.
    let projectLink = fleetKey == workspaceMachineKey
    guard projectLink || machineFleet != nil else { return finishLaunchGate(.notAnswering, fleetKey: fleetKey, chatId: chatId) }
    let shares = Self.otherLiveMachineShares(fleetKey: fleetKey, accountMachineKey: accountKey)
    let name = machineFleet?.machine(for: fleetKey)?.name ?? "The cloud computer"
    let waking = wake && !shares ? await beginCloudWakeIfAsleep(fleetKey: fleetKey, reason: wakeReason) : false
    defer { if waking { endCloudWake(fleetKey: fleetKey) } }
    // Signed out of DAEX: no dial can reach it.
    if wake, !waking, cloudServerInstance(fleetKey: fleetKey)?.signedOut == true, let refusal = cloudWakeFailure(fleetKey: fleetKey) {
      return finishLaunchGate(.pairingFailed(refusal), fleetKey: fleetKey, chatId: chatId)
    }
    if projectLink, !shares {
      await dialWorkspaceLinkForPerson()
    } else if !shares, let machine = machineFleet?.machine(for: fleetKey) {
      // A link that stopped retrying or asked for attention: Try again means now.
      var stuck = machine.gaveUp
      if case .needsAttention = machine.state { stuck = true }
      if stuck { machineFleet?.retry(machineKey: fleetKey) }
    }
    var paired = projectLink || hasSavedFleetPairing(fleetKey)
    var pairingFailure: String?
    let clock = ContinuousClock()
    var nextPair = clock.now
    let connectBy = clock.now.advanced(by: waking ? cloudWakeWait(fleetKey: fleetKey) : Self.launchedComputerConnectTimeout)
    var listBy: ContinuousClock.Instant?
    var lastPhase: CloudLaunchConnectPhase?
    while true {
      if Task.isCancelled { return finishLaunchGate(.cancelled, fleetKey: fleetKey, chatId: chatId) }
      var look = CloudLaunchGateLook(sharesFleetKey: shares, projectLink: projectLink, paired: paired, pairingFailure: pairingFailure)
      if projectLink {
        look.live = connectionState == .connected && workspaceMachineKey == fleetKey
        look.reachesAccountKey = look.live && routeReaches(currentAddress, accountMachineKey: accountKey)
      } else if let fleet = machineFleet {
        look.pinned = fleet.isPinned(fleetKey)
        look.live = fleet.hasLink(fleetKey)
        look.reachesAccountKey = look.live && routeReaches(fleet.connection(for: fleetKey)?.liveAddress, accountMachineKey: accountKey)
      }
      if look.live, look.reachesAccountKey, let expectedCli {
        // A retained CLI has no session yet. Wait for the live roster to
        // identify its original checkout before offering sign-in.
        let listed = cliRecoveryTarget(expectedCli) != nil
        look.chatListed = listed
        look.chatInLiveRoster = listed
        if listBy == nil { listBy = clock.now.advanced(by: Self.launchedChatListTimeout) }
      } else if look.live, look.reachesAccountKey, let chatId {
        look.chatListed = projectLink
          ? localSession(id: chatId) != nil
          : listedRemoteChat(sessionId: chatId)?.repo.machineKey == fleetKey
        // A cloud computer with no live roster yet lists the account's saved
        // rows (MachineFleet `cloudMachineProjects`); those never count.
        look.chatInLiveRoster = projectLink
          ? look.chatListed == true
          : machineFleet?.connection(for: fleetKey)?.rosterProjects.contains { $0.chats.contains { $0.id == chatId } } == true
        look.tabsShowLaunchProject = launchProject.map { project in
          projectLink
            ? activeProjectId != nil && accountProjectForActiveProject()?.id == project.id
            : activeAccountProjectForCloud?.id == project.id
        }
        look.launchProject = launchProject.map { CloudLaunchProjectRef(accountProjectId: $0.id, name: $0.name) }
        if listBy == nil { listBy = clock.now.advanced(by: Self.launchedChatListTimeout) }
      }
      let step = CloudLaunchGate.next(
        look,
        connectTimedOut: clock.now >= connectBy,
        listTimedOut: listBy.map { clock.now >= $0 } ?? false
      )
      let phase: CloudLaunchConnectPhase
      switch step {
      case .done(let outcome):
        return finishLaunchGate(outcome, fleetKey: fleetKey, chatId: chatId)
      case .pair:
        phase = .pairing
        if clock.now >= nextPair {
          nextPair = clock.now.advanced(by: .seconds(3))
          if lastPhase != phase { onPhase(phase); lastPhase = phase }
          switch await pairRestingCloudMachine(fleetKey: fleetKey, name: name, waking: waking, waitsForStart: waking) {
          case .started: paired = true
          case .failed(let message), .unreachable(let message): pairingFailure = message
          case .skipped:
            // Paired meanwhile (the project's auto-pairing), or not up yet.
            paired = hasSavedFleetPairing(fleetKey)
            if !paired { await AccountService.shared.loadMachines() }
          }
          continue
        }
      case .pin:
        machineFleet?.markConnected(machineKey: fleetKey)
        continue
      case .waitForLink:
        phase = .connecting
      case .waitForList:
        phase = .listing
      }
      if lastPhase != phase { onPhase(phase); lastPhase = phase }
      try? await Task.sleep(for: .milliseconds(250))
    }
  }

  /// The gate's last line: the outcome, and for a fleet computer what its
  /// roster held (how many projects, whether one matched the tabs' project,
  /// whether any project lists the chat).
  private func finishLaunchGate(_ outcome: CloudLaunchConnectOutcome, fleetKey: String, chatId: String?) -> CloudLaunchConnectOutcome {
    let roster = machineFleet?.connection(for: fleetKey)?.rosterProjects ?? []
    let matched = listedRemoteReposForActiveProject().contains { $0.machineKey == fleetKey }
    let anyProjectLists = chatId.map { id in roster.contains { $0.chats.contains { $0.id == id } } } ?? false
    cloudServerLog.notice("cloud_launch connect=launched_computer outcome=\(outcome.traceName, privacy: .public) projectLink=\(fleetKey == self.workspaceMachineKey, privacy: .public) roster_projects=\(roster.count, privacy: .public) tabs_project_matched=\(matched, privacy: .public) chat_in_roster=\(anyProjectLists, privacy: .public)")
    if outcome != .ready {
      CrashReporting.breadcrumb("cloud_launch", message: "connect_\(outcome.traceName)", data: [:])
    }
    return outcome
  }

  /// The account project a launch belongs to, by its origin (`host/owner/name`).
  private func accountProject(forLaunchOrigin origin: String?) -> AccountProject? {
    guard let origin = nonEmptyTrimmed(origin)?.lowercased() else { return nil }
    return AccountProjectStore.shared.liveProjects.first { "\($0.host)/\($0.owner)/\($0.name)".lowercased() == origin }
  }

  /// The person tapped Open on a launch whose chat lists in another project:
  /// the tabs open it. A computer the person workspace lists its chats from its
  /// own copy; a fleet computer's chats list in the account project's scope.
  func openProjectOfLaunchedChat(accountProjectId: String, instanceId: String) {
    guard let project = AccountProjectStore.shared.liveProjects.first(where: { $0.id == accountProjectId }) else { return }
    if let accountKey = cloudServerInstances.first(where: { $0.id == instanceId })?.machineKey,
       cloudFleetKey(accountMachineKey: accountKey) == workspaceMachineKey {
      let copyIds = Set(project.copies.filter { $0.machineKey == accountKey }.map(\.checkoutId))
      if let copy = projects.first(where: { copyIds.contains($0.id) }) {
        selectProject(copy, accountProjectId: project.id)
        return
      }
    }
    openAccountProjectScope(project.id)
  }

  /// Whether another online account machine maps to `fleetKey` (two
  /// computers that report one device id).
  private static func otherLiveMachineShares(fleetKey: String, accountMachineKey: String) -> Bool {
    AccountService.shared.machines.contains { machine in
      guard machine.online, machine.machineKey.lowercased() != accountMachineKey.lowercased(),
            let deviceId = nonEmptyTrimmed(machine.deviceId) else { return false }
      return HiddenMachineStore.fleetKey(deviceId: deviceId) == fleetKey
    }
  }

  /// Pin the login to the launch computer even if the phone is driving another machine.
  func claudeAuthHost(instanceId: String, origin: String? = nil, wake: Bool = false) async -> ProviderAccountsHost? {
    _ = await connectLaunchedCloudComputer(instanceId: instanceId, chatId: nil, origin: origin, wake: wake)
    return connectedProviderHost(instanceId: instanceId)
  }

  /// Returns the DAEX Cloud instance id when `host` targets a sleeping/disconnected
  /// DAEX Cloud computer that can be woken on an explicit user tap.
  func sleepingCloudInstanceId(for host: ProviderAccountsHost?) -> String? {
    guard host?.providerAccountsConnected != true else { return nil }
    let fleetKey: String?
    if let conn = host as? MachineConnection {
      fleetKey = conn.machineKey
    } else if host is SyncService {
      fleetKey = workspaceMachineKey
    } else {
      fleetKey = nil
    }
    guard let fleetKey, let instance = cloudServerInstance(fleetKey: fleetKey) else { return nil }
    return instance.id
  }

  /// Reuse a verified live route. Reading Settings never requests a wake.
  func connectedProviderHost(instanceId: String) -> ProviderAccountsHost? {
    guard let key = cloudServerInstances.first(where: { $0.id == instanceId })?.machineKey else { return nil }
    let fleetKey = cloudFleetKey(accountMachineKey: key)
    if workspaceMachineKey == fleetKey, routeReaches(currentAddress, accountMachineKey: key) { return self }
    guard let link = machineFleet?.connection(for: fleetKey), routeReaches(link.liveAddress, accountMachineKey: key) else { return nil }
    return link
  }

  /// Whether a link's route `address` is the computer `accountMachineKey`:
  /// a relay route names its machine key; a direct route must be an address
  /// that computer published.
  private func routeReaches(_ address: String?, accountMachineKey: String) -> Bool {
    guard let address = nonEmptyTrimmed(address) else { return false }
    let key = accountMachineKey.lowercased()
    if syncIsFullWebSocketRoute(address) {
      return syncRelayMachineKey(from: address)?.split(separator: "/").last?.lowercased() == key
    }
    guard let machine = AccountService.shared.machines.first(where: { $0.machineKey.lowercased() == key }),
          let host = syncEndpointHost(address)?.lowercased() else { return false }
    return machine.reachableEndpoints.contains { endpoint in
      guard endpoint.kind != .relay else { return false }
      return (nonEmptyTrimmed(endpoint.host) ?? endpoint.url.flatMap(syncEndpointHost))?.lowercased() == host
    }
  }

  /// How long a launch's new computer may take to answer its first connect.
  private static let launchedComputerConnectTimeout: Duration = .seconds(45)
  /// How long its roster may take to list the chat once the link is live.
  private static let launchedChatListTimeout: Duration = .seconds(15)

  /// A pull on Lanes or Work: the account's machines and ADE Cloud computers
  /// read again, so a computer made since the last look (from the web,
  /// another phone, New computer) lists in the same pull. A read already out
  /// may have started before it existed, so it ends and a new one runs. The
  /// fleet publishes on the main queue after the reads; this returns once
  /// those publishes ran. False when either read got no answer.
  func readCloudForPull() async -> Bool {
    async let machines: Void = AccountService.shared.loadMachines()
    // `startingNow`: a read already out may have started before a new project
    // copy was published; join it, then run one that starts after this pull.
    async let projects: Void = AccountProjectStore.shared.refresh(startingNow: true)
    await refreshCloudServerInstances()
    await machines
    await projects
    for _ in 0..<2 {
      await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in DispatchQueue.main.async { done.resume() } }
    }
    if case .unreachable = AccountService.shared.machinesState { return false }
    return !cloudServerLastReadFailed
  }

  /// The fleet key of a saved chat's computer that left the account: no
  /// device id names it, so its account machine key does.
  func cloudSavedFleetKey(accountMachineKey: String) -> String {
    ADECloudMachine.savedFleetKeyPrefix + accountMachineKey.lowercased()
  }

  /// The account machine key behind an ADE Cloud fleet key: the account's
  /// machine, or a computer that left the account (`cloudSavedFleetKey`).
  func cloudAccountMachineKey(fleetKey: String) -> String? {
    if fleetKey.hasPrefix(ADECloudMachine.savedFleetKeyPrefix) {
      return String(fleetKey.dropFirst(ADECloudMachine.savedFleetKeyPrefix.count))
    }
    if let machineKey = AccountService.shared.accountMachineKey(forFleetKey: fleetKey) {
      if cloudMachineFleetKeys.contains(fleetKey), cloudAccountKeyByFleetKey[fleetKey] != machineKey {
        cloudAccountKeyByFleetKey[fleetKey] = machineKey
      }
      return machineKey
    }
    return cloudAccountKeyByFleetKey[fleetKey]
  }

  /// Whether a fleet key names an ADE Cloud computer (asleep, awake or deleted).
  func isCloudFleetKey(_ fleetKey: String?) -> Bool {
    guard let fleetKey else { return false }
    return cloudMachineFleetKeys.contains(fleetKey) || fleetKey.hasPrefix(ADECloudMachine.savedFleetKeyPrefix)
  }

  /// An open chat of a deleted computer, once the computer that took its lane
  /// joined the account: the same chat on that computer (`cloudMovedSavedChat`).
  /// Nil for any other chat.
  func cloudMovedChatContext(sessionId: String, from context: WorkChatCrossProjectContext?) -> WorkChatCrossProjectContext? {
    guard let context, let fleetKey = context.machineKey,
          fleetKey.hasPrefix(ADECloudMachine.savedFleetKeyPrefix),
          let savedKey = cloudAccountMachineKey(fleetKey: fleetKey) else { return nil }
    var deviceIds: [String: String] = [:]
    for machine in AccountService.shared.machines {
      if let deviceId = nonEmptyTrimmed(machine.deviceId) { deviceIds[machine.machineKey.lowercased()] = deviceId }
    }
    guard let moved = cloudMovedSavedChat(chatId: sessionId, savedAccountKey: savedKey, chats: cloudSavedChats, deviceIdByMachineKey: deviceIds) else { return nil }
    return WorkChatCrossProjectContext(projectId: moved.projectId, projectRootPath: moved.projectRoot, displayName: context.displayName, machineKey: HiddenMachineStore.fleetKey(deviceId: moved.deviceId))
  }

  /// An open chat whose ADE Cloud computer was deleted while it showed: the
  /// same chat as Work lists it after the next read, under the computer's
  /// saved key, so the screen shows the deleted line and a send continues the
  /// chat on a new computer (then `cloudMovedChatContext` follows it there).
  func cloudDeletedChatContext(sessionId: String, fleetKey: String?, from context: WorkChatCrossProjectContext?) -> WorkChatCrossProjectContext? {
    guard let fleetKey, !fleetKey.hasPrefix(ADECloudMachine.savedFleetKeyPrefix),
          let accountKey = cloudAccountMachineKey(fleetKey: fleetKey)?.lowercased(),
          cloudAccountKeyByFleetKey[fleetKey] != nil,
          cloudComputerLeftAccount(fleetKey: fleetKey),
          let row = cloudSavedChats.first(where: { $0.chatId == sessionId && $0.machineKey.lowercased() == accountKey })
    else { return nil }
    return WorkChatCrossProjectContext(
      projectId: nonEmptyTrimmed(row.projectId) ?? context?.projectId ?? activeProjectId ?? "",
      projectRootPath: nonEmptyTrimmed(row.projectRoot) ?? context?.projectRootPath,
      displayName: context?.displayName ?? activeProject?.displayName ?? "",
      machineKey: cloudSavedFleetKey(accountMachineKey: accountKey)
    )
  }

  /// The computer a message to this account machine key's chat goes to: its
  /// own row, else (it was deleted) the live computer that took its lane.
  func cloudFollowedInstance(accountMachineKey: String) -> CloudServerInstance? {
    let key = accountMachineKey.lowercased()
    return cloudServerInstances.first { $0.machineKey?.lowercased() == key && !$0.isGone }
      ?? ADE.cloudLaneReplacementInstance(savedAccountKey: key, chats: cloudSavedChats, instances: cloudServerInstances)
  }

  /// The live computer that took over the lane of a deleted computer's saved
  /// fleet key (`ADECloudMachine.savedFleetKeyPrefix`); nil for any other key.
  func cloudLaneReplacementInstance(fleetKey: String?) -> CloudServerInstance? {
    guard let fleetKey, fleetKey.hasPrefix(ADECloudMachine.savedFleetKeyPrefix),
          let accountKey = cloudAccountMachineKey(fleetKey: fleetKey) else { return nil }
    return ADE.cloudLaneReplacementInstance(savedAccountKey: accountKey, chats: cloudSavedChats, instances: cloudServerInstances)
  }

  /// The account server's row for the computer behind a fleet key.
  func cloudServerInstance(fleetKey: String?) -> CloudServerInstance? {
    guard let fleetKey, let accountKey = cloudAccountMachineKey(fleetKey: fleetKey) else { return nil }
    return cloudServerInstances.first { $0.machineKey?.lowercased() == accountKey.lowercased() }
  }

  /// Whether an ADE Cloud computer has left the account: the server marks it
  /// gone, or the last list (a good read) leaves it out. A failed read
  /// (offline, 5xx) never makes an unlisted computer gone; it may be one made
  /// since the last good read.
  func cloudComputerLeftAccount(fleetKey: String) -> Bool {
    if let instance = cloudServerInstance(fleetKey: fleetKey) { return instance.isGone }
    return cloudServerReadFinished && !cloudServerLastReadFailed
  }

  /// The `@` menu's entity rows for a chat whose ADE Cloud computer has no live
  /// link (asleep, or deleted), or nil for every other chat. A read never wakes
  /// a computer, so nothing here asks it: the rows come from what the phone
  /// already holds, as the desktop's `chatMentionMenu` builds them while the
  /// computer rests. The computer's chats and lanes as Work lists them (its
  /// saved copies), with the same ids its own menu gives, so a sent chip
  /// resolves on the computer once it is awake; and the account's machines.
  /// Terminals are left out (their processes do not outlast a sleep), and so
  /// are PRs (the phone holds no copy of the computer's own PR rows).
  func restingCloudChatMentionRows(sessionId: String, now: Date = Date()) -> [ChatMentionSuggestionRow]? {
    guard chatSendsThroughCloudAccount(sessionId: sessionId), let key = chatThreadKey(for: sessionId) else { return nil }
    let listed = machineFleet?.machine(for: key.machineKey)?.projects ?? []
    let all = listed.isEmpty ? cloudSavedRosterProjects(fleetKey: key.machineKey) : listed
    // The chat's own project, as the computer's menu answers for it.
    let own = all.filter { project in project.chats.contains { $0.id == key.sessionId } }
    let projects = own.isEmpty ? all : own
    var rows: [ChatMentionSuggestionRow] = []
    var seen = Set<String>()
    for project in projects {
      let lanes = project.lanes.filter { lane in
        // A cloud computer's main checkout is left out, as the lane lists do;
        // "saved-chats" is this phone's own bucket, not a lane of the computer.
        lane.laneType != "primary" && lane.id != "saved-chats"
      }
      let laneNames = Dictionary(project.lanes.map { ($0.id, $0.displayName) }, uniquingKeysWith: { first, _ in first })
      for chat in project.chats where chat.id != key.sessionId && chat.archived != true && isWorkChatToolType(chat.toolType) {
        guard seen.insert("chat:\(chat.id)").inserted else { continue }
        // As the computer writes it: lane · provider · status.
        let subtitle = [laneNames[chat.laneId], chat.providerKey, chat.status.rawValue]
          .compactMap { $0.flatMap { nonEmptyTrimmed($0) } }
          .joined(separator: " · ")
        rows.append(ChatMentionSuggestionRow(
          kind: "chat",
          id: chat.id,
          title: workMentionFirstLine(chat.title) ?? workMentionFirstLine(chat.preview, max: 60) ?? "Chat \(chat.id.prefix(8))",
          subtitle: subtitle.isEmpty ? nil : subtitle,
          lastActivityAt: chat.lastActivityAt.flatMap(workActivityTimestamp).map { $0.timeIntervalSince1970 * 1000 }
        ))
      }
      for lane in lanes where seen.insert("lane:\(lane.id)").inserted {
        rows.append(ChatMentionSuggestionRow(kind: "lane", id: lane.id, title: lane.displayName, subtitle: lane.branchRef, lastActivityAt: nil))
      }
    }
    let thisMachine = cloudAccountMachineKey(fleetKey: key.machineKey)
    rows.append(contentsOf: AccountService.shared.machines.map {
      workAccountMachineMentionRow($0, thisMachineKey: thisMachine, now: now)
    })
    return rows
  }

  /// Where a resting cloud chat's saved `@` menu is: its computer's account
  /// key, its project and its lane, from the chat's saved copy. Nil for a
  /// chat with a live link, or one saved with no repository.
  func restingCloudMentionAddress(sessionId: String) -> (machineKey: String, projectKey: String, laneId: String?)? {
    guard chatSendsThroughCloudAccount(sessionId: sessionId),
          let key = chatThreadKey(for: sessionId),
          let machineKey = cloudAccountMachineKey(fleetKey: key.machineKey),
          let row = cloudSavedChats.first(where: { $0.machineKey == machineKey && $0.chatId == key.sessionId }),
          let projectKey = row.projectKey.flatMap({ nonEmptyTrimmed($0) })
    else { return nil }
    return (machineKey, projectKey, row.laneId.flatMap { nonEmptyTrimmed($0) })
  }

  /// The saved copies of one ADE Cloud computer's account-server rows as roster
  /// projects, for a connection whose own roster is still empty.
  func cloudSavedRosterProjects(fleetKey: String) -> [RemoteRosterProject] {
    // A computer that left the account lists under its saved key.
    guard let machineKey = cloudAccountMachineKey(fleetKey: fleetKey) else { return [] }
    return cloudSavedRosterProjects(machineKey: machineKey, from: currentCloudSavedRosters())
  }

  private func currentCloudSavedRosters() -> CloudSavedRosters {
    cloudSavedRosters.update(CloudSavedRosters.Inputs(
      chats: cloudSavedChats,
      archivedLaneIds: Set(accountArchivedLanes.keys),
      instances: cloudServerInstances,
      overviews: CloudAtRestStore.shared.overviews,
      scoutChatIds: knownIdentitySessionIds
    ))
    return cloudSavedRosters
  }

  private func cloudSavedRosterProjects(machineKey: String, from saved: CloudSavedRosters) -> [RemoteRosterProject] {
    if let built = saved.projectsByMachine[machineKey] { return built }
    let built = buildCloudSavedRosterProjects(
      rows: saved.chatsByMachine[machineKey] ?? [],
      box: saved.laneComputers[machineKey],
      instance: saved.computers[machineKey],
      sessions: saved.sessionsByMachine[machineKey.lowercased()] ?? [],
      scoutChatIds: saved.inputs.scoutChatIds,
      archivedLaneIds: saved.inputs.archivedLaneIds
    )
    saved.projectsByMachine[machineKey] = built
    return built
  }

  /// One roster project per repository: its lanes and its chats, as the
  /// computer last saved them. A lane computer with no saved chat still
  /// shows its lane. Rows with no repository are left out (they belong to no
  /// project's list). Everything it reads is in `CloudSavedRosters.Inputs`.
  private func buildCloudSavedRosterProjects(
    rows: [CloudSavedChatRow],
    box: CloudServerInstance?,
    instance: CloudServerInstance?,
    sessions: [CloudSessionRow],
    scoutChatIds: Set<String>,
    archivedLaneIds: Set<String>
  ) -> [RemoteRosterProject] {
    func isArchived(_ laneId: String?) -> Bool {
      laneId.map(archivedLaneIds.contains) == true
    }
    var projects: [RemoteRosterProject] = []
    var indexByOrigin: [String: Int] = [:]
    // Beside each project: the ids it lists and where each of its lanes is.
    var listedIds: [Set<String>] = []
    var laneIndexes: [[String: Int]] = []
    func projectIndex(for origin: String, projectId: String?, root: String?) -> Int {
      if let existing = indexByOrigin[origin] { return existing }
      indexByOrigin[origin] = projects.count
      listedIds.append([])
      laneIndexes.append([:])
      let name = origin.split(separator: "/").last.map(String.init) ?? origin
      projects.append(RemoteRosterProject(
        projectId: projectId ?? origin,
        rootPath: root,
        displayName: name,
        iconDataUrl: nil,
        lastOpenedAt: nil,
        booted: false,
        runningCount: 0,
        attentionCount: 0,
        lanes: [],
        chats: [],
        repoOriginUrl: origin
      ))
      return projects.count - 1
    }
    func addLane(_ lane: RemoteRosterLane, to index: Int) {
      laneIndexes[index][lane.id] = projects[index].lanes.count
      projects[index].lanes.append(lane)
    }
    // A saved chat does not say it is the CTO's or a scout's.
    for row in rows.sorted(by: { $0.updatedAt > $1.updatedAt }) where !scoutChatIds.contains(row.chatId) && !isArchived(row.laneId) {
      guard let origin = row.projectKey.flatMap({ nonEmptyTrimmed($0) })?.lowercased() else { continue }
      let entry = projectIndex(for: origin, projectId: nonEmptyTrimmed(row.projectId), root: nonEmptyTrimmed(row.projectRoot))
      let laneId = nonEmptyTrimmed(row.laneId) ?? "saved-chats"
      // The lane's color as its computer saved it with the chat (rows run newest first).
      let laneColor = laneId == "saved-chats" ? nil : row.laneColor
      if let index = laneIndexes[entry][laneId] {
        if projects[entry].lanes[index].color == nil { projects[entry].lanes[index].color = laneColor }
      } else {
        addLane(RemoteRosterLane(id: laneId, name: nonEmptyTrimmed(row.laneName) ?? "Saved chats", color: laneColor, icon: nil, laneType: "worktree", branchRef: nil), to: entry)
      }
      if listedIds[entry].insert(row.chatId).inserted {
        let activity = nonEmptyTrimmed(row.lastActivityAt)
          ?? Self.cloudRosterISOFormatter.string(from: Date(timeIntervalSince1970: row.updatedAt / 1000))
        // It waits on the person's answer, which wakes its computer. A deleted
        // computer took that card with it: the turn was stopped.
        let waiting = row.status == "waiting"
        let computerExists = row.computer?.isDeleted != true
        let computer = box ?? instance
        let computerResting = !computerExists || (computer != nil && computer?.status != "running")
        // A subagent chat files under its parent chat, as on the computer.
        let parent = nonEmptyTrimmed(row.parentChatId)
        let spawnKind = parent == nil ? nil : AgentChatSpawnKind(wireValue: row.spawnKind ?? "")
        let leadRests = row.lead != nil && (row.status != "active" || computerResting)
        projects[entry].chats.append(RemoteRosterChat(
          id: row.chatId,
          laneId: laneId,
          spawnKind: spawnKind,
          orchestrationParentSessionId: parent,
          reportingTakenOver: spawnKind == .peer ? row.reportingTakenOver : nil,
          title: nonEmptyTrimmed(row.title) ?? "Saved chat",
          provider: row.provider,
          model: row.model,
          toolType: nonEmptyTrimmed(row.toolType) ?? "claude-chat",
          status: .idle,
          pinned: row.pinned ? true : nil,
          lastActivityAt: activity,
          settledAt: nonEmptyTrimmed(row.settledAt),
          statusNote: nonEmptyTrimmed(row.statusNote),
          // As on desktop: a chat that waits on the person reads Needs you, a
          // turn its computer's sleep or delete cut reads Stopped, and a turn
          // that died on an error reads Failed.
          attentionRequestedAt: waiting && computerExists ? activity : nil,
          lastTurnFailedAt: row.status == "failed" ? activity : nil,
          workGroup: row.workGroup,
          lead: row.lead,
          stoppedForRest: row.status == "interrupted" || (row.status == "active" && computerResting) || (waiting && !computerExists) ? true : nil,
          snoozedUntil: nonEmptyTrimmed(row.snoozedUntil),
          savedSettings: row.settings,
          savedLeadLine: leadRests
            ? workLeadLineAtRest(restLine: row.restLine, statusNote: row.statusNote, asleep: computerResting && computerExists)
            : nil,
          startedAt: nonEmptyTrimmed(row.startedAt)
        ))
      }
    }
    if let box, let laneId = box.laneId, let origin = box.projectOrigin, !isArchived(laneId) {
      let entry = projectIndex(for: origin, projectId: nil, root: nil)
      if let index = laneIndexes[entry][laneId] {
        if projects[entry].lanes[index].branchRef == nil { projects[entry].lanes[index].branchRef = box.laneBranch }
        // The computer's lane name is current; a saved chat keeps the name the
        // lane had when the chat started (before a rename).
        if let current = box.laneName.flatMap({ nonEmptyTrimmed($0) }) { projects[entry].lanes[index].name = current }
      } else {
        // No saved chat yet: the color the overview's saved copies give, if the project was read.
        let laneColor = CloudAtRestStore.shared.lane(machineKey: box.machineKey, laneId: laneId)?.laneColor
        addLane(RemoteRosterLane(id: laneId, name: box.laneName ?? "Cloud lane", color: laneColor, icon: nil, laneType: "worktree", branchRef: box.laneBranch), to: entry)
      }
    }
    // The saved copies of its CLI and shell sessions: read-only rows. Their
    // ids never name a live session, so a tap opens the copy.
    for copy in sessions where !isArchived(copy.laneId) {
      guard let origin = copy.projectKey.flatMap({ nonEmptyTrimmed($0) }) else { continue }
      let entry = projectIndex(for: origin, projectId: nil, root: nil)
      let laneId = nonEmptyTrimmed(copy.laneId) ?? "saved-chats"
      let laneColor = laneId == "saved-chats" ? nil : copy.laneColor
      if let index = laneIndexes[entry][laneId] {
        if projects[entry].lanes[index].color == nil { projects[entry].lanes[index].color = laneColor }
      } else {
        addLane(RemoteRosterLane(id: laneId, name: nonEmptyTrimmed(copy.laneName) ?? "Saved chats", color: laneColor, icon: nil, laneType: "worktree", branchRef: nil), to: entry)
      }
      let rowId = cloudSessionCopyRowId(machineKey: copy.machineKey, sessionId: copy.sessionId)
      if listedIds[entry].insert(rowId).inserted {
        let parent = nonEmptyTrimmed(copy.parentChatId)
        let spawnKind = parent == nil ? nil : AgentChatSpawnKind(wireValue: copy.spawnKind ?? "")
        projects[entry].chats.append(RemoteRosterChat(
          id: rowId,
          laneId: laneId,
          chatSessionId: nonEmptyTrimmed(copy.chatSessionId),
          spawnKind: spawnKind,
          orchestrationParentSessionId: parent,
          // A CLI session has no takeover of its own.
          reportingTakenOver: spawnKind == .peer ? false : nil,
          title: nonEmptyTrimmed(copy.title) ?? (copy.isShell ? "Shell" : "CLI session"),
          provider: nil,
          model: nil,
          toolType: copy.isShell ? "shell" : (nonEmptyTrimmed(copy.toolType) ?? "cli"),
          status: copy.status == "running" ? .idle : .ended,
          pinned: copy.pinned ? true : nil,
          lastActivityAt: nonEmptyTrimmed(copy.lastActivityAt)
            ?? Self.cloudRosterISOFormatter.string(from: Date(timeIntervalSince1970: copy.updatedAt / 1000)),
          settledAt: nonEmptyTrimmed(copy.settledAt),
          workGroup: copy.workGroup,
          snoozedUntil: nonEmptyTrimmed(copy.snoozedUntil)
        ))
      }
    }
    return projects
  }

  /// Opens a link to an ADE Cloud computer this phone never paired: wakes it
  /// through the account server, waits for the account to list it online,
  /// then pairs it next to the workspace owner (the workspace owner is never touched).
  /// `.skipped` when it is not one or the account changed meanwhile.
  ///
  /// `waking` says the phone just asked the computer to start. Its last
  /// heartbeat from before it slept can still read "online" for a while, and
  /// its ADE answers only once it is up, so a failed pairing is tried again
  /// (after a new heartbeat, a new address, or 15 s) until the wake time ends.
  /// `waitsForStart: false` (a read: connect, never wake) pairs only a
  /// computer the account lists online now, and else answers `.skipped`.
  func pairRestingCloudMachine(fleetKey: String, name: String, waking: Bool = false, waitsForStart: Bool = true) async -> CloudWakeResult {
    guard machineFleet?.connection(for: fleetKey) == nil,
          let accountKey = AccountService.shared.machine(forFleetKey: fleetKey)?.machineKey,
          cloudMachineFleetKeys.contains(fleetKey),
          let owner = AccountService.shared.currentPairingAuthorization
    else { return .skipped }
    func current() -> AccountMachine? {
      AccountService.shared.machines.first { $0.machineKey == accountKey }
    }
    let clock = ContinuousClock()
    let wakeWait = cloudWakeWait(fleetKey: fleetKey)
    let deadline = clock.now.advanced(by: wakeWait)
    // The computer runs, so this phone's list is from before its wake: read it once.
    if !waitsForStart, current()?.online != true, cloudServerInstance(fleetKey: fleetKey)?.isAwake == true {
      await AccountService.shared.loadMachines()
    }
    var lastFailure: String?
    var lastAttempt: (at: ContinuousClock.Instant, signal: CloudPairingSignal)?
    while !Task.isCancelled {
      guard AccountService.shared.isPairingCommitAuthorized(owner) else { return .skipped }
      // A read: a computer that is not up has nothing to pair with. Waiting
      // here would read the account every 3 s and end in a false failure.
      if !waitsForStart, current()?.online != true { return .skipped }
      if let machine = current(), machine.online {
        let signal = CloudPairingSignal(machine)
        let due = lastAttempt.map { attempt in
          attempt.signal != signal || clock.now >= attempt.at.advanced(by: .seconds(15))
        } ?? true
        if due {
          lastAttempt = (clock.now, signal)
          cloudServerLog.notice("ADE_SYNC_TRACE cloud_pair attempt waking=\(waking) endpoints=\(machine.reachableEndpoints.count)")
          // The caller adds it to the connected set, after it checked that no
          // newer choice was made during the wait.
          switch await pairAccountMachineAlongside(machine, authorization: owner, keepConnected: false) {
          case .success: return .started
          case .failure(let failure):
            lastFailure = failure.message
            cloudServerLog.notice("ADE_SYNC_TRACE cloud_pair failed reason=\(failure.message, privacy: .public)")
          }
          // Not woken by this open: the computer was up, so its answer stands.
          if !waking { break }
        }
      }
      guard clock.now < deadline, !Task.isCancelled else { break }
      try? await Task.sleep(for: .seconds(3))
      await AccountService.shared.loadMachines()
    }
    guard !Task.isCancelled, AccountService.shared.isPairingCommitAuthorized(owner) else { return .skipped }
    // A computer that is still starting is not a network problem on the
    // phone: say it did not answer, never the local-network advice.
    if waking || lastFailure == nil {
      return .failed(Self.cloudWakeTimeoutMessage(name: name, wait: wakeWait))
    }
    return .failed(lastFailure ?? "\(name) did not answer. Try again.")
  }
}

@MainActor
extension SyncService {
  /// Whether the account has a computer of the person's own: an account
  /// machine that is not one of the account's ADE Cloud computers. A chat
  /// on ADE Cloud from the phone is offered without one.
  func accountHasOwnComputer(_ machines: [AccountMachine]) -> Bool {
    let cloudKeys = adeCloudMachineKeys
    return machines.contains { !cloudKeys.contains($0.machineKey.lowercased()) }
  }

  /// Whether a machine key is one of the account's ADE Cloud computers.
  func isADECloudMachineKey(_ key: String?) -> Bool {
    guard let key, !key.isEmpty else { return false }
    return adeCloudMachineKeys.contains(key.lowercased())
  }

  private var adeCloudMachineKeys: Set<String> {
    var cloudKeys = Set(cloudServerInstances.compactMap { $0.machineKey?.lowercased() })
    for key in cloudAccountMachineKeys ?? [] { cloudKeys.insert(key.lowercased()) }
    return cloudKeys
  }
}

// MARK: - Launch gate

/// What the launch gate waits on now: the launch page's progress line.
enum CloudLaunchConnectPhase: Equatable {
  case reading
  case pairing
  case connecting
  case listing
}

/// The account project a launch's chat belongs to, for the page's Open.
struct CloudLaunchProjectRef: Equatable {
  let accountProjectId: String
  let name: String
}

/// How connecting a launch's new computer ended
/// (`SyncService.connectLaunchedCloudComputer`). Each one but `ready` is a
/// message and a button on the launch page.
enum CloudLaunchConnectOutcome: Equatable {
  /// The link reaches the computer and Work lists the chat (a lane launch:
  /// the link reaches it).
  case ready
  /// The account's computers could not be read, and the last list does not have it.
  case accountUnread
  /// The account's computers were read without it: it was deleted.
  case computerGone
  /// Another live computer shares its id, or the link reached another computer.
  case answersAsAnother
  case pairingFailed(String)
  /// No live link in time, or the computer rests.
  case notAnswering
  /// Live, and the chat did not list in time.
  case notListed
  /// Live, and the tabs show another project than the chat's.
  case otherProject(CloudLaunchProjectRef)
  /// The open was cancelled (the person left the page).
  case cancelled

  var traceName: String {
    switch self {
    case .ready: "ready"
    case .accountUnread: "account_unread"
    case .computerGone: "computer_gone"
    case .answersAsAnother: "answers_as_another"
    case .pairingFailed: "pairing_failed"
    case .notAnswering: "not_answering"
    case .notListed: "not_listed"
    case .otherProject: "other_project"
    case .cancelled: "cancelled"
    }
  }
}

/// One look at what the launch gate waits on.
struct CloudLaunchGateLook: Equatable {
  /// Another live account machine maps to the same fleet key.
  var sharesFleetKey = false
  /// The computer is the workspace owner: its own link carries it, with no pairing or pin.
  var projectLink = false
  /// A saved pairing for the fleet key.
  var paired = false
  var pairingFailure: String?
  /// In the kept-connected set.
  var pinned = false
  var live = false
  /// The live link's route is the launch's own computer.
  var reachesAccountKey = false
  /// Whether Work lists the chat in the tabs' project; nil for a lane launch
  /// (no chat to list). Read once the link reaches the computer.
  var chatListed: Bool?
  /// The computer's live roster has the chat (not only the account's saved
  /// rows that stand in before it arrives); the workspace owner's open
  /// project has it.
  var chatInLiveRoster = false
  /// Whether the tabs show the chat's project; nil when the chat's project is not known.
  var tabsShowLaunchProject: Bool?
  var launchProject: CloudLaunchProjectRef?
}

enum CloudLaunchGateStep: Equatable {
  case pair
  case pin
  case waitForLink
  case waitForList
  case done(CloudLaunchConnectOutcome)
}

/// The launch gate's decision: what to do after one look. "Ready" needs a
/// saved pairing, a pin, a live link that reaches the launch's computer and
/// the chat listed in the tabs' project from the computer's live roster, in
/// that order; live never counts while the pairing failed, and the saved rows
/// that stand in for a cloud computer's roster never count as listed.
enum CloudLaunchGate {
  static func next(_ look: CloudLaunchGateLook, connectTimedOut: Bool, listTimedOut: Bool) -> CloudLaunchGateStep {
    if look.sharesFleetKey { return .done(.answersAsAnother) }
    if !look.projectLink {
      if let failure = look.pairingFailure { return .done(.pairingFailed(failure)) }
      if !look.paired { return connectTimedOut ? .done(.notAnswering) : .pair }
      if !look.pinned { return .pin }
    }
    if !look.live { return connectTimedOut ? .done(.notAnswering) : .waitForLink }
    if !look.reachesAccountKey { return .done(.answersAsAnother) }
    guard let listed = look.chatListed else { return .done(.ready) }
    if listed, look.chatInLiveRoster { return .done(.ready) }
    if look.tabsShowLaunchProject == false, let project = look.launchProject { return .done(.otherProject(project)) }
    return listTimedOut ? .done(.notListed) : .waitForList
  }
}

/// Why a DAEX Cloud session's own computer can't take a change now.
enum CloudSessionRest {
  /// Not connected here: it wakes, and does then what was asked meanwhile.
  case asleep
  /// Gone: only the saved copy is left.
  case deleted
}

/// A chat in no list here that owns a borrowed computer, or a parent of one, and the computer that answered for it.
struct UnlistedBorrower: Equatable {
  let machineKey: String
  /// Every project of that computer that has the chat: more than one when the project has another copy there.
  let projectIds: Set<String>
  let chat: AgentChatSessionSummary
}

/// One read of such a chat, in one project of one computer.
struct UnlistedBorrowerAsk: Hashable {
  let chatId: String
  let machineKey: String
  let projectId: String
}

/// A session deleted while its computer rested.
struct CloudDeleteWaiting: Equatable {
  let accountKey: String
  /// When this phone first saw the computer back.
  var backSince: Date? = nil
}

/// A saved chat and every saved subagent below it: a delete takes them all, as on its computer.
func cloudSavedChatFamily(
  _ chatId: String,
  chats: [CloudSavedChatRow],
  cascadeMachineKey: String? = nil,
  liveMachineKeys: Set<String>? = nil
) -> Set<String> {
  // Traverse the complete descendant graph first (matching account-directory
  // `withSubagents`), then omit only descendants protected on other existing
  // cloud computers so grandchildren back on the deleting or a gone computer
  // are still included.
  var allDescendants: Set<String> = [chatId]
  var grew = true
  while grew {
    grew = false
    for row in chats where row.spawnKind == "subagent" || row.spawnKind == "native_subagent" {
      if let parent = row.parentChatId, allDescendants.contains(parent), allDescendants.insert(row.chatId).inserted {
        grew = true
      }
    }
  }
  guard let normalizedOrigin = cascadeMachineKey?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
        let liveMachineKeys
  else {
    return allDescendants
  }
  var unprotectedIds: Set<String> = [chatId]
  for row in chats where row.chatId != chatId && allDescendants.contains(row.chatId) {
    let rowMachine = row.machineKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if rowMachine == normalizedOrigin || !liveMachineKeys.contains(rowMachine) {
      unprotectedIds.insert(row.chatId)
    }
  }
  return unprotectedIds
}

/// The saved copies of every chat under `chatId` (the chats it started, and
/// those they started): the newest of each project first, since the server also
/// looks in a project's other chats for a proof, then the rest.
/// The desktop's `savedHelperCopies` (`savedChatHelpers.ts`).
func cloudSavedHelperCopies(_ chatId: String, chats: [CloudSavedChatRow]) -> [CloudSavedChatRow] {
  let childrenOf = Dictionary(grouping: chats) { workParentChatRowId($0.parentChatId) ?? "" }
  var seen: Set<String> = [chatId]
  var next = [chatId]
  var found: [CloudSavedChatRow] = []
  while let id = next.popLast() {
    for row in childrenOf[id] ?? [] where row.chatId != chatId {
      // A chat that moved can have a copy under two computers: both are asked.
      if seen.insert(row.chatId).inserted { next.append(row.chatId) }
      // A native subagent files its proof in its parent's chat.
      if !row.isNativeSubagentCopy { found.append(row) }
    }
  }
  found.sort { $0.updatedAt > $1.updatedAt }
  var projects = Set<String>()
  var first: [CloudSavedChatRow] = []
  var rest: [CloudSavedChatRow] = []
  for row in found {
    if projects.insert(row.projectKey ?? "").inserted { first.append(row) } else { rest.append(row) }
  }
  return first + rest
}

extension SyncService {
  /// Live borrowed runners, keeping only the current generation for each owner and OS.
  var liveBorrowedInstances: [CloudServerInstance] {
    cloudCurrentRunnerInstances(cloudServerInstances)
      .filter { $0.isBorrowed && !$0.isGone && $0.status != "deleting" }
  }

  private func sortedBorrowedInstances(_ instances: [CloudServerInstance]) -> [CloudServerInstance] {
    instances.sorted { lhs, rhs in
      let lp = lhs.isAwake ? 0 : (lhs.isComingUp ? 1 : 2)
      let rp = rhs.isAwake ? 0 : (rhs.isComingUp ? 1 : 2)
      if lp != rp { return lp < rp }
      if lhs.isMac != rhs.isMac { return !lhs.isMac }
      return lhs.id < rhs.id
    }
  }

  private func uniqueBorrowedInstances(_ instances: [CloudServerInstance]) -> [CloudServerInstance] {
    var seen = Set<String>()
    return sortedBorrowedInstances(instances.filter { seen.insert($0.id).inserted })
  }

  /// The live DAEX Cloud runners this chat or lane may use, awake ones first.
  /// Legacy rows belong to one chat (`runnerChatId`); lane-owned rows belong to
  /// the lane (`runnerLaneId`) and are never matched to a personal chat or by a chat id.
  func cloudBorrowedInstances(forChatId chatId: String?, laneId: String? = nil, personalChat: Bool = false) -> [CloudServerInstance] {
    guard nonEmptyTrimmed(chatId) != nil || (!personalChat && cloudPlainLaneId(laneId) != nil) else { return [] }
    let matching = liveBorrowedInstances.filter {
      cloudRunnerIsOwned(by: $0, chatId: chatId, laneId: laneId, personalChat: personalChat)
    }
    return sortedBorrowedInstances(matching)
  }

  /// Live runners borrowed by a lane itself (`runnerLaneId`), regardless of which chat or CLI started one.
  private func laneBorrowedInstances(matching plainLaneId: String) -> [CloudServerInstance] {
    liveBorrowedInstances.filter { cloudPlainLaneId($0.runnerLaneId) == plainLaneId }
  }

  /// The one active runner that may carry this session's ad proof or cards (Pricing v3).
  /// Caller handles a chat's own cloud computer first; this only chooses among borrowed runners.
  func cloudActiveRunner(
    forChatId chatId: String?,
    laneId: String?,
    personalChat: Bool,
    recentWork: [AgentChatRemoteWorkUse] = [],
    ownCloudInstanceId: String? = nil
  ) -> CloudServerInstance? {
    cloudActiveRunnerForSession(
      instances: cloudServerInstances,
      chatId: chatId,
      laneId: laneId,
      personalChat: personalChat,
      recentWork: recentWork,
      ownCloudInstanceId: ownCloudInstanceId
    )
  }

  /// The live DAEX Cloud computers that go when `chatIds` are deleted: a delete
  /// takes their side chats and subagents too, and what those borrowed.
  /// A thread released from its parent stays. `lanes`: the lanes that go, by
  /// their own ids, on the computer `fleetKey`; a subagent in another lane
  /// stays. `wholeComputer`: that computer goes too, with every lane on it.
  /// `staying`: chats that stay whoever their parent is.
  /// `keepsSubagents`: a Lead that keeps its threads, or a scout, whose
  /// chats in projects stay: only its side chat goes.
  func cloudBorrowedInstances(
    deletingChats chatIds: Set<String>,
    inLanes lanes: Set<String>? = nil,
    on fleetKey: String? = nil,
    wholeComputer: Bool = false,
    staying: Set<String> = [],
    keepsSubagents: Bool = false
  ) -> [CloudServerInstance] {
    let borrowed = liveBorrowedInstances
    guard !borrowed.isEmpty, !chatIds.isEmpty else { return [] }
    let family = chatIdsDeletedWith(chatIds, inLanes: lanes, on: fleetKey, wholeComputer: wholeComputer, staying: staying, keepsSubagents: keepsSubagents)
    // Deleting or moving any single chat leaves a lane-owned runner intact; only legacy chat runners follow their chat.
    return borrowed.filter { $0.runnerLaneId == nil && $0.runnerChatId.map(family.contains) == true }
  }

  /// `chatIds` with every side chat and subagent under them that this phone knows, those in another lane left out when `lanes` go.
  /// A chat's live row says whose subagent it is: an older copy still names the parent of a thread that was released.
  private func chatIdsDeletedWith(
    _ chatIds: Set<String>, inLanes lanes: Set<String>?, on fleetKey: String?, wholeComputer: Bool, staying: Set<String>, keepsSubagents: Bool
  ) -> Set<String> {
    let onCloud = isCloudFleetKey(fleetKey)
    var children: [String: Set<String>] = [:]
    var placed = Set<String>()
    func link(_ parent: String?, _ child: String?) {
      guard let parent = nonEmptyTrimmed(parent), let child = nonEmptyTrimmed(child) else { return }
      children[parent, default: []].insert(child)
    }
    /// In a lane that stays: another one, or on another computer, where a lane can have the same id.
    func stays(_ lane: String?, on machineKey: () -> String?) -> Bool {
      guard let lanes else { return false }
      let lane = nonEmptyTrimmed(lane)
      let remote = lane.flatMap(workParseRemoteLaneId)
      let inAnotherLane = lane.map { !lanes.contains(remote?.laneId ?? $0) } ?? false
      if inAnotherLane, !wholeComputer || fleetKey == nil { return true }
      // Another lane goes only when it is known to be on the computer that goes.
      guard let fleetKey, let chatComputer = remote?.machineKey ?? machineKey() else { return inAnotherLane }
      guard chatComputer != fleetKey else { return false }
      if inAnotherLane { return true }
      // A cloud lane keeps its id when it gets another computer, and its delete takes the chats saved from each.
      return !onCloud || !isCloudFleetKey(chatComputer)
    }
    /// `isSubagent` nil: this row doesn't say (an older computer), so the next one does.
    func place(_ child: String, under parent: String?, lane: String?, on machineKey: @autoclosure () -> String?, isSubagent: Bool?) {
      guard let isSubagent, placed.insert(child).inserted, isSubagent, !keepsSubagents, !stays(lane, on: machineKey) else { return }
      link(workParentChatRowId(parent), child)
    }
    func placeRow(_ chat: RemoteRosterChat, on machineKey: String?) {
      place(chat.id, under: chat.orchestrationParentSessionId, lane: chat.laneId, on: machineKey, isSubagent: chat.spawnKind.map { $0 == .subagent })
      link(chat.id, chat.sideChatSessionId)
    }
    func placeSummary(_ chat: AgentChatSessionSummary, on machineKey: @autoclosure () -> String?) {
      place(chat.sessionId, under: chat.orchestrationParentSessionId, lane: chat.laneId, on: machineKey(), isSubagent: chat.spawnKind.map { $0 == .subagent })
      link(chat.sideChatParentSessionId, chat.sessionId)
      link(chat.sessionId, chat.sideChatSessionId)
    }
    // The computer they go from speaks first: another one can hold a copy of the same project, with the same chats.
    let own: Set<String> = fleetKey.map { [$0] } ?? Set(chatIds.compactMap(cachedChatMachineKey))
    func isOwn(_ machineKey: String?) -> Bool { machineKey.map(own.contains) == true }
    var lists: [(machineKey: String?, projects: [RemoteRosterProject])] = [(workspaceMachineKey, rosterProjectsIncludingOlderChats)]
    lists += (machineFleet?.machines ?? []).map { (machineKey: $0.machineKey, projects: $0.projects) }
    for (machineKey, projects) in lists.filter({ isOwn($0.machineKey) }) + lists.filter({ !isOwn($0.machineKey) }) {
      for project in projects { project.chats.forEach { placeRow($0, on: machineKey) } }
    }
    personalChatSessions.forEach { placeSummary($0, on: workspaceMachineKey) }
    // What this phone opened once can be old; what was read since (`unlistedBorrowers`) goes before it.
    for (id, chat) in chatSummaryCache where unlistedBorrowers[id] == nil || cachedChatMachineKey(id) != nil { placeSummary(chat, on: cachedChatMachineKey(id)) }
    unlistedBorrowers.values.forEach { placeSummary($0.chat, on: $0.machineKey) }
    for row in cloudSavedChats {
      place(row.chatId, under: row.parentChatId, lane: row.laneId, on: cloudFleetKey(accountMachineKey: row.machineKey), isSubagent: row.spawnKind == "subagent" || row.isNativeSubagentCopy)
    }

    var family = chatIds
    var next = Array(chatIds)
    while let id = next.popLast() {
      for child in children[id] ?? [] where !staying.contains(child) && family.insert(child).inserted { next.append(child) }
    }
    return family
  }

  /// The computer of a chat this phone opened; nil when nothing here says it any more.
  private func cachedChatMachineKey(_ chatId: String) -> String? {
    remoteChatMachineKey(sessionId: chatId) ?? (localSession(id: chatId) == nil ? nil : workspaceMachineKey)
  }

  private func parents(of chat: AgentChatSessionSummary) -> Set<String> {
    Set([workParentChatRowId(chat.orchestrationParentSessionId), nonEmptyTrimmed(chat.sideChatParentSessionId)].compactMap { $0 })
  }

  /// Every chat a list on this phone holds, with the parents its rows name.
  private var listedChatParents: [String: Set<String>] {
    var listed: [String: Set<String>] = [:]
    func add(_ id: String, _ parent: String?) {
      listed[id, default: []].formUnion([workParentChatRowId(parent)].compactMap { $0 })
    }
    for row in cloudSavedChats { add(row.chatId, row.parentChatId) }
    for chat in personalChatSessions { listed[chat.sessionId, default: []].formUnion(parents(of: chat)) }
    for project in rosterProjectsIncludingOlderChats + (machineFleet?.machines ?? []).flatMap(\.projects) {
      for chat in project.chats { add(chat.id, chat.orchestrationParentSessionId) }
    }
    return listed
  }

  /// Reads the chats that own a borrowed computer, or a parent of one, and that
  /// no list holds (the lists leave out finished subagents), on every connected
  /// computer: the question of a delete above them then names that computer.
  /// Asked when the list of cloud computers is read, and when a computer sends lists that can say more.
  func readUnlistedBorrowers() {
    let owners = Set(liveBorrowedInstances.compactMap { box in
      box.runnerLaneId == nil ? nonEmptyTrimmed(box.runnerChatId) : nil
    })
    guard !owners.isEmpty else { return }
    let listed = listedChatParents
    // A chat that left the lists again is read again: only its list row knew what changed meanwhile.
    unlistedBorrowers = unlistedBorrowers.filter { listed[$0.key] == nil }
    unlistedBorrowersAsked = unlistedBorrowersAsked.filter { listed[$0.chatId] == nil }
    readUnlisted(unlistedAbove(owners, listed: listed), stepsLeft: 4)
  }

  /// The same read when a computer's lists changed so that it can find more: a chat left them (a finished subagent
  /// does, and what it borrowed still goes with the chats above it), or a project opened, which can now be asked.
  func readUnlistedBorrowers(after previous: [RemoteRosterProject], now next: [RemoteRosterProject]) {
    guard !liveBorrowedInstances.isEmpty else { return }
    let listed = Set(next.flatMap { $0.chats.map(\.id) })
    let open = Set(previous.filter(\.booted).map(\.projectId))
    guard previous.contains(where: { $0.chats.contains { !listed.contains($0.id) } })
      || next.contains(where: { $0.booted && !open.contains($0.projectId) })
    else { return }
    readUnlistedBorrowers()
  }

  /// These chats, and the parents above them, up to the first ones this phone doesn't know.
  private func unlistedAbove(_ chatIds: Set<String>, listed: [String: Set<String>]) -> Set<String> {
    var unlisted = Set<String>()
    var seen = Set<String>()
    var queue = Array(chatIds)
    while let id = queue.popLast() {
      guard seen.insert(id).inserted else { continue }
      let opened = chatSummaryCache[id].flatMap { cachedChatMachineKey(id) == nil ? nil : $0 }
      if let above = listed[id] ?? (opened ?? unlistedBorrowers[id]?.chat).map(parents(of:)) { queue.append(contentsOf: above) } else { unlisted.insert(id) }
    }
    return unlisted
  }

  /// The projects that can hold a chat no list holds: the open one, and on
  /// every connected computer those of a repository a computer was borrowed
  /// for. Not a closed one: a request that names it would start it.
  private func borrowerProjects() -> [(machineKey: String, projectId: String)] {
    let action = "chat.getSummary"
    let origins = liveBorrowedInstances.filter { $0.runnerLaneId == nil }.map(\.runnerProjectOrigin)
    let repositories = Set(origins.compactMap { workRepoIdentity(originUrl: $0) })
    // A computer that names no repository can be any project's.
    let anyProject = origins.contains { workRepoIdentity(originUrl: $0) == nil }
    func open(_ projects: [RemoteRosterProject]) -> [String] {
      projects.filter { $0.booted && (anyProject || workRepoIdentity(originUrl: $0.repoOriginUrl).map(repositories.contains) == true) }.map(\.projectId)
    }
    var found: [(machineKey: String, projectId: String)] = []
    if let projectLink = workspaceMachineKey, canSendLiveRequests(), supportsRemoteAction(action) {
      let listed = rosterProjectsIncludingOlderChats
      // Its own row says whether the open project runs there now.
      let unlisted = activeProjectId.flatMap { id in listed.contains { $0.projectId == id } ? nil : id }
      found += Set(open(listed) + [unlisted].compactMap { $0 }).map { (projectLink, $0) }
    }
    for machine in machineFleet?.machines ?? [] where machine.machineKey != workspaceMachineKey && machine.rosterAnswered {
      guard machineFleet?.connection(for: machine.machineKey)?.supportsAction(action) == true else { continue }
      found += open(machine.projects).map { (machine.machineKey, $0) }
    }
    return found
  }

  /// A subagent can run on another computer than its parent, so each one is asked for each chat, once.
  private func readUnlisted(_ chatIds: Set<String>, stepsLeft: Int) {
    guard stepsLeft > 0, !chatIds.isEmpty else { return }
    let account = accountDataGeneration
    for place in borrowerProjects() {
      for chatId in chatIds {
        let ask = UnlistedBorrowerAsk(chatId: chatId, machineKey: place.machineKey, projectId: place.projectId)
        guard unlistedBorrowersAsked.insert(ask).inserted else { continue }
        Task { @MainActor [weak self] in
          do {
            guard let self else { return }
            let chat = try await self.sendDecodableCommand(
              action: "chat.getSummary",
              args: ["sessionId": chatId],
              disconnectOnTimeout: false,
              // Shorter than the pause between two list reads, or a computer that never answers starts them in a loop.
              timeoutNanoseconds: 10_000_000_000,
              targetProjectId: syncFleetMarkedProjectId(machineKey: place.machineKey, projectId: place.projectId),
              queueWhenOffline: false,
              as: AgentChatSessionSummary.self
            )
            // Another account since, or a list holds the chat now.
            guard self.accountDataGeneration == account, self.unlistedBorrowersAsked.contains(ask) else { return }
            // A delete question that is open now names its computer.
            self.objectWillChange.send()
            let known = self.unlistedBorrowers[chatId].flatMap { $0.machineKey == place.machineKey ? $0.projectIds : nil } ?? []
            self.unlistedBorrowers[chatId] = UnlistedBorrower(machineKey: place.machineKey, projectIds: known.union([place.projectId]), chat: chat)
            self.readUnlisted(self.unlistedAbove([chatId], listed: self.listedChatParents), stepsLeft: stepsLeft - 1)
          } catch where error is DecodingError || isRemoteCommandApplicationError(error) {
            // The empty answer, or a refusal: this project has no such chat, so it is not asked again.
          } catch {
            guard let self, self.accountDataGeneration == account else { return }
            self.unlistedBorrowersAsked.remove(ask)
            cloudServerLog.info("borrowed computer's chat not read, asks again error=\(String(describing: error), privacy: .public)")
          }
        }
      }
    }
  }

  /// After a chat or lane delete: the computer that ran it deletes what its
  /// chats borrowed right after it answers, so the list is read a moment later.
  func refreshBorrowedAfterDelete() {
    guard !liveBorrowedInstances.isEmpty else { return }
    borrowedDeleteRefreshTask?.cancel()
    borrowedDeleteRefreshTask = Task { @MainActor [weak self] in
      guard (try? await Task.sleep(for: .seconds(3))) != nil else { return }
      await self?.refreshCloudServerInstances()
    }
  }

  /// Live borrowed DAEX Cloud computers owned by any chat in `laneId` (a
  /// plain lane id, or another machine's `workRemoteLaneId`). A lane that goes
  /// with its own cloud computer: `cloudBorrowedInstances(onComputer:laneId:)`.
  /// `archived`: chats of that lane that only the caller's list has.
  func cloudBorrowedInstances(forLaneId laneId: String, archived: Set<String> = []) -> [CloudServerInstance] {
    guard !liveBorrowedInstances.isEmpty else { return [] }
    let remote = workParseRemoteLaneId(laneId)
    let plainLaneId = remote?.laneId ?? laneId
    let fleetKey = remote?.machineKey ?? workspaceMachineKey
    var chats = chatIds(on: fleetKey, accountMachineKey: fleetKey.flatMap { cloudAccountMachineKey(fleetKey: $0) }, inLane: plainLaneId)
    // Another copy of the project there can hold a lane with this id too: what only that copy holds stays.
    let ownProject = remote == nil && hasLocalLane(id: plainLaneId) ? activeProject.flatMap { rosterProject(for: $0) }?.projectId : remote?.checkoutProjectId
    var staying = Set<String>()
    if let ownProject {
      let projects = listedProjects(on: fleetKey)
      func listed(_ projects: [RemoteRosterProject]) -> Set<String> { Set(projects.flatMap { $0.chats.map(\.id) }) }
      let unlistedElsewhere = unlistedBorrowers.filter { $0.value.machineKey == fleetKey && !$0.value.projectIds.contains(ownProject) }.keys
      staying = listed(projects.filter { $0.projectId != ownProject }).union(unlistedElsewhere).subtracting(listed(projects.filter { $0.projectId == ownProject }))
      chats.subtract(staying)
    }
    chats.formUnion(archived)
    let legacy = cloudBorrowedInstances(deletingChats: chats, inLanes: [plainLaneId], on: fleetKey, staying: staying)
    return uniqueBorrowedInstances(legacy + laneBorrowedInstances(matching: plainLaneId))
  }

  /// Those that go with a lane that has no computer now (`chats`: its saved ones). A chat that lives on a cloud computer keeps its own legacy runner.
  func cloudBorrowedInstances(ofKeptLane laneId: String, chats: [CloudSavedChatRow]) -> [CloudServerInstance] {
    let plainLaneId = workParseRemoteLaneId(laneId)?.laneId ?? laneId
    let legacy = cloudBorrowedInstances(deletingChats: Set(chats.map(\.chatId)), inLanes: [plainLaneId]).filter { !$0.borrowedByCloudChat }
    return uniqueBorrowedInstances(legacy + laneBorrowedInstances(matching: plainLaneId))
  }

  /// Those that go with a whole cloud computer, with a lane on it (`laneId`) or not: what the chats that live on it
  /// and on no other borrowed. The server says that, and this phone's lists add a chat the server doesn't know yet.
  func cloudBorrowedInstances(onComputer instanceId: String, laneId: String? = nil) -> [CloudServerInstance] {
    let borrowed = liveBorrowedInstances
    guard !borrowed.isEmpty else { return [] }
    var chats = Set(borrowed.filter { box in
      box.runnerChatInstanceIds.map { !$0.isEmpty && $0.allSatisfy { $0 == instanceId } } == true
    }.compactMap(\.runnerChatId))
    let machineKey = cloudServerInstances.first(where: { $0.id == instanceId })?.machineKey
    let fleetKey = machineKey.map { cloudFleetKey(accountMachineKey: $0) }
    if let machineKey, let fleetKey { chats.formUnion(chatIds(on: fleetKey, accountMachineKey: machineKey, inLane: nil)) }
    let lane = laneId.map { workParseRemoteLaneId($0)?.laneId ?? $0 }
    // A lane's delete takes what was saved from each computer it had.
    if let lane { chats.formUnion(cloudSavedChats.filter { $0.laneId == lane }.map(\.chatId)) }
    let legacy = cloudBorrowedInstances(deletingChats: chats, inLanes: Set([lane].compactMap { $0 }), on: fleetKey, wholeComputer: true)
    // A lane-owned runner goes with the lane it was borrowed for; derive that lane from the computer row when the caller omitted it.
    let ownerLane = lane ?? cloudServerInstances.first(where: { $0.id == instanceId })?.laneId.map { workParseRemoteLaneId($0)?.laneId ?? $0 }
    let laneOwned = ownerLane.map { laneBorrowedInstances(matching: $0) } ?? []
    return uniqueBorrowedInstances(legacy + laneOwned)
      // A chat that lives on a cloud computer that stays keeps what it borrowed, whatever this phone's lists say.
      .filter { box in box.runnerChatInstanceIds?.allSatisfy { $0 == instanceId } ?? true }
  }

  /// The projects this phone lists on one computer (`fleetKey` nil: on any).
  private func listedProjects(on fleetKey: String?) -> [RemoteRosterProject] {
    let machines = (machineFleet?.machines ?? []).filter { fleetKey == nil || $0.machineKey == fleetKey }
    return (fleetKey == nil || fleetKey == workspaceMachineKey ? rosterProjectsIncludingOlderChats : []) + machines.flatMap(\.projects)
  }

  /// The chats this phone knows on one computer (`fleetKey` nil: on any), all of them or those of one lane.
  /// Two computers can hold a lane with the same id, so a chat counts only for the computer it is on.
  private func chatIds(on fleetKey: String?, accountMachineKey: String?, inLane laneId: String?) -> Set<String> {
    func inLane(_ lane: String?) -> Bool {
      guard let laneId else { return true }
      return lane == laneId || lane.flatMap { workParseRemoteLaneId($0)?.laneId } == laneId
    }
    func here(_ machineKey: String?) -> Bool { fleetKey == nil || machineKey == fleetKey }
    var ids = Set<String>()
    for project in listedProjects(on: fleetKey) { ids.formUnion(project.chats.filter { inLane($0.laneId) }.map(\.id)) }
    if laneId == nil, here(workspaceMachineKey) { ids.formUnion(personalChatSessions.map(\.sessionId)) }
    for (id, chat) in chatSummaryCache where inLane(chat.laneId) && here(cachedChatMachineKey(id)) { ids.insert(id) }
    for (id, read) in unlistedBorrowers where inLane(read.chat.laneId) && here(read.machineKey) { ids.insert(id) }
    let accountKey = accountMachineKey?.lowercased()
    for row in cloudSavedChats where inLane(row.laneId) && (fleetKey == nil || row.machineKey.lowercased() == accountKey) { ids.insert(row.chatId) }
    return ids
  }

  /// Best-known display title for a chat id on this phone, for labelling borrowed computers.
  func cloudChatTitle(chatId: String) -> String? {
    let id = chatId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !id.isEmpty else { return nil }
    if let title = nonEmptyTrimmed(chatSummaryCache[id]?.title) { return title }
    if let title = nonEmptyTrimmed(localSession(id: id)?.title) { return title }
    if let title = nonEmptyTrimmed(remoteMachineRosterChat(sessionId: id)?.title) { return title }
    for project in rosterProjectsIncludingOlderChats {
      if let title = nonEmptyTrimmed(project.chats.first(where: { $0.id == id })?.title) { return title }
    }
    if let title = nonEmptyTrimmed(personalChatSessions.first(where: { $0.sessionId == id })?.title) { return title }
    if let title = nonEmptyTrimmed(cloudSavedChats.first(where: { $0.chatId == id })?.title) { return title }
    return nonEmptyTrimmed(unlistedBorrowers[id]?.chat.title)
  }

  /// Best-known lane name on this phone, for labelling a lane-owned borrowed runner.
  func cloudLaneName(laneId: String?) -> String? {
    guard let plain = cloudPlainLaneId(laneId) else { return nil }
    if let name = nonEmptyTrimmed(cloudServerInstances.first(where: { $0.laneId == plain })?.laneName) { return name }
    if let name = nonEmptyTrimmed(cloudSavedChats.first(where: { $0.laneId == plain })?.laneName) { return name }
    for project in rosterProjectsIncludingOlderChats {
      if let name = project.lanes.first(where: { $0.id == plain || workParseRemoteLaneId($0.id)?.laneId == plain })?.displayName {
        return nonEmptyTrimmed(name)
      }
    }
    for machine in machineFleet?.machines ?? [] {
      for project in machine.projects {
        if let name = project.lanes.first(where: { $0.id == plain || workParseRemoteLaneId($0.id)?.laneId == plain })?.displayName {
          return nonEmptyTrimmed(name)
        }
      }
    }
    return nil
  }
}
