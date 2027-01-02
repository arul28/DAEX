import Combine
import Foundation

@MainActor
final class MobileUsageQuotaStore: ObservableObject {
  static let shared = MobileUsageQuotaStore()

  @Published private(set) var snapshot: MobileUsageQuotaSnapshot?
  @Published private(set) var refreshing = false
  @Published private(set) var errorMessage: String?

  /// One range of the Settings Usage page, folded into what the page draws when
  /// its stats land, so the page opens on it.
  struct RangeActivity {
    let generatedAt: String?
    let page: SettingsUsagePageModel
  }

  /// Range-keyed activity for the Settings Usage page. Kept next to the
  /// quota snapshot because the page renders both bands from one screen and one
  /// refresh gesture; keeping two stores would mean two spinners and two
  /// host-change resets that could disagree. In memory only: the wire models
  /// are decode-only, so a cold launch refetches. All of it is
  /// `statsHostIdentity`'s.
  @Published private var activities: [String: RangeActivity] = [:]
  @Published private var breakdowns: [String: MobileAdeUsageCostBreakdown] = [:]
  @Published private var sessions: [String: MobileAdeTurnUsageLedgerSummary] = [:]
  @Published private(set) var statsLoading = false
  @Published private(set) var statsErrorMessage: String?

  private let cacheKeyPrefix = "ade.mobile.usageQuota.v2"
  private var loadedHostIdentity: String?
  private var loadGeneration = 0
  private var statsHostIdentity: String?
  private var statsGeneration = 0

  private init() {}

  /// An account left this phone: every computer's saved limits (they name
  /// the provider accounts signed in on it) and the ones on screen go. A
  /// computer still paired by code loads its limits again when they show.
  func purgeAll() {
    loadGeneration += 1
    statsGeneration += 1
    loadedHostIdentity = nil
    bindStats(to: nil)
    snapshot = nil
    errorMessage = nil
    let defaults = UserDefaults.standard
    for key in defaults.dictionaryRepresentation().keys where key.hasPrefix("\(cacheKeyPrefix).") {
      defaults.removeObject(forKey: key)
    }
  }

  #if DEBUG
  /// Fixture screens (`-adePreviewScreen new-chat`) pin a snapshot so the live
  /// loaders, which would clear it with no paired host, leave it alone.
  private var previewPinned = false

  func pinPreviewSnapshot(_ snapshot: MobileUsageQuotaSnapshot) {
    previewPinned = true
    self.snapshot = snapshot
  }
  #endif

  /// The last activity read for `range` on the computer the phone works on;
  /// nil when it was never read.
  func activity(range: String, on syncService: SyncService) -> RangeActivity? {
    holdsStats(of: syncService) ? activities[range] : nil
  }

  func breakdown(by: String, range: String, laneId: String? = nil, on syncService: SyncService) -> MobileAdeUsageCostBreakdown? {
    holdsStats(of: syncService) ? breakdowns[breakdownKey(by: by, range: range, laneId: laneId, syncService)] : nil
  }

  func topSessions(range: String, provider: String, on syncService: SyncService) -> MobileAdeTurnUsageLedgerSummary? {
    holdsStats(of: syncService) ? sessions["\(range)|\(provider)"] : nil
  }

  /// False when the host predates breakdowns.
  func loadBreakdown(by: String, range: String, laneId: String? = nil, using syncService: SyncService) async throws -> Bool {
    let hostIdentity = currentHostIdentity(syncService)
    let key = breakdownKey(by: by, range: range, laneId: laneId, syncService)
    let read = try await syncService.fetchUsageCostBreakdown(by: by, preset: range, laneId: laneId)
    guard currentHostIdentity(syncService) == hostIdentity else { throw CancellationError() }
    bindStats(to: hostIdentity)
    if breakdowns[key] != read { breakdowns[key] = read }
    return read != nil
  }

  func loadTopSessions(
    range: String,
    provider: String,
    days: Int?,
    sinceMs: Int?,
    using syncService: SyncService
  ) async throws {
    let hostIdentity = currentHostIdentity(syncService)
    let read = try await syncService.fetchTurnUsageSummary(
      days: days,
      sinceMs: sinceMs,
      groupBy: "session",
      provider: provider == "all" ? nil : provider,
      limit: 10
    )
    guard currentHostIdentity(syncService) == hostIdentity else { throw CancellationError() }
    bindStats(to: hostIdentity)
    sessions["\(range)|\(provider)"] = read
  }

  /// Chats and lanes are the open project's; accounts are the computer's.
  private func breakdownKey(by: String, range: String, laneId: String?, _ syncService: SyncService) -> String {
    "\(range)|\(by)|\(laneId ?? "")|\(by == "account" ? "" : syncService.screenScope)"
  }

  private func holdsStats(of syncService: SyncService) -> Bool {
    statsHostIdentity != nil && statsHostIdentity == currentHostIdentity(syncService)
  }

  /// Another computer's numbers never stay.
  private func bindStats(to hostIdentity: String?) {
    guard statsHostIdentity != hostIdentity else { return }
    statsHostIdentity = hostIdentity
    activities = [:]
    breakdowns = [:]
    sessions = [:]
    statsErrorMessage = nil
  }

  /// Loads the ADE activity stats for `range` ("today" | "7d" | "30d" | "year" |
  /// "all"). A range read before stays on screen and is refreshed in place.
  func loadStats(range: String, using syncService: SyncService, force: Bool = false) async {
    let hostIdentity = currentHostIdentity(syncService)
    bindStats(to: hostIdentity)
    guard hostIdentity != nil else {
      statsGeneration += 1
      statsLoading = false
      return
    }
    guard syncService.supportsRemoteAction("usage.getAdeStats") else {
      statsGeneration += 1
      statsLoading = false
      statsErrorMessage = "Update \(Brand.name) on this machine to view usage activity."
      return
    }

    statsGeneration += 1
    let generation = statsGeneration
    if activities[range] != nil { statsErrorMessage = nil }
    statsLoading = activities[range] == nil || force
    defer { if generation == statsGeneration { statsLoading = false } }

    do {
      // `force` is the user's Refresh, not a cache hint: it must reach the host
      // so an account-wide read is not silently suppressed by the fan-out's
      // rate floor.
      let next = try await syncService.fetchAdeUsageStats(preset: range, force: force)
      guard generation == statsGeneration,
            currentHostIdentity(syncService) == hostIdentity else { return }
      activities[range] = RangeActivity(generatedAt: next.generatedAt, page: SettingsUsagePageModel.build(from: next))
      statsErrorMessage = nil
    } catch {
      guard generation == statsGeneration,
            currentHostIdentity(syncService) == hostIdentity else { return }
      // A range read before stays on screen: a failed refresh should not erase
      // the numbers the user is reading.
      statsErrorMessage = error.localizedDescription
    }
  }

  func load(using syncService: SyncService, refresh: Bool = false) async {
    #if DEBUG
    if previewPinned { return }
    #endif
    guard let hostIdentity = currentHostIdentity(syncService) else {
      loadGeneration += 1
      demandFollowUpTask?.cancel()
      bind(to: nil)
      refreshing = false
      return
    }
    let hostChanged = loadedHostIdentity != hostIdentity
    if hostChanged {
      demandFollowUpTask?.cancel()
      bind(to: hostIdentity)
    }
    let action = refresh ? "usage.refreshQuota" : "usage.getQuotaSnapshot"
    guard syncService.supportsRemoteAction(action) else {
      loadGeneration += 1
      snapshot = nil
      errorMessage = "Update \(Brand.name) on this machine to view live usage limits."
      refreshing = false
      return
    }
    if !refresh && refreshing && !hostChanged { return }
    loadGeneration += 1
    let generation = loadGeneration
    if refresh { refreshing = true }
    defer {
      if generation == loadGeneration { refreshing = false }
    }
    do {
      let next = try await syncService.fetchUsageQuotaSnapshot(refresh: refresh)
      guard generation == loadGeneration,
            currentHostIdentity(syncService) == hostIdentity else { return }
      apply(next, hostIdentity: hostIdentity)
    } catch {
      guard generation == loadGeneration,
            currentHostIdentity(syncService) == hostIdentity else { return }
      errorMessage = error.localizedDescription
      return
    }
    // A Refresh already polls every provider; a plain read is a usage surface
    // appearing, which is what the host's demand lease is for.
    if !refresh {
      await noteDemand(using: syncService, hostIdentity: hostIdentity, generation: generation)
    }
  }

  private static let noteDemandTimeoutNanoseconds: UInt64 = 8_000_000_000
  /// Most background reads are done in 8 s; a Grok Build cold start can take 12 s.
  private static let demandFollowUpNanoseconds: [UInt64] = [8_000_000_000, 12_000_000_000]
  private var demandFollowUpTask: Task<Void, Never>?

  deinit {
    demandFollowUpTask?.cancel()
  }

  /// Tells the host a usage surface is on screen, so its adaptive poller reads
  /// the providers it only reads while someone watches (Antigravity). Best
  /// effort: a host that predates the command does not advertise it, and any
  /// failure leaves the snapshot already shown in place. Schedules two bounded
  /// follow-up reads so the background poll's result reaches the phone.
  private func noteDemand(using syncService: SyncService, hostIdentity: String, generation: Int) async {
    let action = "usage.noteQuotaDemand"
    guard syncService.supportsRemoteAction(action) else { return }
    let demanded = try? await syncService.sendDecodableCommand(
      action: action,
      disconnectOnTimeout: false,
      timeoutNanoseconds: Self.noteDemandTimeoutNanoseconds,
      queueWhenOffline: false,
      as: MobileUsageQuotaSnapshot.self
    )
    guard generation == loadGeneration,
          currentHostIdentity(syncService) == hostIdentity else { return }
    if let next = demanded {
      apply(next, hostIdentity: hostIdentity)
    }
    demandFollowUpTask?.cancel()
    demandFollowUpTask = Task { [weak self, weak syncService] in
      for pause in Self.demandFollowUpNanoseconds {
        try? await Task.sleep(nanoseconds: pause)
        guard !Task.isCancelled,
              let self,
              let syncService,
              self.loadGeneration == generation,
              self.currentHostIdentity(syncService) == hostIdentity else { return }
        guard let fresh = try? await syncService.fetchUsageQuotaSnapshot(refresh: false) else { continue }
        guard !Task.isCancelled,
              self.loadGeneration == generation,
              self.currentHostIdentity(syncService) == hostIdentity else { return }
        self.apply(fresh, hostIdentity: hostIdentity)
      }
    }
  }

  private func apply(_ next: MobileUsageQuotaSnapshot, hostIdentity: String) {
    snapshot = next
    errorMessage = nil
    if let data = try? JSONEncoder().encode(next) {
      UserDefaults.standard.set(data, forKey: cacheKey(for: hostIdentity))
    }
  }

  private func bind(to hostIdentity: String?) {
    loadedHostIdentity = hostIdentity
    errorMessage = nil
    guard let hostIdentity,
          let data = UserDefaults.standard.data(forKey: cacheKey(for: hostIdentity)),
          let decoded = try? JSONDecoder().decode(MobileUsageQuotaSnapshot.self, from: data) else {
      snapshot = nil
      return
    }
    snapshot = decoded
  }

  private func currentHostIdentity(_ syncService: SyncService) -> String? {
    for value in [
      syncService.activeHostProfile?.hostIdentity,
      syncService.activeHostProfile?.lastHostDeviceId,
    ] {
      let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      if !trimmed.isEmpty { return trimmed }
    }
    return nil
  }

  private func cacheKey(for hostIdentity: String) -> String {
    "\(cacheKeyPrefix).\(hostIdentity)"
  }
}
