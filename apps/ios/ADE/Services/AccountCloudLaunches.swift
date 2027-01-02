import Foundation
import OSLog
import SwiftUI

/// The desktop's name for a project's own checkout (`PRIMARY_LANE_DISPLAY_NAME`).
private let cloudLaunchPrimaryLaneName = "Main checkout"

private let cloudLaunchLog = Logger(subsystem: "com.ade.ios", category: "cloud-launches")

// A chat on ADE Cloud started from the phone with no computer of the
// person's own: `POST /cloud/launches` on the account server, with the
// account project's id. The server makes the computer, clones the repo, waits
// for the provider sign-in and sends the first message, which it keeps, so
// the app may close. The web app sends the same request
// (`apps/desktop/src/renderer/webclient/adapter/cloudChatLaunches.ts`); the contract
// is `apps/account-directory/src/cloud/contract.ts` (read in
// `CloudLaunchContract.swift`; start args in `CloudLaunchArgs.swift`, setup
// steps in `CloudSetupSteps.swift`).

// MARK: - Store

private extension CloudCliRecovery {
  /// The list names a renamed repository's address from the start, the full
  /// record names its address now. That difference is not a new recovery.
  var withoutOrigin: CloudCliRecovery {
    CloudCliRecovery(launchId: launchId, instanceId: instanceId, laneId: laneId, machineKey: machineKey,
      origin: "", modelId: modelId, login: login)
  }
}

struct CloudCliSignInTarget {
  fileprivate let generation: Int
  fileprivate let recovery: CloudCliRecovery
  let host: ProviderAccountsHost
  let projectId: String
  let rootPath: String?
}

/// When a sign-in read or save started: the account and the sign-in revision
/// then (`AccountCloudLaunchStore.signInsStamp()`).
struct AccountSignInsStamp: Equatable {
  fileprivate let account: Int
  fileprivate let revision: Int
}

/// The phone's ADE Cloud chat launches: the ones it started, and the
/// account's active ones from any device (`GET /cloud/launches?active=1`), so
/// a launch started on the web shows here too. While a launch is in
/// progress and the app is in front, each is read again with a backoff from
/// 3 s to 10 s; nothing is read while none is in progress.
@MainActor
final class AccountCloudLaunchStore: ObservableObject {
  static let shared = AccountCloudLaunchStore()

  struct PendingSwitch: Equatable {
    let label: String
    let startedAt = Date()
  }

  struct Entry: Identifiable, Equatable {
    var pendingSwitch: PendingSwitch?
    var id: String { launchId }
    let launchId: String
    /// `github.com/owner/repo`, lowercased.
    var origin: String?
    var prompt: String
    var provider: String?
    var modelId: String?
    var record: CloudLaunchRecord?
    /// The start itself failed: the server refused, or it never got the start.
    var startError: String?
    /// A GitHub access refusal's one-tap way out ("Select repo on GitHub"), shown under `startError`.
    var startGitHubAction: CloudGitHubRefusalAction?
    /// Cancelled, but its computer's delete is owed: the server's sentence
    /// (it deletes it later, every minute, and charges nothing from the cancel).
    var deleteOwed: String?
    /// The start got no clear answer (a timeout, a gateway error, a dropped
    /// connection), so the launch is followed by its id: the server may have
    /// kept it and made the computer anyway. The message is the one to show if
    /// the server turns out not to have it (a 404) or sent it back to `draft`.
    var answerLost: String?
    /// The start surely did not reach ADE Cloud as a launch (signed out, a
    /// file upload failed, or the server refused it), so nothing runs under
    /// this id. With no answer at all it may have: the launch stays, with Retry.
    var startNeverReached = false
    /// The server has no such launch any more (it expired): a start under its id would run the prompt again, so it has no Retry.
    var expired = false
    /// The start this phone sent; a launch found from another device uses its record's `request`.
    var body: RemoteJSONValue?
    /// Frozen at Send, including the revision the person saw. Retry must not
    /// substitute the latest default or the key currently occupying a slot.
    var connectionLaunch: NewChatConnectionLaunch?
    /// `chat` (a chat and its first message) or `lane` (a lane alone, as "New
    /// computer" for a lane kept without one starts it).
    var kind: String = "chat"
    var laneId: String?
    var laneName: String?
    /// When this phone first knew the launch: its message's time on the launch's chat page.
    var startedAt = Date()
    /// This phone started it (not read from the account's list): its new
    /// computer connects on its own once it runs (`connectWhenReady`).
    var startedHere = false
    /// The files sent with the first message, as its bubble shows them on
    /// this phone (`workCloudLaunchShownFiles`): an image by its thumbnail, a
    /// file by its name. A launch read from another device uses the names in
    /// its record's request (`requestFiles`).
    var shownFiles: [AgentChatFileRef] = []

    var isLane: Bool { kind == "lane" }
    /// A model switch on any device supersedes this phone's pick at Send.
    var shownModelId: String? { record?.modelId ?? modelId }
    var shownProvider: String? { record?.provider ?? provider }
    /// A start whose answer was lost is followed as in progress, even over an
    /// older failed record (a Retry): the server may run it already.
    var inProgress: Bool { startError == nil && (answerLost != nil || (record?.inProgress ?? true)) }
    /// The start failed, the launch failed, or it was cancelled.
    var failed: Bool { startError != nil || (answerLost == nil && record?.failed == true) }
    var cancelled: Bool { record?.cancelled == true }
    /// Its lane was deleted (`CloudLaunchRecord.laneDeleted`): its row leaves the lists, and its open page says so.
    var laneDeleted: Bool { startError == nil && answerLost == nil && record?.laneDeleted == true }
    /// A Retry can't start it again: its prompt may have run.
    var retryRefused: Bool { expired || record?.retryRefused == true }
    /// Only the lane's own setup failed: its computer is up and can start the
    /// chat without it. The host's rule for its own launches
    /// (`chatLaunchCanStartAnyway`), read from the server's record.
    var canStartAnyway: Bool {
      guard !isLane, !retryRefused, startError == nil, answerLost == nil, let record, record.state == "failed",
            record.instanceId != nil, !record.computerGone, record.sessionId == nil else { return false }
      return record.stages.first { $0.status == "failed" }?.id == ChatLaunchStageId.environment.rawValue
    }
    /// The launch's page can queue a message now.
    var canQueueMessages: Bool { !isLane && startError == nil && record?.takesMessages == true }
    /// Still worth reading again: in progress, a lane launch whose computer
    /// runs its checkout and setup (it ends `done` or `failed`), or a chat
    /// launch running before the server has named its chat (the card's Open
    /// chat needs that id).
    var awaitsChat: Bool {
      guard startError == nil else { return false }
      if answerLost != nil { return true }
      guard let record else { return false }
      return record.inProgress || (record.state == "running" && (isLane || record.sessionId == nil))
    }
  }

  /// A file the first message carries: uploaded to the launch before its start.
  struct LaunchFile: Equatable {
    let fileId: String
    let name: String
    let contentType: String
    let data: Data
    let intent: String?
  }

  @Published private(set) var entries: [Entry] = []
  /// Files not yet on the server, per launch: a retried start sends the rest.
  private var pendingFiles: [String: [LaunchFile]] = [:]
  /// Launches whose start (uploads, then the start call) is running.
  private var startingLaunchIds: Set<String> = []
  /// Launches whose start was sent and got no clear answer (a lost
  /// response, a timeout): the launch may exist on ADE Cloud, so a later
  /// refusal never makes it discardable.
  private var startsMaybeMade: Set<String> = []
  /// Finished or failed launches the person hid on this phone, kept per
  /// account for two weeks (the server lists a failure for a day). Never shared
  /// between accounts.
  @Published private var hiddenIds: Set<String> = []
  /// The account whose hidden ids `hiddenIds` holds; nil before the first read.
  private var hiddenIdsUserId: String?
  /// Launches this app run already connected on its own (`connectWhenReady`).
  private var autoConnectedLaunchIds: Set<String> = []
  /// The connect of a launch's new computer still out: the automatic one and
  /// the launch page's share it (`connectComputer`).
  private var connectTasks: [String: Task<CloudLaunchConnectOutcome, Never>] = [:]
  /// What each launch's connect waits on now (the page's progress line);
  /// cleared when it ends.
  @Published private(set) var connectPhases: [String: CloudLaunchConnectPhase] = [:]
  /// A launch whose page Work opens next, asked from outside Work (the Hub's
  /// send). Work takes it once the account project it names shows.
  @Published private(set) var pageRequest: CloudLaunchPageRequest?
  /// A message whose send got no clear answer, per launch: sending the same
  /// text again reuses its id, so a send that did reach ADE Cloud is not kept twice.
  private var unconfirmedMessages: [String: (text: String, messageId: String)] = [:]
  /// Each chat launch's messages after the first, as the server last listed
  /// them: the launch's page shows them as queued bubbles.
  @Published private(set) var laterMessages: [String: [CloudLaunchMessage]] = [:]
  /// Launches whose last message read got no answer: the page says so, with Try again.
  @Published private(set) var messageReadFailed: Set<String> = []
  /// Sends that went through, per launch: a message read out during one may
  /// predate it and is dropped, so it can't hide the message just sent.
  private var messageSends: [String: Int] = [:]
  @Published private(set) var catalog: CloudModelCatalog?
  @Published private(set) var catalogError: String?
  private var catalogRevision = 0
  private var catalogReadAt: Date?
  /// Provider sign-ins ADE desktop carried to ADE Cloud (`carried` of
  /// `GET /cloud/sign-ins`), read with the catalog. Empty until read.
  @Published private(set) var carriedSignIns: [String: Bool] = [:]
  /// The whole answer of that read, for the new chat's free default
  /// (`workCloudNothingSignedIn`). Nil until read.
  @Published private(set) var accountSignIns: CloudAccountSignIns?
  /// Error from the last failed `GET /cloud/sign-ins` read; nil when idle or succeeded.
  @Published private(set) var signInsError: String?

  private var pollTask: Task<Void, Never>?
  /// Bumped for each poll loop and by `reset`: a loop clears the handle only while it is still the current one.
  private var pollGeneration = 0
  /// Bumped by `reset`: an answer to a read the last account made lands nowhere.
  /// A page that follows the account's launches reads them again when it moves.
  private(set) var accountGeneration = 0
  @Published private(set) var submittedCliRecoveries: Set<String> = []
  /// The account generation whose ADE Cloud sign-ins were read: a read that
  /// failed or was cancelled leaves it behind, so the next load reads again.
  @Published private(set) var signInsReadGeneration: Int?
  /// True only once `accountSignIns` reflects a completed read since the last
  /// `signInsMayHaveChanged()` or account switch (not a stale cached value while a reload is in flight).
  var hasCurrentAccountSignIns: Bool {
    signInsReadGeneration == accountGeneration && accountSignIns != nil
  }
  var currentAccountSignIns: CloudAccountSignIns? {
    hasCurrentAccountSignIns ? accountSignIns : nil
  }
  /// The last answer that knew the saved subscriptions. A read still out, or
  /// one the vault didn't answer, signs nobody out. Key versions never come from here.
  @Published private(set) var planSignIns: CloudAccountSignIns?
  func launchKeyVersion(_ provider: String) -> CloudKeyVersion? {
    currentAccountSignIns?.launchKeyVersion(provider)
  }
  /// A successful test can clear a rejection without rotating the key.
  /// Receipts live only for the current account and never authorize a new route.
  struct KeyConfirmation {
    let id = UUID()
    let version: CloudKeyVersion
  }
  private(set) var keyConfirmations: [String: KeyConfirmation] = [:]

  func confirmKeyVersion(_ value: String?, for provider: NativeApiKeyProvider) {
    let id = provider.settingsProviderId
    guard let version = CloudKeyVersion(value) else {
      keyConfirmations[id] = nil
      return
    }
    keyConfirmations[id] = KeyConfirmation(version: version)
  }

  /// Bumped when a save's answer lands or the sign-ins may have changed: a
  /// read that started before it is older than what the store knows.
  private var signInsRevision = 0
  private var activeReadAt: Date?
  /// The read of the active launches that is out: every page that asks shares it.
  private var activeRead: Task<Void, Never>?
  private var activeReadsStarted = 0
  private static let lastModelKey = "ade.cloudChat.lastModel.v1"

  func entries(
    forOrigin origin: String,
    instances: [CloudServerInstance] = [],
    projects: [AccountProject]? = nil
  ) -> [Entry] {
    let key = AccountProject.normalizeCloudOrigin(origin)
    guard !key.isEmpty else { return [] }
    let liveProjects = projects ?? AccountProjectStore.shared.liveProjects
    return entries.filter {
      let entryOrigin = $0.record?.projectOrigin ?? $0.origin
      return cloudSameRepository(entryOrigin, origin, projects: liveProjects)
        && $0.record?.state != "cancelled"
        && !$0.laneDeleted
        && !hiddenIds.contains($0.launchId)
        && !isReplaced($0.launchId, instances: instances)
    }
  }

  /// A failed launch whose lane runs on another computer now: a later launch
  /// replaced it, so it is nothing to retry (a Retry would give the lane a
  /// second computer).
  func isReplaced(_ launchId: String, instances: [CloudServerInstance]) -> Bool {
    guard let record = entries.first(where: { $0.launchId == launchId })?.record,
          record.state == "failed",
          let laneId = record.laneId.flatMap({ nonEmptyTrimmed($0) }) else { return false }
    return instances.contains { instance in
      instance.laneId == laneId && instance.id != record.instanceId && !instance.isGone && instance.status != "deleting"
    }
  }

  /// Hide: a finished or failed launch's card leaves this phone's project page.
  func hide(_ launchId: String) {
    loadHiddenIfNeeded()
    hiddenIds.insert(launchId)
    guard let userId = hiddenIdsUserId else { return }
    var saved = Self.savedHidden(userId)
    saved[launchId] = Date().timeIntervalSince1970
    let kept = saved.sorted { $0.value > $1.value }.prefix(Self.hiddenMax)
    UserDefaults.standard.set(Dictionary(uniqueKeysWithValues: kept.map { ($0.key, $0.value) }), forKey: Self.hiddenKey(userId))
  }

  private static let hiddenKeepSeconds: TimeInterval = 14 * 24 * 60 * 60
  private static let hiddenMax = 200

  private static func hiddenKey(_ userId: String) -> String {
    "ade.cloudLaunches.hidden.v1.\(userId)"
  }

  /// The account's hidden launch ids with when each was hidden, the old ones left out.
  private static func savedHidden(_ userId: String) -> [String: Double] {
    let raw = UserDefaults.standard.dictionary(forKey: hiddenKey(userId)) ?? [:]
    let now = Date().timeIntervalSince1970
    return raw.compactMapValues { $0 as? Double }.filter { now - $0.value < hiddenKeepSeconds }
  }

  /// Reads the signed-in account's hidden ids once per account.
  private func loadHiddenIfNeeded() {
    let userId = AccountService.shared.identity?.userId
    guard userId != hiddenIdsUserId else { return }
    hiddenIdsUserId = userId
    hiddenIds = userId.map { Set(Self.savedHidden($0).keys) } ?? []
  }

  func isHidden(_ launchId: String) -> Bool {
    hiddenIds.contains(launchId)
  }

  /// The connections list expires sooner than the catalog. A change made on
  /// another computer should reach the picker as soon as Settings sees it.
  func reconcileApiConnections(_ items: [ApiConnectionItem], using sync: SyncService) {
    guard let catalog else { return }
    var expected: [String: (item: ApiConnectionItem, displayName: String)] = [:]
    for item in items where item.openCodeConsole != true && item.whereScope.allowsCloud && item.effectiveHarnesses.contains(.opencode) {
      for model in item.models {
        let id = openCodeRegistryId(source: "daex-\(item.id)", modelId: model)
        expected[id] = (item, item.displayName(forModel: model))
      }
    }
    let models = catalog.providers.first { $0.provider == "opencode" }?.models ?? []
    let saved = models.filter { $0.id.hasPrefix("opencode/daex-") }
    func isStale(_ model: CloudCatalogModel) -> Bool {
      guard let known = expected[model.id], known.displayName == model.displayName else { return true }
      // An older server names no connection, so there is nothing more to compare.
      guard let connectionName = model.apiConnectionName else { return false }
      return connectionName != known.item.name || model.apiKeyTested != known.item.keyTested
    }
    guard saved.count != expected.count || saved.contains(where: { isStale($0) }) else { return }
    apiConnectionsChanged(using: sync, keepingModelIds: Set(expected.keys))
  }

  /// Saved API connections are account-specific. A list started before the
  /// edit must never put a revoked model back in the picker, while keeping the
  /// current catalog visible during refresh.
  func apiConnectionsChanged(using sync: SyncService, pruningConnectionId: String? = nil, keepingModelIds: Set<String>? = nil) {
    catalogRevision &+= 1
    catalogReadAt = nil
    catalogError = nil
    if let current = catalog, pruningConnectionId != nil || keepingModelIds != nil {
      let prefix = pruningConnectionId.map { "opencode/daex-\($0)/" } ?? "opencode/daex-"
      func keep(_ id: String) -> Bool { !id.hasPrefix(prefix) || keepingModelIds?.contains(id) == true }
      var pruned = false
      let providers = current.providers.map { entry -> CloudCatalogProvider in
        guard entry.provider == "opencode" else { return entry }
        let kept = entry.models.filter { keep($0.id) }
        guard kept.count != entry.models.count else { return entry }
        pruned = true
        let nextDefault = entry.defaultModelId.flatMap { keep($0) ? $0 : nil }
        return CloudCatalogProvider(
          provider: entry.provider,
          label: entry.label,
          remoteSignIn: entry.remoteSignIn,
          defaultModelId: nextDefault,
          models: kept
        )
      }
      if pruned {
        catalog = CloudModelCatalog(version: current.version, providers: providers)
        WorkModelCatalogRevision.shared.bump()
      }
    }
    Task { await loadCatalogIfNeeded(using: sync) }
  }

  func loadCatalogIfNeeded(using sync: SyncService) async {
    let generation = accountGeneration
    let revision = catalogRevision
    let needsCatalog = catalog == nil || (catalogReadAt.map { Date().timeIntervalSince($0) >= 60 } ?? true)
    let needsSignIns = signInsReadGeneration != generation
    guard needsCatalog || needsSignIns else { return }
    guard let client = await sync.cloudServerClient() else { return }
    // Told only after both reads, and only for this account: the bump
    // restarts the suggestion's task, which would cancel the sign-in read
    // below while it waits on this.
    var catalogRead = false
    defer { if catalogRead && generation == accountGeneration { WorkModelCatalogRevision.shared.bump() } }
    if needsCatalog {
      do {
        let read = try await client.modelCatalog()
        guard generation == accountGeneration, revision == catalogRevision else { return }
        catalogReadAt = Date()
        if read != catalog {
          catalog = read
          catalogRead = true
        }
        catalogError = nil
      } catch {
        guard generation == accountGeneration, revision == catalogRevision else { return }
        catalogError = cloudServerFailureMessage(error)
      }
    }
    guard needsSignIns else { return }
    // The saved keys, and whether a desktop-only sign-in already reached DAEX Cloud.
    guard generation == accountGeneration else { return }
    let stamp = signInsStamp()
    signInsError = nil
    do {
      noteAccountSignIns(try await client.accountSignIns(), readAt: stamp)
    } catch {
      if stamp == signInsStamp() {
        signInsError = cloudServerFailureMessage(error)
      }
      cloudLaunchLog.notice("cloud_launches read=sign_ins failed error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
    }
  }

  /// Returns when DAEX Cloud's list is here, or when the caller is cancelled. Reads nothing by itself.
  func catalogArrives() async {
    for await list in $catalog.values where list != nil { return }
  }

  /// The new chat screen, or the model picker of a chat whose computer rests,
  /// opened: its next load reads the account's sign-ins again, so a sign-in or
  /// key saved or removed elsewhere since reaches the free default and the
  /// picker's list. Reads nothing by itself.
  func signInsMayHaveChanged() {
    signInsReadGeneration = nil
    signInsError = nil
    signInsRevision &+= 1
  }

  /// Take this when a sign-in read or save starts, and pass it back with its answer.
  func signInsStamp() -> AccountSignInsStamp {
    AccountSignInsStamp(account: accountGeneration, revision: signInsRevision)
  }

  /// The answer of a sign-in read (`GET /cloud/sign-ins`). The store keeps it
  /// only while the account is the same and no save or change came after
  /// the read started.
  func noteAccountSignIns(_ answer: CloudAccountSignIns, readAt stamp: AccountSignInsStamp) {
    guard stamp == signInsStamp() else { return }
    keepSignIns(answer)
  }

  /// The answer of a key save or removal. The store keeps it while the
  /// account is the same, and drops every read that started before it.
  func noteAccountSignIns(_ answer: CloudAccountSignIns, savedAt stamp: AccountSignInsStamp) {
    guard stamp.account == accountGeneration else { return }
    signInsRevision &+= 1
    keepSignIns(answer)
  }

  private func keepSignIns(_ answer: CloudAccountSignIns) {
    carriedSignIns = answer.carried
    accountSignIns = answer
    if !answer.unknown { planSignIns = answer }
    signInsError = nil
    signInsReadGeneration = answer.unknown ? nil : accountGeneration
  }

  /// The model the picker starts on: the last one used, when the list still
  /// has it, else a connected subscription's, else the first provider that signs in on the computer.
  func defaultModel(cli: Bool = false, allowTerminal: Bool = true) -> (provider: String, modelId: String)? {
    guard let catalog else { return nil }
    func allowed(_ model: CloudCatalogModel, provider: String) -> Bool {
      if model.id.hasPrefix("opencode/daex-") || (cli && workIsAdeFreeModel(model.id)) { return false }
      if provider == "opencode", ApiConnectionValidation.openCodeConsoleModelSource(model.id) != nil { return false }
      // A catalog credential is not a new-chat billing preference. The
      // picker applies an opted-in native key separately with its version.
      if provider == "copilot" { return model.credentialId == nil }
      return cli || ConnectionHarness(rawValue: provider)?.nativeKeyProvider == nil || model.credentialId == nil
    }
    if let saved = UserDefaults.standard.dictionary(forKey: Self.lastModelKey) as? [String: String],
       let provider = saved["provider"], let modelId = saved["modelId"],
       let row = catalog.providers.first(where: { $0.provider == provider }),
       row.models.contains(where: { $0.id == modelId && allowed($0, provider: provider) }) {
      return (provider, modelId)
    }
    let providers = catalog.providers.filter { row in row.models.contains { allowed($0, provider: row.provider) } }
    let first = providers.first { CloudPlanProvider(rawValue: $0.provider).map(CloudPlan.runs) == true } ?? providers.first {
      $0.remoteSignIn == "device" || $0.remoteSignIn == "url_paste" || ((cli || allowTerminal) && $0.remoteSignIn == "terminal")
    } ?? providers.first
    guard let first else { return nil }
    let models = first.models.filter { allowed($0, provider: first.provider) }
    let modelId = models.first(where: { $0.id == first.defaultModelId })?.id ?? models.first?.id
    return modelId.map { (first.provider, $0) }
  }

  /// Reads the account's active launches, at most every 20 s unless forced.
  /// Reads only: it starts no launch and wakes no computer. One read is out at
  /// a time, and it goes on when the page that asked for it closes.
  func refreshActive(using sync: SyncService, force: Bool = false) async {
    // Before the first list shows: a launch hidden on an earlier run stays off the page.
    loadHiddenIfNeeded()
    let generation = accountGeneration
    let startedBefore = activeReadsStarted
    while let running = activeRead {
      await running.value
      // A pull wants an answer from after the pull, so it reads once more.
      guard force, generation == accountGeneration, !Task.isCancelled else { return }
    }
    // Another pull that waited too made that read.
    if force, activeReadsStarted != startedBefore { return }
    if !force, let at = activeReadAt, Date().timeIntervalSince(at) < 20 { return }
    activeReadAt = Date()
    activeReadsStarted += 1
    let number = activeReadsStarted
    let read = Task { @MainActor in
      await readActive(generation: generation, using: sync)
      if activeReadsStarted == number { activeRead = nil }
    }
    activeRead = read
    await read.value
  }

  private func readActive(generation: Int, using sync: SyncService) async {
    guard let client = await sync.cloudServerClient() else {
      // The sign-in is not ready (a launch, no connection): nothing was read.
      if generation == accountGeneration { activeReadAt = nil }
      return
    }
    guard generation == accountGeneration else { return }
    // Each known launch before the read: a Retry or a poll that moves it meanwhile is newer than this list.
    let before = Dictionary(entries.map { ($0.launchId, $0.record) }, uniquingKeysWith: { first, _ in first })
    let list: [CloudLaunchRecord]
    do {
      list = try await client.activeLaunches()
    } catch {
      guard generation == accountGeneration else { return }
      // The next look (a page that opens, or 20 s later) tries again.
      activeReadAt = nil
      Self.noteReadFailed("active", error)
      return
    }
    guard generation == accountGeneration else { return }
    for summary in list {
      if let index = entries.firstIndex(where: { $0.launchId == summary.launchId }) {
        // A launch this phone knows: another device may have retried it, and its new computer can be in the same state
        // by now. The full record (with its request) stays while neither changed.
        let known = entries[index].record
        let moved = known?.state != summary.state || (summary.instanceId != nil && known?.instanceId != summary.instanceId)
          || known?.cliRecovery?.withoutOrigin != summary.cliRecovery?.withoutOrigin
        if moved, before[summary.launchId].map({ $0 == known }) ?? true {
          Self.take(summary, into: &entries[index])
        }
        continue
      }
      entries.append(Entry(
        launchId: summary.launchId,
        origin: summary.projectOrigin?.lowercased(),
        prompt: summary.prompt ?? "",
        provider: summary.provider,
        modelId: summary.modelId,
        record: summary,
        kind: summary.kind ?? "chat",
        laneId: summary.laneId,
        laneName: summary.laneName
      ))
    }
    // The list's summaries carry no request: read each failed launch in full, so Retry has it.
    // One that left the list since is read too: its lane may be deleted, and then it is no failure any more.
    let listedIds = Set(list.map(\.launchId))
    for entry in entries where !hiddenIds.contains(entry.launchId) && entry.startError == nil {
      let failed = entry.record?.state == "failed"
      // A finished lane launch is never on the list, and stays in the lane list: only its own record says that its lane was deleted.
      let finishedLane = entry.isLane && entry.record?.state == "done" && !entry.laneDeleted
      let leftList = (failed || finishedLane || entry.record?.state == "running") && !listedIds.contains(entry.launchId)
      // Also with this phone's own start: a summary doesn't say how far the agent was, and so if a Retry can work.
      guard leftList || (failed && entry.record?.request == nil) else { continue }
      do {
        let record = try await client.launch(entry.launchId)
        guard generation == accountGeneration else { return }
        // A Retry or a cancel during the read is newer than its answer.
        patch(entry.launchId) { if $0.record == entry.record { Self.take(record, into: &$0) } }
      } catch CloudServerClient.Failure.noAccess {
        // The server has it no more: an old failure goes, without a word.
        guard generation == accountGeneration else { return }
        if failed { entries.removeAll { $0.launchId == entry.launchId && $0.record == entry.record && $0.startError == nil } }
      } catch {
        guard generation == accountGeneration else { return }
        Self.noteReadFailed("status", error)
      }
    }
    guard generation == accountGeneration else { return }
    connectWhenReady(using: sync)
    poll(using: sync)
  }

  func connectionIssue(_ launch: NewChatConnectionLaunch) -> String? {
    let store = ApiConnectionsStore.shared
    return launch.issue(
      machineKey: IntegrationWhereScope.cloudKey, keptSeparate: false,
      connections: store.connections, preferences: store.preferences, loaded: store.loaded,
      cloudSignIns: currentAccountSignIns, cloudPlanOn: CloudPlan.isOn(launch.provider), signedIn: true, nativeKeys: store.nativeKeys
    )
  }

  enum StartOutcome {
    case created(String)
    case refused(String)
    case cancelled
  }

  /// Starts a chat on DAEX Cloud for one of the account's projects: on a new
  /// cloud lane named from the prompt, or on an existing cloud lane
  /// (`existingLane`, its lane id and name), with or without a computer.
  /// `checkoutMode` "primary" (a new project's first message) works in the
  /// main checkout: the start names no lane of its own.
  /// The composer keeps the draft until a retryable launch owns it.
  func start(
    accountProjectId: String,
    origin: String,
    prompt: String,
    provider: String,
    modelId: String,
    cli: Bool = false,
    presetId: String? = nil,
    instanceId: String? = nil,
    credentialId: String? = nil,
    expectedCloudKeyVersion: CloudKeyVersion? = nil,
    disableAutomaticApiKey: Bool = false,
    connectionChoice: NewChatConnectionChoice? = nil,
    effort: String? = nil,
    fast: Bool = false,
    runtimeMode: String? = nil,
    copilotContextTier: String? = nil,
    copilotAutoTier: String? = nil,
    displayText: String? = nil,
    contextAttachments: [RemoteJSONValue] = [],
    files: [CloudLaunchUploadFile] = [],
    existingLane: (id: String, name: String)? = nil,
    existingBranch: String? = nil,
    newLaneName: String? = nil,
    checkoutMode: String? = nil,
    os: String? = nil,
    sizeId: String? = nil,
    sizeChoice: String? = nil,
    shownFiles: [AgentChatFileRef] = [],
    using sync: SyncService,
    onCreated: (@MainActor (String) -> Void)? = nil
  ) async -> StartOutcome {
    let generation = accountGeneration
    let launchId = UUID().uuidString.lowercased()
    // A Google or Grok Build subscription sign-in must stay a sign-in even if
    // a Gemini or xAI key becomes eligible for automatic use while starting.
    let subscriptionCloudChat = (provider == "antigravity" || provider == "grok") && !cli && presetId == nil
      && credentialId == nil && expectedCloudKeyVersion == nil
    let connection = NewChatConnectionLaunch(
      provider: provider, modelId: modelId, cli: cli, presetId: presetId, instanceId: instanceId,
      credentialId: credentialId, cloudKeyVersion: expectedCloudKeyVersion?.value,
      disableAutomaticApiKey: disableAutomaticApiKey || subscriptionCloudChat || connectionChoice?.selection.id.hasPrefix("account:") == true,
      choice: connectionChoice
    )
    await ApiConnectionsStore.shared.prepareForLaunch(provider: provider, presetId: presetId, using: sync)
    guard generation == accountGeneration else { return .cancelled }
    let messageId = Self.newMessageId()
    // The access mode the composer shows, never a fixed `default` (a Bypass
    // pick started a chat that asked for every edit).
    let permission = runtimeMode.map {
      cloudLaunchPermissionFields(provider: provider, runtimeMode: $0, copilotContextTier: copilotContextTier, copilotAutoTier: copilotAutoTier)
    } ?? (permissions: "default", create: [:])
    var chat: [String: RemoteJSONValue] = [
      "provider": .string(provider),
      "modelId": .string(modelId),
      "permissions": .string(permission.permissions),
      "prompt": .string(prompt),
      "messageId": .string(messageId),
    ]
    if let effort = effort.flatMap({ nonEmptyTrimmed($0) }) { chat["effort"] = .string(effort) }
    if fast { chat["fast"] = .bool(true) }
    // The server takes the files first, then a start that names each by id and size.
    let launchFiles = files.enumerated().map { index, file in
      LaunchFile(
        fileId: "f\(index)-\(launchId.prefix(8))",
        name: file.name,
        contentType: file.contentType,
        data: file.data,
        intent: file.intent
      )
    }
    if !launchFiles.isEmpty {
      chat["attachments"] = .array(launchFiles.map { file -> RemoteJSONValue in
        var entry: [String: RemoteJSONValue] = [
          "fileId": .string(file.fileId),
          "name": .string(file.name),
          "contentType": .string(file.contentType),
          "sizeBytes": .number(Double(file.data.count)),
        ]
        if file.intent == "user_prompt" { entry["intent"] = .string("user_prompt") }
        return .object(entry)
      })
    }
    if !cli {
      for (key, value) in expectedCloudKeyVersion?.launchFields(explicit: credentialId == "default") ?? [:] {
        chat[key] = .string(value)
      }
    }
    var fields: [String: RemoteJSONValue] = [
      "launchId": .string(launchId),
      "kind": .string(cli ? "lane" : "chat"),
      // The server reads the origin from the account's project.
      "project": .object(["accountProjectId": .string(accountProjectId)]),
      (cli ? "cli" : "chat"): .object(chat),
      "madeBy": .object(["kind": .string("person")]),
    ]
    // The app's launch args (`cloudLaunchAppArgs`), which the computer lays
    // under the facts above (`launchPayloadOf`): the provider's own access
    // fields and the message's shown text. The first message's text travels
    // once, in `chat.prompt`. Only the selected key's id travels.
    var create = permission.create
    if let version = connectionChoice?.connectionKeyVersion { create["connectionKeyVersion"] = .string(version) }
    if let selected = connectionChoice?.openCodeSelection {
      create["openCodeSelection"] = .object(selected.wireFields.mapValues(RemoteJSONValue.string))
    }
    if let presetId { create["presetId"] = .string(presetId) }
    if let instanceId { create["instanceId"] = .string(instanceId) }
    if let credentialId { create["credentialId"] = .string(credentialId) }
    // Pin the same automatic revision in the computer's create request
    // and the compact server request. A pin alone never grants key use.
    if !cli, credentialId == nil, let expectedCloudKeyVersion {
      create["cloudKeyVersion"] = .string(expectedCloudKeyVersion.value)
    }
    if connection.disableAutomaticApiKey && !cli { create["disableAutomaticApiKey"] = .bool(true) }
    var message: [String: RemoteJSONValue] = ["text": .string("")]
    if let displayText = displayText.flatMap({ nonEmptyTrimmed($0) }), displayText != prompt.trimmingCharacters(in: .whitespacesAndNewlines) {
      message["displayText"] = .string(displayText)
    }
    // Issues ride the message as the desktop sends them: the computer adds
    // them to the prompt and links them to the chat.
    if !contextAttachments.isEmpty { message["contextAttachments"] = .array(contextAttachments) }
    // Kept within the server's cap, so a long issue or shown text never
    // refuses the whole start; Retry sends this same body. Without them the
    // chat would lose its issue or run looser than the pick, so a start
    // whose own settings are over the cap is refused here, never sent bare.
    let cloudFileIntents: [String?]? = launchFiles.contains(where: { $0.intent == "user_prompt" })
      ? launchFiles.map { file -> String? in file.intent == "user_prompt" ? "user_prompt" : nil }
      : nil
    guard let appArgs = cloudLaunchAppArgs(
      create: create,
      message: message,
      cloudFileIntents: cloudFileIntents
    ) else {
      return .refused(cloudLaunchTooBigMessage)
    }
    if cli {
      let wire = workRuntimeWireFields(provider: provider, mode: runtimeMode ?? workDefaultRuntimeMode(provider: provider))
      var controls: [String: RemoteJSONValue] = [
        "permissionMode": .string(wire.cliPermissionWord ?? "default"),
        "fastMode": .bool(fast)
      ]
      controls["reasoningEffort"] = chat["effort"]
      if let version = connectionChoice?.connectionKeyVersion { controls["connectionKeyVersion"] = .string(version) }
      controls["openCodeSelection"] = create["openCodeSelection"]
      if connectionChoice?.requiresCliLogin == true || ((provider == "copilot" || provider == "grok") && connection.disableAutomaticApiKey) {
        controls["disableAutomaticApiKey"] = .bool(true)
      }
      if let presetId { controls["presetId"] = .string(presetId) }
      if let instanceId { controls["instanceId"] = .string(instanceId) }
      if let credentialId { controls["credentialId"] = .string(credentialId) }
      if let expectedCloudKeyVersion { controls["cloudKeyVersion"] = .string(expectedCloudKeyVersion.value) }
      if let mode = wire.claudePermissionMode { controls["claudePermissionMode"] = .string(mode) }
      if let policy = wire.codexApprovalPolicy { controls["codexApprovalPolicy"] = .string(policy) }
      if let sandbox = wire.codexSandbox { controls["codexSandbox"] = .string(sandbox) }
      if let mode = wire.droidPermissionMode { controls["droidPermissionMode"] = .string(mode) }
      if let mode = wire.musePermissionMode { controls["musePermissionMode"] = .string(mode) }
      if let mode = wire.devinCliPermissionMode { controls["devinPermissionMode"] = .string(mode) }
      var launch: [String: RemoteJSONValue] = ["kind": .string("cli"), "cli": .object(controls)]
      if let cloudFileIntents {
        launch["cloudFileIntents"] = .array(cloudFileIntents.map { $0.map(RemoteJSONValue.string) ?? .null })
      }
      fields["launch"] = .object(launch)
    } else {
      fields["launch"] = appArgs
    }
    // A DAEX Cloud Mac, only for a new lane the person picked it for (Linux is left out).
    if os == "mac", existingLane == nil { fields["os"] = .string("mac") }
    // A new Linux lane's size, as the desktop sends it: `picked` when the
    // person chose it, `default` (the server may start a bigger one when
    // this project's setup needed it before) when the phone kept its default.
    let size = cloudSizeFields(sizeId, in: AccountCloudStore.shared.allSizes, orNearest: true)
    if os != "mac", existingLane == nil, !size.isEmpty {
      fields.merge(size.mapValues(RemoteJSONValue.string)) { _, asked in asked }
      if let sizeChoice { fields["sizeChoice"] = .string(sizeChoice) }
    }
    if checkoutMode == "primary", existingLane == nil {
      // A name without `autoName`: the server gives a start with no name one
      // from the message, and the computer would then rename the checkout.
      fields["checkoutMode"] = .string("primary")
      fields["lane"] = .object(["name": .string(cloudLaunchPrimaryLaneName)])
    } else if let existingLane {
      // Only a lane whose computer was deleted starts here (a lane with a
      // computer starts its chat on that computer): its new computer checks
      // out the lane's branch, not a fresh one from the default branch.
      var lane: [String: RemoteJSONValue] = ["id": .string(existingLane.id), "name": .string(existingLane.name)]
      if let existingBranch = existingBranch.flatMap({ nonEmptyTrimmed($0) }) { lane["existingBranch"] = .string(existingBranch) }
      fields["lane"] = .object(lane)
    } else {
      // A new lane's color: the first one no lane the phone lists for this
      // project uses (its computer holds only this lane, so it can't tell).
      let color = LaneColorPalette.nextAvailableColor(amongLanes: await sync.listedLanes(forOrigin: origin))
      guard generation == accountGeneration else { return .cancelled }
      var lane: [String: RemoteJSONValue] = [:]
      if let color { lane["color"] = .string(color) }
      if let newLaneName = newLaneName.flatMap({ nonEmptyTrimmed($0) }) {
        // The computer's brain renames the lane and its branch with the AI name.
        lane["name"] = .string(newLaneName)
        lane["autoName"] = .bool(true)
      }
      if !lane.isEmpty { fields["lane"] = .object(lane) }
    }
    // Lane discovery can suspend. Validate after the last await and before
    // taking ownership of the message and attachments from the composer.
    if let issue = connectionIssue(connection) { return .refused(issue) }
    if !launchFiles.isEmpty { pendingFiles[launchId] = launchFiles }
    if connectionChoice == nil, presetId == nil, instanceId == nil, credentialId == nil,
       !modelId.hasPrefix("opencode/daex-") {
      UserDefaults.standard.set(["provider": provider, "modelId": modelId], forKey: Self.lastModelKey)
    }
    let body: RemoteJSONValue = .object(fields)
    entries.insert(Entry(
      launchId: launchId,
      origin: origin.lowercased(),
      prompt: prompt,
      provider: provider,
      modelId: modelId,
      body: body,
      connectionLaunch: connection,
      kind: cli ? "cli" : "chat",
      startedHere: true,
      shownFiles: shownFiles
    ), at: 0)
    // The launch is listed from here on, so its page can show the start itself.
    onCreated?(launchId)
    await runStart(launchId, body: body, using: sync)
    return .created(launchId)
  }

  /// Asks Work to open `launchId`'s page once `accountProjectId` shows there.
  func requestPage(_ launchId: String, accountProjectId: String) {
    pageRequest = CloudLaunchPageRequest(launchId: launchId, accountProjectId: accountProjectId)
  }

  /// Work took the request (or it no longer applies).
  func clearPageRequest(_ request: CloudLaunchPageRequest) {
    if pageRequest == request { pageRequest = nil }
  }

  /// "New computer" for a lane ADE kept without one, as the desktop's
  /// (`useStartLaneOnNewComputer`): a lane launch for the same lane id, on its
  /// branch on GitHub, at the old computer's size when today's sizes still
  /// have it (else ADE Cloud's default). No chat and no first message; the
  /// computer brings back the lane's saved chats. Answers the launch id.
  @discardableResult
  func startLaneOnNewComputer(_ lane: CloudLaneWithoutComputer, sizeId: String?, os: String? = nil, using sync: SyncService) async -> String? {
    guard let origin = lane.projectOrigin.flatMap({ nonEmptyTrimmed($0) }), let branch = lane.branchName else { return nil }
    let launchId = UUID().uuidString.lowercased()
    var fields: [String: RemoteJSONValue] = [
      "launchId": .string(launchId),
      "kind": .string("lane"),
      "project": .object(["origin": .string(origin)]),
      // The desktop's `cloudLaneRestartBranchRef`: the branch as GitHub has it.
      "lane": .object([
        "id": .string(lane.laneId),
        "name": .string(lane.laneName),
        "existingBranch": .string("origin/\(branch)"),
      ]),
      "madeBy": .object(["kind": .string("person")]),
    ]
    // The lane keeps the color its saved chats carry, else the one the
    // project overview gives it (its CLI and shell copies count there too).
    let savedColor = sync.cloudSavedChats.first(where: { $0.laneId == lane.laneId && $0.laneColor != nil })?.laneColor
      ?? CloudAtRestStore.shared.lane(machineKey: lane.formerMachineKey, laneId: lane.laneId)?.laneColor
    if let color = savedColor,
       case .object(var laneFields)? = fields["lane"] {
      laneFields["color"] = .string(color)
      fields["lane"] = .object(laneFields)
    }
    let size = cloudSizeFields(sizeId, in: AccountCloudStore.shared.allSizes, orNearest: true)
    fields.merge(size.mapValues(RemoteJSONValue.string)) { _, asked in asked }
    // A kept Mac lane starts on a Mac again (only while the catalog offers one).
    if os == "mac" { fields["os"] = .string("mac") }
    let body: RemoteJSONValue = .object(fields)
    entries.insert(Entry(
      launchId: launchId,
      origin: origin.lowercased(),
      prompt: "",
      body: body,
      kind: "lane",
      laneId: lane.laneId,
      laneName: lane.laneName,
      startedHere: true
    ), at: 0)
    await runStart(launchId, body: body, using: sync)
    return launchId
  }

  /// The newest lane launch for a lane that this phone shows (not hidden).
  /// This kept lane's launch from "New computer", while the phone shows it.
  /// One that made the lane's former computer is over: that computer was
  /// freed since, and the lane may get another.
  ///
  /// Only the newest launch for the lane counts: when it made the former
  /// computer, every older one is over too. A hidden one that is still on its
  /// way keeps holding New computer, so a second computer can't start.
  func laneLaunch(for lane: CloudLaneWithoutComputer) -> Entry? {
    guard let newest = entries.first(where: { $0.isLane && $0.laneId == lane.laneId && $0.record?.state != "cancelled" }) else { return nil }
    if let former = lane.formerInstanceId, newest.record?.instanceId == former { return nil }
    if newest.laneDeleted || (hiddenIds.contains(newest.launchId) && !newest.awaitsChat) { return nil }
    return newest
  }

  /// Lane launches still on their way, or failed and not hidden: `origin`'s, or every project's.
  func openLaneLaunches(origin: String?) -> [Entry] {
    let key = origin?.lowercased()
    return entries.filter { entry in
      entry.isLane && (key == nil || entry.origin == key) && entry.record?.state != "cancelled" && !entry.laneDeleted
        && !hiddenIds.contains(entry.launchId)
    }
  }

  /// Starts again a launch whose start failed, or whose computer failed
  /// before its agent started (the same id, `retry`). The server is asked
  /// first (`cloudLaunchRetryRoute`). Answers why it can't go on when the card
  /// itself doesn't say it.
  @discardableResult
  func retry(_ launchId: String, using sync: SyncService) async -> String? {
    // A launch another computer replaced never starts again.
    guard !isReplaced(launchId, instances: sync.cloudServerInstances) else { return nil }
    guard let entry = entries.first(where: { $0.launchId == launchId }), !entry.retryRefused, !startingLaunchIds.contains(launchId),
          case .object(var fields)? = entry.body ?? entry.record?.request else { return nil }
    if let held = entry.record {
      let generation = accountGeneration
      guard let client = await sync.cloudServerClient() else { return sync.cloudSignInProblem("retry this chat") }
      let server: CloudLaunchRecord?
      do {
        server = try await client.launch(launchId)
      } catch CloudServerClient.Failure.noAccess {
        server = nil
      } catch {
        return cloudServerFailureMessage(error)
      }
      // Another card's Retry, or a newer read, was first.
      guard generation == accountGeneration, !startingLaunchIds.contains(launchId),
            entries.first(where: { $0.launchId == launchId })?.record == held else { return nil }
      switch cloudLaunchRetryRoute(held: held, server: server) {
      case .refused, .follow:
        patch(launchId) {
          $0.startError = nil
          $0.startGitHubAction = nil
          if let server {
            Self.take(server, into: &$0)
          } else {
            $0.startError = cloudLaunchUnknownSentence
            $0.expired = true
          }
        }
        connectWhenReady(using: sync)
        poll(using: sync)
        return nil
      case .server:
        fields["retry"] = .bool(true)
      }
    }
    if !Self.restoreAutomaticKeyForRetry(&fields) {
      return "The saved Cloud key could not be verified. Choose the key again in a new chat."
    }
    patch(launchId) {
      $0.startError = nil
      $0.startGitHubAction = nil
      $0.answerLost = nil
    }
    await runStart(launchId, body: .object(fields), using: sync, retry: true)
    return nil
  }

  /// Another device's record has the server's confirmed pin, not the
  /// client's expected pin. Confirmation of a slot is not a one-chat grant.
  private static func restoreAutomaticKeyForRetry(_ fields: inout [String: RemoteJSONValue]) -> Bool {
    guard fields["continueChat"] == nil, case .object(var chat)? = fields["chat"],
          chat["automaticCloudKey"] != nil else { return true }
    guard fields["cli"] == nil, fields["disableAutomaticApiKey"] != .bool(true),
          chat["automaticCloudKey"] == .bool(true),
          case .string(let version)? = chat["cloudKeyVersion"], CloudKeyVersion(version) != nil,
          chat["expectedCloudKeyVersion"] == nil || chat["expectedCloudKeyVersion"] == .string(version),
          chat["credentialId"] == nil || chat["credentialId"] == .string("default"),
          case .object(var launch)? = fields["launch"], case .object(var args)? = launch["chat"],
          case .object(var create)? = args["create"], create["credentialId"] == nil,
          create["cloudKeyVersion"] == nil || create["cloudKeyVersion"] == .string(version) else { return false }
    chat["automaticCloudKey"] = nil
    chat["credentialId"] = nil
    chat["cloudKeyVersion"] = nil
    chat["expectedCloudKeyVersion"] = .string(version)
    create["cloudKeyVersion"] = .string(version)
    args["create"] = .object(create)
    launch["chat"] = .object(args)
    fields["chat"] = .object(chat)
    fields["launch"] = .object(launch)
    return true
  }

  /// Recover the exact controls saved by chat and CLI. Existing chats resume
  /// on the server and are exempt from new-chat preferences.
  private struct SavedConnectionStart {
    let cli: Bool
    let start: [String: RemoteJSONValue]
    let controls: [String: RemoteJSONValue]
    let ambiguous: Bool
    let presetId: String?

    init?(_ body: RemoteJSONValue) {
      guard case .object(let fields) = body, fields["continueChat"] == nil else { return nil }
      let cli = fields["cli"] != nil
      let kind = cli ? "cli" : "chat"
      let other = cli ? "chat" : "cli"
      guard case .object(let start)? = fields[kind] else { return nil }
      self.cli = cli
      self.start = start
      var controls: [String: RemoteJSONValue] = [:]
      var conflict = fields[other] != nil
      if case .object(let launch)? = fields["launch"] {
        conflict = conflict || launch[other] != nil
          || (launch["kind"] != nil && launch["kind"] != .string(kind))
        if case .object(let args)? = launch[kind] {
          if cli { controls = args } else if case .object(let create)? = args["create"] { controls = create }
        }
      }
      self.controls = controls
      ambiguous = conflict
      if case .string(let id)? = controls["presetId"] { presetId = id } else { presetId = nil }
    }

    var automaticKey: Bool {
      !cli && start["credentialId"] == nil && controls["credentialId"] == nil
        && (start["expectedCloudKeyVersion"] != nil || controls["cloudKeyVersion"] != nil)
    }

    var needsCheck: Bool {
      if start["provider"] == .string("copilot"), presetId == nil,
         controls["disableAutomaticApiKey"] == .bool(true)
           || ["credentialId", "connectionKeyVersion", "cloudKeyVersion", "expectedCloudKeyVersion"]
             .contains(where: { start[$0] != nil || controls[$0] != nil }) { return true }
      if ambiguous || automaticKey || ConnectionRoute.isConnectionRoute(presetId)
          || controls["openCodeSelection"] != nil || controls["connectionKeyVersion"] != nil { return true }
      guard start["provider"] == .string("opencode"), case .string(let model)? = start["modelId"] else { return false }
      return model.hasPrefix("opencode/daex-")
        || (controls["presetId"] == nil && ApiConnectionValidation.openCodeConsoleModelSource(model) != nil)
    }
  }

  /// A recovered launch has no in-memory choice. Its saved request must
  /// supply the pin. Never fill a missing version from today's catalog.
  private func connectionRetryIssue(_ saved: SavedConnectionStart?, original: NewChatConnectionLaunch?) -> String? {
    let changed = "The saved connection changed or is incomplete. Choose the account or key again."
    let expected = original?.choice?.selection.id.hasPrefix("api:") == true
      || original?.choice?.selection.id == "account:github"
      || (original?.credentialId == nil && original?.cloudKeyVersion != nil)
    guard let saved, saved.needsCheck else { return expected ? changed : nil }
    let start = saved.start
    let controls = saved.controls
    guard !saved.ambiguous, start["switchedFrom"] == nil,
          case .string(let provider)? = start["provider"],
          case .string(let model)? = start["modelId"],
          controls["provider"] == nil || controls["provider"] == start["provider"],
          ["presetSnapshot", "credentialId", "instanceId", "preferApiKey", "routeHomeId"]
            .allSatisfy({ controls[$0] == nil && start[$0] == nil }),
          ["model", "modelId"].allSatisfy({ field in
            guard let value = controls[field] else { return true }
            guard case .string(let raw) = value else { return false }
            return raw.utf8.elementsEqual(model.utf8)
          }) else { return changed }
    if provider == "grok", saved.automaticKey {
      guard case .string(let version)? = start["expectedCloudKeyVersion"], CloudKeyVersion(version) != nil,
            controls["cloudKeyVersion"] == .string(version), controls["expectedCloudKeyVersion"] == nil,
            start["cloudKeyVersion"] == nil, start["disableAutomaticApiKey"] != .bool(true),
            controls["disableAutomaticApiKey"] != .bool(true),
            ["presetId", "connectionKeyVersion", "openCodeSelection"].allSatisfy({ controls[$0] == nil && start[$0] == nil })
      else { return changed }
      let reviewed = NewChatConnectionLaunch(
        provider: "grok", modelId: model, cli: false, presetId: nil, instanceId: nil,
        credentialId: nil, cloudKeyVersion: version, disableAutomaticApiKey: false, choice: nil
      )
      if let original, original != reviewed || !original.modelId.utf8.elementsEqual(model.utf8) { return changed }
      return connectionIssue(reviewed)
    }
    guard let harness = ConnectionHarness(rawValue: provider) else { return changed }
    if saved.automaticKey {
      guard let native = harness.nativeKeyProvider,
            case .string(let version)? = start["expectedCloudKeyVersion"], CloudKeyVersion(version) != nil,
            controls["cloudKeyVersion"] == .string(version), controls["expectedCloudKeyVersion"] == nil,
            start["cloudKeyVersion"] == nil, start["disableAutomaticApiKey"] != .bool(true),
            controls["disableAutomaticApiKey"] != .bool(true),
            ["presetId", "connectionKeyVersion", "openCodeSelection"].allSatisfy({ controls[$0] == nil && start[$0] == nil })
      else { return changed }
      let choice = NewChatConnectionChoice(
        target: ConnectionTarget(machineKey: IntegrationWhereScope.cloudKey, harness: harness),
        selection: .key(native, keyVersion: version)
      )
      let reviewed = NewChatConnectionLaunch(
        provider: provider, modelId: model, cli: false, presetId: nil, instanceId: nil,
        credentialId: nil, cloudKeyVersion: version, disableAutomaticApiKey: false, choice: choice
      )
      if let original, original != reviewed || !original.modelId.utf8.elementsEqual(model.utf8) { return changed }
      return connectionIssue(reviewed)
    }
    guard ["cloudKeyVersion", "expectedCloudKeyVersion"].allSatisfy({ controls[$0] == nil && start[$0] == nil })
    else { return changed }
    let selection: ConnectionSelection
    if controls["presetId"] != nil {
      guard controls["connectionKeyVersion"] == nil, controls["openCodeSelection"] == nil,
            let route = ConnectionRoute(presetId: saved.presetId), route.harness == harness,
            route.model.utf8.elementsEqual(model.utf8),
            let row = ApiConnectionsStore.shared.connections.first(where: { $0.id == route.id }),
            row.revision == route.revision else { return changed }
      selection = row.selection
    } else if harness == .copilot {
      guard controls["disableAutomaticApiKey"] == .bool(true),
            ["presetId", "connectionKeyVersion", "openCodeSelection"].allSatisfy({ start[$0] == nil && controls[$0] == nil })
      else { return changed }
      selection = .account(.copilot, instanceId: harness.accountSource)
    } else {
      guard harness == .opencode, case .string(let version)? = controls["connectionKeyVersion"] else { return changed }
      if model.hasPrefix("opencode/daex-") {
        guard controls["openCodeSelection"] == nil, let parts = openCodeRegistryParts(model),
              let row = ApiConnectionsStore.shared.connections.first(where: { parts.source == "daex-\($0.id)" }),
              row.openCodeConsole != true, row.revision == version else { return changed }
        selection = row.selection
      } else {
        guard case .object(let pin)? = controls["openCodeSelection"],
              case .string(let source)? = pin["source"], case .string(let id)? = pin["id"],
              id.hasPrefix("api:"), pin["keyVersion"] == .string(version) else { return changed }
        selection = ConnectionSelection(source: source, id: id, keyVersion: version)
        guard selection.isOpenCodeSelection, pin == selection.wireFields.mapValues(RemoteJSONValue.string) else { return changed }
      }
    }
    let target = ConnectionTarget(machineKey: IntegrationWhereScope.cloudKey, harness: harness)
    let choice = NewChatConnectionChoice(target: target, selection: selection)
    if let original, original.choice != choice || !original.modelId.utf8.elementsEqual(model.utf8)
        || original.presetId != saved.presetId || original.cli != saved.cli { return changed }
    return connectionIssue(NewChatConnectionLaunch(
      provider: provider, modelId: model, cli: saved.cli, presetId: saved.presetId, instanceId: nil, credentialId: nil,
      cloudKeyVersion: nil, disableAutomaticApiKey: controls["disableAutomaticApiKey"] == .bool(true), choice: choice
    ))
  }

  private func runStart(_ launchId: String, body: RemoteJSONValue, using sync: SyncService, retry: Bool = false) async {
    // One start per launch at a time: two cards retrying it would upload and
    // drop each other's files.
    guard !startingLaunchIds.contains(launchId) else { return }
    startingLaunchIds.insert(launchId)
    defer { startingLaunchIds.remove(launchId) }
    let generation = accountGeneration
    let maybeMade = startsMaybeMade.contains(launchId)
    let saved = retry ? SavedConnectionStart(body) : nil
    if saved?.needsCheck == true {
      await ApiConnectionsStore.shared.load(using: sync, force: true)
      guard generation == accountGeneration else { return }
      if saved?.automaticKey == true, !hasCurrentAccountSignIns {
        await loadCatalogIfNeeded(using: sync)
        guard generation == accountGeneration else { return }
      }
    }
    guard let client = await sync.cloudServerClient() else {
      patch(launchId) {
        $0.startError = sync.cloudSignInProblem("start a chat on \(Brand.cloudName)")
        $0.startNeverReached = !maybeMade
      }
      return
    }
    guard generation == accountGeneration else { return }
    // Each file goes once; a failed upload stops here and Retry sends the rest.
    while let file = pendingFiles[launchId]?.first {
      do {
        _ = try await client.uploadLaunchFile(launchId: launchId, fileId: file.fileId, data: file.data, contentType: file.contentType)
        // Signed out or another account meanwhile: start nothing for it.
        guard generation == accountGeneration else { return }
        pendingFiles[launchId]?.removeAll { $0.fileId == file.fileId }
      } catch {
        guard generation == accountGeneration else { return }
        let reason = cloudServerFailureMessage(error)
        patch(launchId) {
          $0.startError = "\(Brand.name) couldn't send \(file.name) to \(Brand.cloudName). \(reason)"
          // The start goes after the files: this one was not sent (an
          // earlier attempt may still have made the launch).
          $0.startNeverReached = !maybeMade
        }
        return
      }
    }
    pendingFiles[launchId] = nil
    // Recheck the frozen payer after file uploads, immediately before send.
    let launch = entries.first(where: { $0.launchId == launchId })?.connectionLaunch
    let replayIssue = retry ? connectionRetryIssue(saved, original: launch) : nil
    if let issue = replayIssue ?? launch.flatMap({ connectionIssue($0) }) {
      patch(launchId) {
        $0.startError = issue
        $0.startNeverReached = !maybeMade
      }
      return
    }
    do {
      let record = try await client.startLaunch(body)
      guard generation == accountGeneration else { return }
      patch(launchId) {
        $0.record = record
        $0.startError = nil
        $0.startGitHubAction = nil
        $0.answerLost = nil
        $0.startNeverReached = false
      }
      startsMaybeMade.remove(launchId)
      poll(using: sync)
      // A resend of the same id can answer with a launch that already runs.
      connectWhenReady(using: sync)
    } catch {
      guard generation == accountGeneration else { return }
      let message = cloudServerFailureMessage(error)
      // A 409 (`create_in_progress`) means a start under this id is still
      // making the computer: the launch exists, so its page stays and Retry
      // sends the same id. A new id would make a second computer.
      let conflict: Bool = {
        if case .server(409, _)? = error as? CloudServerClient.Failure { return true }
        return false
      }()
      let refused = Self.isClearRefusal(error) && !conflict
      if !refused { startsMaybeMade.insert(launchId) }
      // No clear answer: the server may have kept the start and makes the
      // computer without this phone, so the launch is read by its id. Only a
      // 404 there (or a launch back in `draft`) shows the error with Retry.
      if !Self.isClearRefusal(error) {
        patch(launchId) {
          $0.answerLost = message
          $0.startError = nil
          $0.startNeverReached = false
        }
        poll(using: sync)
        return
      }
      let neverReached = refused && !startsMaybeMade.contains(launchId)
      let githubAction: CloudGitHubRefusalAction? = {
        if case .refused(_, _, let github)? = error as? CloudServerClient.Failure { return github }
        return nil
      }()
      patch(launchId) {
        $0.startError = message
        $0.startGitHubAction = githubAction
        $0.answerLost = nil
        $0.startNeverReached = neverReached
      }
      // Every cloud computer of the plan is taken: the card with the ways out.
      if case .computerLimit(let limit)? = error as? CloudServerClient.Failure {
        CloudLaneActions.shared.showComputerLimit(limit)
      }
    }
  }

  /// The server answered no, so it kept nothing under the id. Not a lost
  /// answer, an unreadable one or a server error: those may have gone through.
  private static func isClearRefusal(_ error: Error) -> Bool {
    switch error as? CloudServerClient.Failure {
    case .refused?, .computerLimit?, .noAccess?, .unauthorized?: return true
    case .server(let status, _)?: return (400..<500).contains(status)
    default: return false
    }
  }

  /// Cancels a launch still on its way. Answers the server's reason when it refused.
  /// `deleteComputer`: the person confirmed a warning that the work done on its computer goes too.
  func cancel(_ launchId: String, deleteComputer: Bool = false, using sync: SyncService) async -> String? {
    let generation = accountGeneration
    guard let client = await sync.cloudServerClient() else { return sync.cloudSignInProblem("cancel this chat") }
    do {
      let record = try await client.cancelLaunch(launchId, deleteComputer: deleteComputer)
      if generation == accountGeneration {
        patch(launchId) { entry in
          Self.take(record, into: &entry)
          entry.deleteOwed = nil
        }
      }
      return nil
    } catch CloudServerClient.Failure.refused(code: Self.deleteOwedCode, let message, _) {
      // The cancel went through; only its computer's delete waits, and the
      // server keeps trying. Say so on the launch until a cancel sent again
      // finds the computer gone.
      if generation == accountGeneration {
        patch(launchId) { entry in
          entry.record?.state = "cancelled"
          entry.deleteOwed = message
        }
      }
      return nil
    } catch {
      return cloudServerFailureMessage(error)
    }
  }

  static let deleteOwedCode = "computer_delete_owed"

  /// What came of "Start with … instead".
  enum FreeModelAnswer: Equatable {
    case started
    /// The account hasn't agreed to DAEX Free Models yet: the sheet once,
    /// then one more call. The server's sentence, for when that call is refused too.
    case needsConsent(String)
    case failed(String)
  }

  func switchModel(_ launchId: String, provider: String, modelId: String, label: String, expectedCloudKeyVersion: CloudKeyVersion? = nil, using sync: SyncService) async throws {
    let entry = entries.first { $0.launchId == launchId }
    let previous = entry?.record
    let cli = entry?.kind == "cli" || previous?.kind == "cli"
    // The switch endpoint cannot pin an OpenCode connection or a CLI key.
    // A new launch can carry those choices through setup and retry.
    if modelId.hasPrefix("opencode/daex-") || ApiConnectionValidation.openCodeConsoleModelSource(modelId) != nil
        || (cli && expectedCloudKeyVersion != nil) {
      throw NSError(domain: "ADE", code: 46, userInfo: [
        NSLocalizedDescriptionKey: "Start a new session to choose this API key."
      ])
    }
    if expectedCloudKeyVersion == nil, !cli,
       CloudPlanProvider(rawValue: provider) != nil, accountSignIns?.planOn(provider) != true {
      throw NSError(domain: "ADE", code: 46, userInfo: [
        NSLocalizedDescriptionKey: "Choose an API key to use this model on \(Brand.cloudName)."
      ])
    }
    let generation = accountGeneration
    guard let client = await sync.cloudServerClient() else { throw URLError(.notConnectedToInternet) }
    guard generation == accountGeneration else { throw CancellationError() }
    if let expectedCloudKeyVersion, launchKeyVersion(provider) != expectedCloudKeyVersion {
      throw NSError(domain: "ADE", code: 46, userInfo: [
        NSLocalizedDescriptionKey: "The selected API key changed or is unavailable. Choose it again."
      ])
    }
    let record = try await client.switchLaunchModel(launchId, provider: provider, modelId: modelId,
      expectedCloudKeyVersion: expectedCloudKeyVersion)
    guard generation == accountGeneration else { return }
    patch(launchId) { entry in
      // A poll may already have seen this launch advance past the wait.
      guard entry.record?.state == "waiting_for_sign_in", entry.record?.instanceId == previous?.instanceId,
            entry.record?.signIn?.attemptIdentity == previous?.signIn?.attemptIdentity else { return }
      entry.pendingSwitch = PendingSwitch(label: label)
      entry.modelId = modelId
      entry.provider = provider
      Self.take(record, into: &entry)
      // Only the server's switched request can now be retried. Never send
      // the old payer when the switch response omitted the new request.
      entry.body = nil
      entry.connectionLaunch = nil
    }
    connectWhenReady(using: sync)
    poll(using: sync)
  }

  /// "Start with … instead" on a launch waiting on a sign-in: the server
  /// starts its chat on the offered DAEX Free Model, on the same computer.
  func startOnFreeModel(_ launchId: String, freeModel: CloudLaunchSignIn.FreeModel, using sync: SyncService) async -> FreeModelAnswer {
    let previous = entries.first { $0.launchId == launchId }?.record
    let generation = accountGeneration
    guard let client = await sync.cloudServerClient() else { return .failed("Sign in to \(Brand.name) again, then try again.") }
    do {
      let record = try await client.startLaunchOnFreeModel(launchId, modelId: freeModel.modelId)
      guard generation == accountGeneration else { return .started }
      patch(launchId) {
        guard $0.record?.state == "waiting_for_sign_in", $0.record?.instanceId == previous?.instanceId,
              $0.record?.signIn?.attemptIdentity == previous?.signIn?.attemptIdentity else { return }
        $0.pendingSwitch = PendingSwitch(label: freeModel.label)
        Self.take(record, into: &$0)
        Self.moveToFreeModel(freeModel, into: &$0)
      }
      // The answer can already be a running chat: connect it as a start does.
      connectWhenReady(using: sync)
      poll(using: sync)
      return .started
    } catch CloudServerClient.Failure.refused(let code, let message, _) {
      switch code {
      case "free_models_consent":
        return .needsConsent(cloudPhoneWords(message) ?? "\(Brand.cloudName) couldn't do that right now.")
      case "launch_not_waiting":
        // The step is over: the launch as it is now.
        await refresh(launchId, using: sync)
        return .started
      default: return .failed(cloudPhoneWords(message) ?? "\(Brand.cloudName) couldn't do that right now.")
      }
    } catch {
      return .failed(cloudServerFailureMessage(error))
    }
  }

  /// After "Start with … instead": the page and a later Retry name the free
  /// model, never the provider the person chose to skip. A server record that
  /// already names it is the truth (the saved start goes, Retry sends the
  /// server's); one that still names the first provider gets its chat
  /// rewritten for the Retry.
  private static func moveToFreeModel(_ model: CloudLaunchSignIn.FreeModel, into entry: inout Entry) {
    let freeProvider = "opencode"
    entry.modelId = model.modelId
    entry.connectionLaunch = nil
    if entry.record?.modelId == model.modelId {
      entry.body = nil
      entry.provider = entry.record?.provider ?? freeProvider
      return
    }
    entry.provider = freeProvider
    if case .object(var fields)? = entry.record?.request ?? entry.body, case .object(var chat)? = fields["chat"] {
      chat["provider"] = .string(freeProvider)
      chat["modelId"] = .string(model.modelId)
      for field in ["credentialId", "expectedCloudKeyVersion", "cloudKeyVersion", "automaticCloudKey"] { chat[field] = nil }
      if case .object(var launch)? = fields["launch"], case .object(var args)? = launch["chat"],
         case .object(var create)? = args["create"] {
        for field in ["credentialId", "connectionKeyVersion", "openCodeSelection", "cloudKeyVersion", "instanceId", "presetId", "disableAutomaticApiKey"] {
          create[field] = nil
        }
        args["create"] = .object(create)
        launch["chat"] = .object(args)
        fields["launch"] = .object(launch)
      }
      fields["chat"] = .object(chat)
      entry.body = .object(fields)
    }
  }

  private func canContinue(_ recovery: CloudCliRecovery, generation: Int, using sync: SyncService) -> Bool {
    !Task.isCancelled && generation == accountGeneration && !submittedCliRecoveries.contains(recovery.launchId)
      && entries.first(where: { $0.launchId == recovery.launchId && !$0.expired })?.record?.cliRecovery == recovery
      && !isHidden(recovery.launchId) && !isReplaced(recovery.launchId, instances: sync.cloudServerInstances)
  }

  /// A cached failure cannot authorize a wake or a terminal. Recheck the
  /// account's retained launch before both actions, including after a sign-in.
  private func confirmCliRecovery(_ recovery: CloudCliRecovery, generation: Int, using sync: SyncService) async -> Bool {
    guard canContinue(recovery, generation: generation, using: sync),
          let client = await sync.cloudServerClient(), generation == accountGeneration,
          let fresh = try? await client.launch(recovery.launchId),
          canContinue(recovery, generation: generation, using: sync) else { return false }
    guard fresh.cliRecovery == recovery else {
      await refresh(recovery.launchId, using: sync)
      return false
    }
    return true
  }

  func connectForCliSignIn(_ recovery: CloudCliRecovery, using sync: SyncService) async -> CloudCliSignInTarget? {
    let generation = accountGeneration
    guard await confirmCliRecovery(recovery, generation: generation, using: sync),
          await sync.connectLaunchedCloudComputer(instanceId: recovery.instanceId, chatId: nil, origin: recovery.origin,
            wake: true, wakeReason: .userButton, expectedCli: recovery) == .ready,
          canContinue(recovery, generation: generation, using: sync),
          let target = sync.cliRecoveryTarget(recovery) else { return nil }
    return CloudCliSignInTarget(generation: generation, recovery: recovery, host: target.host,
      projectId: target.project.projectId, rootPath: target.project.rootPath)
  }

  /// The account and the retained launch are the ones the person signed in
  /// for, and no other checkout answers for it now.
  private func stillNames(_ target: CloudCliSignInTarget, using sync: SyncService) -> Bool {
    guard target.generation == accountGeneration,
          entries.first(where: { $0.launchId == target.recovery.launchId && !$0.expired })?.record?.cliRecovery == target.recovery
    else { return false }
    guard let current = sync.cliRecoveryTarget(target.recovery) else { return true }
    return current.host === target.host && current.project.projectId == target.projectId
      && current.project.rootPath == target.rootPath
  }

  /// Answers whether this sign-in can still be used when nothing was
  /// submitted. Each Continue asks the account again before it sends.
  func continueSignedInCli(_ target: CloudCliSignInTarget, using sync: SyncService) async -> Bool {
    let recovery = target.recovery
    guard await confirmCliRecovery(recovery, generation: target.generation, using: sync),
          let current = sync.cliRecoveryTarget(recovery), current.host === target.host,
          current.project.projectId == target.projectId, current.project.rootPath == target.rootPath,
          submittedCliRecoveries.insert(recovery.launchId).inserted else { return stillNames(target, using: sync) }
    // Only an explicit pre-claim refusal, or a request that never left this
    // phone, opens Continue again. A lost reply, a cancel after the send or any
    // other error may mean the original prompt already ran.
    do {
      try await sync.continueCloudCli(recovery, target: target)
    } catch {
      guard target.generation == accountGeneration else { return false }
      if error is CloudCliNotSent || (error as NSError).userInfo["ADEErrorCode"] as? String == "cli_sign_in_not_submitted" {
        submittedCliRecoveries.remove(recovery.launchId)
      }
    }
    guard target.generation == accountGeneration else { return false }
    await refresh(recovery.launchId, using: sync)
    return stillNames(target, using: sync)
  }

  /// Reads one launch again now (after a sign-in step).
  func refresh(_ launchId: String, using sync: SyncService) async {
    let generation = accountGeneration
    let before = entries.first(where: { $0.launchId == launchId })?.record
    guard let client = await sync.cloudServerClient() else { return }
    let record: CloudLaunchRecord
    do {
      record = try await client.launch(launchId)
    } catch {
      Self.noteReadFailed("status", error)
      return
    }
    guard generation == accountGeneration else { return }
    // A Retry or another read that came first is newer than this answer.
    patch(launchId) { entry in
      guard entry.record == before else { return }
      Self.take(record, into: &entry)
    }
    connectWhenReady(using: sync)
    poll(using: sync)
  }

  private func patch(_ launchId: String, _ change: (inout Entry) -> Void) {
    guard let index = entries.firstIndex(where: { $0.launchId == launchId }) else { return }
    change(&entries[index])
  }

  /// Reads a chat launch's messages again (its page shows the later ones).
  func loadMessages(_ launchId: String, using sync: SyncService) async {
    let generation = accountGeneration
    guard let client = await sync.cloudServerClient() else { return }
    let sendsBefore = messageSends[launchId, default: 0]
    let messages: [CloudLaunchMessage]
    do {
      messages = try await client.launchMessages(launchId)
    } catch {
      Self.noteReadFailed("messages", error)
      if generation == accountGeneration { messageReadFailed.insert(launchId) }
      return
    }
    guard generation == accountGeneration else { return }
    messageReadFailed.remove(launchId)
    // A launch from another device lists with no message: the first one is row 1.
    if let first = messages.first(where: { $0.seq == 1 }),
       entries.first(where: { $0.launchId == launchId })?.prompt.isEmpty == true {
      patch(launchId) { $0.prompt = first.text }
    }
    guard messageSends[launchId, default: 0] == sendsBefore else { return }
    var later = messages.filter { $0.seq > 1 }.sorted { $0.seq < $1.seq }
    // A message still on its way stays at the end until its send answers.
    later += (laterMessages[launchId] ?? []).filter { optimistic in
      optimistic.state == Self.sendingState && !later.contains { $0.messageId == optimistic.messageId }
    }
    if laterMessages[launchId] != later { laterMessages[launchId] = later }
  }

  /// Sends a message to a chat launch whose chat doesn't run yet: ADE Cloud
  /// keeps it and the computer sends it after the first one. Answers the
  /// sentence to show when the server refused it.
  func addMessage(_ launchId: String, text: String, using sync: SyncService) async -> String? {
    let generation = accountGeneration
    guard let client = await sync.cloudServerClient() else { return sync.cloudSignInProblem("send this message") }
    let messageId = unconfirmedMessages[launchId].flatMap { $0.text == text ? $0.messageId : nil } ?? Self.newMessageId()
    unconfirmedMessages[launchId] = (text, messageId)
    // Shown at once as "Sending", as the desktop does; the server's row replaces it.
    var shown = laterMessages[launchId] ?? []
    if !shown.contains(where: { $0.messageId == messageId }) {
      shown.append(CloudLaunchMessage(
        messageId: messageId,
        seq: (shown.map(\.seq).max() ?? 1) + 1,
        text: text,
        state: Self.sendingState,
        createdAt: Date().timeIntervalSince1970 * 1000
      ))
      laterMessages[launchId] = shown
    }
    do {
      let message = try await client.addLaunchMessage(launchId, messageId: messageId, text: text)
      guard generation == accountGeneration else { return nil }
      unconfirmedMessages[launchId] = nil
      messageSends[launchId, default: 0] += 1
      var later = (laterMessages[launchId] ?? []).filter { $0.messageId != message.messageId }
      later.append(message)
      laterMessages[launchId] = later.sorted { $0.seq < $1.seq }
      return nil
    } catch {
      // The draft gets the text back: the bubble goes.
      if generation == accountGeneration {
        laterMessages[launchId]?.removeAll { $0.messageId == messageId && $0.state == Self.sendingState }
      }
      cloudLaunchLog.warning("cloud_launch message=add failed error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
      CrashReporting.breadcrumb("cloud_launch", message: "message_add_failed", data: [:])
      guard generation == accountGeneration else { return cloudServerFailureMessage(error) }
      let failure = error as? CloudServerClient.Failure
      // A clear answer: the server kept nothing under this id.
      if Self.isClearRefusal(error) { unconfirmedMessages[launchId] = nil }
      // `chat_ready` or `launch_closed`: the launch moved on. Read it now, so
      // the page opens the chat (with this message as its draft) or shows
      // why, without waiting for the next poll.
      if case .server(409, _)? = failure {
        await refresh(launchId, using: sync)
      }
      return cloudServerFailureMessage(error)
    }
  }

  /// The state of a message shown before its send answered (never a server state).
  static let sendingState = "phone_sending"

  /// A launch message id the server takes (`^[A-Za-z0-9_-]{1,64}$`).
  private static func newMessageId() -> String {
    "msg_" + UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased().prefix(24)
  }

  /// Connects a launch's new computer so its chat or lane lists in Work
  /// (`connectLaunchedCloudComputer`). One connect at a time per launch: the
  /// automatic one and the page's Open chat share it. `wake`: the person
  /// tapped Wake on the page.
  @discardableResult
  func connectComputer(_ launchId: String, wake: Bool = false, using sync: SyncService) async -> CloudLaunchConnectOutcome {
    if let running = connectTasks[launchId] { return await running.value }
    guard let entry = entries.first(where: { $0.launchId == launchId }),
          let instanceId = entry.record?.instanceId.flatMap({ nonEmptyTrimmed($0) }) else { return .computerGone }
    let origin = entry.origin ?? entry.record?.projectOrigin
    let chatId = entry.isLane ? nil : entry.record?.sessionId.flatMap { nonEmptyTrimmed($0) }
    let generation = accountGeneration
    let task = Task { @MainActor [weak self] in
      await sync.connectLaunchedCloudComputer(
        instanceId: instanceId,
        chatId: chatId,
        origin: origin,
        wake: wake,
        wakeReason: .userButton
      ) { phase in
        guard let self, generation == self.accountGeneration else { return }
        self.connectPhases[launchId] = phase
      }
    }
    connectTasks[launchId] = task
    // The page that started it owns it: leaving the page ends it.
    let outcome = await withTaskCancellationHandler { await task.value } onCancel: { task.cancel() }
    if generation == accountGeneration {
      connectTasks[launchId] = nil
      connectPhases[launchId] = nil
    }
    return outcome
  }

  /// "Start anyway" on a chat whose lane setup failed: connects the launch's
  /// computer (the tap may wake it) and has it start the agent without the
  /// setup. Returns why not, or nil once the launch runs again.
  func startAnyway(_ launchId: String, using sync: SyncService) async -> String? {
    guard let entry = entries.first(where: { $0.launchId == launchId }), entry.canStartAnyway,
          let instanceId = entry.record?.instanceId else { return nil }
    let generation = accountGeneration
    switch await connectComputer(launchId, wake: true, using: sync) {
    case .ready: break
    case .cancelled: return nil
    case .computerGone: return "This chat's computer was deleted. Retry starts the chat again."
    case .pairingFailed(let reason): return "Couldn't connect this phone to the chat's computer. \(reason)"
    case .accountUnread, .answersAsAnother, .notAnswering, .notListed, .otherProject:
      return "The chat's computer isn't answering. Try again in a moment."
    }
    do {
      try await sync.startCloudLaunchNow(launchId: launchId, instanceId: instanceId, origin: entry.origin ?? entry.record?.projectOrigin)
    } catch {
      return SyncUserFacingError.message(for: error)
    }
    // Its computer tells the server within seconds; from then on the usual poll follows it.
    for _ in 0..<10 {
      guard generation == accountGeneration, !Task.isCancelled else { return nil }
      await refresh(launchId, using: sync)
      // Running, or stopped at a later step: the card says which.
      guard entries.first(where: { $0.launchId == launchId })?.canStartAnyway == true else { return nil }
      try? await Task.sleep(for: .seconds(2))
    }
    return "The computer took the start, but \(Brand.cloudName) doesn't show it yet."
  }

  /// Once a launch this phone started runs (its chat exists, or a lane
  /// launch's computer has the lane), the phone connects that new computer,
  /// so the chat lists in Work while the app stays open. One try, and one
  /// more 10 s later; after that the launch page's Open chat tries again. A
  /// launch from another device connects only when its page opens: a
  /// connect keeps the computer live, and that is the person's choice.
  private func connectWhenReady(using sync: SyncService) {
    for entry in entries where entry.startedHere
      && !autoConnectedLaunchIds.contains(entry.launchId)
      && !hiddenIds.contains(entry.launchId) {
      guard entry.startError == nil, !entry.laneDeleted, let record = entry.record, record.instanceId != nil else { continue }
      let ready = entry.isLane ? record.reachedRunning : record.sessionId != nil
      guard ready else { continue }
      autoConnectedLaunchIds.insert(entry.launchId)
      let launchId = entry.launchId
      let generation = accountGeneration
      Task { @MainActor [weak self] in
        for attempt in 0..<2 {
          guard let self, generation == self.accountGeneration else { return }
          switch await self.connectComputer(launchId, using: sync) {
          // Final answers: a second try would say the same.
          case .ready, .computerGone, .otherProject, .answersAsAnother: return
          case .accountUnread, .pairingFailed, .notAnswering, .notListed, .cancelled: break
          }
          if attempt == 0 { try? await Task.sleep(for: .seconds(10)) }
        }
      }
    }
  }

  /// One loop for every launch in progress; it ends when none is left.
  private func poll(using sync: SyncService) {
    guard pollTask == nil, entries.contains(where: { $0.awaitsChat && !hiddenIds.contains($0.launchId) }) else { return }
    pollGeneration += 1
    let generation = pollGeneration
    pollTask = Task { @MainActor [weak self] in
      var delay: UInt64 = 3
      while let self, !Task.isCancelled {
        try? await Task.sleep(nanoseconds: delay * 1_000_000_000)
        if Task.isCancelled { break }
        // Paused while the app is in the background.
        if UIApplication.shared.applicationState != .active { delay = 10; continue }
        let open = self.entries.filter { $0.awaitsChat && !self.hiddenIds.contains($0.launchId) }
        if open.isEmpty { break }
        // The computer may keep returning the same record, or stop responding.
        let now = Date()
        for entry in open where entry.pendingSwitch != nil {
          var updated = entry
          Self.expirePendingSwitch(in: &updated, now: now)
          if updated.pendingSwitch == nil { self.patch(entry.launchId) { $0.pendingSwitch = nil } }
        }
        guard let client = await sync.cloudServerClient() else { break }
        var changed = false
        for entry in open {
          let record: CloudLaunchRecord
          do {
            record = try await client.launch(entry.launchId)
          } catch {
            if Task.isCancelled || self.pollGeneration != generation { break }
            // A Retry or another read that came first is newer than this answer.
            guard self.entries.first(where: { $0.launchId == entry.launchId })?.record == entry.record else { continue }
            // A start whose answer was lost, and the server has no launch under
            // its id: it never got the start. The error and Retry (same id) now.
            if case .noAccess? = error as? CloudServerClient.Failure, let lost = entry.answerLost {
              changed = true
              self.patch(entry.launchId) {
                $0.startError = lost
                $0.answerLost = nil
              }
              continue
            }
            // The last record stays; the next tick reads it again.
            Self.noteReadFailed("status", error)
            continue
          }
          // A reset while this read was out: the loop is cancelled, and its answer is the last account's.
          if Task.isCancelled || self.pollGeneration != generation { break }
          guard self.entries.first(where: { $0.launchId == entry.launchId })?.record == entry.record else { continue }
          if record != entry.record || entry.answerLost != nil {
            changed = true
            self.patch(entry.launchId) { Self.take(record, into: &$0) }
          }
        }
        if changed { self.connectWhenReady(using: sync) }
        delay = changed ? 3 : min(delay + 2, 10)
      }
      // After a reset a newer loop may own the handle: clear only this one's.
      if let self, self.pollGeneration == generation { self.pollTask = nil }
    }
  }

  static func expirePendingSwitch(in entry: inout Entry, now: Date = Date()) {
    if let pending = entry.pendingSwitch, now.timeIntervalSince(pending.startedAt) >= 60 {
      entry.pendingSwitch = nil
    }
  }

  /// A launch read from the server. Following a lost answer, a launch back in
  /// `draft` (a start with files the server refused with a 5xx) ends with the
  /// kept error and Retry; any other state goes on as a normal start.
  /// On another computer than before (a Retry on another device), nothing of the earlier one's failure stays.
  static func take(_ record: CloudLaunchRecord, into entry: inout Entry) {
    if let earlier = entry.record?.instanceId, earlier != record.instanceId {
      entry.startError = nil
      entry.startGitHubAction = nil
    }
    // A switch updates the request before the computer replaces its old sign-in.
    // Restore the controls on a stalled switch, including a same-provider switch.
    expirePendingSwitch(in: &entry)
    if record.state != "waiting_for_sign_in"
        || record.instanceId != entry.record?.instanceId
        || record.signIn?.attemptIdentity != entry.record?.signIn?.attemptIdentity {
      entry.pendingSwitch = nil
    }
    entry.expired = false
    entry.record = record
    if let updatedOrigin = nonEmptyTrimmed(record.projectOrigin)?.lowercased() {
      entry.origin = updatedOrigin
    }
    if record.kind == "cli" { entry.kind = "cli" }
    guard let lost = entry.answerLost else { return }
    entry.answerLost = nil
    if record.state == "draft" { entry.startError = lost }
  }

  /// A read failed; the last record stays and the next read tries again.
  private static func noteReadFailed(_ read: String, _ error: Error) {
    cloudLaunchLog.warning("cloud_launch read=\(read, privacy: .public) failed error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
    CrashReporting.breadcrumb("cloud_launch", message: "read_failed", data: ["read": read])
  }

  /// An account change: the last account's launches go.
  #if DEBUG
  /// Fixture screens only: a model list (or a failed read) and launches, with no account server.
  func seedPreview(catalog: CloudModelCatalog?, catalogError: String?, entries: [Entry]) {
    self.catalog = catalog
    self.catalogError = catalogError
    self.entries = entries
    activeReadAt = Date.distantFuture
  }
  #endif

  func reset() {
    pollTask?.cancel()
    pollTask = nil
    pollGeneration += 1
    carriedSignIns = [:]
    accountSignIns = nil
    planSignIns = nil
    signInsError = nil
    signInsReadGeneration = nil
    accountGeneration += 1
    submittedCliRecoveries.removeAll()
    keyConfirmations.removeAll()
    catalog = nil
    catalogError = nil
    catalogReadAt = nil
    entries = []
    pendingFiles = [:]
    // The next account reads its own on its first look.
    hiddenIds = []
    hiddenIdsUserId = nil
    autoConnectedLaunchIds = []
    startsMaybeMade = []
    connectTasks = [:]
    connectPhases = [:]
    pageRequest = nil
    unconfirmedMessages = [:]
    messageSends = [:]
    messageReadFailed = []
    laterMessages = [:]
    activeRead?.cancel()
    activeRead = nil
    activeReadAt = nil
  }
}

/// A launch page Work opens for a send made outside Work (`requestPage`).
struct CloudLaunchPageRequest: Equatable {
  let launchId: String
  let accountProjectId: String
}
