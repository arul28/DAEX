import Foundation
import CoreGraphics
import OSLog

// Types shared by the mobile thread engine (see
// `.ade/plans/mobile-thread-engine.md` and `-contract.md`).
//
// Everything that crosses the actor boundary is a value type. Several carry
// view-model values (`WorkChatTimelineSnapshot`, `WorkPendingInputItem`, …)
// that the Work tab declares without `Sendable`; those containers are marked
// `@unchecked Sendable` because they are immutable snapshots handed off whole
// and never mutated after they leave the engine.

let chatThreadSignposter = OSSignposter(subsystem: "com.ade.ios", category: "thread")
let chatThreadLog = Logger(subsystem: "com.ade.ios", category: "thread")

// MARK: - Keys

enum ChatThreadScope: Hashable, Sendable {
  case project(String)
  case personal
  case crossProject(projectId: String, rootPath: String)

  /// For diagnostics.
  var label: String {
    switch self {
    case .project(let id):
      return "project:\(id)"
    case .personal:
      return "personal"
    case .crossProject(let projectId, let rootPath):
      return "cross:\(projectId)|\(rootPath)"
    }
  }
}

/// One chat of one computer. `scope` says how to ask the computer for it from
/// where it was opened (the Hub, its project), and is not part of what it is:
/// a chat read in one place is there in every other, at the same line.
struct ChatThreadKey: Hashable, Sendable, CustomStringConvertible {
  /// `SyncService` profile storage key of the host ("machine:<identity>").
  let machineKey: String
  let sessionId: String
  let scope: ChatThreadScope

  static func == (lhs: ChatThreadKey, rhs: ChatThreadKey) -> Bool {
    lhs.sessionId == rhs.sessionId && lhs.machineKey == rhs.machineKey
  }

  func hash(into hasher: inout Hasher) {
    hasher.combine(machineKey)
    hasher.combine(sessionId)
  }

  var logKey: ChatLogKey {
    ChatLogKey(machineKey: machineKey, sessionId: sessionId, scopeKey: ChatLogKey.everyPlace)
  }

  var description: String { "\(machineKey)|\(ChatLogKey.everyPlace)|\(sessionId)" }
}

// MARK: - Ingest

/// One decoded wire envelope plus the exact bytes it was decoded from, so the
/// engine can persist it without re-encoding.
struct ChatThreadLiveEvent: @unchecked Sendable {
  let envelope: AgentChatEventEnvelope
  let raw: Data
  /// Transport `seq` (resumable-stream watermark), not the durable `sequence`.
  let seq: Int?
  /// Folded replay rows cover `[sequenceStart, envelope.sequence]`.
  var sequenceStart: Int? = nil
  /// `session_meta_updated` with `historyInvalidated: true`.
  var historyInvalidated: Bool = false

  init(
    envelope: AgentChatEventEnvelope,
    raw: Data,
    seq: Int? = nil,
    sequenceStart: Int? = nil,
    historyInvalidated: Bool = false
  ) {
    self.envelope = envelope
    self.raw = raw
    self.seq = seq
    self.sequenceStart = sequenceStart
    self.historyInvalidated = historyInvalidated
  }
}

/// A host stand-in for a transcript row too large to page: a `system_notice`
/// with `status: "history_row_omitted"` and no `sequence`.
func chatThreadIsOmittedHistoryRowNotice(_ event: ChatThreadLiveEvent) -> Bool {
  chatThreadOmittedHistoryRowBody(event) != nil
}

/// The stand-in's identity: the omitted row's byte offset (`omittedRow.offset`,
/// from hosts that send it), else the page's row offset, else its timestamp.
func chatThreadOmittedHistoryRowKey(_ event: ChatThreadLiveEvent) -> String {
  if let offset = chatThreadOmittedHistoryRowOffset(event) { return "offset:\(offset)" }
  return "id:\(event.envelope.id)"
}

/// The omitted row's byte offset: `omittedRow.offset`, else the page's offset.
func chatThreadOmittedHistoryRowOffset(_ event: ChatThreadLiveEvent) -> Int? {
  let omittedRow = chatThreadOmittedHistoryRowBody(event)?["omittedRow"] as? [String: Any]
  return (omittedRow?["offset"] as? NSNumber)?.intValue ?? event.envelope.sourceOffset
}

private func chatThreadOmittedHistoryRowBody(_ event: ChatThreadLiveEvent) -> [String: Any]? {
  guard event.envelope.sequence == nil,
        event.envelope.event.typeName == "system_notice",
        let object = try? JSONSerialization.jsonObject(with: event.raw) as? [String: Any],
        let body = object["event"] as? [String: Any],
        body["status"] as? String == "history_row_omitted"
  else { return nil }
  return body
}

/// A `chat_subscribe` ack, decoded off the main actor.
struct ChatThreadSnapshotInput: @unchecked Sendable {
  var sessionId: String
  var events: [ChatThreadLiveEvent]
  /// Approval requests re-admitted from before the window (`pinnedEvents`).
  var pinnedEvents: [ChatThreadLiveEvent] = []
  /// True when the wire payload explicitly carried `pinnedEvents` (including
  /// empty `[]`), so a `resumed: true` ack authoritatively replaces stale
  /// in-memory pinned cards (e.g. cards answered while offline).
  var pinnedEventsAuthoritative: Bool = false
  var resumed: Bool = false
  /// `"sequence"` when the host served a durable `sinceSequence` resume.
  var resumeKind: String? = nil
  /// The host could not serve everything after `sinceSequence`; cached rows
  /// below the snapshot must be dropped.
  var gap: Bool = false
  var historyGeneration: Int? = nil
  var hasOlderHistory: Bool? = nil
  var tailStartOffset: Int? = nil
  var cursorKind: String? = nil
  var turnActive: Bool? = nil
  var truncated: Bool = false
  var sessionFound: Bool? = nil
  var capturedAt: String? = nil
  /// Authoritative thread comments carried on `chat_subscribe` snapshots and
  /// reconnect resumes so clients converge in zero extra RTTs.
  var threadComments: [ChatThreadComment]? = nil
  /// Whether the host advertised `chatLogV2` on this connection.
  var hostSupportsChatLogV2: Bool = false
}

/// One older-history page (`chat_history` / `getChatEventHistoryPage`), or a
/// failed attempt at one.
struct ChatThreadOlderPageInput: @unchecked Sendable {
  var sessionId: String
  var events: [ChatThreadLiveEvent]
  var hasMore: Bool
  /// Byte cursor for the next page on hosts without `chatLogV2`.
  var startOffset: Int? = nil
  var historyGeneration: Int? = nil
  var sessionFound: Bool = true
  var unavailable: Bool = false
  /// Non-nil when the request itself failed.
  var failureMessage: String? = nil

  static func failed(sessionId: String, message: String) -> ChatThreadOlderPageInput {
    ChatThreadOlderPageInput(sessionId: sessionId, events: [], hasMore: true, failureMessage: message)
  }
}

enum ChatThreadIngest: @unchecked Sendable {
  case cached(meta: ChatLogSessionMeta?, events: [ChatLogStoredEvent])
  case snapshot(ChatThreadSnapshotInput)
  case live([ChatThreadLiveEvent])
  /// What the chat missed while this phone was away, in one batch.
  case catchUp([ChatThreadLiveEvent])
  case olderPage(ChatThreadOlderPageInput)
  case invalidate(reason: String)
}

/// Where the next older page comes from.
enum ChatThreadOlderRequest: Equatable, Sendable {
  /// `chatLogV2` host: `chat_history { beforeSequence }`.
  case beforeSequence(Int)
  /// Older host: `chat_history { beforeOffset }` byte cursor.
  case beforeOffset(Int)
}

/// What `sinceSequence`/`generation` to put on a `chat_subscribe`.
struct ChatThreadResumePoint: Equatable, Sendable {
  var sinceSequence: Int
  var generation: Int?
}

// MARK: - Overlays

/// Summary fields the fold reads. Everything else about the session summary
/// stays in the view.
struct ChatThreadSummaryContext: Equatable, @unchecked Sendable {
  var provider: String = ""
  /// Provider family derived from the session row's tool type, used when the
  /// summary has no provider yet.
  var providerFallback: String? = nil
  var model: String = ""
  var modelId: String? = nil
  /// `usageLimitResume.turnId`; part of the timeline fold.
  var usageLimitTurnId: String? = nil
  var hasUsageLimitResume: Bool = false
  /// The chat is a Lead; part of the timeline fold (`workLeadTimelineEntries`).
  var isLead: Bool = false
  /// Host pending-input count (summary first, session row fallback).
  var pendingInputItemId: String? = nil
  /// Goal from the summary; the transcript's own goal events override it.
  var claudeGoal: AgentChatClaudeGoal? = nil
  /// The shared goal record from the summary; `goal_updated` / `goal_cleared`
  /// events override it.
  var chatGoal: ChatGoal? = nil
  var orchestrationParentSessionId: String? = nil
  /// Summary/row idle and end timestamps, for "row ended after transcript".
  var rowEndedAtCandidates: [String] = []
  /// Host reachable and the chat is live (not read-only).
  var isLive: Bool = true

  var effectiveProvider: String? {
    let trimmed = provider.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? providerFallback : trimmed
  }
}

struct ChatThreadOverlays: Equatable, @unchecked Sendable {
  var localEchoMessages: [WorkLocalEchoMessage] = []
  var optimisticPendingSteers: [WorkPendingSteerModel] = []
  /// The wire ID alone can name a new request before the old reply completes.
  var answeredOccurrenceByItemId: [String: String] = [:]
  var optimisticallyAnsweredInputIds: Dictionary<String, String>.Keys { answeredOccurrenceByItemId.keys }
  var artifacts: [ComputerUseArtifactSummary] = []
  var cardExpansionSignature: Int = 0
  /// Finished turns the reader unfolded (`turn-fold:<turnId>` expansions).
  /// Unlike other card expansion this changes which rows exist, so it
  /// rebuilds the presentation.
  var expandedTurnIds: Set<String> = []
  var summary = ChatThreadSummaryContext()
  var turnActiveHint: Bool? = nil
  var sessionStatus: String? = nil
  /// Paging window. The engine grows it itself on an older-history prepend and
  /// reports the value it used on every frame.
  var visibleTimelineCount: Int = workTimelinePageSize
  var viewportWidth: CGFloat = 0
  /// The reader is up in the history: new rows must not push the oldest shown
  /// ones out of the paging window, since the row being read may be one of them.
  var readerIsAboveTail = false
}

// MARK: - Frame

enum ChatThreadOlderHistoryState: Equatable, Sendable {
  case idle
  case loading
  case failed(String)
  case exhausted
}

enum ChatThreadFrameOrigin: Equatable, Sendable {
  case none
  case disk
  case host
  case mixed
}

struct ChatThreadFrame: @unchecked Sendable {
  /// Monotonic per engine.
  let revision: Int
  let snapshot: WorkChatTimelineSnapshot
  let presentation: WorkTimelinePresentation
  let turnToolActivity: WorkTurnToolActivityIndex
  /// Render-entry id -> `workChatTranscriptRowRevision`, for the visible rows.
  let rowRevisions: [String: Int]
  /// Render-entry id -> the proof it draws (`workTimelineRowProofIds`), for the
  /// visible rows that draw any.
  var rowProofIds: [String: [String]] = [:]
  /// Visible render-entry ids whose revision changed since the last frame
  /// (includes rows that are new).
  let changedRowIds: Set<String>
  /// Canonical pending inputs reconciled with the host's pending item id.
  let canonicalPendingInputs: [WorkPendingInputItem]
  /// Canonical minus optimistically answered.
  let pendingInputs: [WorkPendingInputItem]
  /// Canonical plus optimistic, deduped.
  let pendingSteers: [WorkPendingSteerModel]
  let isStreamingTurn: Bool
  let streamingAssistantMessageId: String?
  let activityPresentation: WorkActivityIndicator.Presentation?
  var activeTurnStartTimestamp: String? = nil
  let claudeGoal: AgentChatClaudeGoal?
  /// The shared goal record in force (transcript events over the summary).
  var chatGoal: ChatGoal? = nil
  /// Id of the newest reasoning card; live only while `isStreamingTurn`.
  let latestReasoningCardId: String?
  let isReasoningLive: Bool
  let transcriptIndicatesActiveTurn: Bool
  let hostTurnActiveHint: Bool?
  let hasOlderHistory: Bool
  let olderHistoryState: ChatThreadOlderHistoryState
  let loadState: WorkChatTranscriptLoadState
  let cacheOrigin: ChatThreadFrameOrigin
  let sessionDeleted: Bool
  /// The engine's paging window for this frame (grows on prepend).
  let visibleTimelineCount: Int
  /// History was replaced wholesale (generation change, invalidation). The
  /// transcript keeps the reader's row, or the nearest one left; what this
  /// frame adds is not "new messages below".
  let didResetHistory: Bool
  /// Apply immediately instead of waiting for the next display frame.
  let isUrgent: Bool
  let resumePoint: ChatThreadResumePoint?
  let cardExpansionSignature: Int
  let viewportWidth: CGFloat
  /// Changes only when the transcript gains or loses a row the context meter
  /// reads (`tokens`, `done`, compaction), so the composer's meter recomputes
  /// on those and not on every streamed delta.
  let usageRevision: Int
  /// Kept for existing consumers (steer reconcile, subagents). Read-only.
  let transcript: [WorkChatEnvelope]
  /// What the host has delivered to this engine so far. Read by the empty-thread
  /// probe, which reports a chat that is working but shows nothing.
  var ingestDiagnostics = ChatThreadIngestDiagnostics()
  /// Monotonic per-engine log/metadata revision so delayed UI frame application
  /// cannot roll back newer detached resume-point or live-turn metadata.
  var metadataRevision: UInt64 = 0
  /// How many times this engine took in what the phone had missed. A count, not
  /// a flag, so a frame replaced before it was applied loses nothing.
  var catchUpCount = 0
  /// The chat's saved copy was read (or there is none to read). Until then an
  /// empty thread is one that is still opening, with a link or without.
  var diskLoadFinished = false
  /// True once the engine has applied at least one live host snapshot (distinct
  /// from `cacheOrigin == .mixed`, which can flip early on a live event).
  var hostSnapshotReceived = false
  /// True when the local SQLite log still holds rows older than the in-memory window.
  var diskHoldsOlderRows = false
  /// The saved place this chat was to open at, when its rows are not on this
  /// phone any more. On every frame after, so a frame replaced before it was
  /// applied loses nothing.
  var lostPlace: ChatReaderPlace? = nil
}

/// Counts of what reached one engine from the host, for diagnostics only.
struct ChatThreadIngestDiagnostics: Equatable, Sendable {
  var snapshotCount = 0
  var lastSnapshotEventCount = 0
  var lastSnapshotResumed = false
  var lastSnapshotResumeKind: String?
  var lastSnapshotGap = false
  var lastSnapshotTruncated = false
  var lastSnapshotHostSupportsChatLogV2 = false
  var liveEventCount = 0
  var liveEventsSinceSnapshot = 0
  var hasDiskRows = false
  var awaitingBoundaryPage = false
}

/// What went over a socket for one chat: subscribes, history snapshots and
/// live events, and what was dropped and why. Diagnostics only.
struct ChatStreamTrace {
  var subscribesSent = 0
  var subscribesFailedToSend = 0
  var lastSubscribeRequestedSnapshot = false
  var lastSubscribeResume = "none"
  var lastSubscribeAt: Date?
  var snapshotsApplied = 0
  var snapshotsDropped = 0
  var lastSnapshotDropReason = "none"
  var lastSnapshotRawEvents = -1
  var lastSnapshotDecodedEvents = -1
  var lastSnapshotResumed = false
  var lastSnapshotGap = false
  var lastSnapshotAt: Date?
  var liveEventsApplied = 0
  var liveEventsSinceSnapshot = 0
  var liveEventsDropped = 0
  var liveEventsDroppedAsOld = 0
  var firstLiveEventAt: Date?
  var unsubscribes = 0
  var socketClosesWhileSubscribed = 0
  /// Which scope the last subscribe named: `project` (none, the active
  /// project), `foreign` (a `projectId`/`projectRootPath`), or `personal`.
  var lastSubscribeScope = "none"
  /// The code of the host's last `unavailable` answer, or `none`.
  var unavailableCode = "none"

  mutating func noteSubscribe(sent: Bool, requestSnapshot: Bool, resume: String) {
    if sent { subscribesSent += 1 } else { subscribesFailedToSend += 1 }
    lastSubscribeRequestedSnapshot = requestSnapshot
    lastSubscribeResume = resume
    lastSubscribeAt = Date()
  }

  mutating func noteSnapshotApplied(rawEventCount: Int, decodedEventCount: Int, resumed: Bool, gap: Bool) {
    snapshotsApplied += 1
    lastSnapshotRawEvents = rawEventCount
    lastSnapshotDecodedEvents = decodedEventCount
    lastSnapshotResumed = resumed
    lastSnapshotGap = gap
    lastSnapshotAt = Date()
    liveEventsSinceSnapshot = 0
  }

  mutating func noteSnapshotDropped(reason: String) {
    snapshotsDropped += 1
    lastSnapshotDropReason = reason
  }

  mutating func noteLiveEvent() {
    liveEventsApplied += 1
    liveEventsSinceSnapshot += 1
    if firstLiveEventAt == nil { firstLiveEventAt = Date() }
  }

  var fields: [String: String] {
    func age(_ date: Date?) -> String {
      date.map { String(Int(Date().timeIntervalSince($0))) + "s" } ?? "never"
    }
    return [
      "subscribesSent": String(subscribesSent),
      "subscribesFailedToSend": String(subscribesFailedToSend),
      "lastSubscribeRequestedSnapshot": String(lastSubscribeRequestedSnapshot),
      "lastSubscribeResume": lastSubscribeResume,
      "lastSubscribeScope": lastSubscribeScope,
      "unavailableCode": unavailableCode,
      "lastSubscribeAgo": age(lastSubscribeAt),
      "snapshotsApplied": String(snapshotsApplied),
      "snapshotsDropped": String(snapshotsDropped),
      "lastSnapshotDropReason": lastSnapshotDropReason,
      "lastSnapshotRawEvents": String(lastSnapshotRawEvents),
      "lastSnapshotDecodedEvents": String(lastSnapshotDecodedEvents),
      "lastSnapshotResumed": String(lastSnapshotResumed),
      "lastSnapshotGap": String(lastSnapshotGap),
      "lastSnapshotAgo": age(lastSnapshotAt),
      "liveEventsApplied": String(liveEventsApplied),
      "liveEventsSinceSnapshot": String(liveEventsSinceSnapshot),
      "liveEventsDropped": String(liveEventsDropped),
      "liveEventsDroppedAsOld": String(liveEventsDroppedAsOld),
      "firstLiveEventAgo": age(firstLiveEventAt),
      "unsubscribes": String(unsubscribes),
      "socketClosesWhileSubscribed": String(socketClosesWhileSubscribed),
    ]
  }
}

// MARK: - Decoding (off the main actor)

/// Wire representation of a `chat_subscribe` `unavailable` object.
struct SyncChatSubscribeUnavailable: Decodable, Equatable, Sendable {
  var code: String?
  var message: String?

  var asDictionary: [String: Any] {
    var dict: [String: Any] = [:]
    if let code { dict["code"] = code }
    if let message { dict["message"] = message }
    return dict
  }
}

/// Decoded `chat_subscribe` payload produced in a single off-MainActor `Codable` pass.
struct SyncDecodedChatSubscribeFrame: @unchecked Sendable {
  let sessionId: String
  let rawEventCount: Int
  let unavailable: SyncChatSubscribeUnavailable?
  let snapshot: ChatThreadSnapshotInput?
  /// Raw UTF-8 payload retained only so a BotChatStreams scout chat can hand
  /// its dictionary shape to `BotChatStreams.receive` on the rare scout path.
  let rawData: Data
}

/// Decoded `chat_event` payload produced in a single off-MainActor `Codable` pass.
struct SyncDecodedChatEventFrame: @unchecked Sendable {
  let sessionId: String
  let seq: Int?
  let liveEvent: ChatThreadLiveEvent
}

private struct ChatThreadWireEventExtra: Decodable {
  let seq: Int?
  let sequenceStart: Int?
  let event: EventMeta?

  struct EventMeta: Decodable {
    let type: String?
    let sequenceStart: Int?
    let historyInvalidated: Bool?

    private enum CodingKeys: String, CodingKey {
      case type, sequenceStart, historyInvalidated
    }

    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      type = try? c.decodeIfPresent(String.self, forKey: .type)
      sequenceStart = decodeTolerantInt(c, forKey: .sequenceStart)
      historyInvalidated = try? c.decodeIfPresent(Bool.self, forKey: .historyInvalidated)
    }
  }

  private enum CodingKeys: String, CodingKey {
    case seq, sequenceStart, event
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    seq = decodeTolerantInt(c, forKey: .seq)
    sequenceStart = decodeTolerantInt(c, forKey: .sequenceStart)
    event = try? c.decodeIfPresent(EventMeta.self, forKey: .event)
  }
}

private func safeTruncatingInt(_ value: Double) -> Int? {
  guard value.isFinite else { return nil }
  return Int(exactly: value.rounded(.towardZero))
}

private func decodeTolerantInt<K: CodingKey>(
  _ container: KeyedDecodingContainer<K>,
  forKey key: K
) -> Int? {
  if let intValue = try? container.decodeIfPresent(Int.self, forKey: key) {
    return intValue
  }
  if let doubleValue = try? container.decodeIfPresent(Double.self, forKey: key) {
    return safeTruncatingInt(doubleValue)
  }
  return nil
}

private struct ChatThreadWireEvent: Decodable {
  let envelope: AgentChatEventEnvelope
  let seq: Int?
  let sequenceStart: Int?
  let historyInvalidated: Bool

  init(from decoder: Decoder) throws {
    envelope = try AgentChatEventEnvelope(from: decoder)
    let extra = try? ChatThreadWireEventExtra(from: decoder)
    seq = extra?.seq
    sequenceStart = extra?.sequenceStart ?? extra?.event?.sequenceStart
    historyInvalidated = extra?.event?.type == "session_meta_updated"
      && extra?.event?.historyInvalidated == true
  }
}

/// Lossy wrapper that never throws during array decoding, keeping element
/// indices aligned 1-to-1 with sliced raw JSON bytes.
private struct ChatThreadLossyWireEvent: Decodable {
  let value: ChatThreadWireEvent?

  init(from decoder: Decoder) throws {
    value = try? ChatThreadWireEvent(from: decoder)
  }
}

private struct ChatThreadLossyComment: Decodable {
  let value: ChatThreadComment?

  init(from decoder: Decoder) throws {
    value = try? ChatThreadComment(from: decoder)
  }
}

private struct ChatSubscribeWirePayload: Decodable {
  let sessionId: String
  let unavailable: SyncChatSubscribeUnavailable?
  let events: [ChatThreadLossyWireEvent]?
  let pinnedEvents: [ChatThreadLossyWireEvent]?
  let resumed: Bool?
  let resumeKind: String?
  let gap: Bool?
  let historyGeneration: Int?
  let hasOlderHistory: Bool?
  let tailStartOffset: Int?
  let cursorKind: String?
  let turnActive: Bool?
  let truncated: Bool?
  let sessionFound: Bool?
  let capturedAt: String?
  let threadComments: [ChatThreadLossyComment]?

  private enum CodingKeys: String, CodingKey {
    case sessionId, unavailable, events, pinnedEvents, resumed, resumeKind, gap
    case historyGeneration, hasOlderHistory, tailStartOffset, cursorKind
    case turnActive, truncated, sessionFound, capturedAt, threadComments
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    sessionId = try c.decode(String.self, forKey: .sessionId)
    unavailable = try? c.decodeIfPresent(SyncChatSubscribeUnavailable.self, forKey: .unavailable)
    events = try? c.decodeIfPresent([ChatThreadLossyWireEvent].self, forKey: .events)
    pinnedEvents = try? c.decodeIfPresent([ChatThreadLossyWireEvent].self, forKey: .pinnedEvents)
    resumed = try? c.decodeIfPresent(Bool.self, forKey: .resumed)
    resumeKind = try? c.decodeIfPresent(String.self, forKey: .resumeKind)
    gap = try? c.decodeIfPresent(Bool.self, forKey: .gap)
    historyGeneration = decodeTolerantInt(c, forKey: .historyGeneration)
    hasOlderHistory = try? c.decodeIfPresent(Bool.self, forKey: .hasOlderHistory)
    tailStartOffset = decodeTolerantInt(c, forKey: .tailStartOffset)
    cursorKind = try? c.decodeIfPresent(String.self, forKey: .cursorKind)
    turnActive = try? c.decodeIfPresent(Bool.self, forKey: .turnActive)
    truncated = try? c.decodeIfPresent(Bool.self, forKey: .truncated)
    sessionFound = try? c.decodeIfPresent(Bool.self, forKey: .sessionFound)
    capturedAt = try? c.decodeIfPresent(String.self, forKey: .capturedAt)
    threadComments = try? c.decodeIfPresent([ChatThreadLossyComment].self, forKey: .threadComments)
  }
}

private struct ChatOlderPageWirePayload: Decodable {
  let sessionId: String?
  let events: [ChatThreadLossyWireEvent]?
  let envelopeStartOffsets: [Int]?
  let hasMore: Bool?
  let startOffset: Int?
  let historyGeneration: Int?
  let sessionFound: Bool?
  let unavailable: Bool?

  private enum CodingKeys: String, CodingKey {
    case sessionId, events, envelopeStartOffsets, hasMore, startOffset
    case historyGeneration, sessionFound, unavailable
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    sessionId = try? c.decodeIfPresent(String.self, forKey: .sessionId)
    events = try? c.decodeIfPresent([ChatThreadLossyWireEvent].self, forKey: .events)
    if let ints = try? c.decodeIfPresent([Int].self, forKey: .envelopeStartOffsets) {
      envelopeStartOffsets = ints
    } else if let doubles = try? c.decodeIfPresent([Double].self, forKey: .envelopeStartOffsets) {
      envelopeStartOffsets = doubles.map { safeTruncatingInt($0) ?? -1 }
    } else {
      envelopeStartOffsets = nil
    }
    hasMore = try? c.decodeIfPresent(Bool.self, forKey: .hasMore)
    startOffset = decodeTolerantInt(c, forKey: .startOffset)
    historyGeneration = decodeTolerantInt(c, forKey: .historyGeneration)
    sessionFound = try? c.decodeIfPresent(Bool.self, forKey: .sessionFound)
    unavailable = try? c.decodeIfPresent(Bool.self, forKey: .unavailable)
  }
}

// MARK: - Zero-Copy UTF-8 JSON Slicing

/// Extract exact UTF-8 byte ranges for requested top-level object member values
/// in a JSON object (e.g. `"payload"` in an uncompressed envelope), validating
/// RFC 8259 syntax across the full JSON document (including escaped member
/// names, nested structures, primitives, and trailing bytes). Returns `nil`
/// whenever the input is invalid or exceeds recursion depth so callers fall
/// back cleanly to `JSONSerialization`.
func syncExtractTopLevelJSONValueRanges(
  from data: Data,
  keys: Set<String>
) -> [String: Range<Int>]? {
  data.withUnsafeBytes { rawBuffer -> [String: Range<Int>]? in
    let bytes = rawBuffer.bindMemory(to: UInt8.self)
    let count = bytes.count
    var i = 0

    @inline(__always)
    func skipWS() {
      while i < count {
        let b = bytes[i]
        if b == 0x20 || b == 0x09 || b == 0x0A || b == 0x0D {
          i += 1
        } else {
          break
        }
      }
    }

    @inline(__always)
    func isHexDigit(_ b: UInt8) -> Bool {
      (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x46) || (b >= 0x61 && b <= 0x66)
    }

    @inline(__always)
    func skipString() -> (rawStart: Int, start: Int, end: Int, rawEnd: Int, hasEscape: Bool)? {
      guard i < count && bytes[i] == 0x22 else { return nil }
      let rawStart = i
      let contentStart = i + 1
      i += 1
      var hasEscape = false
      while i < count {
        let b = bytes[i]
        if b < 0x20 { return nil } // Unescaped control character invalid in RFC 8259.
        if b == 0x5C { // '\'
          hasEscape = true
          guard i + 1 < count else { return nil }
          let esc = bytes[i + 1]
          switch esc {
          case 0x22, 0x5C, 0x2F, 0x62, 0x66, 0x6E, 0x72, 0x74:
            i += 2
          case 0x75: // \uXXXX
            guard i + 5 < count,
                  isHexDigit(bytes[i + 2]),
                  isHexDigit(bytes[i + 3]),
                  isHexDigit(bytes[i + 4]),
                  isHexDigit(bytes[i + 5])
            else { return nil }
            i += 6
          default:
            return nil
          }
          continue
        }
        if b == 0x22 { // '"'
          let contentEnd = i
          i += 1
          return (rawStart, contentStart, contentEnd, i, hasEscape)
        }
        i += 1
      }
      return nil
    }

    @inline(__always)
    func skipNumber() -> Bool {
      if i < count && bytes[i] == 0x2D { i += 1 } // '-'
      guard i < count else { return false }
      let first = bytes[i]
      if first == 0x30 { // '0'
        i += 1
      } else if first >= 0x31 && first <= 0x39 { // '1'..'9'
        i += 1
        while i < count && bytes[i] >= 0x30 && bytes[i] <= 0x39 { i += 1 }
      } else {
        return false
      }
      if i < count && bytes[i] == 0x2E { // '.'
        i += 1
        guard i < count && bytes[i] >= 0x30 && bytes[i] <= 0x39 else { return false }
        while i < count && bytes[i] >= 0x30 && bytes[i] <= 0x39 { i += 1 }
      }
      if i < count && (bytes[i] == 0x65 || bytes[i] == 0x45) { // 'e' or 'E'
        i += 1
        if i < count && (bytes[i] == 0x2B || bytes[i] == 0x2D) { i += 1 }
        guard i < count && bytes[i] >= 0x30 && bytes[i] <= 0x39 else { return false }
        while i < count && bytes[i] >= 0x30 && bytes[i] <= 0x39 { i += 1 }
      }
      return true
    }

    func skipValue(depth: Int) -> Range<Int>? {
      guard depth <= 64 else { return nil }
      skipWS()
      guard i < count else { return nil }
      let start = i
      let first = bytes[i]
      if first == 0x22 { // string
        guard skipString() != nil else { return nil }
        return start..<i
      }
      if first == 0x7B { // '{'
        i += 1
        skipWS()
        if i < count && bytes[i] == 0x7D {
          i += 1
          return start..<i
        }
        while i < count {
          skipWS()
          guard skipString() != nil else { return nil }
          skipWS()
          guard i < count && bytes[i] == 0x3A else { return nil }
          i += 1
          guard skipValue(depth: depth + 1) != nil else { return nil }
          skipWS()
          guard i < count else { return nil }
          if bytes[i] == 0x2C {
            i += 1
            continue
          }
          if bytes[i] == 0x7D {
            i += 1
            return start..<i
          }
          return nil
        }
        return nil
      }
      if first == 0x5B { // '['
        i += 1
        skipWS()
        if i < count && bytes[i] == 0x5D {
          i += 1
          return start..<i
        }
        while i < count {
          guard skipValue(depth: depth + 1) != nil else { return nil }
          skipWS()
          guard i < count else { return nil }
          if bytes[i] == 0x2C {
            i += 1
            continue
          }
          if bytes[i] == 0x5D {
            i += 1
            return start..<i
          }
          return nil
        }
        return nil
      }
      if first == 0x74 { // true
        guard i + 4 <= count,
              bytes[i + 1] == 0x72, bytes[i + 2] == 0x75, bytes[i + 3] == 0x65
        else { return nil }
        i += 4
        return start..<i
      }
      if first == 0x66 { // false
        guard i + 5 <= count,
              bytes[i + 1] == 0x61, bytes[i + 2] == 0x6C, bytes[i + 3] == 0x73, bytes[i + 4] == 0x65
        else { return nil }
        i += 5
        return start..<i
      }
      if first == 0x6E { // null
        guard i + 4 <= count,
              bytes[i + 1] == 0x75, bytes[i + 2] == 0x6C, bytes[i + 3] == 0x6C
        else { return nil }
        i += 4
        return start..<i
      }
      guard skipNumber() else { return nil }
      return start..<i
    }

    skipWS()
    guard i < count && bytes[i] == 0x7B else { return nil } // '{'
    i += 1
    skipWS()
    var result: [String: Range<Int>] = [:]
    if i < count && bytes[i] == 0x7D {
      i += 1
      skipWS()
      return i == count ? result : nil
    }

    while i < count {
      skipWS()
      guard let keySpan = skipString() else { return nil }
      let key: String
      if !keySpan.hasEscape {
        key = String(decoding: bytes[keySpan.start..<keySpan.end], as: UTF8.self)
      } else if let decoded = (try? JSONSerialization.jsonObject(
        with: Data(bytes[keySpan.rawStart..<keySpan.rawEnd]),
        options: [.fragmentsAllowed]
      )) as? String {
        key = decoded
      } else {
        return nil
      }
      skipWS()
      guard i < count && bytes[i] == 0x3A else { return nil } // ':'
      i += 1
      guard let valueRange = skipValue(depth: 1) else { return nil }
      if keys.contains(key) {
        result[key] = valueRange
      }
      skipWS()
      guard i < count else { return nil }
      if bytes[i] == 0x2C { // ','
        i += 1
        continue
      }
      if bytes[i] == 0x7D { // '}'
        i += 1
        skipWS()
        return i == count ? result : nil
      }
      return nil
    }
    return nil
  }
}

/// Extract exact per-element UTF-8 byte slices for a JSON array located within
/// `arrayRange` inside `data`. Used to preserve each chat event's verbatim wire
/// JSON bytes without per-event `JSONSerialization.data` re-serialization.
func syncExtractJSONArrayElementSlices(
  from data: Data,
  arrayRange: Range<Int>
) -> [Data]? {
  data.withUnsafeBytes { rawBuffer -> [Data]? in
    let bytes = rawBuffer.bindMemory(to: UInt8.self)
    let limit = min(arrayRange.upperBound, bytes.count)
    var i = arrayRange.lowerBound
    guard i < limit else { return nil }

    @inline(__always)
    func skipWS() {
      while i < limit {
        let b = bytes[i]
        if b == 0x20 || b == 0x09 || b == 0x0A || b == 0x0D {
          i += 1
        } else {
          break
        }
      }
    }

    skipWS()
    guard i < limit && bytes[i] == 0x5B else { return nil } // '['
    i += 1
    skipWS()
    var slices: [Data] = []
    if i < limit && bytes[i] == 0x5D { return slices } // '[]'

    while i < limit {
      skipWS()
      guard i < limit else { return nil }
      let start = i
      let first = bytes[i]
      if first == 0x22 {
        i += 1
        var closed = false
        while i < limit {
          let b = bytes[i]
          if b == 0x5C {
            i += 2
            continue
          }
          if b == 0x22 {
            i += 1
            closed = true
            break
          }
          i += 1
        }
        guard closed else { return nil }
      } else if first == 0x7B || first == 0x5B {
        var depth = 0
        var inString = false
        var closed = false
        while i < limit {
          let b = bytes[i]
          if inString {
            if b == 0x5C {
              i += 2
              continue
            }
            if b == 0x22 { inString = false }
            i += 1
          } else {
            if b == 0x22 {
              inString = true
            } else if b == 0x7B || b == 0x5B {
              depth += 1
            } else if b == 0x7D || b == 0x5D {
              depth -= 1
              if depth == 0 {
                i += 1
                closed = true
                break
              }
            }
            i += 1
          }
        }
        guard closed else { return nil }
      } else {
        while i < limit {
          let b = bytes[i]
          if b == 0x2C || b == 0x5D || b == 0x20 || b == 0x09 || b == 0x0A || b == 0x0D {
            break
          }
          i += 1
        }
        guard i > start else { return nil }
      }
      let end = i
      slices.append(Data(bytes[start..<end]))
      skipWS()
      guard i < limit else { return nil }
      if bytes[i] == 0x2C { // ','
        i += 1
        continue
      }
      if bytes[i] == 0x5D { // ']'
        return slices
      }
      return nil
    }
    return nil
  }
}

private func buildChatThreadLiveEvents(
  decoded: [ChatThreadLossyWireEvent],
  rawSlices: [Data]?
) -> [ChatThreadLiveEvent]? {
  if decoded.isEmpty { return [] }
  guard let rawSlices, rawSlices.count == decoded.count else { return nil }
  var events: [ChatThreadLiveEvent] = []
  events.reserveCapacity(decoded.count)
  for (idx, item) in decoded.enumerated() {
    guard let wire = item.value else { continue }
    let raw = rawSlices[idx]
    guard !raw.isEmpty else { return nil }
    events.append(
      ChatThreadLiveEvent(
        envelope: wire.envelope,
        raw: raw,
        seq: wire.seq,
        sequenceStart: wire.sequenceStart,
        historyInvalidated: wire.historyInvalidated
      )
    )
  }
  return events
}

/// Single-pass direct `Codable` decode of one `chat_event` payload from UTF-8
/// JSON `Data` using a caller-owned reusable `JSONDecoder`. Preserves `data`
/// verbatim as `ChatThreadLiveEvent.raw` with zero re-serialization.
func chatThreadDecodeLiveEvent(
  from data: Data,
  decoder: JSONDecoder = JSONDecoder()
) -> ChatThreadLiveEvent? {
  guard let wire = try? decoder.decode(ChatThreadWireEvent.self, from: data) else {
    return nil
  }
  return ChatThreadLiveEvent(
    envelope: wire.envelope,
    raw: data,
    seq: wire.seq,
    sequenceStart: wire.sequenceStart,
    historyInvalidated: wire.historyInvalidated
  )
}

/// Single-pass direct `Codable` decode of a `chat_event` wire frame, returning
/// `sessionId`, `seq`, and `ChatThreadLiveEvent` together.
func chatThreadDecodeLiveEventFrame(
  from data: Data,
  decoder: JSONDecoder = JSONDecoder()
) -> SyncDecodedChatEventFrame? {
  guard let liveEvent = chatThreadDecodeLiveEvent(from: data, decoder: decoder) else {
    return nil
  }
  let sessionId = liveEvent.envelope.sessionId
  guard !sessionId.isEmpty else { return nil }
  return SyncDecodedChatEventFrame(
    sessionId: sessionId,
    seq: liveEvent.seq,
    liveEvent: liveEvent
  )
}

/// Single-pass direct `Codable` decode of a `chat_subscribe` payload from UTF-8
/// JSON `Data` using ONE `JSONDecoder` pass + zero-copy raw byte slicing.
func chatThreadDecodeSnapshotFrame(
  from data: Data,
  hostSupportsChatLogV2: Bool = false,
  decoder: JSONDecoder = JSONDecoder()
) -> SyncDecodedChatSubscribeFrame? {
  guard let wire = try? decoder.decode(ChatSubscribeWirePayload.self, from: data) else {
    return nil
  }
  let rawEventCount = wire.events?.count ?? 0
  if let unavailable = wire.unavailable {
    return SyncDecodedChatSubscribeFrame(
      sessionId: wire.sessionId,
      rawEventCount: rawEventCount,
      unavailable: unavailable,
      snapshot: nil,
      rawData: data
    )
  }
  let ranges = syncExtractTopLevelJSONValueRanges(from: data, keys: ["events", "pinnedEvents"])
  let eventSlices = ranges?["events"].flatMap { syncExtractJSONArrayElementSlices(from: data, arrayRange: $0) }
  let pinnedSlices = ranges?["pinnedEvents"].flatMap { syncExtractJSONArrayElementSlices(from: data, arrayRange: $0) }
  guard let events = buildChatThreadLiveEvents(decoded: wire.events ?? [], rawSlices: eventSlices),
        let pinned = buildChatThreadLiveEvents(decoded: wire.pinnedEvents ?? [], rawSlices: pinnedSlices)
  else {
    return nil
  }
  let snapshot = ChatThreadSnapshotInput(
    sessionId: wire.sessionId,
    events: events,
    pinnedEvents: pinned,
    pinnedEventsAuthoritative: wire.pinnedEvents != nil,
    resumed: wire.resumed == true,
    resumeKind: wire.resumeKind,
    gap: wire.gap == true,
    historyGeneration: wire.historyGeneration,
    hasOlderHistory: wire.hasOlderHistory,
    tailStartOffset: wire.tailStartOffset,
    cursorKind: wire.cursorKind,
    turnActive: wire.turnActive,
    truncated: wire.truncated == true,
    sessionFound: wire.sessionFound,
    capturedAt: wire.capturedAt,
    threadComments: wire.threadComments?.compactMap(\.value),
    hostSupportsChatLogV2: hostSupportsChatLogV2
  )
  return SyncDecodedChatSubscribeFrame(
    sessionId: wire.sessionId,
    rawEventCount: rawEventCount,
    unavailable: nil,
    snapshot: snapshot,
    rawData: data
  )
}

/// Single-pass direct `Codable` decode of a `chat_history` /
/// `getChatEventHistoryPage` payload from UTF-8 JSON `Data` using ONE
/// `JSONDecoder` pass + zero-copy raw byte slicing.
func chatThreadDecodeOlderPage(
  from data: Data,
  requestedSessionId: String,
  decoder: JSONDecoder = JSONDecoder()
) -> ChatThreadOlderPageInput? {
  guard let wire = try? decoder.decode(ChatOlderPageWirePayload.self, from: data) else {
    return nil
  }
  let decodedEvents = wire.events ?? []
  let ranges = syncExtractTopLevelJSONValueRanges(from: data, keys: ["events"])
  let eventSlices = ranges?["events"].flatMap { syncExtractJSONArrayElementSlices(from: data, arrayRange: $0) }
  guard var events = buildChatThreadLiveEvents(decoded: decodedEvents, rawSlices: eventSlices) else {
    return nil
  }
  if let offsets = wire.envelopeStartOffsets,
     offsets.count == events.count,
     events.count == decodedEvents.count {
    events = zip(events, offsets).map { event, offset in
      var envelope = event.envelope
      envelope.sourceOffset = offset >= 0 ? offset : nil
      return ChatThreadLiveEvent(
        envelope: envelope,
        raw: event.raw,
        seq: event.seq,
        sequenceStart: event.sequenceStart,
        historyInvalidated: event.historyInvalidated
      )
    }
  }
  let resolvedSessionId: String
  if let wireSession = wire.sessionId, !wireSession.isEmpty {
    resolvedSessionId = wireSession
  } else {
    resolvedSessionId = requestedSessionId
  }
  return ChatThreadOlderPageInput(
    sessionId: resolvedSessionId,
    events: events,
    hasMore: wire.hasMore == true,
    startOffset: wire.startOffset,
    historyGeneration: wire.historyGeneration,
    sessionFound: wire.sessionFound ?? true,
    unavailable: wire.unavailable == true
  )
}

/// Decode one wire envelope dictionary (a `chat_event` payload, or one row of a
/// snapshot/page) keeping its bytes.
func chatThreadDecodeLiveEvent(_ payload: Any) -> ChatThreadLiveEvent? {
  guard let data = try? adeJSONData(withJSONObject: payload) else { return nil }
  return chatThreadDecodeLiveEvent(from: data, decoder: JSONDecoder())
}

/// Decode a `chat_subscribe` ack for the thread engine. Uses a single
/// `adeJSONData` + single `JSONDecoder` pass instead of allocating a fresh
/// `JSONDecoder` and re-serializing every event individually.
func chatThreadDecodeSnapshot(_ payload: Any, hostSupportsChatLogV2: Bool) -> ChatThreadSnapshotInput? {
  if let predecoded = payload as? ChatThreadSnapshotInput {
    var copy = predecoded
    copy.hostSupportsChatLogV2 = hostSupportsChatLogV2
    return copy
  }
  guard let dict = payload as? [String: Any],
        dict["sessionId"] is String,
        let data = try? adeJSONData(withJSONObject: dict)
  else { return nil }
  return chatThreadDecodeSnapshotFrame(
    from: data,
    hostSupportsChatLogV2: hostSupportsChatLogV2,
    decoder: JSONDecoder()
  )?.snapshot
}

/// Decode a `chat_history` / `getChatEventHistoryPage` reply for the engine.
/// Accepts either an already-decoded `ChatThreadOlderPageInput` (from the
/// single-pass hot wire decoder) or a legacy `[String: Any]` dictionary
/// (decoded in ONE `adeJSONData` + ONE `JSONDecoder` pass).
func chatThreadDecodeOlderPage(_ payload: Any, requestedSessionId: String) -> ChatThreadOlderPageInput? {
  if var predecoded = payload as? ChatThreadOlderPageInput {
    if predecoded.sessionId.isEmpty {
      predecoded.sessionId = requestedSessionId
    }
    return predecoded
  }
  guard let dict = payload as? [String: Any],
        let data = try? adeJSONData(withJSONObject: dict)
  else { return nil }
  return chatThreadDecodeOlderPage(
    from: data,
    requestedSessionId: requestedSessionId,
    decoder: JSONDecoder()
  )
}

/// `chat_subscribe` resume fields. With `chatLogV2` the durable
/// `sinceSequence`/`generation` pair survives a brain restart; without it the
/// transport `sinceSeq` is the only resume point.
func chatThreadSubscribeResumeFields(
  hostSupportsChatLogV2: Bool,
  includeResume: Bool,
  resumePoint: ChatThreadResumePoint?,
  legacySinceSeq: Int?
) -> [String: Any] {
  var fields: [String: Any] = [:]
  if hostSupportsChatLogV2 {
    fields["chatLogV2"] = true
    if includeResume, let resumePoint {
      fields["sinceSequence"] = resumePoint.sinceSequence
      if let generation = resumePoint.generation {
        fields["generation"] = generation
      }
    }
  }
  if includeResume, let legacySinceSeq {
    fields["sinceSeq"] = legacySinceSeq
  }
  return fields
}

// MARK: - Measurement (I9)

/// `thread.open.firstPaint` (chat opened → first apply with timeline rows)
/// and `thread.delta.onScreen` (live event handed to the engine → the
/// collection view applying the rows it produced). Both are signpost
/// intervals on the `thread` category, so Instruments and the scroll bench
/// read them the same way.
@MainActor
enum ChatThreadSignposts {
  private static var openIntervals: [String: OSSignpostIntervalState] = [:]
  private static var deltaIntervals: [String: OSSignpostIntervalState] = [:]
  private static var openStartedAt: [String: TimeInterval] = [:]
  private static var deltaStartedAt: [String: TimeInterval] = [:]

  /// Most recent measurements, for the scroll bench's log line.
  private(set) static var lastOpenFirstPaintMs: Double?
  private(set) static var lastDeltaOnScreenMs: Double?

  static func beginOpen(sessionId: String) {
    guard openIntervals[sessionId] == nil else { return }
    openIntervals[sessionId] = chatThreadSignposter.beginInterval(
      "thread.open.firstPaint",
      id: chatThreadSignposter.makeSignpostID()
    )
    openStartedAt[sessionId] = ProcessInfo.processInfo.systemUptime
  }

  /// A live event for this chat reached the registry. Only the first event
  /// since the last apply opens an interval, so the measurement is the
  /// oldest pending delta's latency.
  static func noteLiveIngest(sessionId: String) {
    guard deltaIntervals[sessionId] == nil else { return }
    deltaIntervals[sessionId] = chatThreadSignposter.beginInterval(
      "thread.delta.onScreen",
      id: chatThreadSignposter.makeSignpostID()
    )
    deltaStartedAt[sessionId] = ProcessInfo.processInfo.systemUptime
  }

  static func noteRowsOnScreen(sessionId: String, hasTimelineRows: Bool) {
    let now = ProcessInfo.processInfo.systemUptime
    if let state = deltaIntervals.removeValue(forKey: sessionId) {
      chatThreadSignposter.endInterval("thread.delta.onScreen", state)
      if let started = deltaStartedAt.removeValue(forKey: sessionId) {
        lastDeltaOnScreenMs = (now - started) * 1000
        WorkChatScrollTrace.note("thread.delta.onScreen ms=\(Int(((now - started) * 1000).rounded()))")
      }
    }
    guard hasTimelineRows, let state = openIntervals.removeValue(forKey: sessionId) else { return }
    chatThreadSignposter.endInterval("thread.open.firstPaint", state)
    if let started = openStartedAt.removeValue(forKey: sessionId) {
      lastOpenFirstPaintMs = (now - started) * 1000
      WorkChatScrollTrace.note("thread.open.firstPaint ms=\(Int(((now - started) * 1000).rounded()))")
    }
  }

  /// The chat closed before anything painted: drop the open interval.
  static func cancelOpen(sessionId: String) {
    if let state = openIntervals.removeValue(forKey: sessionId) {
      chatThreadSignposter.endInterval("thread.open.firstPaint", state)
    }
    openStartedAt.removeValue(forKey: sessionId)
    if let state = deltaIntervals.removeValue(forKey: sessionId) {
      chatThreadSignposter.endInterval("thread.delta.onScreen", state)
    }
    deltaStartedAt.removeValue(forKey: sessionId)
  }
}
