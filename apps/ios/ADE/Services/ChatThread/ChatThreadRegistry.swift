import Combine
import Foundation
import UIKit

/// What the registry needs from the sync layer. `SyncService` conforms; tests
/// use a fake. Subscription ownership stays in `SyncService`.
@MainActor
protocol ChatThreadTransport: AnyObject {
  /// Ask for a full `chat_subscribe` snapshot (no resume point).
  func chatThreadRequestSnapshot(_ key: ChatThreadKey, reason: String)
  /// Fetch one older page, decoded off the main actor.
  func chatThreadFetchOlderPage(
    _ key: ChatThreadKey,
    request: ChatThreadOlderRequest
  ) async throws -> ChatThreadOlderPageInput
}

/// Owns every warm `ChatThreadEngine` (LRU of 8 plus every chat with a live
/// turn, plus whatever a view has attached) and routes decoded chat frames to
/// them. Never touches `@Published` state.
@MainActor
final class ChatThreadRegistry {
  static let warmLimit = 8

  weak var transport: ChatThreadTransport?
  let store: ChatLogStore?

  private enum EngineQueueCommand: @unchecked Sendable {
    case ingest(ChatThreadIngest)
    case setAttached(Bool, generation: UInt64)
    case barrier(CheckedContinuation<Void, Never>)
  }

  private var models: [ChatThreadKey: ChatThreadModel] = [:]
  private var openedByLaunch: ChatThreadKey?
  private var nextEngineInstanceId: UInt64 = 0
  private var engineInstanceIdByKey: [ChatThreadKey: UInt64] = [:]
  private var touchedAt: [ChatThreadKey: UInt64] = [:]
  /// The older page on its way for a chat. Whoever asks meanwhile (a jump to a
  /// quoted message while scrolling back loads one) waits for that page.
  private var olderLoads: [ChatThreadKey: Task<WorkChatOlderHistoryLoadResult, Never>] = [:]
  private var olderLoadTokens: [ChatThreadKey: UInt64] = [:]
  private var olderLoadToken: UInt64 = 0
  private var touchClock: UInt64 = 0
  private var attachCounts: [ChatThreadKey: Int] = [:]
  /// Monotonic per-key attach/detach transition counter so an out-of-order
  /// lower-priority `detach` task can never overwrite a newer `attach`.
  private var attachGenerationByKey: [ChatThreadKey: UInt64] = [:]
  private var liveTurnKeys: Set<ChatThreadKey> = []
  /// Keys awaiting a replacement snapshot after `.needsSnapshot` so warm-LRU
  /// eviction does not drop the model before `routeSnapshot` can deliver the reply.
  private var pendingRecoveryKeys: Set<ChatThreadKey> = []
  private var recoverySnapshotRoutedKeys: Set<ChatThreadKey> = []
  private var pendingRecoveryTimeoutTasks: [ChatThreadKey: Task<Void, Never>] = [:]
  private static let pendingRecoveryTimeoutNanoseconds: UInt64 = 30_000_000_000
  private var resumePoints: [ChatThreadKey: ChatThreadResumePoint] = [:]
  /// Highest engine `metadataRevision` recorded per key so a delayed queued
  /// UI frame cannot overwrite a newer detached resume point or live-turn state.
  private var metadataRevisionByKey: [ChatThreadKey: UInt64] = [:]
  private var liveBatches: [ChatThreadKey: [ChatThreadLiveEvent]] = [:]
  private var liveFlushScheduled = false
  private var snapshotCounts: [ChatThreadKey: Int] = [:]
  /// Chats replaying missed events after a resumed subscribe. The host sends
  /// that replay as individual live frames (866 of them in one round-4 open);
  /// applied per run-loop turn they "stream in" and lose the bottom pin. They
  /// are held and handed over in one ingest once the replay goes quiet.
  private var catchUps: [ChatThreadKey: (startedAt: CFTimeInterval, lastEventAt: CFTimeInterval)] = [:]
  private var catchUpFlushTasks: [ChatThreadKey: Task<Void, Never>] = [:]
  static let catchUpQuietSeconds: CFTimeInterval = 0.15
  static let catchUpMaxSeconds: CFTimeInterval = 1.5
  /// One ordered command queue per engine, so snapshots, live events, and
  /// attach/detach transitions reach the engine in exact FIFO order.
  private var ingestQueues: [ChatThreadKey: AsyncStream<EngineQueueCommand>.Continuation] = [:]
  private var memoryWarningObserver: NSObjectProtocol?
  private var entityStructureCancellable: AnyCancellable?

  init(store: ChatLogStore?, transport: ChatThreadTransport? = nil) {
    self.store = store
    self.transport = transport
    memoryWarningObserver = NotificationCenter.default.addObserver(
      forName: UIApplication.didReceiveMemoryWarningNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      MainActor.assumeIsolated {
        self?.evictForMemoryWarning()
      }
    }
    entityStructureCancellable = WorkThreadEntityDirectory.shared.structurePublisher.sink { [weak self] _ in
      self?.rewarmAttachedForEntityStructure()
    }
  }

  private func rewarmAttachedForEntityStructure() {
    for key in attachCounts.keys {
      guard let model = models[key] else { continue }
      let engine = model.engine
      let rowId = model.readerPlace?.rowId
      Task.detached(priority: .userInitiated) {
        await engine.rewarmForEntityStructureIfNeeded(readerRowId: rowId)
      }
    }
  }

  deinit {
    if let memoryWarningObserver {
      NotificationCenter.default.removeObserver(memoryWarningObserver)
    }
  }

  // MARK: - Models

  /// The model for a chat, creating its engine and starting the disk load at
  /// `.userInitiated` when it is not warm yet.
  ///
  /// Discardable so a navigation that knows which chat it is about to open can
  /// pre-warm it by asking for the model early (a notification tap does, before
  /// it has even left the Hub). Idempotent, and at the same priority the
  /// destination's own `init` would use — `warm(_:priority:)` is the list
  /// prefetch and folds at `.utility`, which would make an open the user is
  /// waiting on queue behind background work.
  @discardableResult
  func model(for key: ChatThreadKey) -> ChatThreadModel {
    touch(key)
    if let existing = models[key] {
      // If a warm unattached engine accumulated deferred live work while in
      // the background, start folding it before the destination mounts so the
      // first paint has current rows without waiting for `onAppear`.
      if (attachCounts[key] ?? 0) == 0 {
        Task(priority: .userInitiated) { [engine = existing.engine] in
          await engine.flush()
        }
      }
      return existing
    }
    let model = makeModel(key: key)
    loadSavedLog(of: model, priority: .userInitiated)
    trimToWarmLimit()
    return model
  }

  /// The model for the page that is about to draw the chat, with its saved
  /// transcript in the first layout. The chat a launch opens on can wait longer:
  /// the launch screen is still up.
  func modelForFirstLayout(_ key: ChatThreadKey) -> ChatThreadModel {
    let model = model(for: key)
    let opensLaunch = key == openedByLaunch
    if opensLaunch { openedByLaunch = nil }
    model.showSavedFrame(within: opensLaunch ? 0.4 : 0.03)
    return model
  }

  /// Reads the chat this launch opens on, before anything is drawn.
  func openAtLaunch(_ key: ChatThreadKey) {
    WorkChatFirstOpenPrewarm.cancel()
    openedByLaunch = key
    model(for: key)
  }

  /// Off the main actor from its first step: a launch keeps that one busy.
  private func loadSavedLog(of model: ChatThreadModel, priority: TaskPriority) {
    Task.detached(priority: priority) { [engine = model.engine, place = model.readerPlace] in
      await engine.loadCache(readerPlace: place)
    }
  }

  func existingModel(for key: ChatThreadKey) -> ChatThreadModel? {
    models[key]
  }

  func hasEngine(for key: ChatThreadKey) -> Bool {
    models[key] != nil
  }

  var warmKeys: [ChatThreadKey] {
    Array(models.keys)
  }

  /// Chats currently attached to a visible view.
  var attachedKeys: [ChatThreadKey] {
    Array(attachCounts.keys)
  }

  /// A view is showing this chat: never evict it while attached, and flush any
  /// deferred background log work synchronously on the engine before first paint.
  func attach(_ key: ChatThreadKey) -> ChatThreadModel {
    WorkChatFirstOpenPrewarm.cancel()
    let previousCount = attachCounts[key] ?? 0
    attachCounts[key] = previousCount + 1
    var transitionGeneration: UInt64?
    if previousCount == 0 {
      let nextGeneration = (attachGenerationByKey[key] ?? 0) &+ 1
      attachGenerationByKey[key] = nextGeneration
      transitionGeneration = nextGeneration
    }
    let attachedModel = model(for: key)
    if let generation = transitionGeneration {
      if catchUps[key] == nil {
        flushLiveBatch(for: key)
      }
      // Route attach through the ordered engine queue so any flushed live batch
      // lands in the engine before the urgent attach fold builds the first frame.
      ingestQueues[key]?.yield(.setAttached(true, generation: generation))
      if attachedModel.untrackedFrame != nil {
        let engine = attachedModel.engine
        let rowId = attachedModel.readerPlace?.rowId
        Task.detached(priority: .userInitiated) {
          await engine.rewarmForEntityStructureIfNeeded(readerRowId: rowId)
        }
      }
    }
    return attachedModel
  }

  func detach(_ key: ChatThreadKey) {
    guard let count = attachCounts[key] else { return }
    if count <= 1 {
      attachCounts.removeValue(forKey: key)
      let nextGeneration = (attachGenerationByKey[key] ?? 0) &+ 1
      attachGenerationByKey[key] = nextGeneration
      ingestQueues[key]?.yield(.setAttached(false, generation: nextGeneration))
    } else {
      attachCounts[key] = count - 1
    }
    trimToWarmLimit()
  }

  /// List prefetch: load from disk and fold at low priority.
  func warm(_ keys: [ChatThreadKey], priority: TaskPriority = .utility) {
    for key in keys where models[key] == nil {
      let model = makeModel(key: key)
      touch(key)
      loadSavedLog(of: model, priority: priority)
    }
    trimToWarmLimit()
    if attachCounts.isEmpty, openedByLaunch == nil {
      WorkChatFirstOpenPrewarm.scheduleIfNeeded()
    }
  }

  /// Keep the attached chats and every live turn; drop the rest.
  func evictForMemoryWarning() {
    for key in Array(models.keys) where !isProtected(key) {
      evict(key)
    }
  }

  func resumePoint(for key: ChatThreadKey) -> ChatThreadResumePoint? {
    resumePoints[key]
  }

  // MARK: - Routing (called by SyncService frame handlers)

  func routeSnapshot(_ input: ChatThreadSnapshotInput, key: ChatThreadKey) {
    guard models[key] != nil else { return }
    snapshotCounts[key, default: 0] += 1
    WorkHostClock.shared.note(sessionId: key.sessionId, hostTime: input.capturedAt)
    if pendingRecoveryKeys.contains(key) {
      recoverySnapshotRoutedKeys.insert(key)
    }
    // Anything batched before the ack belongs before it.
    endCatchUp(key)
    flushLiveBatch(for: key)
    enqueue(.snapshot(input), key: key)
    if input.resumed {
      let now = CACurrentMediaTime()
      catchUps[key] = (now, now)
      scheduleCatchUpFlush(key)
    }
  }

  /// Live events are batched per run-loop turn, then handed over in one ingest.
  func routeLive(_ event: ChatThreadLiveEvent, key: ChatThreadKey) {
    guard models[key] != nil else { return }
    if (attachCounts[key] ?? 0) > 0 {
      ChatThreadSignposts.noteLiveIngest(sessionId: key.sessionId)
    }
    if case .approvalRequest = event.envelope.event {
      WorkHostClock.shared.note(sessionId: key.sessionId, hostTime: event.envelope.timestamp)
    }
    liveBatches[key, default: []].append(event)
    if catchUps[key] != nil {
      catchUps[key]?.lastEventAt = CACurrentMediaTime()
      scheduleCatchUpFlush(key)
      return
    }
    guard !liveFlushScheduled else { return }
    liveFlushScheduled = true
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated {
        self?.flushLiveBatches()
      }
    }
  }

  /// How many answers to a subscribe reached this chat, for `saveAnswer`.
  func snapshotCount(for key: ChatThreadKey) -> Int {
    snapshotCounts[key] ?? 0
  }

  /// Waits for the computer's next answer about a chat with no page, and for
  /// it to be on disk with what the computer replayed after it.
  func saveAnswer(for key: ChatThreadKey, after count: Int, within limit: Duration) async -> Bool {
    let clock = ContinuousClock()
    let end = clock.now + limit
    while snapshotCount(for: key) == count || catchUps[key] != nil {
      guard clock.now < end, !Task.isCancelled, models[key] != nil else { return false }
      try? await Task.sleep(for: .milliseconds(80))
    }
    guard let engine = models[key]?.engine else { return false }
    // Behind the answer in the chat's own queue.
    await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
      guard let queue = ingestQueues[key] else { return done.resume() }
      if case .terminated = queue.yield(.barrier(done)) { done.resume() }
    }
    await engine.flushPersistence()
    return true
  }

  func routeOlderPage(_ page: ChatThreadOlderPageInput, key: ChatThreadKey) {
    enqueue(.olderPage(page), key: key)
  }

  func invalidate(_ key: ChatThreadKey, reason: String) {
    guard models[key] != nil else { return }
    endCatchUp(key)
    resumePoints.removeValue(forKey: key)
    liveBatches.removeValue(forKey: key)
    enqueue(.invalidate(reason: reason), key: key)
  }

  func markSnapshotStalled(_ key: ChatThreadKey, message: String?) {
    let wasRecovering = clearPendingRecovery(key)
    guard let engine = models[key]?.engine else { return }
    Task { await engine.markLoadFailed(message) }
    if wasRecovering {
      trimToWarmLimit()
    }
  }

  /// Roster rows carry the host's `historyGeneration`: a warm chat whose
  /// cached generation differs is invalidated and re-snapshotted without a
  /// request per chat.
  func applyRosterFreshness(
    machineKey: String,
    generationBySessionId: [String: Int]
  ) {
    guard !generationBySessionId.isEmpty else { return }
    for key in models.keys where key.machineKey == machineKey {
      guard let hostGeneration = generationBySessionId[key.sessionId],
            let cachedGeneration = resumePoints[key]?.generation,
            cachedGeneration != hostGeneration
      else { continue }
      invalidate(key, reason: "roster generation \(cachedGeneration) -> \(hostGeneration)")
      transport?.chatThreadRequestSnapshot(key, reason: "generation changed")
    }
  }

  // MARK: - Reader places

  /// Keeps where the reader is for the next open and the next launch. Only for
  /// a chat this registry still holds: a view that closes after a sign-out must
  /// not write its place back.
  func readerPlaceChanged(_ place: ChatReaderPlace?, of model: ChatThreadModel) {
    guard store != nil, models[model.key] === model else { return }
    ChatReaderPlaceStore.set(place, for: model.key)
  }

  /// A notification, a widget or a link is about the chat's newest message, so
  /// it opens there and not where the reader last was.
  func openAtNewest(sessionId: String) {
    ChatReaderPlaceStore.removeChat(sessionId: sessionId)
    for (key, model) in models where key.sessionId == sessionId {
      model.openAtNewest()
    }
  }

  /// Forget/unpair: drop every warm chat of that machine and its disk cache.
  func purgeMachine(_ machineKey: String) {
    ChatReaderPlaceStore.removeMachine(machineKey)
    let matchingKeys = Array(models.keys.filter { $0.machineKey == machineKey })
    let engines = matchingKeys.compactMap { models[$0]?.engine }
    for key in matchingKeys {
      evict(key)
    }
    for engine in engines {
      engine.persistTask.cancel()
      engine.persistContinuation.finish()
    }
    guard let store else { return }
    Task { @MainActor [weak self] in
      for engine in engines {
        await engine.persistTask.value
      }
      let activeLogKeys: Set<ChatLogKey> = self.map { registry in
        Set(registry.models.keys.filter { $0.machineKey == machineKey }.map(\.logKey))
      } ?? []
      await store.purgeMachine(machineKey, keeping: activeLogKeys)
    }
  }

  /// Sign-out / account switch.
  func purgeAll() {
    ChatReaderPlaceStore.removeAll()
    let engines = models.values.map(\.engine)
    for key in Array(models.keys) { evict(key) }
    for engine in engines {
      engine.persistTask.cancel()
      engine.persistContinuation.finish()
    }
    guard let store else { return }
    Task { @MainActor [weak self] in
      for engine in engines {
        await engine.persistTask.value
      }
      let activeLogKeys: Set<ChatLogKey> = self.map { registry in
        Set(registry.models.keys.map(\.logKey))
      } ?? []
      await store.purgeAll(keeping: activeLogKeys)
    }
  }

  /// `purgeAll()` that returns once the store has closed and deleted its
  /// files: a sign-out waits for it before it clears its marker.
  func purgeAllAndWait() async {
    ChatReaderPlaceStore.removeAll()
    // An evicted chat can still hold queued saves. Close each chat's save
    // queue and wait for what it already took, so no save reopens the store
    // and writes the old account's transcript after the files are deleted.
    let engines = models.values.map(\.engine)
    for key in Array(models.keys) { evict(key) }
    for engine in engines {
      engine.persistContinuation.finish()
      await engine.persistTask.value
    }
    await store?.purgeAll()
  }

  // MARK: - Older history

  func loadOlder(_ key: ChatThreadKey) async -> WorkChatOlderHistoryLoadResult {
    if let load = olderLoads[key] { return await load.value }
    guard let model = models[key] else { return .failed }
    olderLoadToken &+= 1
    let token = olderLoadToken
    let load = Task { @MainActor in
      let result = await loadOlderPage(key, model: model)
      if models[key] === model, olderLoadTokens[key] == token {
        olderLoads[key] = nil
        olderLoadTokens[key] = nil
      }
      return result
    }
    olderLoadTokens[key] = token
    olderLoads[key] = load
    return await load.value
  }

  private func receiveIfPublished(_ frame: ChatThreadFrame, on model: ChatThreadModel) {
    // Never leak a host frame that is still held waiting for a legacy boundary page.
    guard !frame.ingestDiagnostics.awaitingBoundaryPage else { return }
    model.receive(frame)
  }

  private func loadOlderPage(_ key: ChatThreadKey, model: ChatThreadModel) async -> WorkChatOlderHistoryLoadResult {
    let engine = model.engine
    let before = model.frame?.presentation.timelineCount ?? 0
    // A Lead can have hundreds of worker events between replies. Read the
    // same larger disk slice used for a saved place until one page of the
    // conversation is here. This never changes the network byte budget.
    let sparseLead = model.overlays.summary.isLead && before < workTimelinePageSize
    if await engine.loadOlderFromDisk(maxEvents: sparseLead ? 1_000 : 200) > 0 {
      guard let frame = await engine.flush() else { return .failed }
      receiveIfPublished(frame, on: model)
      return .loaded(
        hasMoreHistory: frame.hasOlderHistory,
        addedTimelineEntries: frame.presentation.timelineCount > before
      )
    }
    var start = await engine.beginOlderHostRequest()
    if case .deferred(.awaitingHostSnapshot) = start {
      // A live host snapshot can land between `beginOlderHostRequest()` and
      // `flush()`. Check `frame.hostSnapshotReceived` (never `cacheOrigin`,
      // which can turn `.mixed` from an early live event before the snapshot)
      // and retry strictly once.
      if let frame = await engine.flush() {
        receiveIfPublished(frame, on: model)
        if frame.hostSnapshotReceived {
          start = await engine.beginOlderHostRequest()
        }
      }
    }
    switch start {
    case .noOlderHistory:
      if let frame = await engine.flush() { receiveIfPublished(frame, on: model) }
      return .loaded(hasMoreHistory: false, addedTimelineEntries: false)
    case .deferred(let reason):
      let frame = await engine.flush()
      if let frame { receiveIfPublished(frame, on: model) }
      let hasMore = frame?.hasOlderHistory ?? false
      return hasMore
        ? .deferred(hasMoreHistory: true, reason: reason)
        : .loaded(hasMoreHistory: false, addedTimelineEntries: false)
    case .request(let request):
      await fetchOlderPage(key: key, engine: engine, request: request)
      guard let frame = await engine.flush() else { return .failed }
      receiveIfPublished(frame, on: model)
      if case .failed = frame.olderHistoryState { return .failed }
      return .loaded(
        hasMoreHistory: frame.hasOlderHistory,
        addedTimelineEntries: frame.presentation.timelineCount > before
      )
    }
  }

  func retry(_ key: ChatThreadKey) {
    transport?.chatThreadRequestSnapshot(key, reason: "retry")
  }

  // MARK: - Engine signals

  private func applyMetadata(
    resumePoint: ChatThreadResumePoint?,
    hasLiveTurn: Bool,
    metadataRevision: UInt64,
    key: ChatThreadKey,
    engineInstanceId: UInt64
  ) {
    guard engineInstanceIdByKey[key] == engineInstanceId,
          models[key] != nil else { return }
    if let lastRevision = metadataRevisionByKey[key], metadataRevision < lastRevision {
      return
    }
    metadataRevisionByKey[key] = metadataRevision
    if let resumePoint {
      resumePoints[key] = resumePoint
    } else {
      resumePoints.removeValue(forKey: key)
    }
    let settledRecovery = recoverySnapshotRoutedKeys.remove(key) != nil
      && clearPendingRecovery(key)
    if hasLiveTurn {
      liveTurnKeys.insert(key)
    } else if liveTurnKeys.remove(key) != nil || settledRecovery {
      trimToWarmLimit()
    }
  }

  func frameApplied(_ frame: ChatThreadFrame, key: ChatThreadKey, engineInstanceId: UInt64) {
    applyMetadata(
      resumePoint: frame.resumePoint,
      hasLiveTurn: frame.isStreamingTurn || frame.transcriptIndicatesActiveTurn,
      metadataRevision: frame.metadataRevision,
      key: key,
      engineInstanceId: engineInstanceId
    )
  }

  private func handle(
    _ signal: ChatThreadEngineSignal,
    key: ChatThreadKey,
    engineInstanceId: UInt64
  ) {
    guard engineInstanceIdByKey[key] == engineInstanceId,
          let model = models[key] else { return }
    switch signal {
    case .frame(let frame):
      // Resume points must be current even before the coalescer applies the
      // frame, so a reconnect right now resumes from the right place.
      applyMetadata(
        resumePoint: frame.resumePoint,
        hasLiveTurn: frame.isStreamingTurn || frame.transcriptIndicatesActiveTurn,
        metadataRevision: frame.metadataRevision,
        key: key,
        engineInstanceId: engineInstanceId
      )
      model.receive(frame)
    case .needsSnapshot(let reason, let metadataRevision):
      if let lastRevision = metadataRevisionByKey[key], metadataRevision < lastRevision {
        // Still forward the snapshot request, but do not roll back newer metadata.
      } else {
        metadataRevisionByKey[key] = metadataRevision
        resumePoints.removeValue(forKey: key)
        liveTurnKeys.remove(key)
      }
      // Keep the invalidated model routable until its replacement snapshot
      // settles (success, failure, or bounded timeout) instead of evicting before reply.
      if transport != nil {
        pendingRecoveryKeys.insert(key)
        recoverySnapshotRoutedKeys.remove(key)
        pendingRecoveryTimeoutTasks.removeValue(forKey: key)?.cancel()
        pendingRecoveryTimeoutTasks[key] = Task { @MainActor [weak self] in
          try? await Task.sleep(nanoseconds: Self.pendingRecoveryTimeoutNanoseconds)
          guard !Task.isCancelled, let self,
                self.engineInstanceIdByKey[key] == engineInstanceId else { return }
          if self.clearPendingRecovery(key) {
            self.trimToWarmLimit()
          }
        }
      }
      transport?.chatThreadRequestSnapshot(key, reason: reason)
    case .needsBoundaryPage:
      let engine = model.engine
      let previousLoad = olderLoads[key]
      olderLoadToken &+= 1
      let token = olderLoadToken
      let task = Task<WorkChatOlderHistoryLoadResult, Never> { @MainActor [weak self] in
        guard let self else { return .failed }
        defer {
          if self.models[key] === model, self.olderLoadTokens[key] == token {
            self.olderLoads[key] = nil
            self.olderLoadTokens[key] = nil
          }
        }
        // If an older-page load already reserved `olderState = .loading`, let
        // it finish first instead of falsely releasing the held boundary frame
        // with "No earlier history.".
        if let previousLoad {
          let previousResult = await previousLoad.value
          guard self.models[key] === model, !Task.isCancelled else { return .failed }
          guard await engine.isAwaitingBoundaryPage() else { return previousResult }
        }
        let before = model.frame?.presentation.timelineCount ?? 0
        switch await engine.beginOlderHostRequest() {
        case .request(let request):
          await self.fetchOlderPage(key: key, engine: engine, request: request)
          guard let frame = await engine.flush() else { return .failed }
          self.receiveIfPublished(frame, on: model)
          if case .failed = frame.olderHistoryState { return .failed }
          return .loaded(
            hasMoreHistory: frame.hasOlderHistory,
            addedTimelineEntries: frame.presentation.timelineCount > before
          )
        case .noOlderHistory, .deferred:
          if await engine.isAwaitingBoundaryPage() {
            // Nothing to page from: release the held frame.
            await engine.ingest(.olderPage(.failed(sessionId: key.sessionId, message: "No earlier history.")))
          }
          return .failed
        }
      }
      olderLoadTokens[key] = token
      olderLoads[key] = task
    case .resumeState(let resumePoint, let hasLiveTurn, let metadataRevision):
      applyMetadata(
        resumePoint: resumePoint,
        hasLiveTurn: hasLiveTurn,
        metadataRevision: metadataRevision,
        key: key,
        engineInstanceId: engineInstanceId
      )
    }
  }

  private func fetchOlderPage(
    key: ChatThreadKey,
    engine: ChatThreadEngine,
    request: ChatThreadOlderRequest
  ) async {
    guard let transport else {
      await engine.ingest(.olderPage(.failed(sessionId: key.sessionId, message: "Not connected.")))
      return
    }
    let started = CACurrentMediaTime()
    let requestKind: String = {
      switch request {
      case .beforeSequence: return "sequence"
      case .beforeOffset: return "offset"
      }
    }()
    func record(_ result: String, attempt: Int) {
      ScrollDiagnostics.shared.event("thread.olderPage", [
        "machine": key.machineKey,
        "scope": key.scope.label,
        "request": requestKind,
        "attempt": attempt,
        "ms": Int((CACurrentMediaTime() - started) * 1000),
        "result": result,
      ])
    }
    // One retry for a timeout: a slow host or a relay hiccup is common, and
    // "reloading, failed" for one lost reply reads as a broken thread.
    for attempt in 1...2 {
      do {
        let page = try await transport.chatThreadFetchOlderPage(key, request: request)
        record(page.unavailable ? "unavailable" : "ok events=\(page.events.count)", attempt: attempt)
        await engine.ingest(.olderPage(page))
        return
      } catch {
        if attempt == 1, isSyncRequestTimeoutError(error) {
          record("timeout", attempt: attempt)
          continue
        }
        record("failed \(String(String(describing: error).prefix(160)))", attempt: attempt)
        await engine.ingest(.olderPage(.failed(
          sessionId: key.sessionId,
          message: SyncUserFacingError.message(for: error)
        )))
        return
      }
    }
  }

  // MARK: - Internals

  private func makeModel(key: ChatThreadKey) -> ChatThreadModel {
    let initiallyAttached = (attachCounts[key] ?? 0) > 0
    let initialAttachGeneration = attachGenerationByKey[key] ?? 0
    nextEngineInstanceId &+= 1
    let engineInstanceId = nextEngineInstanceId
    engineInstanceIdByKey[key] = engineInstanceId
    let savedFrame = ChatThreadSavedFrame()
    let engine = ChatThreadEngine(
      key: key,
      store: store,
      initiallyAttached: initiallyAttached,
      initialAttachGeneration: initialAttachGeneration
    ) { [weak self] signal in
      if case .frame(let frame) = signal { savedFrame.offer(frame) }
      Task { @MainActor in
        self?.handle(signal, key: key, engineInstanceId: engineInstanceId)
      }
    }
    let model = ChatThreadModel(
      key: key,
      engine: engine,
      engineInstanceId: engineInstanceId,
      registry: self,
      readerPlace: store == nil ? nil : ChatReaderPlaceStore.place(for: key),
      savedFrame: savedFrame
    )
    models[key] = model
    let (stream, continuation) = AsyncStream.makeStream(of: EngineQueueCommand.self)
    ingestQueues[key] = continuation
    Task(priority: .userInitiated) {
      for await command in stream {
        switch command {
        case .ingest(let input):
          await engine.ingest(input)
        case .setAttached(let attached, let generation):
          await engine.setAttached(attached, generation: generation)
        case .barrier(let done):
          done.resume()
        }
      }
    }
    return model
  }

  private func enqueue(_ input: ChatThreadIngest, key: ChatThreadKey) {
    ingestQueues[key]?.yield(.ingest(input))
  }

  private func flushLiveBatches() {
    liveFlushScheduled = false
    for key in Array(liveBatches.keys) where catchUps[key] == nil {
      flushLiveBatch(for: key)
    }
  }

  /// Flush a catch-up once the replay has been quiet for
  /// `catchUpQuietSeconds`, or `catchUpMaxSeconds` after it began.
  private func scheduleCatchUpFlush(_ key: ChatThreadKey) {
    guard let catchUp = catchUps[key] else { return }
    let now = CACurrentMediaTime()
    let due = min(catchUp.lastEventAt + Self.catchUpQuietSeconds, catchUp.startedAt + Self.catchUpMaxSeconds)
    catchUpFlushTasks.removeValue(forKey: key)?.cancel()
    catchUpFlushTasks[key] = Task { @MainActor [weak self] in
      let delay = max(0, due - now)
      try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
      guard !Task.isCancelled, let self else { return }
      self.catchUpFlushTasks.removeValue(forKey: key)
      guard let current = self.catchUps[key] else { return }
      let at = CACurrentMediaTime()
      if at - current.lastEventAt < Self.catchUpQuietSeconds,
         at - current.startedAt < Self.catchUpMaxSeconds {
        self.scheduleCatchUpFlush(key)
        return
      }
      let held = self.liveBatches[key]?.count ?? 0
      if held > 0 {
        ScrollDiagnostics.shared.event("thread.catchUp", [
          "events": held,
          "ms": Int((at - current.startedAt) * 1000),
        ])
      }
      self.endCatchUp(key)
      self.flushLiveBatch(for: key, isCatchUp: true)
    }
  }

  private func endCatchUp(_ key: ChatThreadKey) {
    catchUps.removeValue(forKey: key)
    catchUpFlushTasks.removeValue(forKey: key)?.cancel()
  }

  private func flushLiveBatch(for key: ChatThreadKey, isCatchUp: Bool = false) {
    guard let batch = liveBatches.removeValue(forKey: key), !batch.isEmpty else { return }
    enqueue(isCatchUp ? .catchUp(batch) : .live(batch), key: key)
  }

  private func touch(_ key: ChatThreadKey) {
    touchClock &+= 1
    touchedAt[key] = touchClock
  }

  private func isProtected(_ key: ChatThreadKey) -> Bool {
    (attachCounts[key] ?? 0) > 0
      || liveTurnKeys.contains(key)
      || pendingRecoveryKeys.contains(key)
  }

  private func trimToWarmLimit() {
    let evictable = models.keys
      .filter { !isProtected($0) }
      .sorted { (touchedAt[$0] ?? 0) < (touchedAt[$1] ?? 0) }
    var overflow = models.count - Self.warmLimit
    for key in evictable where overflow > 0 {
      evict(key)
      overflow -= 1
    }
  }

  @discardableResult
  private func clearPendingRecovery(_ key: ChatThreadKey) -> Bool {
    pendingRecoveryTimeoutTasks.removeValue(forKey: key)?.cancel()
    recoverySnapshotRoutedKeys.remove(key)
    return pendingRecoveryKeys.remove(key) != nil
  }

  private func evict(_ key: ChatThreadKey) {
    endCatchUp(key)
    ingestQueues.removeValue(forKey: key)?.finish()
    models.removeValue(forKey: key)
    engineInstanceIdByKey.removeValue(forKey: key)
    olderLoads.removeValue(forKey: key)
    olderLoadTokens.removeValue(forKey: key)
    snapshotCounts.removeValue(forKey: key)
    touchedAt.removeValue(forKey: key)
    resumePoints.removeValue(forKey: key)
    metadataRevisionByKey.removeValue(forKey: key)
    liveBatches.removeValue(forKey: key)
    liveTurnKeys.remove(key)
    clearPendingRecovery(key)
  }
}
