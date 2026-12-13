import Combine
import Foundation
import OSLog
import UIKit

private let machineUpdateLog = Logger(subsystem: "com.ade.ios", category: "MachineUpdates")

// "Update & restart" for the user's computers, from the phone. The phone's
// twin of the desktop's `machineUpdates.ts`: one store, so an update started
// from the Machines list reads the same on the machine's page and on General,
// and is not forgotten when a page closes.
//
// The computer does the work. The phone sends `machine.updateAndRestart`
// (the same run the desktop's button starts) over the link it already has to
// that machine: the focused machine's main connection, or the machine's
// roster connection. The phone only knows which build is newest on each track,
// read from the account directory's `/releases/latest`, falling back to the
// release manifests the desktop reads.

let machineUpdateImpactRemoteAction = "machine.updateImpact"
let machineUpdateAndRestartRemoteAction = "machine.updateAndRestart"

// MARK: - What an update stops

/// What a restart of one machine's ADE stops, as that machine answers
/// `machine.updateImpact` (the desktop's `UpdateImpact`).
struct MachineUpdateImpact: Equatable {
  struct Chat: Equatable, Identifiable {
    let id: String
    let title: String
    let projectName: String
    /// False for a chat ADE cannot queue to continue (a personal chat).
    let resumable: Bool
    /// The chat waits for the user's answer, so it does not continue by itself.
    let awaitingUser: Bool
  }

  /// False when the machine did not answer, so the rest is unknown.
  var checked: Bool
  var chats: [Chat]
  var cliSessions: Int
  var terminals: Int
  var continueAfterRestart: Bool?
  var cliSessionsReopen: Bool

  static let unknown = MachineUpdateImpact(checked: false, chats: [], cliSessions: 0, terminals: 0, continueAfterRestart: nil, cliSessionsReopen: false)

  init(checked: Bool, chats: [Chat], cliSessions: Int, terminals: Int, continueAfterRestart: Bool?, cliSessionsReopen: Bool) {
    self.checked = checked
    self.chats = chats
    self.cliSessions = cliSessions
    self.terminals = terminals
    self.continueAfterRestart = continueAfterRestart
    self.cliSessionsReopen = cliSessionsReopen
  }

  init?(json: Any) {
    guard let record = json as? [String: Any], let rawChats = record["chats"] as? [Any] else { return nil }
    chats = rawChats.compactMap { raw in
      guard let chat = raw as? [String: Any], let id = nonEmptyTrimmed(chat["sessionId"] as? String) else { return nil }
      return Chat(
        id: id,
        title: nonEmptyTrimmed(chat["title"] as? String) ?? "Untitled chat",
        projectName: (chat["projectName"] as? String) ?? "",
        resumable: (chat["resumable"] as? Bool) != false,
        awaitingUser: (chat["continueHold"] as? String) == "awaiting_user"
      )
    }
    checked = true
    cliSessions = max(0, (record["cliSessions"] as? NSNumber)?.intValue ?? 0)
    terminals = max(0, (record["terminals"] as? NSNumber)?.intValue ?? 0)
    continueAfterRestart = record["continueAfterRestart"] as? Bool
    cliSessionsReopen = (record["cliSessionsReopen"] as? Bool) == true
  }

  private static func counted(_ count: Int, _ one: String, _ many: String) -> String {
    "\(count) \(count == 1 ? one : many)"
  }

  /// One line for what a restart stops ("2 agent chats running, 1 terminal open").
  var headline: String {
    guard checked else { return "Couldn’t check what’s running" }
    var openParts: [String] = []
    if cliSessions > 0 { openParts.append(Self.counted(cliSessions, "CLI session", "CLI sessions")) }
    if terminals > 0 { openParts.append(Self.counted(terminals, "terminal", "terminals")) }
    let running = chats.isEmpty ? nil : Self.counted(chats.count, "agent chat", "agent chats")
    let open = openParts.isEmpty ? nil : openParts.joined(separator: " and ")
    switch (running, open) {
    case (nil, nil): return "Nothing is running"
    case let (running?, open?): return "\(running) running, \(open) open"
    case let (running?, nil): return "\(running) \(chats.count == 1 ? "is" : "are") running"
    case let (nil, open?): return "\(open) \(cliSessions + terminals == 1 ? "is" : "are") open"
    }
  }

  var isBusy: Bool { !checked || !chats.isEmpty || cliSessions + terminals > 0 }

  /// The quiet line for what a restart ends for good, or what can't be known.
  var note: String? {
    guard checked else { return "Anything running there stops when \(Brand.name) restarts." }
    guard cliSessions + terminals > 0 else { return nil }
    let cliReopen = cliSessions > 0 && cliSessionsReopen && continueAfterRestart != false
    // Name only what is open: CLI sessions, terminals, or both.
    let cliClose = cliSessions > 0 && !cliReopen
    let terminalsClose = terminals > 0
    let closeLine: String?
    switch (cliClose, terminalsClose) {
    case (true, true): closeLine = "CLI sessions and terminals close and don’t reopen."
    case (true, false): closeLine = "CLI sessions close and don’t reopen."
    case (false, true): closeLine = "Terminals close and don’t reopen."
    case (false, false): closeLine = nil
    }
    return [cliReopen ? "CLI sessions reopen after the update." : nil, closeLine].compactMap { $0 }.joined(separator: " ")
  }

  /// The machine's "Continue chats after restarts", when it said, or the
  /// usual outcome when chats are running and it is too old to say.
  var continueLine: String? {
    if let continueAfterRestart {
      return continueAfterRestart ? "Chats continue after the update" : "Chats stop — Continue chats after restarts is off"
    }
    return chats.contains(where: \.resumable) ? "Chats usually continue after the update" : nil
  }
}

// MARK: - One machine's update

/// A machine to update and the version it is sent: the newest the phone knows
/// on that machine's own track.
struct MachineUpdateTarget: Identifiable, Equatable {
  /// The fleet key (`machine:<device id>`).
  let id: String
  let name: String
  let symbol: String
  let version: String?
  let targetVersion: String
  var runsBeta: Bool { adeVersionIsBetaTrack(version) }
}

/// One step the machine reported ("check", "apply", "restart").
struct MachineUpdateStep: Equatable, Identifiable {
  let id: String
  let status: String
  let detail: String

  var label: String {
    switch id {
    case "check": return "Check"
    case "apply": return "Install"
    case "restart": return "Restart"
    default: return id.capitalized
    }
  }
}

/// What the last "Update & restart" left behind for one machine. The reply is
/// not the outcome: an update still in flight (`pendingVersion`) is done only
/// when the machine comes back reporting that version.
struct MachineUpdateAttempt: Equatable {
  var ok: Bool
  var message: String
  var pendingVersion: String?
  /// The machine's app is still downloading, which takes longer to land.
  var downloading: Bool
  var startedAt: Date
  var steps: [MachineUpdateStep] = []
  /// A Linux package the person installs by hand there.
  var manualDownloadURL: URL?

  /// An app swap plus the brain restart behind it; a download first takes longer.
  var grace: TimeInterval { downloading ? 35 * 60 : 5 * 60 }

  static func fromResult(_ raw: Any, name: String, now: Date) -> MachineUpdateAttempt {
    let record = raw as? [String: Any] ?? [:]
    let ok = (record["ok"] as? Bool) == true
    let message = nonEmptyTrimmed(record["message"] as? String) ?? (ok ? "\(name) updated — reconnecting…" : "The update didn’t start.")
    let updateApplied = record["updateApplied"] as? Bool
    let pendingVersion: String?
    if !ok {
      pendingVersion = nil
    } else if record.keys.contains("pendingVersion") {
      pendingVersion = nonEmptyTrimmed(record["pendingVersion"] as? String)
    } else {
      pendingVersion = updateApplied == true ? nonEmptyTrimmed(record["targetVersion"] as? String) : nil
    }
    let route = record["route"] as? String
    let steps = (record["steps"] as? [Any] ?? []).compactMap { raw -> MachineUpdateStep? in
      guard let step = raw as? [String: Any], let id = nonEmptyTrimmed(step["id"] as? String) else { return nil }
      return MachineUpdateStep(id: id, status: (step["status"] as? String) ?? "pending", detail: (step["detail"] as? String) ?? "")
    }
    let manualURL = (record["updateInstallMode"] as? String) == "manual_download"
      ? nonEmptyTrimmed(record["downloadUrl"] as? String).flatMap(URL.init(string:))
      : nil
    return MachineUpdateAttempt(
      ok: ok,
      message: message,
      pendingVersion: pendingVersion,
      downloading: ok && (route == "desktop_app" || route == "terminal") && updateApplied == false && pendingVersion != nil,
      startedAt: now,
      steps: steps,
      manualDownloadURL: manualURL
    )
  }

  static func failed(_ message: String, now: Date) -> MachineUpdateAttempt {
    MachineUpdateAttempt(ok: false, message: message, pendingVersion: nil, downloading: false, startedAt: now)
  }
}

/// The processes that held files in a Windows install folder open when an
/// update could not replace it. `at` is the phone's clock, rebuilt from the
/// age the machine sends.
struct HostUpdateBlock: Equatable {
  struct Holder: Equatable {
    let pid: Int
    let name: String
  }
  let at: Date
  let targetVersion: String?
  let holders: [Holder]
}

/// What a machine's hello says about its last update: when its brain started
/// (a start after the update was sent means it restarted), and what blocked
/// the install when something did. Both nil for a host from before them.
struct HostUpdateFacts: Equatable {
  var brainStartedAt: Date?
  var block: HostUpdateBlock?

  /// Read from a hello's `brain` record (`SyncPeerMetadata.startedAgoMs` and
  /// `lastUpdateBlock`) when it arrives at `now`.
  static func fromHello(_ brain: [String: Any]?, now: Date) -> HostUpdateFacts {
    guard let brain else { return HostUpdateFacts() }
    // Wall-clock time since the brain started; `uptimeMs` stops while the
    // machine sleeps, so it cannot place the start before or after an attempt.
    let startedAgoMs = (brain["startedAgoMs"] as? NSNumber)?.doubleValue
    let startedAt = startedAgoMs.flatMap { $0.isFinite && $0 >= 0 ? now.addingTimeInterval(-$0 / 1000) : nil }
    var block: HostUpdateBlock?
    if let raw = brain["lastUpdateBlock"] as? [String: Any],
       let ageMs = (raw["ageMs"] as? NSNumber)?.doubleValue, ageMs.isFinite, ageMs >= 0 {
      let holders = (raw["holders"] as? [Any] ?? []).compactMap { entry -> HostUpdateBlock.Holder? in
        guard let holder = entry as? [String: Any],
              let pid = (holder["pid"] as? NSNumber)?.intValue,
              let name = nonEmptyTrimmed(holder["name"] as? String) else { return nil }
        return HostUpdateBlock.Holder(pid: pid, name: name)
      }
      block = HostUpdateBlock(
        at: now.addingTimeInterval(-ageMs / 1000),
        targetVersion: nonEmptyTrimmed(raw["targetVersion"] as? String),
        holders: Array(holders.prefix(8))
      )
    }
    return HostUpdateFacts(brainStartedAt: startedAt, block: block)
  }
}

/// How long a brain that restarted after the update was sent must stay up on
/// the old version before the update counts as failed: an install restarts it
/// more than once, and a minute is past every step of one that works.
let machineUpdateOldBrainSettle: TimeInterval = 60
/// How often an in-flight update's row looks again, so the rule above lands on time.
private let machineUpdateRecheck: TimeInterval = 15
/// A block's `at` is rebuilt from an age, so it can land a little before the
/// attempt it belongs to.
private let machineUpdateBlockClockSlack: TimeInterval = 30

/// "node.exe (PID 7292) had ADE’s files open." Follows "didn’t install: ".
/// The desktop says the same (`describeUpdateBlock` in
/// `machineUpdateStatus.ts`); change both together.
func describeHostUpdateBlock(_ block: HostUpdateBlock) -> String {
  var names = block.holders.prefix(3).map { "\($0.name) (PID \($0.pid))" }
  guard !names.isEmpty else { return "something on it kept \(Brand.name)’s old files in use." }
  let more = block.holders.count - names.count
  if more > 0 { names.append("\(more) more") }
  let list = names.count == 1 ? names[0] : names.dropLast().joined(separator: ", ") + " and " + names[names.count - 1]
  return "\(list) had \(Brand.name)’s files open."
}

/// Where an attempt is now, against the machine as the phone sees it.
struct MachineUpdateStatus: Equatable {
  let ok: Bool
  let message: String
  /// Sent and not back on the new version yet, inside the wait.
  let inFlight: Bool
}

func describeMachineUpdateAttempt(
  _ attempt: MachineUpdateAttempt,
  live: Bool,
  version: String?,
  facts: HostUpdateFacts? = nil,
  now: Date
) -> MachineUpdateStatus {
  guard let pending = attempt.pendingVersion else {
    return MachineUpdateStatus(ok: attempt.ok, message: attempt.message, inFlight: false)
  }
  if live, let version = nonEmptyTrimmed(version), compareAdeVersions(version, pending) >= 0 {
    return MachineUpdateStatus(ok: true, message: "Updated to \(version).", inFlight: false)
  }
  // Its brain restarted after the update was sent and has stayed up on the old
  // version: the install ran and failed. Say so now, not after the wait.
  let restartedAt = live ? facts?.brainStartedAt.flatMap { $0 > attempt.startedAt ? $0 : nil } : nil
  let restartedOnOldVersion = restartedAt.map { now.timeIntervalSince($0) >= machineUpdateOldBrainSettle } == true
  // The installer said why this attempt failed (Windows: what held its files).
  // Only once the brain is back after the attempt: the installer writes the
  // report before it reopens the old ADE, so a brain that never restarted is
  // still reading the report of an earlier try.
  let block = restartedAt != nil
    ? facts?.block.flatMap { $0.at >= attempt.startedAt.addingTimeInterval(-machineUpdateBlockClockSlack) ? $0 : nil }
    : nil
  if block == nil, !restartedOnOldVersion, now.timeIntervalSince(attempt.startedAt) < attempt.grace {
    return MachineUpdateStatus(ok: true, message: attempt.message, inFlight: true)
  }
  if live {
    let stillOn = "Still on \(version ?? "an older version") — the update to \(pending) didn’t install"
    if let block {
      let close = block.holders.isEmpty ? "Then tap Update" : "Close \(block.holders.count == 1 ? "it" : "them"), then tap Update"
      return MachineUpdateStatus(ok: false, message: "\(stillOn): \(describeHostUpdateBlock(block)) \(close) to try again.", inFlight: false)
    }
    return MachineUpdateStatus(
      ok: false,
      message: "\(stillOn) on that machine. Tap Update to try again.",
      inFlight: false
    )
  }
  return MachineUpdateStatus(
    ok: false,
    message: "Not back yet after the update to \(pending). Check that \(Brand.name) is running on that machine.",
    inFlight: false
  )
}

/// The question before an update: each machine and what it would stop.
struct MachineUpdateConfirmation: Identifiable {
  struct Row: Identifiable {
    let target: MachineUpdateTarget
    let impact: MachineUpdateImpact
    var id: String { target.id }
  }

  let id = UUID()
  /// The surface that asked, so only that one presents the sheet.
  let origin: String
  let rows: [Row]

  var title: String {
    if rows.count == 1, let row = rows.first { return "Update \(row.target.name) to \(row.target.targetVersion)?" }
    return "Update \(rows.count) machines?"
  }

  var confirmLabel: String { rows.count == 1 ? "Update & restart" : "Update all" }
}

// MARK: - Canary-first Update all

/// A machine held until a canary is back healthy: which canary.
struct MachineCanaryWaitingOn: Equatable {
  let canaryId: String
  let canaryName: String
}

/// What a canary-first rollout says on a machine's row: the canary's step, or
/// the canary it waits for (with Cancel).
struct MachineCanaryLine: Equatable {
  let text: String
  let waitingFor: MachineCanaryWaitingOn?
}

/// A rollout the canary stopped: the rest is untouched and the person decides
/// what next (Try again, or Update remaining anyway).
struct MachineCanaryStopped: Identifiable {
  let id = UUID()
  /// The surface that asked, so only that one presents the alert.
  let origin: String
  let result: MachineCanaryFleetResult

  var canaryName: String { result.canary?.target.name ?? "The first computer" }

  var title: String {
    result.outcome == .canaryTimeout
      ? "Stopped: \(canaryName) didn’t come back in time"
      : "Stopped after \(canaryName) failed to update"
  }

  var message: String {
    let count = result.untouched.count
    let left = "\(count) other \(count == 1 ? "computer was" : "computers were") left untouched."
    guard let reason = nonEmptyTrimmed(result.reason) else { return left }
    return "\(left) \(reason)"
  }
}

/// Reported to Sentry when a canary stops a rollout; grouped by outcome only,
/// never a machine, a version or the reason text.
enum MachineCanaryStopError: Error {
  case canaryFailed
  case canaryTimeout
}

/// One rollout's cancel switch: the machines still waiting on its canary are
/// not sent anything. The canary's own update, already sent, carries on.
@MainActor
final class MachineCanaryRollout {
  private(set) var cancelled = false
  /// Ends the canary wait now, when one is running.
  var onCancel: (() -> Void)?

  func cancel() {
    cancelled = true
    let end = onCancel
    onCancel = nil
    end?()
  }
}

/// Waits on the canary's own state changes, not a poll: one debounced
/// subscription to the phone's live machine state, one timer for the timeout,
/// and at most one more for the moment a brain that came back on the old
/// version has stayed up long enough to call the install failed. Every
/// subscription and timer is gone when it settles.
@MainActor
private final class MachineCanaryWaiter {
  private let attempt: MachineUpdateAttempt
  private let targetVersion: String
  private let timeoutReason: String
  private let readView: () -> MachineCanaryView?
  private var continuation: CheckedContinuation<MachineCanaryVerdict, Never>?
  private var subscription: AnyCancellable?
  private var timeoutTask: Task<Void, Never>?
  private var settleTask: Task<Void, Never>?

  init(
    attempt: MachineUpdateAttempt,
    targetVersion: String,
    timeoutReason: String,
    readView: @escaping () -> MachineCanaryView?,
    continuation: CheckedContinuation<MachineCanaryVerdict, Never>
  ) {
    self.attempt = attempt
    self.targetVersion = targetVersion
    self.timeoutReason = timeoutReason
    self.readView = readView
    self.continuation = continuation
  }

  func start(changes: AnyPublisher<Void, Never>, timeout: TimeInterval) {
    subscription = changes.sink { [weak self] in self?.evaluate() }
    timeoutTask = Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: UInt64(max(0, timeout) * 1_000_000_000))
      guard !Task.isCancelled, let self else { return }
      // One last look: a change that landed with the timer still counts.
      switch self.judge() {
      case .healthy: self.finish(.healthy)
      case let .failed(reason): self.finish(.failed(reason))
      case .pending: self.finish(.timeout(self.timeoutReason))
      }
    }
    evaluate()
  }

  private func judge() -> MachineCanaryJudgement {
    judgeMachineCanary(attempt: attempt, targetVersion: targetVersion, view: readView(), now: Date())
  }

  private func evaluate() {
    guard continuation != nil else { return }
    switch judge() {
    case .healthy: finish(.healthy)
    case let .failed(reason): finish(.failed(reason))
    case .pending: scheduleSettleLook()
    }
  }

  /// Came back on the old version: look again when the settle window ends.
  private func scheduleSettleLook() {
    settleTask?.cancel()
    settleTask = nil
    guard let view = readView(), view.live,
          let startedAt = view.facts?.brainStartedAt, startedAt > attempt.startedAt else { return }
    let due = max(0, startedAt.addingTimeInterval(machineUpdateOldBrainSettle).timeIntervalSinceNow) + 0.25
    settleTask = Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: UInt64(due * 1_000_000_000))
      guard !Task.isCancelled else { return }
      self?.evaluate()
    }
  }

  func finish(_ verdict: MachineCanaryVerdict) {
    guard let continuation else { return }
    self.continuation = nil
    subscription?.cancel()
    timeoutTask?.cancel()
    settleTask?.cancel()
    continuation.resume(returning: verdict)
  }
}

// MARK: - Store

@MainActor
final class MachineUpdateStore: ObservableObject {
  static let shared = MachineUpdateStore()

  /// The newest published build on each track; nil until read.
  @Published private(set) var latestStable: String?
  @Published private(set) var latestBeta: String?
  /// Machines being asked what an update would stop, before the confirmation.
  @Published private(set) var checkingKeys: Set<String> = []
  /// Machines whose `machine.updateAndRestart` call is in flight.
  @Published private(set) var updatingKeys: Set<String> = []
  @Published private(set) var attempts: [String: MachineUpdateAttempt] = [:]
  @Published var confirmation: MachineUpdateConfirmation?
  /// The newest ask; a slower, older ask's answers never replace its question.
  private var latestRequest = UUID()
  /// Moves when an in-flight update's wait ends, so its row re-reads it.
  @Published private(set) var clock = Date()
  /// Canary-first "Update all": the machine updated first and its step, by fleet key.
  @Published private(set) var canaryPhases: [String: MachineCanaryPhase] = [:]
  /// Machines held until a canary is back healthy, by fleet key.
  @Published private(set) var waitingOn: [String: MachineCanaryWaitingOn] = [:]
  /// A rollout the canary stopped, for the surface that asked.
  @Published var canaryStopped: MachineCanaryStopped?
  /// Rollouts whose remainder can still be cancelled, by canary key.
  private var rollouts: [String: MachineCanaryRollout] = [:]

  private weak var syncService: SyncService?
  private weak var fleet: MachineFleet?
  private var lastManifestRead: Date?
  private var manifestRead: Task<Void, Never>?
  private var clockTask: Task<Void, Never>?
  private let session: URLSession

  static let stableManifestURL = URL(string: "https://github.com/arul28/DAEX/releases/latest/download/release-manifest.json")!
  static let betaManifestURL = URL(string: "https://github.com/arul28/DAEX/releases/download/beta-feed/beta.json")!
  /// Settings opening again within this reuses the last read.
  private static let manifestReuseInterval: TimeInterval = 10 * 60
  /// Downloading and installing a build can take minutes (the desktop's
  /// `REMOTE_MACHINE_UPDATE_TIMEOUT_MS`).
  private static let updateTimeoutNanoseconds: UInt64 = 15 * 60 * 1_000_000_000
  private static let impactTimeoutNanoseconds: UInt64 = 5 * 1_000_000_000

  init(session: URLSession = .shared) {
    self.session = session
  }

  func bind(syncService: SyncService, fleet: MachineFleet) {
    self.syncService = syncService
    self.fleet = fleet
  }

  #if DEBUG
  /// Fixture screens (`-adePreviewScreen settings-machine-updates…`): fixed
  /// newest builds, every live machine askable, fixed answers for what a
  /// restart stops, and an update that never leaves the phone.
  struct Fixture {
    var latestStable: String
    var latestBeta: String
    var impacts: [String: MachineUpdateImpact]
  }

  private var fixture: Fixture?

  func useFixture(_ fixture: Fixture) {
    self.fixture = fixture
    latestStable = fixture.latestStable
    latestBeta = fixture.latestBeta
    lastManifestRead = Date()
  }
  #endif

  // MARK: Newest builds

  /// Reads both tracks' manifests unless a read finished in the last ten
  /// minutes. Called when a surface that shows updates opens, never on a timer.
  /// A failed read keeps what the track had.
  func refreshLatestBuilds(force: Bool = false) async {
    #if DEBUG
    if fixture != nil { return }
    #endif
    if let manifestRead {
      await manifestRead.value
      return
    }
    if !force, let lastManifestRead, Date().timeIntervalSince(lastManifestRead) < Self.manifestReuseInterval { return }
    let task = Task { @MainActor [weak self] in
      guard let self else { return }
      // The account server's answer first, the one every client shares; the
      // manifests themselves when signed out or the server can't answer.
      // When the server explicitly marks a track as blocked (halted/revoked),
      // never fall back to GitHub and clear any stale version for that track.
      var stableVersion: String?
      var betaVersion: String?
      var stableBlocked = false
      var betaBlocked = false
      if let fromAccount = await self.readAccountLatestReleases() {
        stableVersion = fromAccount.stable
        betaVersion = fromAccount.beta
        stableBlocked = fromAccount.stableBlocked
        betaBlocked = fromAccount.betaBlocked
      }
      if (!stableBlocked && stableVersion == nil) || (!betaBlocked && betaVersion == nil) {
        async let stable: String? = (!stableBlocked && stableVersion == nil)
          ? self.readManifestVersion(Self.stableManifestURL)
          : nil
        async let beta: String? = (!betaBlocked && betaVersion == nil)
          ? self.readManifestVersion(Self.betaManifestURL)
          : nil
        let (manifestStable, manifestBeta) = await (stable, beta)
        if !stableBlocked { stableVersion = stableVersion ?? manifestStable }
        if !betaBlocked { betaVersion = betaVersion ?? manifestBeta }
      }
      // A track only takes a build of that track, as the desktop's reader does.
      if stableBlocked {
        self.latestStable = nil
      } else if let stableVersion, !adeVersionIsBetaTrack(stableVersion) {
        self.latestStable = stableVersion
      }
      if betaBlocked {
        self.latestBeta = nil
      } else if let betaVersion, adeVersionIsBetaTrack(betaVersion) {
        self.latestBeta = betaVersion
      }
      // Only an answer is reused; a read that got nothing tries again next time.
      if stableVersion != nil || betaVersion != nil || stableBlocked || betaBlocked {
        self.lastManifestRead = Date()
      }
    }
    manifestRead = task
    await task.value
    manifestRead = nil
  }

  /// `GET /releases/latest` on the account server; nil when signed out or it fails.
  private func readAccountLatestReleases() async -> (stable: String?, beta: String?, stableBlocked: Bool, betaBlocked: Bool)? {
    guard let baseURL = AccountConfig.directoryBaseURL,
          let token = await AccountService.shared.sessionToken() else { return nil }
    var request = URLRequest(url: baseURL.appendingPathComponent("releases/latest"))
    request.cachePolicy = .reloadIgnoringLocalCacheData
    request.timeoutInterval = 10
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    do {
      let (data, response) = try await session.data(for: request)
      guard let http = response as? HTTPURLResponse else { return nil }
      if http.statusCode == 410
          || http.value(forHTTPHeaderField: "x-daex-update-revoked") == "1"
          || (http.statusCode == 503 && http.value(forHTTPHeaderField: "x-daex-update-halted") == "1") {
        return (nil, nil, true, true)
      }
      guard (200..<300).contains(http.statusCode),
            let record = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
      let blocked = record["blocked"] as? [String: Any]
      let stableBlocked = (blocked?["stable"] as? Bool) == true
      let betaBlocked = (blocked?["beta"] as? Bool) == true
      return (
        stableBlocked ? nil : Self.validVersion(record["stable"] as? String),
        betaBlocked ? nil : Self.validVersion(record["beta"] as? String),
        stableBlocked,
        betaBlocked
      )
    } catch {
      machineUpdateLog.notice("account latest releases read failed error=\(error.localizedDescription, privacy: .public)")
      return nil
    }
  }

  /// A release version as the manifests carry it, without a leading "v"; nil otherwise.
  private static func validVersion(_ raw: String?) -> String? {
    guard var version = nonEmptyTrimmed(raw) else { return nil }
    if version.first == "v" || version.first == "V" { version.removeFirst() }
    guard version.range(of: #"^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$"#, options: .regularExpression) != nil else { return nil }
    return version
  }

  private func readManifestVersion(_ url: URL) async -> String? {
    var request = URLRequest(url: url)
    request.cachePolicy = .reloadIgnoringLocalCacheData
    request.timeoutInterval = 10
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    do {
      let (data, response) = try await session.data(for: request)
      guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode),
            let record = try JSONSerialization.jsonObject(with: data) as? [String: Any],
            let version = Self.validVersion(record["version"] as? String) else { return nil }
      return version
    } catch {
      machineUpdateLog.notice("manifest read failed url=\(url.absoluteString, privacy: .public)")
      return nil
    }
  }

  /// The newest build on `version`'s own track when the machine is behind it.
  /// "Update" never moves a machine across tracks.
  func targetVersion(forMachineVersion version: String?) -> String? {
    let newest = adeVersionIsBetaTrack(version) ? latestBeta : latestStable
    guard let newest, adeVersionIsBehind(version, target: newest) else { return nil }
    return newest
  }

  // MARK: Which machines

  /// Whether this machine can be asked: live, and its ADE offers the action.
  func canAsk(machineKey: String) -> Bool {
    #if DEBUG
    if fixture != nil { return true }
    #endif
    guard let syncService else { return false }
    if machineKey == syncService.focusedMachineKey {
      return syncService.connectionState == .connected
        && syncService.supportsRemoteAction(machineUpdateAndRestartRemoteAction)
    }
    guard let connection = fleet?.connection(for: machineKey), fleet?.machine(for: machineKey)?.state == .live else { return false }
    return connection.supportsAction(machineUpdateAndRestartRemoteAction)
  }

  /// The machine as an update target, when it is behind on its track, the phone
  /// can ask it, and it is not an ADE Cloud computer (those update themselves).
  func target(for machine: SettingsMachine) -> MachineUpdateTarget? {
    guard let key = machine.machineKey, machine.isLive,
          syncService?.cloudMachineFleetKeys.contains(key) != true,
          let targetVersion = targetVersion(forMachineVersion: machine.appVersion),
          canAsk(machineKey: key) else { return nil }
    return MachineUpdateTarget(id: key, name: machine.title, symbol: machine.symbol, version: machine.appVersion, targetVersion: targetVersion)
  }

  /// Behind on its track, but its ADE predates updates from another device:
  /// it has to be updated on the machine itself once.
  func needsUpdateOnMachine(_ machine: SettingsMachine) -> Bool {
    guard let key = machine.machineKey, machine.isLive,
          syncService?.cloudMachineFleetKeys.contains(key) != true,
          targetVersion(forMachineVersion: machine.appVersion) != nil,
          !isBusy(machine) else { return false }
    return !canAsk(machineKey: key)
  }

  /// Asked, confirming, updating, a canary or waiting on one, or not back yet
  /// on the version it was sent to.
  func isBusy(_ machine: SettingsMachine) -> Bool {
    guard let key = machine.machineKey else { return false }
    if checkingKeys.contains(key) || updatingKeys.contains(key) || isInCanaryRollout(key) { return true }
    guard let attempt = attempts[key] else { return false }
    return describeMachineUpdateAttempt(attempt, live: machine.isLive, version: machine.appVersion, facts: machine.updateFacts, now: Date()).inFlight
  }

  /// The last attempt's line for this machine, read against what it reports now.
  func status(for machine: SettingsMachine) -> MachineUpdateStatus? {
    guard let key = machine.machineKey, let attempt = attempts[key] else { return nil }
    _ = clock
    return describeMachineUpdateAttempt(attempt, live: machine.isLive, version: machine.appVersion, facts: machine.updateFacts, now: Date())
  }

  /// A canary of a rollout in progress, or a machine waiting on one.
  func isInCanaryRollout(_ key: String) -> Bool {
    canaryPhases[key] != nil || waitingOn[key] != nil
  }

  /// "Updating first (canary)…", "Verifying health…" or "Waiting for <name>…".
  func canaryLine(for machine: SettingsMachine) -> MachineCanaryLine? {
    guard let key = machine.machineKey else { return nil }
    switch canaryPhases[key] {
    case .updating: return MachineCanaryLine(text: "Updating first (canary)…", waitingFor: nil)
    case .verifying: return MachineCanaryLine(text: "Verifying health…", waitingFor: nil)
    case .done, nil: break
    }
    guard let waiting = waitingOn[key] else { return nil }
    return MachineCanaryLine(text: "Waiting for \(waiting.canaryName)…", waitingFor: waiting)
  }

  func attempt(for machine: SettingsMachine) -> MachineUpdateAttempt? {
    machine.machineKey.flatMap { attempts[$0] }
  }

  func dismissAttempt(machineKey: String) {
    attempts[machineKey] = nil
  }

  // MARK: Ask, then update

  /// "Update" on a row, or "Update all": asks each machine what an update
  /// would stop, then presents the confirmation for `origin`.
  func request(_ targets: [MachineUpdateTarget], origin: String) {
    let idle = targets.filter { !checkingKeys.contains($0.id) && !updatingKeys.contains($0.id) }
    guard !idle.isEmpty else { return }
    checkingKeys.formUnion(idle.map(\.id))
    let requestId = UUID()
    latestRequest = requestId
    Task { @MainActor in
      // Every machine is asked at once; each answers within its own deadline.
      let impacts = await withTaskGroup(of: (String, MachineUpdateImpact).self) { group -> [String: MachineUpdateImpact] in
        for target in idle {
          let key = target.id
          group.addTask { @MainActor in
            let impact = await self.readImpact(machineKey: key)
            return (key, impact)
          }
        }
        var answers: [String: MachineUpdateImpact] = [:]
        for await (key, impact) in group { answers[key] = impact }
        return answers
      }
      let rows = idle.map { MachineUpdateConfirmation.Row(target: $0, impact: impacts[$0.id] ?? .unknown) }
      checkingKeys.subtract(idle.map(\.id))
      guard latestRequest == requestId else { return }
      confirmation = MachineUpdateConfirmation(origin: origin, rows: rows)
    }
  }

  /// The person said yes: each machine is sent its own target version. Two or
  /// more go canary-first: one updates, and the rest wait until it is back
  /// healthy on its target (`runMachineCanaryFleetUpdate`).
  func confirm(_ confirmation: MachineUpdateConfirmation) {
    if self.confirmation?.id == confirmation.id { self.confirmation = nil }
    let rows = confirmation.rows.filter { !updatingKeys.contains($0.target.id) && !isInCanaryRollout($0.target.id) }
    if rows.count > 1 {
      startCanaryRollout(rows, origin: confirmation.origin)
    } else {
      rows.forEach { run($0.target) }
    }
  }

  func cancel(_ confirmation: MachineUpdateConfirmation) {
    if self.confirmation?.id == confirmation.id { self.confirmation = nil }
  }

  // MARK: Canary-first rollout

  private func startCanaryRollout(_ rows: [MachineUpdateConfirmation.Row], origin: String) {
    let rollout = MachineCanaryRollout()
    // Shown now, so no row offers Update before the rollout's first step runs.
    if let canary = selectMachineCanary(rows) {
      setCanaryPhase(.updating, canary: canary.target, waiting: rows.filter { $0.id != canary.id }.map(\.target), rollout: rollout)
    }
    Task { @MainActor [weak self] in
      guard let self else { return }
      let result = await runMachineCanaryFleetUpdate(rows, deps: MachineCanaryFleetDeps(
        update: { [weak self] target in
          await self?.sendOrAwaitUpdate(target) ?? .failed("\(Brand.name) could not ask \(target.name) to update.", now: Date())
        },
        waitForHealthy: { [weak self] target, attempt in
          await self?.waitForCanaryHealthy(target, attempt: attempt, rollout: rollout) ?? .cancelled
        },
        isCancelled: { rollout.cancelled },
        onPhase: { [weak self] phase, canary, waiting in
          self?.setCanaryPhase(phase, canary: canary, waiting: waiting, rollout: rollout)
        }
      ))
      self.finishCanaryRollout(result, rows: rows, origin: origin)
    }
  }

  private func setCanaryPhase(_ phase: MachineCanaryPhase, canary: MachineUpdateTarget, waiting: [MachineUpdateTarget], rollout: MachineCanaryRollout) {
    switch phase {
    case .updating, .verifying:
      rollouts[canary.id] = rollout
      canaryPhases[canary.id] = phase
      waitingOn[canary.id] = nil
      if !rollout.cancelled {
        for machine in waiting { waitingOn[machine.id] = MachineCanaryWaitingOn(canaryId: canary.id, canaryName: canary.name) }
      }
    case let .done(released):
      rollouts[canary.id] = nil
      canaryPhases[canary.id] = nil
      // Released: each send claims its machine (`sendUpdate`); otherwise the rest is let go now.
      if !released { clearWaiting(onCanary: canary.id) }
    }
  }

  private func clearWaiting(onCanary canaryId: String) {
    waitingOn = waitingOn.filter { $0.value.canaryId != canaryId }
  }

  /// "Cancel" beside a machine waiting on a canary: the machines still waiting
  /// are not sent anything. The canary's own update, already sent, carries on.
  func cancelCanaryRollout(canaryId: String) {
    rollouts[canaryId]?.cancel()
    clearWaiting(onCanary: canaryId)
  }

  private func finishCanaryRollout(_ result: MachineCanaryFleetResult, rows: [MachineUpdateConfirmation.Row], origin: String) {
    // Nothing a rollout reserved outlives it.
    let ids = Set(rows.map(\.target.id))
    waitingOn = waitingOn.filter { !ids.contains($0.key) }
    for id in ids { canaryPhases[id] = nil }
    if let canary = result.canary { rollouts[canary.id] = nil }
    guard result.outcome != .single else { return }
    machineUpdateLog.info("canary rollout outcome=\(result.outcome.rawValue, privacy: .public) sent=\(result.sent.count) untouched=\(result.untouched.count)")
    ProductAnalytics.shared.captureCanaryFleetUpdate(outcome: result.outcome.rawValue)
    guard result.stoppedByCanary else { return }
    CrashReporting.capture(
      result.outcome == .canaryTimeout ? MachineCanaryStopError.canaryTimeout : MachineCanaryStopError.canaryFailed,
      context: ["area": "machine_updates.canary_stopped", "outcome": result.outcome.rawValue, "untouched": String(result.untouched.count)]
    )
    ADEHaptics.warning()
    canaryStopped = MachineCanaryStopped(origin: origin, result: result)
  }

  /// "Try again" after a canary stopped the rollout: the same machines, canary
  /// first. A canary another request holds now is left alone, never skipped.
  func retryCanaryRollout(_ stopped: MachineCanaryStopped) {
    dismissCanaryStopped(stopped)
    guard let canary = stopped.result.canary,
          !updatingKeys.contains(canary.id), !isInCanaryRollout(canary.id) else { return }
    let rows = [canary] + stopped.result.untouched.filter { !updatingKeys.contains($0.id) && !isInCanaryRollout($0.id) }
    if rows.count > 1 {
      startCanaryRollout(rows, origin: stopped.origin)
    } else {
      Task { @MainActor [weak self] in _ = await self?.sendOrAwaitUpdate(canary.target) }
    }
  }

  /// "Update remaining anyway": only the machines the canary left untouched,
  /// all at once. The canary is not sent again; Try again does that.
  func updateRemainingAnyway(_ stopped: MachineCanaryStopped) {
    dismissCanaryStopped(stopped)
    for row in stopped.result.untouched where !updatingKeys.contains(row.id) && !isInCanaryRollout(row.id) {
      run(row.target)
    }
  }

  func dismissCanaryStopped(_ stopped: MachineCanaryStopped) {
    if canaryStopped?.id == stopped.id { canaryStopped = nil }
  }

  /// The machine as the phone sees it now, for the canary wait.
  private func canaryView(for key: String) -> MachineCanaryView? {
    guard let syncService else { return nil }
    if key == syncService.focusedMachineKey {
      return MachineCanaryView(
        live: syncService.connectionState == .connected,
        version: syncService.hostAppVersionByMachineKey[key],
        facts: syncService.hostUpdateFactsByMachineKey[key]
      )
    }
    guard let machine = fleet?.machine(for: key) else { return nil }
    return MachineCanaryView(
      live: machine.state == .live,
      version: machine.appVersion ?? syncService.hostAppVersionByMachineKey[key],
      facts: machine.updateFacts ?? syncService.hostUpdateFactsByMachineKey[key]
    )
  }

  /// Any change to the phone's live machine state, settled for a moment so a
  /// burst of hello fields reads once.
  private var liveMachineChanges: AnyPublisher<Void, Never> {
    var sources: [AnyPublisher<Void, Never>] = []
    if let syncService { sources.append(syncService.objectWillChange.map { _ in () }.eraseToAnyPublisher()) }
    if let fleet { sources.append(fleet.objectWillChange.map { _ in () }.eraseToAnyPublisher()) }
    return Publishers.MergeMany(sources)
      .debounce(for: .milliseconds(300), scheduler: DispatchQueue.main)
      .eraseToAnyPublisher()
  }

  private func waitForCanaryHealthy(_ target: MachineUpdateTarget, attempt: MachineUpdateAttempt, rollout: MachineCanaryRollout) async -> MachineCanaryVerdict {
    #if DEBUG
    if fixture != nil { return .healthy }
    #endif
    if rollout.cancelled { return .cancelled }
    let timeout = machineCanaryTimeout(attempt, now: Date())
    let changes = liveMachineChanges
    return await withCheckedContinuation { continuation in
      let waiter = MachineCanaryWaiter(
        attempt: attempt,
        targetVersion: target.targetVersion,
        timeoutReason: "\(target.name) wasn’t back on \(target.targetVersion) in time.",
        readView: { [weak self] in self?.canaryView(for: target.id) },
        continuation: continuation
      )
      rollout.onCancel = { waiter.finish(.cancelled) }
      waiter.start(changes: changes, timeout: timeout)
    }
  }

  /// Sends the update, unless an earlier one to this machine is still landing:
  /// then that one is waited on instead of sending it twice (Try again after a
  /// timeout).
  private func sendOrAwaitUpdate(_ target: MachineUpdateTarget) async -> MachineUpdateAttempt {
    if let existing = attempts[target.id], existing.pendingVersion != nil,
       let view = canaryView(for: target.id),
       describeMachineUpdateAttempt(existing, live: view.live, version: view.version, facts: view.facts, now: Date()).inFlight {
      waitingOn[target.id] = nil
      return existing
    }
    return await sendUpdate(target)
  }

  // MARK: Send

  private func run(_ target: MachineUpdateTarget) {
    Task { @MainActor [weak self] in _ = await self?.sendUpdate(target) }
  }

  /// Sends one machine its update and records the attempt.
  private func sendUpdate(_ target: MachineUpdateTarget) async -> MachineUpdateAttempt {
    // This send claims the machine from any rollout that held it.
    waitingOn[target.id] = nil
    #if DEBUG
    if fixture != nil {
      // The reply a machine sends as it restarts; nothing is sent.
      let attempt = MachineUpdateAttempt.fromResult(
        ["ok": true, "updateApplied": true, "targetVersion": target.targetVersion],
        name: target.name,
        now: Date()
      )
      attempts[target.id] = attempt
      return attempt
    }
    #endif
    updatingKeys.insert(target.id)
    attempts[target.id] = nil
    let attempt: MachineUpdateAttempt
    do {
      let raw = try await send(
        machineUpdateAndRestartRemoteAction,
        args: [
          "targetVersion": target.targetVersion,
          "requestedBy": ["machineName": UIDevice.current.name, "clientKind": "ios"],
        ],
        machineKey: target.id,
        timeoutNanoseconds: Self.updateTimeoutNanoseconds
      )
      attempt = MachineUpdateAttempt.fromResult(raw, name: target.name, now: Date())
    } catch let error where Self.lostAnswer(error) {
      // Sent, and the answer lost to the restart or the link: wait for the
      // machine to come back on the version it was sent.
      attempt = MachineUpdateAttempt(
        ok: true,
        message: "Lost touch with \(target.name) while it updated — checking when it’s back.",
        pendingVersion: target.targetVersion,
        downloading: false,
        startedAt: Date()
      )
    } catch {
      attempt = .failed(Self.sendFailureMessage(error, name: target.name), now: Date())
    }
    machineUpdateLog.info("update machine=\(target.id, privacy: .public) target=\(target.targetVersion, privacy: .public) ok=\(attempt.ok) pending=\(attempt.pendingVersion ?? "-", privacy: .public)")
    updatingKeys.remove(target.id)
    attempts[target.id] = attempt
    if attempt.ok { ADEHaptics.success() } else { ADEHaptics.error() }
    scheduleClock()
    return attempt
  }

  /// The restart drops the link the reply would come back on. A reply lost
  /// that way is not a failure; the reconnect tells. Anything else is: an
  /// answered error, a refused command (6), or a refusal before sending (15,
  /// 41).
  ///
  /// Lost means only these: the focused link closed under the request (26),
  /// a machine's own link closed under it (14; `send` checked it was live
  /// first), or the wait ran out (23). The update is runtime-scoped, so 26's
  /// "needs the lane's project" never applies.
  private static func lostAnswer(_ error: Error) -> Bool {
    if isRemoteCommandApplicationError(error) || isSyncHostUnavailableError(error) { return false }
    let nsError = error as NSError
    return nsError.domain == "ADE" && [14, 23, 26].contains(nsError.code)
  }

  private static func sendFailureMessage(_ error: Error, name: String) -> String {
    let message = error.localizedDescription.trimmingCharacters(in: .whitespacesAndNewlines)
    return message.isEmpty ? "\(Brand.name) could not ask \(name) to update." : message
  }

  private func readImpact(machineKey: String) async -> MachineUpdateImpact {
    #if DEBUG
    if let fixture { return fixture.impacts[machineKey] ?? .unknown }
    #endif
    guard canAsk(machineKey: machineKey) else { return .unknown }
    do {
      let raw = try await send(
        machineUpdateImpactRemoteAction,
        args: [:],
        machineKey: machineKey,
        timeoutNanoseconds: Self.impactTimeoutNanoseconds
      )
      return MachineUpdateImpact(json: raw) ?? .unknown
    } catch {
      machineUpdateLog.notice("update impact read failed machine=\(machineKey, privacy: .public) error=\(error.localizedDescription, privacy: .public)")
      return .unknown
    }
  }

  private func send(_ action: String, args: [String: Any], machineKey: String, timeoutNanoseconds: UInt64) async throws -> Any {
    guard let syncService else { throw Self.unreachable }
    if machineKey == syncService.focusedMachineKey {
      return try await syncService.sendCommand(
        action: action,
        args: args,
        // A slow update must not tear down the phone's main connection.
        disconnectOnTimeout: false,
        timeoutNanoseconds: timeoutNanoseconds
      )
    }
    // Live before sending, so a failure after this is the link closing under it.
    guard let connection = fleet?.connection(for: machineKey),
          fleet?.isLive(machineKey) == true else { throw Self.unreachable }
    return try await connection.sendCommand(
      action: action,
      args: args,
      projectId: nil,
      projectRootPath: nil,
      timeoutNanoseconds: timeoutNanoseconds
    )
  }

  private static let unreachable = NSError(
    domain: "ADE",
    code: 41,
    userInfo: [NSLocalizedDescriptionKey: "That machine isn’t connected right now."]
  )

  /// One wake-up at the earliest in-flight attempt's deadline, so its row
  /// stops reading "reconnecting…" once the wait is over. Before then it looks
  /// again every so often: a brain that came back on the old version fails
  /// the attempt a minute after it started (`machineUpdateOldBrainSettle`),
  /// and nothing else redraws the row then.
  private func scheduleClock() {
    clockTask?.cancel()
    let now = Date()
    let deadlines = attempts.values
      .filter { $0.pendingVersion != nil }
      .map { $0.startedAt.addingTimeInterval($0.grace) }
      .filter { $0 > now }
      .map { min($0, now.addingTimeInterval(machineUpdateRecheck)) }
    guard let next = deadlines.min() else { return }
    clockTask = Task { @MainActor [weak self] in
      let seconds = max(0, next.timeIntervalSinceNow) + 0.25
      try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
      guard !Task.isCancelled, let self else { return }
      self.clock = Date()
      self.scheduleClock()
    }
  }
}

// MARK: - Updating, as every row reads it

/// Whether a machine this phone cannot reach right now reads as "Updating…"
/// rather than "Can't reach" or "Offline". Gathers the three signals (the
/// machine's own announcement over its link, the account directory's row, and
/// an "Update & restart" this phone sent) and hands them to
/// `resolveSyncMachineUpdatingState`, which fails closed. A download in flight
/// never counts: only an install stops the machine.
@MainActor
func syncMachineUpdatingVerdict(
  machineKey: String?,
  account: AccountMachine?,
  connected: Bool,
  currentVersion: String?,
  facts: HostUpdateFacts?,
  manuallyDisconnected: Bool,
  syncService: SyncService,
  fleet: MachineFleet?,
  updates: MachineUpdateStore = .shared,
  now: Date = Date()
) -> SyncMachineUpdatingVerdict? {
  let isFocused = machineKey != nil && machineKey == syncService.focusedMachineKey
  let hostLive = machineKey.flatMap { key in
    syncService.hostLiveUpdatingByMachineKey[key] ?? fleet?.machine(for: key)?.hostLiveUpdating
  }
  let callerInstall = machineKey.flatMap { updates.attempts[$0] }.flatMap { attempt -> SyncMachineCallerInstall? in
    guard attempt.ok, let pending = attempt.pendingVersion else { return nil }
    return SyncMachineCallerInstall(pendingVersion: pending, startedAt: attempt.startedAt, downloading: attempt.downloading)
  }
  return resolveSyncMachineUpdatingState(SyncMachineUpdatingInput(
    now: now,
    platform: account?.platform,
    connected: connected,
    currentVersion: currentVersion,
    hostStartedAt: facts?.brainStartedAt,
    thisComputerOffline: syncService.networkPathUnavailable,
    manuallyDisconnected: manuallyDisconnected,
    // A refused pairing is not a restart.
    errorFailure: isFocused && syncService.lastPairingFailure != nil ? "auth" : nil,
    sleepState: account?.sleepState,
    sleepStateAt: machineLastSeenDate(epochMilliseconds: account?.sleepStateAt),
    hostLive: hostLive,
    directory: account?.directoryUpdating,
    callerInstall: callerInstall
  ))
}
