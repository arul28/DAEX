import Foundation
import CoreGraphics
import OSLog
import QuartzCore

/// What an engine tells its owner. Delivered from the engine's executor; the
/// registry hops to the main actor.
enum ChatThreadEngineSignal: @unchecked Sendable {
  case frame(ChatThreadFrame)
  /// The engine dropped its history (historyInvalidated, generation change on
  /// a page) and needs a fresh full snapshot.
  case needsSnapshot(reason: String, metadataRevision: UInt64)
  /// Older host, snapshot starts mid-turn: fetch one older page before the
  /// first host frame is shown.
  case needsBoundaryPage
  /// Lightweight resume/live-turn sync emitted when an unattached engine
  /// ingests events and defers full timeline/presentation folding until attach.
  case resumeState(
    resumePoint: ChatThreadResumePoint?,
    hasLiveTurn: Bool,
    metadataRevision: UInt64
  )
}

/// One warm chat: owns the event-log window, folds it off the main actor into
/// the render-ready timeline, and persists sequenced events to `ChatLogStore`.
///
/// Log rules (contract "Engine internals"):
/// - Sequenced events are keyed and ordered by the durable envelope
///   `sequence`; a redelivery with an equal envelope is a no-op.
/// - Unsequenced live events live in a separate tail, deduped by
///   timestamp + type + id, dropped by the next snapshot, never persisted.
/// - A full snapshot is authoritative for `[first, last]` of its sequences;
///   `gap:true` (or a hole between the cache and the snapshot) drops every
///   cached row below it so nothing is ever shown out of order.
/// - A folded replay row (`sequenceStart`) replaces the deltas it covers.
actor ChatThreadEngine {
  let key: ChatThreadKey

  // MARK: Log

  struct LogEntry {
    var envelope: AgentChatEventEnvelope
    var raw: Data
    /// Envelope `sequence` (nil for unsequenced live rows).
    var sequence: Int?
  }

  enum InsertOutcome {
    case appended
    case duplicate
    /// Anything that is not a pure tail append: a middle insert, a replaced
    /// row, a folded row that swallowed earlier deltas.
    case rewritten
  }

  var sequenced: [LogEntry] = []
  /// Unresolved approval/question cards delivered via `pinnedEvents` from
  /// before the contiguous `sequenced` tail window. Kept out of `sequenced`
  /// and `ChatLogStore` so older paging (`sequenced.first?.sequence`) never
  /// jumps across the gap between the pinned card and the tail window.
  var pinned: [LogEntry] = []
  var unsequenced: [LogEntry] = []
  var unsequencedKeys: Set<String> = []
  /// Host stand-ins for rows too large to page (`chatThreadIsOmittedHistoryRowNotice`),
  /// from older pages. Display-only: never persisted, never a cursor, never
  /// keyed by sequence; they sort between their neighbours by timestamp.
  var omittedRowNotices: [LogEntry] = []
  var omittedRowNoticeKeys: Set<String> = []

  var generation: Int?
  var hostSnapshotReceived = false
  var hasDiskRows = false
  var hasHostRows = false
  var sessionDeleted = false
  var hasOlderHistory = false
  /// Byte cursor for hosts without `chatLogV2`.
  var olderByteCursor: Int?
  /// Oldest sequence the disk cache holds (from meta), used to page from disk
  /// before asking the host.
  var diskOldestSequence: Int?
  var hostSupportsChatLogV2 = false
  var olderState: ChatThreadOlderHistoryState = .idle
  var hostTurnActiveHint: Bool?
  var awaitingBoundaryPage = false
  var boundaryPageRequested = false
  var loadFailure: String?
  var pendingHistoryReset = false
  /// The host rewrote this chat's history and its snapshot is on the way. The
  /// log is already empty, but the rows on screen stay until the snapshot
  /// replaces them in one frame: a chat never goes blank to be drawn again.
  var awaitingReplacement = false
  /// The reader's saved place, from the disk load until the first frame that
  /// can show it: the paging window opens wide enough to hold that row.
  var openingPlace: ChatReaderPlace?
  /// The place is older than the first disk slice. No frame goes out until the
  /// rest is read, or the chat would open at its tail and then jump.
  var awaitingOpeningPlace = false
  /// See `ChatThreadFrame.lostPlace`.
  var lostPlace: ChatReaderPlace?
  /// See `ChatThreadFrame.catchUpCount`.
  var catchUpCount = 0
  /// See `ChatThreadFrame.diskLoadFinished`.
  var diskLoadFinished = false
  var ingestDiagnostics = ChatThreadIngestDiagnostics()

  // MARK: Fold state

  enum TranscriptWork {
    case none
    case appended
    case full
  }

  enum TimelineWork: Int, Comparable {
    case none = 0
    /// Frame inputs moved (summary, session status, paging window, optimistic
    /// steers or answers); the snapshot did not.
    case presentationOnly = 1
    /// The snapshot must be refolded: `timelineFold` resumes from its
    /// checkpoint, so this costs the envelopes after it plus the assembly.
    case rebuild = 2

    static func < (lhs: TimelineWork, rhs: TimelineWork) -> Bool { lhs.rawValue < rhs.rawValue }
  }

  enum GoalState {
    case untouched
    case set(AgentChatClaudeGoal)
    case cleared
  }

  /// The shared goal record (`goal_updated` / `goal_cleared`), for every
  /// provider without a record of its own. Same rule as `GoalState`: the
  /// newest event wins over the summary.
  enum ChatGoalState {
    case untouched
    case set(ChatGoal)
    case cleared
  }

  var subagentFilter = WorkSubagentTranscriptFilter()
  var transcript: [WorkChatEnvelope] = []
  var transcriptRevision = 0
  /// See `ChatThreadFrame.usageRevision`.
  var usageRevision = 0
  var goalState: GoalState = .untouched
  var chatGoalState: ChatGoalState = .untouched
  var snapshot = WorkChatTimelineSnapshot.empty
  /// Resumable timeline fold: a rebuild re-folds only the envelopes after its
  /// checkpoint. Told about every transcript change below.
  var timelineFold = ChatThreadTimelineFold()
  /// Merge-key lookup for `transcript`, kept across appends.
  var transcriptKeyIndex: WorkChatTranscriptKeyIndex?
  /// Rows of `transcript` the timeline leaves out as failures ADE fixed by
  /// itself (`workFoldSelfHealedFailures`). Empty for almost every chat.
  var selfHealedHiddenIds: Set<String> = []
  /// Incrementally maintained flag: true only when at least one row in
  /// `transcript` is a continuity or keychain-retry notice. Lets `rebuildTimeline`
  /// skip the O(N) self-heal scan on deltas for the ~99.9% of chats without any.
  var transcriptHasSelfHealedSignals = false
  var toolActivity = WorkTurnToolActivityIndex(
    completedByTurnId: [:],
    completedFilesByTurnId: [:],
    claimedInlineGroupIds: [],
    active: nil
  )
  var presentation = WorkTimelinePresentation.empty
  let assistantPreviewCache = WorkAssistantPreviewCache()
  var visibleTimelineCount = workTimelinePageSize
  var overlays = ChatThreadOverlays()
  var activityPresentationCache: (revision: Int, value: WorkActivityIndicator.Presentation?)?
  var activeTurnStartCache: (revision: Int, value: String?, usedFallback: Bool)?
  var activeTurnStartRevision = 0

  /// True when a visible view is attached (or for standalone test engines).
  /// When false, `ingest` still appends to `sequenced`, persists to `ChatLogStore`,
  /// and syncs lightweight resume/live-turn metadata, while deferring timeline
  /// folding, presentation building, and markdown cache warming until `attach`.
  private(set) var isAttached: Bool
  private var lastAttachGeneration: UInt64
  var pendingTranscript: TranscriptWork = .none
  /// Owned append-only buffer for `.appended` work, mutated in place with
  /// amortized O(1) `append(contentsOf:)` so detached streaming batches never
  /// copy the growing array quadratically.
  var pendingAppendedEnvelopes: [AgentChatEventEnvelope] = []
  var pendingTimeline: TimelineWork = .none
  var pendingUrgent = false
  var foldScheduled = false
  var scheduledFoldIsDelayed = false
  var scheduledFoldTask: Task<Void, Never>?
  private var foldTaskGeneration: UInt64 = 0
  /// Monotonic timestamp (`CACurrentMediaTime()`) when the last fold finished,
  /// used to coalesce live streaming deltas within a single 16ms display frame.
  var lastFoldEndedAt: CFTimeInterval = 0
  static let liveCoalesceWindow: CFTimeInterval = 0.016
  var frameRevision = 0
  var warmedEntityStructureRevision = -1
  /// Monotonic per-engine metadata revision bumped on every log/resume-state
  /// update so delayed display-link frame application cannot roll back newer
  /// detached resume points or live-turn protection in `ChatThreadRegistry`.
  var metadataRevision: UInt64 = 0
  /// Lightweight active-turn state derived directly from the current log
  /// (`sequenced` + `unsequenced`), mirroring `workTranscriptIndicatesActiveTurn`.
  /// Used for detached eviction protection when `hostTurnActiveHint` is nil.
  var logActiveTurnIds: Set<String> = []
  var logBootstrapStartOpen = false
  var logTurnStateNeedsRecompute = false
  var lastFrame: ChatThreadFrame?

  // MARK: Output + persistence

  var sink: (@Sendable (ChatThreadEngineSignal) -> Void)?
  let store: ChatLogStore?

  enum PersistOp: @unchecked Sendable {
    case touch
    case append([ChatLogStoredEvent], generation: Int?)
    case replaceRange(from: Int, events: [ChatLogStoredEvent], generation: Int?, hasOlder: Bool, olderCursor: Int?)
    case dropBelow(Int)
    /// `oldestKnownSequence`: the oldest row the engine holds when it records
    /// "no older history"; if the store has trimmed above it, the store keeps
    /// "has older".
    case updateMeta(generation: Int?, hasOlder: Bool, olderCursor: Int?, oldestKnownSequence: Int?)
    case drop
    case barrier(CheckedContinuation<Void, Never>)
  }

  let persistContinuation: AsyncStream<PersistOp>.Continuation
  let persistTask: Task<Void, Never>

  init(
    key: ChatThreadKey,
    store: ChatLogStore?,
    initiallyAttached: Bool = true,
    initialAttachGeneration: UInt64 = 0,
    sink: (@Sendable (ChatThreadEngineSignal) -> Void)? = nil
  ) {
    self.key = key
    self.store = store
    self.isAttached = initiallyAttached
    self.lastAttachGeneration = initialAttachGeneration
    self.sink = sink
    let (stream, continuation) = AsyncStream.makeStream(of: PersistOp.self)
    self.persistContinuation = continuation
    let logKey = key.logKey
    // One consumer, so store writes land in the order the engine issued them.
    self.persistTask = Task.detached(priority: .utility) {
      for await op in stream {
        if Task.isCancelled {
          // Always resume any queued flush barrier so callers awaiting
          // `flushPersistence()` never hang when a purge cancels writes.
          if case .barrier(let continuation) = op {
            continuation.resume()
          }
          continue
        }
        switch op {
        case .barrier(let continuation):
          if let store { await store.flush() }
          continuation.resume()
        case .touch:
          await store?.touch(logKey)
        case .append(let events, let generation):
          await store?.append(logKey, events: events, generation: generation)
        case .replaceRange(let from, let events, let generation, let hasOlder, let olderCursor):
          await store?.replaceRange(
            logKey,
            fromSequence: from,
            with: events,
            generation: generation,
            hasOlder: hasOlder,
            olderCursor: olderCursor
          )
        case .dropBelow(let sequence):
          await store?.dropBelow(logKey, sequence: sequence)
        case .updateMeta(let generation, let hasOlder, let olderCursor, let oldestKnownSequence):
          await store?.updateMeta(logKey) { meta in
            if let generation { meta.generation = generation }
            // Rows below the store's oldest were trimmed away on disk: the
            // cache does have older history, even though the host says the
            // top was reached.
            let trimmedBelowKnownTop: Bool = {
              guard !hasOlder, let oldestKnownSequence else { return false }
              return (meta.oldestSequence ?? Int.min) > oldestKnownSequence
            }()
            meta.hasOlder = hasOlder || trimmedBelowKnownTop
            meta.olderCursor = olderCursor
          }
        case .drop:
          await store?.drop(logKey)
        }
      }
    }
  }

  deinit {
    scheduledFoldTask?.cancel()
    persistContinuation.finish()
  }

  func setSink(_ sink: (@Sendable (ChatThreadEngineSignal) -> Void)?) {
    self.sink = sink
  }

  /// Updates whether a visible chat view is attached to this engine.
  /// Transitioning `false -> true` flushes any deferred log/overlay work
  /// synchronously on the engine executor before first paint.
  /// When `generation` is provided, stale transitions (`generation < lastAttachGeneration`)
  /// are ignored so an out-of-order lower-priority `detach` can never freeze an open chat.
  @discardableResult
  func setAttached(_ attached: Bool, generation: UInt64? = nil) -> ChatThreadFrame? {
    if let generation {
      guard generation >= lastAttachGeneration else { return lastFrame }
      lastAttachGeneration = generation
    }
    let wasAttached = isAttached
    isAttached = attached
    if attached && !wasAttached {
      let hasWork: Bool = {
        if case .none = pendingTranscript { return pendingTimeline != .none }
        return true
      }()
      if hasWork {
        pendingUrgent = true
        return flushNow()
      }
      return lastFrame
    }
    if !attached && wasAttached {
      scheduledFoldTask?.cancel()
      scheduledFoldTask = nil
      foldScheduled = false
      scheduledFoldIsDelayed = false
      foldTaskGeneration &+= 1
    }
    return lastFrame
  }

  // MARK: - Public API

  /// Load the disk tail: a small first slice for the first paint, then the
  /// rest of what the store holds. A chat left up in its history (`readerPlace`)
  /// paints first with the slice that holds that row.
  func loadCache(
    firstSliceEvents: Int = 200,
    fullEvents: Int = 5_000,
    readerPlace: ChatReaderPlace? = nil
  ) async {
    guard let store else {
      noteDiskLoadFinished()
      flushNow()
      return
    }
    enqueuePersist(.touch)
    let logKey = key.logKey
    if let readerPlace {
      overlays.readerIsAboveTail = true
      openingPlace = readerPlace
      awaitingOpeningPlace = true
    }
    let first = await store.loadTail(logKey, maxEvents: firstSliceEvents, maxBytes: 512 * 1024)
    ingest(.cached(meta: first.meta, events: first.events))
    // The first slice is capped by count and bytes; read the rest only when
    // the store holds more than it returned.
    let holdsMore = (first.meta?.eventCount ?? 0) > first.events.count
    if awaitingOpeningPlace, !holdsMore || logReaches(readerPlace) { awaitingOpeningPlace = false }
    if !awaitingOpeningPlace { noteDiskLoadFinished() }
    flushNow()
    guard holdsMore else { return }
    let full = await store.loadTail(logKey, maxEvents: fullEvents, maxBytes: 2_000_000)
    ingest(.cached(meta: full.meta, events: full.events))
    if awaitingOpeningPlace {
      // One read is capped too: the place can be further up on disk.
      while !logReaches(readerPlace), await loadOlderFromDisk(maxEvents: 1_000) > 0 {}
      awaitingOpeningPlace = false
      noteDiskLoadFinished()
      flushNow()
    }
  }

  /// Needs a frame of its own when the read brought no rows: a chat with
  /// nothing saved would otherwise look like one still being read.
  private func noteDiskLoadFinished() {
    guard !diskLoadFinished else { return }
    diskLoadFinished = true
    pendingTimeline = max(pendingTimeline, .presentationOnly)
  }

  private func logReaches(_ place: ChatReaderPlace?) -> Bool {
    guard let time = place?.timestamp, let oldest = sequenced.first?.envelope.timestamp else { return false }
    return oldest <= time
  }

  /// Whether the row of `place`, or the nearest one in time, is among the rows
  /// loaded: the log goes back to it, or there is nothing older to load.
  private func holds(_ place: ChatReaderPlace) -> Bool {
    logReaches(place) || !(hasOlderHistory || diskHoldsOlderRows)
  }

  func ingest(_ input: ChatThreadIngest) {
    switch input {
    case .cached(let meta, let events):
      applyCached(meta: meta, events: events)
    case .snapshot(let snapshotInput):
      applySnapshot(snapshotInput)
    case .live(let events):
      applyLive(events)
    case .catchUp(let events):
      catchUpCount &+= 1
      pendingUrgent = true
      applyLive(events)
    case .olderPage(let page):
      applyOlderPage(page)
    case .invalidate(let reason):
      invalidate(reason: reason, notify: false)
    }
    metadataRevision &+= 1
    if !isAttached {
      if hostTurnActiveHint == nil, logTurnStateNeedsRecompute {
        recomputeLogTurnState()
      }
      // Keep registry resume points and live-turn protection fresh even while
      // deferring timeline folding, presentation building, and markdown warming.
      sink?(.resumeState(
        resumePoint: resumePoint,
        hasLiveTurn: hasLiveTurn,
        metadataRevision: metadataRevision
      ))
      return
    }
    scheduleFold()
  }

  /// Apply overlay changes. A local echo, an optimistic steer or an answered
  /// input folds right away, so it is in the frame returned to the tap
  /// handler. Anything else is coalesced: folded with whatever else is pending
  /// on the next scheduled fold (and, before the first frame, by the first
  /// fold that has data), delivered through the sink. Changes no frame reader
  /// renders from (viewport width, card expansion) fold nothing at all; the
  /// next frame carries them.
  @discardableResult
  func setOverlays(_ next: ChatThreadOverlays) -> ChatThreadFrame? {
    let previous = overlays
    guard next != previous else { return lastFrame }
    overlays = next
    if !next.readerIsAboveTail { lostPlace = nil }

    var work: TimelineWork = .none
    var urgent = false
    if next.localEchoMessages != previous.localEchoMessages {
      work = .rebuild
      urgent = true
    }
    if next.artifacts != previous.artifacts
      || next.summary.usageLimitTurnId != previous.summary.usageLimitTurnId
      || next.summary.isLead != previous.summary.isLead {
      work = .rebuild
    }
    if next.optimisticPendingSteers != previous.optimisticPendingSteers
      || next.answeredOccurrenceByItemId != previous.answeredOccurrenceByItemId {
      work = max(work, .presentationOnly)
      urgent = true
    }
    if next.visibleTimelineCount != previous.visibleTimelineCount {
      visibleTimelineCount = max(0, next.visibleTimelineCount)
      work = max(work, .presentationOnly)
    }
    if next.summary != previous.summary
      || next.expandedTurnIds != previous.expandedTurnIds
      || next.sessionStatus != previous.sessionStatus
      || next.turnActiveHint != previous.turnActiveHint {
      work = max(work, .presentationOnly)
    }
    guard work != .none else { return lastFrame }
    pendingTimeline = max(pendingTimeline, work)
    if urgent {
      pendingUrgent = true
      return flushNow()
    }
    // Before the first frame there is nothing on screen to update: the fold
    // that first has data (disk slice or snapshot) picks these up.
    if lastFrame != nil { scheduleFold() }
    return nil
  }

  /// Re-warms the rows near the reader off the main thread when the entity
  /// directory's structure revision has moved since this engine last warmed.
  func rewarmForEntityStructureIfNeeded(readerRowId: String?) {
    guard let frame = lastFrame else { return }
    let current = WorkThreadEntityDirectory.current.structureRevision
    guard warmedEntityStructureRevision != current else { return }
    warmedEntityStructureRevision = current
    let entries = frame.presentation.renderEntries
    guard !entries.isEmpty else { return }
    chatThreadWarmMarkdownCaches(entries[Self.rowsNearReader(readerRowId, in: entries)])
  }

  /// The rows the first layout draws: around the row the reader is on, or the
  /// newest ones.
  private static func rowsNearReader(_ rowId: String?, in entries: [WorkTimelineRenderEntry]) -> Range<Int> {
    if let rowId, let index = entries.firstIndex(where: { $0.id == rowId }) {
      return max(0, index - 4)..<min(entries.count, index + 16)
    }
    return max(0, entries.count - 16)..<entries.count
  }

  /// Fold anything pending now and return the newest frame.
  @discardableResult
  func flush() -> ChatThreadFrame? {
    flushNow()
  }

  /// Wait until every store write issued so far has reached the store and the
  /// store has flushed it (tests, background transition).
  func flushPersistence() async {
    guard store != nil else { return }
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      persistContinuation.yield(.barrier(continuation))
    }
  }

  var currentFrame: ChatThreadFrame? { lastFrame }

  /// How the timeline fold produced its last snapshot (tests, diagnostics).
  var lastTimelinePass: ChatThreadTimelineFold.Pass { timelineFold.lastPass }

  /// `sinceSequence`/`generation` for the next `chat_subscribe`.
  var resumePoint: ChatThreadResumePoint? {
    guard let maxSequence = sequenced.last?.sequence else { return nil }
    return ChatThreadResumePoint(sinceSequence: maxSequence, generation: generation)
  }

  var hasLiveTurn: Bool {
    if let hostTurnActiveHint { return hostTurnActiveHint }
    if logTurnStateNeedsRecompute {
      return Self.computeLogIndicatesActiveTurn(sequenced: sequenced, unsequenced: unsequenced)
    }
    return logBootstrapStartOpen || !logActiveTurnIds.isEmpty
  }

  static func computeLogIndicatesActiveTurn(
    sequenced: [LogEntry],
    unsequenced: [LogEntry]
  ) -> Bool {
    var activeTurnIds = Set<String>()
    var bootstrapStartOpen = false
    for entry in sequenced {
      applyLogTurnTransition(
        entry.envelope,
        activeTurnIds: &activeTurnIds,
        bootstrapStartOpen: &bootstrapStartOpen
      )
    }
    for entry in unsequenced {
      applyLogTurnTransition(
        entry.envelope,
        activeTurnIds: &activeTurnIds,
        bootstrapStartOpen: &bootstrapStartOpen
      )
    }
    return bootstrapStartOpen || !activeTurnIds.isEmpty
  }

  static func applyLogTurnTransition(
    _ envelope: AgentChatEventEnvelope,
    activeTurnIds: inout Set<String>,
    bootstrapStartOpen: inout Bool
  ) {
    switch envelope.event {
    case .status(let turnStatus, let turnId, _):
      switch turnStatus {
      case .started:
        if envelope.statusSilentTurn == true { break }
        if let turnId, !turnId.isEmpty {
          activeTurnIds.insert(turnId)
          bootstrapStartOpen = false
        } else {
          bootstrapStartOpen = true
        }
      case .completed, .failed, .interrupted:
        if let turnId, !turnId.isEmpty {
          activeTurnIds.remove(turnId)
        } else {
          bootstrapStartOpen = false
        }
      case .unknown:
        break
      }
    case .done(let turnId, _, _, _, _, _, _):
      activeTurnIds.remove(turnId)
      bootstrapStartOpen = false
    default:
      break
    }
  }

  func recomputeLogTurnState() {
    logActiveTurnIds.removeAll(keepingCapacity: true)
    logBootstrapStartOpen = false
    for entry in sequenced {
      Self.applyLogTurnTransition(
        entry.envelope,
        activeTurnIds: &logActiveTurnIds,
        bootstrapStartOpen: &logBootstrapStartOpen
      )
    }
    for entry in unsequenced {
      Self.applyLogTurnTransition(
        entry.envelope,
        activeTurnIds: &logActiveTurnIds,
        bootstrapStartOpen: &logBootstrapStartOpen
      )
    }
    logTurnStateNeedsRecompute = false
  }

  /// A snapshot request went unanswered past every resend.
  func markLoadFailed(_ message: String?) {
    loadFailure = workChatTranscriptFailureMessage(message ?? "")
    pendingTimeline = max(pendingTimeline, .presentationOnly)
    pendingUrgent = true
    scheduleFold()
  }

  /// Page older history from disk first. Returns the number of events added.
  func loadOlderFromDisk(maxEvents: Int = 200) async -> Int {
    guard let store else { return 0 }
    guard let oldest = sequenced.first?.sequence else { return 0 }
    if let diskOldest = diskOldestSequence, diskOldest >= oldest { return 0 }
    let events = await store.loadBefore(key.logKey, beforeSequence: oldest, maxEvents: maxEvents)
    guard !events.isEmpty else {
      diskOldestSequence = oldest
      pendingTimeline = max(pendingTimeline, .presentationOnly)
      return 0
    }
    let before = sequenced.count
    applyCached(meta: nil, events: events)
    metadataRevision &+= 1
    scheduleFold()
    return sequenced.count - before
  }

  /// Whether this engine is still holding host frames until a legacy boundary
  /// page lands.
  func isAwaitingBoundaryPage() -> Bool {
    awaitingBoundaryPage
  }

  /// Reserve the next host page, reporting explicitly why no request could be
  /// issued when older history is still expected so callers do not guess from
  /// mutable frame state after an `await`.
  func beginOlderHostRequest() -> ChatThreadOlderHostRequestStart {
    guard hasOlderHistory else { return .noOlderHistory }
    guard olderState != .loading else { return .deferred(.alreadyLoading) }
    let request: ChatThreadOlderRequest?
    if hostSupportsChatLogV2, let oldest = sequenced.first?.sequence ?? diskOldestSequence {
      request = .beforeSequence(oldest)
    } else if let cursor = olderByteCursor, cursor > 0 {
      request = .beforeOffset(cursor)
    } else {
      request = nil
    }
    guard let request else {
      return .deferred(hostSnapshotReceived ? .noCursor : .awaitingHostSnapshot)
    }
    olderState = .loading
    pendingTimeline = max(pendingTimeline, .presentationOnly)
    scheduleFold()
    return .request(request)
  }

  // MARK: - Fold

  func scheduleFold() {
    guard isAttached else { return }
    let hasWork: Bool = {
      if case .none = pendingTranscript { return pendingTimeline != .none }
      return true
    }()
    guard hasWork else { return }

    // Coalesce steady-state live streaming deltas within a single 16ms display
    // frame. First paint, urgent transitions (turn start/end, pending inputs,
    // echoes, snapshots), and idle arrivals (>16ms since last fold) run at once.
    let now = CACurrentMediaTime()
    let shouldDelay = !pendingUrgent
      && lastFrame != nil
      && (now - lastFoldEndedAt) < Self.liveCoalesceWindow

    if foldScheduled {
      // Urgent work preempts an active <16ms coalescing wait immediately.
      guard !shouldDelay, scheduledFoldIsDelayed else { return }
      scheduledFoldTask?.cancel()
      scheduledFoldTask = nil
      foldScheduled = false
      scheduledFoldIsDelayed = false
    }

    foldScheduled = true
    scheduledFoldIsDelayed = shouldDelay
    foldTaskGeneration &+= 1
    let scheduledGeneration = foldTaskGeneration
    if shouldDelay {
      let remainingSeconds = max(0.001, Self.liveCoalesceWindow - (now - lastFoldEndedAt))
      let remainingNanoseconds = UInt64(remainingSeconds * 1_000_000_000)
      scheduledFoldTask = Task { [weak self] in
        try? await Task.sleep(nanoseconds: remainingNanoseconds)
        guard !Task.isCancelled else { return }
        await self?.runScheduledFold(generation: scheduledGeneration)
      }
    } else {
      scheduledFoldTask = Task { [weak self] in
        guard !Task.isCancelled else { return }
        await self?.runScheduledFold(generation: scheduledGeneration)
      }
    }
  }

  func runScheduledFold(generation: UInt64) {
    guard !Task.isCancelled,
          isAttached,
          foldScheduled,
          generation == foldTaskGeneration else { return }
    foldScheduled = false
    scheduledFoldIsDelayed = false
    scheduledFoldTask = nil
    flushNow()
  }

  @discardableResult
  func flushNow() -> ChatThreadFrame? {
    // The pending work stays pending for the read that lets it out.
    guard !awaitingOpeningPlace else { return lastFrame }
    if foldScheduled {
      scheduledFoldTask?.cancel()
      scheduledFoldTask = nil
      foldScheduled = false
      scheduledFoldIsDelayed = false
      foldTaskGeneration &+= 1
    }
    // Until the replacement lands, only what the view adds (a sent message, an
    // answered card) folds, on the rows that are still on screen.
    let transcriptWork = awaitingReplacement ? .none : pendingTranscript
    let hasTranscriptWork: Bool = {
      if case .none = transcriptWork { return false }
      return true
    }()
    guard hasTranscriptWork || pendingTimeline != .none else { return lastFrame }
    let state = chatThreadSignposter.beginInterval("thread.fold", id: chatThreadSignposter.makeSignpostID())
    defer {
      lastFoldEndedAt = CACurrentMediaTime()
      chatThreadSignposter.endInterval("thread.fold", state)
    }

    let appendedEnvelopes = pendingAppendedEnvelopes
    var timelineWork = pendingTimeline
    if !awaitingReplacement {
      pendingTranscript = .none
      pendingAppendedEnvelopes.removeAll(keepingCapacity: false)
    }
    pendingTimeline = .none

    // 1. Transcript.
    switch transcriptWork {
    case .none:
      break
    case .full:
      rebuildTranscript()
      timelineWork = .rebuild
    case .appended:
      let envelopes = appendedEnvelopes
      if let admitted = subagentFilter.admit(envelopes) {
        let mapped = admitted.map(makeWorkChatEnvelope(from:)).sorted(by: workChatEnvelopeOrderedBefore)
        if mapped.contains(where: chatThreadEnvelopeGraduatesSteer) {
          // A delivered steer retires its queued twin; the prune only runs on
          // the full path, same as the legacy merge.
          rebuildTranscript()
          timelineWork = .rebuild
        } else if !mapped.isEmpty {
          let previousCount = transcript.count
          let appended = appendWorkChatTranscriptsTracked(base: transcript, live: mapped, keyIndex: &transcriptKeyIndex)
          transcript = appended.transcript
          timelineFold.transcriptChanged(from: appended.firstChangedIndex)
          // The checkpoint counts the folded rows, so an edit above the tail
          // cannot be placed on it while rows are hidden.
          if !selfHealedHiddenIds.isEmpty, appended.firstChangedIndex < previousCount {
            timelineFold.invalidate(reason: "self-healed fold, transcript changed above the tail")
          }
          transcriptRevision &+= 1
          let affectsTurnStart = activeTurnStartCache == nil
            || activeTurnStartCache?.usedFallback == true
            || mapped.contains(where: { envelope in
              switch envelope.event {
              case .status, .done, .userMessage:
                return true
              default:
                return false
              }
            })
          if affectsTurnStart {
            activeTurnStartRevision &+= 1
          }
          if mapped.contains(where: chatThreadEnvelopeFeedsContextUsage) { usageRevision &+= 1 }
          if !transcriptHasSelfHealedSignals, mapped.contains(where: workEnvelopeHasSelfHealedSignal) {
            transcriptHasSelfHealedSignals = true
          }
          for envelope in mapped { advanceGoalState(with: envelope) }
          timelineWork = .rebuild
        }
      } else {
        rebuildTranscript()
        timelineWork = .rebuild
      }
    }

    // 2. Timeline snapshot: the resumed fold equals a full
    // `buildWorkChatTimelineSnapshot`, so every change takes it.
    if timelineWork == .rebuild {
      rebuildTimeline()
      toolActivity = workTurnToolActivityIndex(from: snapshot.timeline, leadTurns: snapshot.leadTurns)
    }

    // 3. Presentation + frame.
    let frame = buildFrame()
    lastFrame = frame
    pendingUrgent = false
    // Older host, snapshot starts mid-turn: hold host frames until the
    // boundary page lands (or fails). A `.disk` frame may already be shown.
    if !awaitingBoundaryPage {
      chatThreadSignposter.emitEvent("thread.frame.emit", "rev=\(frame.revision) rows=\(frame.presentation.renderEntries.count)")
      sink?(.frame(frame))
    }
    return frame
  }

  /// The disk cache holds rows older than the in-memory window.
  var diskHoldsOlderRows: Bool {
    guard let diskOldest = diskOldestSequence, let memoryOldest = sequenced.first?.sequence else { return false }
    return diskOldest < memoryOldest
  }

  func rebuildTranscript() {
    subagentFilter.reset()
    let pinnedOutsideWindow = pinned.filter { entry in
      guard let seq = entry.sequence else { return true }
      return !hasSequencedRow(at: seq)
    }
    let entries = pinnedOutsideWindow.map(\.envelope)
      + sequenced.map(\.envelope)
      + omittedRowNotices.map(\.envelope)
      + unsequenced.map(\.envelope)
    let admitted = subagentFilter.admit(entries) ?? []
    let mapped = admitted.map(makeWorkChatEnvelope(from:)).sorted(by: workChatEnvelopeOrderedBefore)
    transcript = pruneResolvedQueuedSteerEnvelopes(mergeWorkChatTranscripts(base: [], live: mapped))
    transcriptKeyIndex = nil
    timelineFold.invalidate(reason: "transcript rebuilt")
    transcriptHasSelfHealedSignals = transcript.contains(where: workEnvelopeHasSelfHealedSignal)
    transcriptRevision &+= 1
    activeTurnStartRevision &+= 1
    usageRevision &+= 1
    goalState = .untouched
    chatGoalState = .untouched
    for envelope in transcript { advanceGoalState(with: envelope) }
  }

  func advanceGoalState(with envelope: WorkChatEnvelope) {
    switch envelope.event {
    case .claudeGoalUpdated(let goal, _):
      goalState = .set(goal)
    case .claudeGoalCleared:
      goalState = .cleared
    case .chatGoalUpdated(let goal, _):
      chatGoalState = goal.isLive ? .set(goal) : .cleared
    case .chatGoalCleared:
      chatGoalState = .cleared
    default:
      break
    }
  }

  func rebuildTimeline() {
    if transcript.isEmpty && overlays.localEchoMessages.isEmpty && overlays.artifacts.isEmpty {
      snapshot = .empty
      if !selfHealedHiddenIds.isEmpty {
        selfHealedHiddenIds.removeAll()
      }
      timelineFold.invalidate(reason: "transcript emptied")
    } else if !transcriptHasSelfHealedSignals {
      if !selfHealedHiddenIds.isEmpty {
        selfHealedHiddenIds.removeAll()
        timelineFold.invalidate(reason: "self-healed rows cleared")
      }
      snapshot = timelineFold.snapshot(
        transcript: transcript,
        artifacts: overlays.artifacts,
        localEchoMessages: overlays.localEchoMessages,
        usageLimitTurnId: overlays.summary.usageLimitTurnId,
        isLead: overlays.summary.isLead,
        hasOlderHistory: hasOlderHistory || diskHoldsOlderRows
      )
    } else {
      let healed = workFoldSelfHealedFailures(transcript)
      if healed.hiddenIds != selfHealedHiddenIds {
        selfHealedHiddenIds = healed.hiddenIds
        timelineFold.invalidate(reason: "self-healed rows changed")
      }
      snapshot = timelineFold.snapshot(
        transcript: healed.transcript,
        artifacts: overlays.artifacts,
        localEchoMessages: overlays.localEchoMessages,
        usageLimitTurnId: overlays.summary.usageLimitTurnId,
        isLead: overlays.summary.isLead,
        hasOlderHistory: hasOlderHistory || diskHoldsOlderRows
      )
    }
  }

  func buildFrame() -> ChatThreadFrame {
    let summary = overlays.summary
    let sessionStatus = overlays.sessionStatus ?? ""
    // What the kept rows were drawn with, while their replacement is on its way.
    let kept = awaitingReplacement ? lastFrame : nil
    let hostHint = hostTurnActiveHint ?? kept?.hostTurnActiveHint
    let effectiveHint = hostHint ?? overlays.turnActiveHint
    let rowEnded = chatThreadRowEndedAfterLatestTranscript(
      sessionStatus: sessionStatus,
      rowEndedAtCandidates: summary.rowEndedAtCandidates,
      latestTranscriptAt: snapshot.latestTranscriptTimestamp
    )
    let optimisticSendInFlight = overlays.localEchoMessages.contains { $0.deliveryState == "sending" }
    let isStreaming = workChatIsStreaming(
      sessionStatus: sessionStatus,
      isLive: summary.isLive,
      transcriptIndicatesActiveTurn: snapshot.transcriptIndicatesActiveTurn,
      liveTurnActiveHint: effectiveHint,
      transcriptLatestTurnEnded: snapshot.transcriptLatestTurnEnded,
      rowEndedAfterLatestTranscript: rowEnded,
      optimisticSendInFlight: optimisticSendInFlight
    )
    let streamingAssistantMessageId = (isStreaming && snapshot.transcriptHasInterruptibleActivity)
      ? snapshot.latestMessageAssistantId
      : nil

    // A Lead keeps its tools in the activity index, but draws only the conversation.
    // A change in the host's live hint can reveal a short answer without a new event.
    let lead = summary.isLead ? WorkLeadConversation(snapshot: snapshot, isStreaming: isStreaming) : nil
    let presented = summary.isLead ? snapshot.timeline : workPresentedTimelineEntries(
      snapshot.timeline,
      provider: summary.effectiveProvider,
      toolActivity: toolActivity,
      isStreaming: isStreaming
    )
    let windowStart = presentationWindowStart()
    let next = makeWorkTimelinePresentation(
      timeline: presented,
      visibleCount: visibleTimelineCount,
      assistantPreviewCache: assistantPreviewCache,
      streamingAssistantMessageId: streamingAssistantMessageId,
      lead: lead,
      expandedTurnIds: overlays.expandedTurnIds,
      toolActivity: toolActivity,
      windowStart: windowStart,
      previous: presentation
    )
    visibleTimelineCount = max(visibleTimelineCount, next.visibleCount)
    presentation = next
    let openingRowId = openingPlace?.rowId
    if !next.renderEntries.isEmpty, let place = openingPlace {
      if overlays.readerIsAboveTail, !holds(place) { lostPlace = place }
      openingPlace = nil
    }

    let rowRevisions = next.rowRevisions
    var changed = Set<String>()
    if let previousRevisions = lastFrame?.rowRevisions {
      for (id, revision) in rowRevisions where previousRevisions[id] != revision {
        changed.insert(id)
      }
    } else {
      changed.reserveCapacity(rowRevisions.count)
      for id in rowRevisions.keys {
        changed.insert(id)
      }
    }
    // Which proof each row draws, read again only for the rows that changed.
    var rowProofIds = (lastFrame?.rowProofIds ?? [:]).filter {
      rowRevisions[$0.key] != nil && !changed.contains($0.key)
    }
    for entry in next.renderEntries where changed.contains(entry.id) {
      let proofIds = workTimelineRowProofIds(entry)
      if !proofIds.isEmpty { rowProofIds[entry.id] = proofIds }
    }
    let tailStart = max(next.renderEntries.count - 48, 0)
    if lastFrame == nil {
      // The rows of the first layout come ready with the frame. The others
      // follow by themselves, so they do not hold up the opening of the chat.
      warmedEntityStructureRevision = WorkThreadEntityDirectory.current.structureRevision
      let entries = next.renderEntries
      let shown = Self.rowsNearReader(openingRowId, in: entries)
      chatThreadWarmMarkdownCaches(entries[shown])
      let rest = Array(entries[..<shown.lowerBound]) + Array(entries[shown.upperBound...])
      Task.detached(priority: .userInitiated) { chatThreadWarmMarkdownCaches(rest.reversed()) }
    } else if !changed.isEmpty {
      warmedEntityStructureRevision = WorkThreadEntityDirectory.current.structureRevision
      // Warm only changed tail entries so streaming deltas do not re-hash and
      // re-lookup all 48 unchanged tail blocks on every token batch.
      chatThreadWarmMarkdownCaches(
        next.renderEntries[tailStart...].lazy.filter { changed.contains($0.id) }
      )
    }
    // New rows outside the tail: an older page prepends block rows the
    // collection view measures on the main thread as they come into view.
    // Warm the 96 nearest the reader first, and the rest newest-first off-band.
    if lastFrame != nil, tailStart > 0, !changed.isEmpty {
      let olderChanged = next.renderEntries[..<tailStart].filter { changed.contains($0.id) }
      if !olderChanged.isEmpty {
        let syncStart = max(0, olderChanged.count - 96)
        chatThreadWarmMarkdownCaches(olderChanged[syncStart...])
        if syncStart > 0 {
          let rest = Array(olderChanged[..<syncStart])
          Task.detached(priority: .userInitiated) { chatThreadWarmMarkdownCaches(rest.reversed()) }
        }
      }
    }

    let canonicalPending = snapshot.pendingInputQueue.resolved(hostPendingInputItemId: summary.pendingInputItemId)
    let pending = canonicalPending.filter { item in
      guard let answered = overlays.answeredOccurrenceByItemId[item.itemId] else { return true }
      return snapshot.pendingInputQueue.occurrenceByItemId[item.itemId] != answered
    }
    let steers = mergeWorkPendingSteers(
      optimistic: overlays.optimisticPendingSteers,
      canonical: snapshot.pendingSteers
    )

    let activity: WorkActivityIndicator.Presentation?
    let activeTurnStart: String?
    if isStreaming || snapshot.transcriptIndicatesActiveTurn {
      if let cached = activeTurnStartCache, cached.revision == activeTurnStartRevision {
        activeTurnStart = cached.value
      } else {
        let computed = WorkActivityIndicator.activeTurnStartAnchor(fromSortedTranscript: transcript)
        activeTurnStartCache = (activeTurnStartRevision, computed.timestamp, computed.usedFallback)
        activeTurnStart = computed.timestamp
      }
    } else {
      activeTurnStart = nil
    }
    if isStreaming {
      let derived: WorkActivityIndicator.Presentation?
      if let cached = activityPresentationCache, cached.revision == transcriptRevision {
        derived = cached.value
      } else if selfHealedHiddenIds.isEmpty, timelineFold.hasLastActivityPresentation {
        derived = timelineFold.lastActivityPresentation
        activityPresentationCache = (transcriptRevision, derived)
      } else {
        derived = chatThreadActivityPresentation(transcript)
        activityPresentationCache = (transcriptRevision, derived)
      }
      activity = derived ?? WorkActivityIndicator.Presentation(
        label: "Working",
        detail: nil,
        tint: ADEColor.accent,
        kind: .working
      )
    } else {
      activity = nil
    }

    let goal: AgentChatClaudeGoal?
    switch goalState {
    case .untouched: goal = summary.claudeGoal
    case .set(let value): goal = value
    case .cleared: goal = nil
    }
    let chatGoal: ChatGoal?
    switch chatGoalState {
    case .untouched: chatGoal = summary.chatGoal
    case .set(let value): chatGoal = value
    case .cleared: chatGoal = nil
    }
    let latestReasoningCardId = snapshot.eventCards.last(where: { $0.kind == "reasoning" })?.id

    let loadState: WorkChatTranscriptLoadState
    if let loadFailure, snapshot.timeline.isEmpty {
      loadState = .failed(loadFailure)
    } else if sequenced.isEmpty && pinned.isEmpty && unsequenced.isEmpty && !hostSnapshotReceived && overlays.localEchoMessages.isEmpty,
              kept == nil {
      loadState = .loading
    } else {
      loadState = .idle
    }

    let origin: ChatThreadFrameOrigin
    switch (hasDiskRows, hasHostRows || hostSnapshotReceived) {
    case (true, true): origin = .mixed
    case (true, false): origin = .disk
    case (false, true): origin = .host
    case (false, false): origin = kept?.cacheOrigin ?? .none
    }

    let previous = lastFrame
    let pendingIdsChanged = previous.map { $0.pendingInputs.map(\.itemId) != pending.map(\.itemId) } ?? true
    let urgent = pendingUrgent
      || pendingIdsChanged
      || previous?.isStreamingTurn != isStreaming
      || previous?.transcriptIndicatesActiveTurn != snapshot.transcriptIndicatesActiveTurn
      || previous == nil

    frameRevision &+= 1
    var frameIngestDiagnostics = ingestDiagnostics
    frameIngestDiagnostics.hasDiskRows = hasDiskRows
    frameIngestDiagnostics.awaitingBoundaryPage = awaitingBoundaryPage
    let didReset = pendingHistoryReset && kept == nil
    if didReset { pendingHistoryReset = false }
    return ChatThreadFrame(
      revision: frameRevision,
      snapshot: snapshot,
      presentation: next,
      turnToolActivity: toolActivity,
      rowRevisions: rowRevisions,
      rowProofIds: rowProofIds,
      changedRowIds: changed,
      canonicalPendingInputs: canonicalPending,
      pendingInputs: pending,
      pendingSteers: steers,
      isStreamingTurn: isStreaming,
      streamingAssistantMessageId: streamingAssistantMessageId,
      activityPresentation: activity,
      activeTurnStartTimestamp: activeTurnStart,
      claudeGoal: goal,
      chatGoal: chatGoal,
      latestReasoningCardId: latestReasoningCardId,
      isReasoningLive: isStreaming && latestReasoningCardId != nil,
      transcriptIndicatesActiveTurn: snapshot.transcriptIndicatesActiveTurn,
      hostTurnActiveHint: hostHint,
      hasOlderHistory: kept?.hasOlderHistory ?? (hasOlderHistory || diskHoldsOlderRows),
      olderHistoryState: kept?.olderHistoryState ?? olderState,
      loadState: loadState,
      cacheOrigin: origin,
      sessionDeleted: sessionDeleted,
      visibleTimelineCount: visibleTimelineCount,
      didResetHistory: didReset,
      isUrgent: urgent,
      resumePoint: resumePoint,
      cardExpansionSignature: overlays.cardExpansionSignature,
      viewportWidth: overlays.viewportWidth,
      usageRevision: usageRevision,
      transcript: transcript,
      ingestDiagnostics: frameIngestDiagnostics,
      metadataRevision: metadataRevision,
      catchUpCount: catchUpCount,
      diskLoadFinished: diskLoadFinished,
      hostSnapshotReceived: hostSnapshotReceived,
      diskHoldsOlderRows: diskHoldsOlderRows,
      lostPlace: lostPlace
    )
  }

  /// The oldest entry this frame's paging window must keep. The window counts
  /// from the newest entry, so without it every new one pushes the oldest shown
  /// one out, and the row someone is reading can be that one.
  private func presentationWindowStart() -> WorkTimelineWindowStart? {
    if let openingPlace {
      // By time, a place above every loaded row would open the window to all.
      guard holds(openingPlace) else { return nil }
      return WorkTimelineWindowStart(timestamp: openingPlace.timestamp, margin: 12)
    }
    let caughtUp = lastFrame.map { $0.catchUpCount != catchUpCount } ?? false
    guard overlays.readerIsAboveTail || caughtUp else { return nil }
    // Pending inputs from before the window are shown ahead of it.
    let pinned = max(0, presentation.visibleEntries.count - visibleTimelineCount)
    guard let first = presentation.visibleEntries.dropFirst(pinned).first else { return nil }
    // For a follower only the entry itself counts: by time, a history with a
    // gap would open the window to everything after it.
    return WorkTimelineWindowStart(
      entryId: first.id,
      timestamp: overlays.readerIsAboveTail ? first.timestamp : nil
    )
  }
}

// MARK: - Pure helpers

/// A row that starts a turn: a user message or a turn `status: started`.
func chatThreadEnvelopeIsTurnBoundary(_ envelope: AgentChatEventEnvelope) -> Bool {
  switch envelope.event {
  case .userMessage:
    return true
  case .status(let turnStatus, _, _):
    return turnStatus == .started
  default:
    return false
  }
}

/// A row `workContextUsageViewModel` reads.
func chatThreadEnvelopeFeedsContextUsage(_ envelope: WorkChatEnvelope) -> Bool {
  if envelope.event.startsNewProviderContext { return true }
  switch envelope.event {
  case .tokens, .done, .contextCompact:
    return true
  default:
    return false
  }
}

/// A delivered user message carrying a steer id: it graduates a queued twin.
func chatThreadEnvelopeGraduatesSteer(_ envelope: WorkChatEnvelope) -> Bool {
  guard case .userMessage(_, _, _, let steerId, let deliveryState, _) = envelope.event,
        let steerId, !steerId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  else { return false }
  return deliveryState != "queued"
}

/// `WorkChatSessionView.sessionRowEndedAfterLatestTranscript`, as a function
/// of its inputs.
func chatThreadRowEndedAfterLatestTranscript(
  sessionStatus: String,
  rowEndedAtCandidates: [String],
  latestTranscriptAt: String?
) -> Bool {
  guard sessionStatus == "idle" || sessionStatus == "ended" else { return false }
  guard let rowEndedAt = rowEndedAtCandidates.filter({ !$0.isEmpty }).max() else { return false }
  guard let latestTranscriptAt else { return false }
  if rowEndedAt >= latestTranscriptAt { return true }
  guard let rowEndedDate = workParsedDate(rowEndedAt),
        let latestTranscriptDate = workParsedDate(latestTranscriptAt)
  else { return false }
  return rowEndedDate >= latestTranscriptDate.addingTimeInterval(-0.25)
}

/// Nonisolated wrapper, same call shape `buildWorkChatTimelineSnapshot` uses.
func chatThreadActivityPresentation(_ transcript: [WorkChatEnvelope]) -> WorkActivityIndicator.Presentation? {
  WorkActivityIndicator.derivePresentation(from: transcript)
}

/// Renders what the rows about to be shown draw (inline markdown with its
/// chips, table cells, highlighted code), so `cellForItem` only hits the
/// caches. The caches are thread-safe.
func chatThreadWarmMarkdownCaches<S: Sequence>(_ entries: S) where S.Element == WorkTimelineRenderEntry {
  let directory = WorkThreadEntityDirectory.current

  func warm(_ text: String, isGrowing: Bool, tintChips: Bool = true) {
    if isGrowing {
      // Only the plain text of a growing block is cached; its chips are not.
      _ = markdownAttributedString(text, intermediate: true)
    } else {
      _ = workThreadEntityRenderResult(
        text,
        intermediate: false,
        lookup: directory.lookup,
        lookupRevision: directory.structureRevision,
        revealedTimes: [],
        tintChips: tintChips
      )
    }
  }

  func warm(_ block: WorkMarkdownBlock, isGrowing: Bool, tintChips: Bool = true) {
    switch block.kind {
    case .paragraph(let text), .heading(_, let text):
      warm(text, isGrowing: isGrowing, tintChips: tintChips)
    case .list(let items):
      for item in items { warm(item.text, isGrowing: isGrowing, tintChips: tintChips) }
    case .blockquote(let lines):
      for line in lines { warm(line, isGrowing: isGrowing, tintChips: tintChips) }
    case .table(let headers, let rows, _):
      // Tables reset `workMarkdownForeground` to nil even inside a user bubble.
      for cell in headers { warm(cell, isGrowing: isGrowing, tintChips: true) }
      for cell in rows.joined() { warm(cell, isGrowing: isGrowing, tintChips: true) }
    case .code(let language, let code):
      guard !workIsSceneFenceLanguage(language) else { return }
      let detected = workCodeBlockLanguage(language)
      if isGrowing {
        _ = SyntaxHighlighter.highlightedAttributedString(code, as: detected)
      } else {
        SyntaxHighlighter.warm(code, as: detected)
      }
    case .rule, .proofCitation, .proofCompare:
      // Proof blocks draw their own artifact views; there is no markdown text
      // here to pre-render.
      return
    }
  }

  func warmUserBubble(_ text: String, fullMarkdown: String, digest: String?) {
    guard workUserTextLooksLikeMarkdown(fullMarkdown, digest: digest) else { return }
    let blockDigest = text.utf8.count == fullMarkdown.utf8.count ? digest : nil
    for block in parseMarkdownBlocks(text, digest: blockDigest) {
      warm(block, isGrowing: false, tintChips: false)
    }
  }

  for entry in entries {
    switch entry.payload {
    case .assistantMarkdownBlock(let model):
      warm(model.block, isGrowing: model.isStreamingTail)
    case .userSegment(let model):
      warmUserBubble(model.segment.text, fullMarkdown: model.message.markdown, digest: model.message.markdownDigest)
    case .entry(let timelineEntry):
      if case .turnEndMarker(let marker) = timelineEntry.payload {
        _ = workTurnSeparatorTimeLabel(marker.time)
        continue
      }
      guard case .message(let message) = timelineEntry.payload else { continue }
      if message.role == "assistant" {
        // A short finished answer draws whole, in one row.
        guard let preview = message.assistantPreview, !preview.usesMonospacedRendering else { continue }
        for block in parseMarkdownBlocks(preview.text) { warm(block, isGrowing: false) }
      } else if message.role == "user" {
        // Skip folded rows (other agents, schedules, DAEX messages) and structured comment/quote cards.
        guard message.provenance.map({ $0.source == .cto }) ?? true,
              message.botAuthor == nil,
              message.adeReason == nil,
              message.scheduledWakeLine == nil,
              !workUserMessageHasStructuredBlocks(message.markdown)
        else { continue }
        warmUserBubble(message.markdown, fullMarkdown: message.markdown, digest: message.markdownDigest)
      }
    case .assistantMonospaced:
      continue
    }
  }
}
