import Foundation

/// The thread engine's timeline fold. `snapshot(...)` returns exactly what
/// `buildWorkChatTimelineSnapshot(transcript:fallbackEntries: [], ...)` returns
/// for the same transcript, without re-folding the whole transcript for every
/// appended event.
///
/// How:
/// - The dense per-envelope builders are left folds: messages
///   (`WorkChatMessageFold`), tool cards (`WorkToolCardFold`), turn-end markers
///   (`WorkTurnEndMarkerFold`), the signature (`WorkTimelineSignatureFold`) and
///   the latest timestamp. The fold keeps their state after a transcript
///   prefix (the checkpoint) and resumes over only the envelopes after it.
/// - Every other builder reads only non-dense event kinds, so it runs over
///   the "sparse" subsequence: every envelope except assistant text, tool
///   calls/results, commands, file changes and web searches. The checkpoint
///   keeps the sparse prefix too. The subagent/scheduled builders, the
///   costliest of these, are reused while their input is unchanged.
/// - The source list reads two dense kinds: tool results that carry sources
///   and assistant text (link detection). The checkpoint keeps the indices of
///   every source-carrying row and of every assistant text row by turn, and
///   the source builder runs over just those rows (source rows plus the text
///   of turns that have any).
/// - The task-list card is keyed by the whole transcript's session id, which
///   the fold passes in.
/// - Pending requests and activity state also read dense events. They resume
///   from the same checkpoint, including gates awaiting host reconciliation.
/// - Ranks, sort, id dedupe and the collapse passes run through the same
///   `assembleWorkTimeline` the full build uses.
///
/// Fallbacks (enumerated; each has a synthetic test):
/// - Full fold from index 0 — the checkpoint is gone: the transcript changed
///   at or below it (`transcriptChanged(from:)`: a merge into an earlier
///   envelope, e.g. a late delta for an older message; a re-sort after an
///   out-of-order envelope or a merge that moved its ordering key), shrank
///   below it, or was replaced (`invalidate()`: snapshot, resume with
///   rewrites, older page, steer graduation, subagent refilter, retraction of
///   the log, generation change).
/// - One component refolded from index 0, the rest resumed — a whole-
///   transcript input it reads while folding changed: the pending-input ids
///   that suppress tool calls (tool cards), or the usage-limit turn id (turn-
///   end markers), or the steers hidden by a newer queued row when one that
///   changed had a settled row in the prefix (messages). Per-turn model
///   metadata, steer resolutions and per-turn source counts are applied at
///   finish, so they never force a refold.
/// - Delegated to `buildWorkChatTimelineSnapshot` — the transcript is not
///   time-sorted (the turn-end fold relies on that order).
/// Everything a later envelope can reach in an earlier one without touching
/// the transcript below the checkpoint (a tool result for an earlier call, a
/// `pending_input_resolved`, subagent rows, retractions, resolutions, turn
/// ends) is either keyed state inside a resumed fold or read by a builder that
/// runs over the whole (sparse) transcript every time.
struct ChatThreadTimelineFold {
  private struct Checkpoint {
    var count: Int
    var messages: WorkChatMessageFold
    var tools: WorkToolCardFold
    var turnEnds: WorkTurnEndMarkerFold
    var signature: WorkTimelineSignatureFold
    var latestTimestamp: String?
    /// Indices in `transcript[..<count]` of rows that can carry sources.
    var sourceIndices: [Int]
    /// Indices in `transcript[..<count]` of assistant text, by normalized turn id.
    var assistantTextIndicesByTurn: [String: [Int]]
    /// Sparse envelopes of `transcript[..<count]`, with their indices.
    var sparse: [WorkChatEnvelope]
    var sparseIndices: [Int]
    /// Event-card input for `sparse`, reasoning cards pre-merged.
    var reasoning: ChatThreadReasoningCoalescer
    /// Reasoning card durations over `transcript[..<count]`.
    var reasoningTiming: WorkReasoningTimingFold
    /// Incrementally maintained pending-input sweep & request state over `transcript[..<count]`.
    var pendingInputs: WorkPendingInputFold
    /// Incrementally maintained activity-indicator turn/ledger sets over `transcript[..<count]`.
    var activityEndedTurnIds: Set<String>
    var activityHiddenLedgerItemIds: Set<String>
  }

  /// Shared by transcript rebuilds and checkpoint resumes. A sweep keeps the
  /// record for host rescue. A new request after a sweep replaces it in place,
  /// while an explicit receipt frees the slot for the next request.
  struct WorkPendingInputFold {
    private struct RequestRecord {
      let item: WorkPendingInputItem
      let turnId: String?
      let occurrence: String
      var subagent: WorkPendingSubagent?
      var hasTimeLimit = false
      var outlivesStart = false
      var outlivesStop = false
      var wrappedQuestionTexts: Set<String>?
      var rawToolCallQuestionTexts: Set<String>?
    }

    private var order: [String] = []
    private var requests: [String: RequestRecord] = [:]
    private var swept: Set<String> = []
    private var timedOut: [RequestRecord] = []
    private var generationByItemId: [String: Int] = [:]

    /// Called only after accepting a request, never when the summary rescues
    /// a swept gate. A refresh of a live card keeps its drafts and pending reply.
    private mutating func beginRequest(_ envelope: WorkChatEnvelope, _ itemId: String) -> String {
      if swept.remove(itemId) != nil {
        generationByItemId[itemId, default: 0] += 1
      } else if let current = requests[itemId] {
        return current.occurrence
      }
      // A pinned child can be stamped anew on reconnect. For unsequenced
      // requests use the generation, never the timestamp. Lengths delimit IDs.
      let origin = envelope.sequence.map { "s\($0)" } ?? "u\(generationByItemId[itemId, default: 0])"
      let session = envelope.sessionId
      return "\(session.utf8.count):\(session)\(itemId.utf8.count):\(itemId):\(origin)"
    }

    private mutating func upsert(_ record: RequestRecord) {
      let id = record.item.itemId
      timedOut.removeAll {
        $0.item.itemId == id || (record.subagent != nil && $0.subagent?.key == record.subagent?.key)
      }
      // Replace the whole record, including the previous kind's retention
      // rules. Refreshing a live request does not move it behind other cards.
      if requests.updateValue(record, forKey: id) == nil { order.append(id) }
    }

    mutating func consume(_ envelope: WorkChatEnvelope) {
      switch envelope.event {
      case .approvalRequest(let description, let detail, let itemId, let turnId):
        let subagent = workPendingSubagent(detail: detail)
        let detailObject = workJSONObject(from: detail)
        let request = detailObject?["request"] as? [String: Any]
        let sessionCard = request.flatMap { pendingWorkSessionCard($0, itemId: itemId) }
        let question = sessionCard == nil ? detailObject.flatMap {
          pendingWorkQuestionFromApproval(description: description, detail: detail, itemId: itemId, detailObject: $0)
        } : nil
        let item: WorkPendingInputItem
        var wrappedTexts: Set<String>? = nil
        if let sessionCard {
          item = sessionCard
        } else if let modelSelection = pendingWorkModelSelectionFromApproval(description: description, detail: detail, itemId: itemId) {
          item = .modelSelection(modelSelection)
        } else if let planApproval = pendingWorkPlanApprovalFromApproval(description: description, detail: detail, itemId: itemId) {
          item = .planApproval(planApproval)
        } else if let question {
          if workPendingQuestionWrapsAskUserTool(detail: detail) {
            wrappedTexts = workPendingQuestionTexts(question)
          }
          item = .question(question)
        } else if var permission = pendingWorkPermissionFromApproval(description: description, detail: detail, itemId: itemId) {
          permission.singleUseApproval = workSingleUseApproval(
            itemId: itemId, description: description, detail: detail, turnId: turnId, card: permission.agentCard
          )
          item = .permission(permission)
        } else {
          let card = workReadApproveAgentCard(detail: detail)
          item = .approval(WorkPendingApprovalModel(
            id: itemId,
            description: description,
            detail: detail,
            title: workPendingApprovalTitle(detail: detail),
            agentCard: card,
            singleUseApproval: workSingleUseApproval(
              itemId: itemId, description: description, detail: detail, turnId: turnId, card: card
            )
          ))
        }
        let metadata = subagent == nil ? nil : request?["providerMetadata"] as? [String: Any]
        let occurrence = beginRequest(envelope, itemId)
        upsert(RequestRecord(
          item: item, turnId: turnId, occurrence: occurrence,
          subagent: subagent,
          hasTimeLimit: metadata.flatMap(workReadAgentCardTimeLimit) != nil,
          outlivesStart: sessionCard != nil || workApprovalOutlivesTurnStart(detail: detail, parsedQuestion: question),
          outlivesStop: workApprovalOutlivesStoppedTurn(detail: detail, parsedQuestion: question),
          wrappedQuestionTexts: wrappedTexts
        ))
      case .structuredQuestion(let question, let options, let itemId, let turnId):
        let entry = WorkPendingQuestion(questionId: "response", question: question, options: options, allowsFreeform: true)
        let occurrence = beginRequest(envelope, itemId)
        upsert(RequestRecord(
          item: .question(WorkPendingQuestionModel(id: itemId, questions: [entry])),
          turnId: turnId, occurrence: occurrence
        ))
      case .toolCall(let tool, let argsText, let itemId, _, let turnId):
        // A raw ask may reuse a swept ID, but never override a live host
        // gate's choices, subagent, turn or blocking policy.
        guard isQuestionInputToolName(tool),
              swept.contains(itemId) || requests[itemId] == nil || requests[itemId]?.rawToolCallQuestionTexts != nil,
              let question = pendingWorkQuestionFromAskUserToolCall(argsText: argsText, itemId: itemId)
        else { return }
        let occurrence = beginRequest(envelope, itemId)
        upsert(RequestRecord(
          item: .question(question), turnId: turnId, occurrence: occurrence,
          rawToolCallQuestionTexts: workPendingQuestionTexts(question)
        ))
      case .pendingInputResolved(let itemId, let resolution, _):
        // A sequence resume can keep the receipt but replace the old
        // unsequenced opening with a freshly timestamped pinned card.
        if timedOut.contains(where: { $0.item.itemId == itemId }) { return }
        generationByItemId[itemId, default: 0] += 1
        guard let record = requests.removeValue(forKey: itemId) else { return }
        order.removeAll { $0 == itemId }
        swept.remove(itemId)
        if resolution == "timed_out", record.hasTimeLimit { timedOut.append(record) }
      case .toolResult(_, _, let itemId, _, _, _, _, _),
           .command(_, _, _, _, let itemId, _, _, _),
           .fileChange(_, _, _, _, let itemId, _):
        if requests[itemId] != nil { swept.insert(itemId) }
      case .userMessage:
        if !envelope.userMessageIsAutomatic { timedOut.removeAll() }
      case .status(let turnStatus, _, let turnId):
        guard turnStatus == "started", envelope.statusSilentTurn != true else { return }
        timedOut.removeAll()
        let open = Set(envelope.statusOpenPendingInputItemIds ?? [])
        for (id, record) in requests where !record.outlivesStart && !open.contains(id) {
          if workPendingInputSupersededByTurnStart(cardTurnId: record.turnId, startedTurnId: turnId) {
            swept.insert(id)
          }
        }
      case .done(let status, _, _, let turnId, _, _, _):
        timedOut.removeAll()
        for (id, record) in requests {
          if status == "completed" {
            guard record.turnId == turnId else { continue }
            switch record.item {
            case .question, .planApproval, .sessionCard: continue
            default: swept.insert(id)
            }
          } else if !record.outlivesStop {
            swept.insert(id)
          }
        }
      default:
        break
      }
    }

    func finish() -> WorkPendingInputQueue {
      guard !requests.isEmpty || !timedOut.isEmpty else { return .empty }
      // Pi can wrap ask_user under a different ID. Only the matching
      // host-registered gate can accept an answer, never its raw tool row.
      var wrapped = Set<String>()
      for record in requests.values {
        if let texts = record.wrappedQuestionTexts { wrapped.formUnion(texts) }
      }
      var queue = WorkPendingInputQueue.empty
      for id in order {
        guard let record = requests[id] else { continue }
        if let raw = record.rawToolCallQuestionTexts, !raw.isDisjoint(with: wrapped) { continue }
        queue.items.append(record.item)
        if swept.contains(id) { queue.sweptItemIds.insert(id) }
        queue.subagentByItemId[id] = record.subagent
        queue.occurrenceByItemId[id] = record.occurrence
      }
      for record in timedOut {
        let id = record.item.itemId
        queue.timedOut.append(record.item)
        queue.subagentByItemId[id] = record.subagent
        queue.occurrenceByItemId[id] = record.occurrence
      }
      return queue
    }
  }

  private struct SubagentOutputs {
    var input: [WorkChatEnvelope]
    var snapshots: [WorkSubagentSnapshot]
    var rows: [WorkSubagentTimelineRow]
    var scheduled: [WorkScheduledWorkSnapshot]
  }

  /// How the last snapshot was produced (tests and signposts).
  enum Pass: Equatable {
    /// Resumed from a checkpoint at this transcript index; `refolded` names
    /// the components that refolded the prefix because their input changed.
    case resumed(from: Int, refolded: [String])
    /// Folded from index 0 (no usable checkpoint).
    case full(reason: String)
    /// Delegated to `buildWorkChatTimelineSnapshot`.
    case delegated(reason: String)
  }

  /// Keep the latest assistant text envelope out of the checkpoint when it is
  /// this close to the end: streaming deltas merge into it, and a merge below
  /// the checkpoint would drop it.
  static let openAssistantWindow = 64

  private var checkpoint: Checkpoint?
  private var stampCache: [String: (raw: WorkChatMessage, stamped: WorkChatMessage)] = [:]
  private var subagentOutputs: SubagentOutputs?
  private var pendingDropReason: String?
  private(set) var lastPass: Pass = .full(reason: "initial")
  /// Activity indicator presentation derived during the last non-delegated
  /// `snapshot(...)` pass. Reused by `ChatThreadEngine.buildFrame` so it does
  /// not re-scan the entire transcript a second time.
  private(set) var lastActivityPresentation: WorkActivityIndicator.Presentation?
  private(set) var hasLastActivityPresentation = false

  /// Forget the checkpoint: the transcript was replaced wholesale.
  mutating func invalidate(reason: String = "invalidated") {
    if checkpoint != nil { pendingDropReason = reason }
    checkpoint = nil
    lastActivityPresentation = nil
    hasLastActivityPresentation = false
  }

  /// The transcript changed at `index` or later (a merge into an existing
  /// envelope, an insert, a re-sort from there on).
  mutating func transcriptChanged(from index: Int) {
    guard let checkpoint, index < checkpoint.count else { return }
    pendingDropReason = "transcript changed at \(index) below checkpoint \(checkpoint.count)"
    self.checkpoint = nil
  }

  mutating func snapshot(
    transcript: [WorkChatEnvelope],
    artifacts: [ComputerUseArtifactSummary],
    localEchoMessages: [WorkLocalEchoMessage],
    usageLimitTurnId: String?,
    isLead: Bool = false,
    hasOlderHistory: Bool = false
  ) -> WorkChatTimelineSnapshot {
    let count = transcript.count
    var resume = checkpoint
    var dropReason = pendingDropReason
    pendingDropReason = nil
    if let checkpoint = resume, checkpoint.count > count {
      resume = nil
      dropReason = "transcript shrank below checkpoint"
    }

    // The resumed folds assume the order the full builders sort into. The
    // prefix was checked when it was folded; check the rest and the seam.
    let orderCheckStart = max(resume?.count ?? 0, 1)
    if orderCheckStart < count,
       !chatThreadTranscriptIsTimeSorted(transcript, from: orderCheckStart) {
      checkpoint = nil
      stampCache.removeAll()
      subagentOutputs = nil
      lastActivityPresentation = nil
      hasLastActivityPresentation = false
      lastPass = .delegated(reason: "transcript not time-sorted")
      return buildWorkChatTimelineSnapshot(
        transcript: transcript,
        fallbackEntries: [],
        artifacts: artifacts,
        localEchoMessages: localEchoMessages,
        usageLimitTurnId: usageLimitTurnId,
        isLead: isLead,
        hasOlderHistory: hasOlderHistory
      )
    }

    let start = resume?.count ?? 0

    // Where the next checkpoint goes: before the latest assistant text when it
    // is near the end (it may still be streaming), else at the end.
    var nextCheckpointAt = count
    var probe = count - 1
    while probe >= max(start, count - Self.openAssistantWindow) {
      if case .assistantText = transcript[probe].event {
        nextCheckpointAt = probe
        break
      }
      probe -= 1
    }

    // Sparse subsequence + incremental pending-input fold over `start..<count`.
    var sparse = resume?.sparse ?? []
    var sparseIndices = resume?.sparseIndices ?? []
    var pendingInputs = resume?.pendingInputs ?? WorkPendingInputFold()
    var checkpointPendingInputs: WorkPendingInputFold?
    for index in start..<count {
      if index == nextCheckpointAt {
        checkpointPendingInputs = pendingInputs
      }
      let envelope = transcript[index]
      if chatThreadEnvelopeIsSparse(envelope) {
        sparse.append(envelope)
        sparseIndices.append(index)
      }
      pendingInputs.consume(envelope)
    }
    if nextCheckpointAt == count {
      checkpointPendingInputs = pendingInputs
    }

    // Whole-transcript inputs derived in O(delta) from incremental folds.
    let pendingInputQueue = pendingInputs.finish()
    let suppressedItemIds = Set(pendingInputQueue.liveItems.map(\.itemId))
    let hiddenSteerIds = workSteerIdsWithLatestQueuedRow(from: sparse)

    var componentRefolds: [String] = []
    defer {
      lastPass = resume == nil
        ? .full(reason: dropReason ?? "no checkpoint")
        : .resumed(from: start, refolded: componentRefolds)
    }
    var messages = resume?.messages ?? WorkChatMessageFold(
      hiddenSteerIds: hiddenSteerIds,
      hasOlderHistory: hasOlderHistory
    )
    var tools = resume?.tools ?? WorkToolCardFold(suppressedPendingItemIds: suppressedItemIds)
    var turnEnds = resume?.turnEnds ?? WorkTurnEndMarkerFold(usageLimitTurnId: usageLimitTurnId)
    // A component whose whole-transcript input changed refolds the prefix on
    // its own; the others keep their checkpointed state.
    if messages.hasOlderHistory != hasOlderHistory {
      messages = WorkChatMessageFold(hiddenSteerIds: hiddenSteerIds, hasOlderHistory: hasOlderHistory)
      for index in 0..<start { messages.consume(transcript[index]) }
      componentRefolds.append("messages")
    } else if messages.hiddenSteerIds != hiddenSteerIds {
      if messages.canAdopt(hiddenSteerIds: hiddenSteerIds) {
        messages.adopt(hiddenSteerIds: hiddenSteerIds)
      } else {
        messages = WorkChatMessageFold(hiddenSteerIds: hiddenSteerIds, hasOlderHistory: hasOlderHistory)
        for index in 0..<start { messages.consume(transcript[index]) }
        componentRefolds.append("messages")
      }
    }
    if tools.suppressedPendingItemIds != suppressedItemIds {
      tools = WorkToolCardFold(suppressedPendingItemIds: suppressedItemIds)
      for index in 0..<start { tools.consume(transcript[index]) }
      componentRefolds.append("tools")
    }
    if turnEnds.usageLimitTurnId != usageLimitTurnId {
      turnEnds = WorkTurnEndMarkerFold(usageLimitTurnId: usageLimitTurnId)
      for index in 0..<start { turnEnds.consume(transcript[index]) }
      componentRefolds.append("turnEnds")
    }
    var signature = resume?.signature ?? WorkTimelineSignatureFold()
    var reasoningTiming = resume?.reasoningTiming ?? WorkReasoningTimingFold()
    var latestTimestamp = resume?.latestTimestamp
    var sourceIndices = resume?.sourceIndices ?? []
    var assistantTextIndicesByTurn = resume?.assistantTextIndicesByTurn ?? [:]
    var activityEndedTurnIds = resume?.activityEndedTurnIds ?? []
    var activityHiddenLedgerItemIds = resume?.activityHiddenLedgerItemIds ?? []

    // Event-card input: resume the reasoning merge from the checkpoint, feed
    // the sparse rows up to the next checkpoint (saved with it), then the rest.
    var reasoning = resume?.reasoning ?? ChatThreadReasoningCoalescer()
    let checkpointSparseCount = sparseIndices.partitioningIndex { $0 >= nextCheckpointAt }
    while reasoning.consumed < checkpointSparseCount {
      reasoning.consume(sparse[reasoning.consumed])
    }
    let checkpointReasoning = reasoning
    while reasoning.consumed < sparse.count {
      reasoning.consume(sparse[reasoning.consumed])
    }

    var nextCheckpoint: Checkpoint?
    func makeCheckpoint(at index: Int) -> Checkpoint {
      let sparseCount = sparseIndices.partitioningIndex { $0 >= index }
      return Checkpoint(
        count: index,
        messages: messages,
        tools: tools,
        turnEnds: turnEnds,
        signature: signature,
        latestTimestamp: latestTimestamp,
        sourceIndices: sourceIndices,
        assistantTextIndicesByTurn: assistantTextIndicesByTurn,
        sparse: Array(sparse.prefix(sparseCount)),
        sparseIndices: Array(sparseIndices.prefix(sparseCount)),
        reasoning: checkpointReasoning,
        reasoningTiming: reasoningTiming,
        pendingInputs: checkpointPendingInputs ?? pendingInputs,
        activityEndedTurnIds: activityEndedTurnIds,
        activityHiddenLedgerItemIds: activityHiddenLedgerItemIds
      )
    }
    for index in start..<count {
      if index == nextCheckpointAt { nextCheckpoint = makeCheckpoint(at: index) }
      let envelope = transcript[index]
      messages.consume(envelope)
      tools.consume(envelope)
      turnEnds.consume(envelope)
      signature.combine(envelope)
      reasoningTiming.consume(envelope)
      latestTimestamp = workLatestTranscriptTimestamp(latestTimestamp, envelope.timestamp)
      if let endedTurnId = WorkActivityIndicator.endedTurnId(from: envelope) {
        activityEndedTurnIds.insert(endedTurnId)
      }
      if let hiddenLedgerId = WorkActivityIndicator.hiddenLedgerItemId(from: envelope) {
        activityHiddenLedgerItemIds.insert(hiddenLedgerId)
      }
      switch envelope.event {
      case .sources:
        sourceIndices.append(index)
      case .toolResult(_, _, _, _, _, _, let refs, let omitted):
        if !(refs ?? []).isEmpty || (omitted ?? 0) > 0 { sourceIndices.append(index) }
      case .assistantText(_, let turnId, _):
        if let key = normalizedWorkTurnId(turnId) {
          assistantTextIndicesByTurn[key, default: []].append(index)
        }
      default:
        break
      }
    }
    if nextCheckpointAt == count { nextCheckpoint = makeCheckpoint(at: count) }
    checkpoint = nextCheckpoint

    let activityPresentation = WorkActivityIndicator.derivePresentation(
      fromSortedTranscript: transcript,
      endedTurnIds: activityEndedTurnIds,
      hiddenLedgerItemIds: activityHiddenLedgerItemIds
    )
    lastActivityPresentation = activityPresentation
    hasLastActivityPresentation = true

    // Messages: resolutions are whole-transcript (sparse) input to the finish.
    let assistantReactions = workAssistantMessageReactionStatesByKey(from: sparse)
    let rawMessages = messages.finished(
      metadataByTurn: workTurnModelMetadataByTurn(from: sparse),
      resolutionBySteerId: workUserMessageResolutionsBySteerId(from: sparse),
      reactionByKey: workUserMessageReactionsByKey(from: sparse),
      assistantReactionByKey: assistantReactions.whole,
      assistantPartReactionsByKey: assistantReactions.parts
    )
    let stampedMessages = stamped(rawMessages)

    let toolCards = tools.cards.filter(workMobileShowsToolCardInTimeline)
    let taskList = buildWorkChatTaskListSnapshot(from: sparse)
    let eventCards = workStampReasoningDurations(
      buildWorkEventCards(
        from: reasoning.rows,
        suppressedItemIds: suppressedItemIds,
        taskList: taskList,
        taskListSessionId: transcript.last?.sessionId,
        isLead: isLead
      )
        .filter { $0.kind != "toolUseSummary" },
      timing: reasoningTiming
    )
    let sourceList = sourceList(
      transcript: transcript,
      sourceIndices: sourceIndices,
      assistantTextIndicesByTurn: assistantTextIndicesByTurn
    )
    let pendingSteers = derivePendingWorkSteers(from: sparse)
    let subagent = subagentOutputs(sparse: sparse)
    let timeline = assembleWorkTimeline(
      stampedMessages: stampedMessages,
      pendingSteers: pendingSteers,
      toolCards: toolCards,
      commandCards: [],
      fileChangeCards: [],
      subagentRows: subagent.rows,
      scheduledWorkSnapshots: subagent.scheduled,
      eventCards: eventCards,
      adeCards: buildWorkAdeCards(from: sparse),
      turnEndMarkers: turnEnds.markers(sourceCountsByTurn: sourceList.countsByTurn),
      artifacts: artifacts,
      localEchoMessages: localEchoMessages,
      isLead: isLead
    )

    return makeWorkChatTimelineSnapshot(
      signature: signature.finalize(
        fallbackEntries: [],
        artifacts: artifacts,
        localEchoMessages: localEchoMessages,
        usageLimitTurnId: usageLimitTurnId,
        isLead: isLead,
        hasOlderHistory: hasOlderHistory
      ),
      pendingInputQueue: pendingInputQueue,
      pendingSteers: pendingSteers,
      toolCards: toolCards,
      eventCards: eventCards,
      subagentSnapshots: subagent.snapshots,
      scheduledWorkSnapshots: subagent.scheduled,
      transcriptIndicatesActiveTurn: workTranscriptIndicatesActiveTurn(sparse),
      transcriptLatestTurnEnded: workTranscriptLatestTurnEnded(sparse),
      transcriptHasInterruptibleActivity: activityPresentation != nil,
      latestTranscriptTimestamp: latestTimestamp,
      sourceList: sourceList,
      taskList: taskList,
      timeline: timeline,
      // The checkpoint and its seam were checked above. Unsorted input
      // already took the full builder, which orders it independently.
      leadTurns: isLead ? WorkLeadTurns(sortedTranscript: transcript, hasOlderHistory: hasOlderHistory) : nil
    )
  }

  /// `buildWorkChatSourceList` over only the rows it can read something from:
  /// every source-carrying row, plus the assistant text of the turns those
  /// rows name (link detection only scans turns with visible sources). Both
  /// are kept in transcript order, so the subsequence stays time-sorted.
  private func sourceList(
    transcript: [WorkChatEnvelope],
    sourceIndices: [Int],
    assistantTextIndicesByTurn: [String: [Int]]
  ) -> WorkChatSourceList {
    guard !sourceIndices.isEmpty else {
      return WorkChatSourceList(refs: [], omittedCount: 0, countsByTurn: [:])
    }
    var indices = sourceIndices
    var turns = Set<String>()
    for index in sourceIndices {
      switch transcript[index].event {
      case .sources(_, let turnId, _), .toolResult(_, _, _, _, let turnId, _, _, _):
        if let key = normalizedWorkTurnId(turnId), turns.insert(key).inserted {
          indices.append(contentsOf: assistantTextIndicesByTurn[key] ?? [])
        }
      default:
        break
      }
    }
    indices.sort()
    return buildWorkChatSourceList(from: indices.map { transcript[$0] })
  }

  /// `workTimelineStampedMessage` per message, reusing the stamped copy while
  /// the folded message is unchanged (stamping digests the whole markdown).
  private mutating func stamped(_ messages: [WorkChatMessage]) -> [WorkChatMessage] {
    var nextCache: [String: (raw: WorkChatMessage, stamped: WorkChatMessage)] = [:]
    nextCache.reserveCapacity(messages.count)
    let result = messages.map { message -> WorkChatMessage in
      if let cached = stampCache[message.id], cached.raw == message {
        nextCache[message.id] = cached
        return cached.stamped
      }
      let stamped = workTimelineStampedMessage(message)
      nextCache[message.id] = (message, stamped)
      return stamped
    }
    stampCache = nextCache
    return result
  }

  /// Subagent snapshots, their timeline rows and scheduled work read only
  /// `subagent_*` and `scheduled_work_update` rows; rebuilt only when those
  /// rows change.
  private mutating func subagentOutputs(sparse: [WorkChatEnvelope]) -> SubagentOutputs {
    let input = sparse.filter(chatThreadEnvelopeFeedsSubagentBuilders)
    if let cached = subagentOutputs, cached.input == input { return cached }
    let snapshots = buildWorkSubagentSnapshots(from: input)
    let outputs = SubagentOutputs(
      input: input,
      snapshots: snapshots,
      rows: buildWorkSubagentTimelineRows(from: input, snapshots: snapshots),
      scheduled: buildWorkScheduledWorkSnapshots(from: input)
    )
    subagentOutputs = outputs
    return outputs
  }
}

/// Envelopes the sparse builders read: everything except the six dense kinds
/// (assistant text, tool calls and results, commands, file changes, web
/// searches). Every builder the fold runs over the sparse subsequence ignores
/// those kinds entirely: metadata/usage (`done`), resolutions, pending steers
/// (user messages, notices, command lifecycle rows), event cards (no card for
/// any dense kind), ade cards, subagent/scheduled builders and the turn flags.
func chatThreadEnvelopeIsSparse(_ envelope: WorkChatEnvelope) -> Bool {
  switch envelope.event {
  case .assistantText, .toolCall, .toolResult, .command, .fileChange, .webSearch:
    return false
  default:
    return true
  }
}

func chatThreadEnvelopeFeedsSubagentBuilders(_ envelope: WorkChatEnvelope) -> Bool {
  switch envelope.event {
  case .subagentStarted, .subagentProgress, .subagentResult, .scheduledWorkUpdate:
    return true
  default:
    return false
  }
}

/// Same order test `sortedWorkChatEnvelopes` uses to decide a transcript is
/// already sorted, over pairs `(i - 1, i)` for `i >= from`.
func chatThreadTranscriptIsTimeSorted(_ transcript: [WorkChatEnvelope], from: Int) -> Bool {
  guard transcript.count > 1 else { return true }
  var index = max(from, 1)
  while index < transcript.count {
    if !workChatEnvelopeSortPrecedesOrMatches(transcript[index - 1], transcript[index]) {
      return false
    }
    index += 1
  }
  return true
}

private extension Array where Element == Int {
  /// First index whose element satisfies `predicate` (elements ascending).
  func partitioningIndex(where predicate: (Int) -> Bool) -> Int {
    var low = 0
    var high = count
    while low < high {
      let mid = (low + high) / 2
      if predicate(self[mid]) { high = mid } else { low = mid + 1 }
    }
    return low
  }
}

/// The sparse transcript as `buildWorkEventCards` needs to see it, with every
/// reasoning card's rows merged into one row, kept up to date as rows arrive.
///
/// A streamed "thinking" block arrives as hundreds of small reasoning rows that
/// all fold into one card (`mergedWorkEventCard`). Handing the builder every
/// row made each engine step re-merge the whole block, O(rows × text) per
/// event: a reasoning-heavy chat spent ~230 ms per streamed event there. This
/// keeps the merged card text between steps, so a new row costs one merge.
///
/// The merged row gives the builder the same card it would have folded from
/// the rows one by one:
/// - body: `mergeWorkReasoningFragment` folded over the rows' text, in order (the
///   builder's first row sets the body; each later row merges into it);
/// - timestamp: `laterWorkTimestamp` folded over the rows;
/// - turn id: the last row's raw turn id that is not nil (the builder keeps
///   `incoming ?? existing`);
/// - position: the first row the builder would keep (it appends the card id to
///   its order there). Low-signal rows are dropped, as the builder drops them.
/// Rows whose card id is the per-row fallback (no item id and no turn id)
/// never merge in the builder, so they pass through unchanged.
struct ChatThreadReasoningCoalescer {
  private enum Slot {
    case row(WorkChatEnvelope)
    case card(String)
  }

  private struct Card {
    var template: WorkChatEnvelope
    var itemId: String?
    var summaryIndex: Int?
    var body: String
    var timestamp: String
    var turnId: String?
  }

  private var slots: [Slot] = []
  private var cards: [String: Card] = [:]
  /// Sparse rows consumed so far.
  private(set) var consumed = 0

  mutating func consume(_ envelope: WorkChatEnvelope) {
    consumed += 1
    guard case .reasoning(let text, let turnId, let itemId, let summaryIndex) = envelope.event else {
      slots.append(.row(envelope))
      return
    }
    // The builder drops these before any merge.
    if isLowSignalWorkReasoning(text) { return }
    let hasItem = !(itemId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
    let hasTurn = !(turnId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
    guard hasItem || hasTurn else {
      slots.append(.row(envelope))
      return
    }
    let cardId = workReasoningCardId(
      sessionId: envelope.sessionId,
      turnId: turnId,
      itemId: itemId,
      summaryIndex: summaryIndex,
      fallback: envelope.id
    )
    if var card = cards[cardId] {
      card.body = mergeWorkReasoningFragment(card.body, text)
      card.timestamp = laterWorkTimestamp(card.timestamp, envelope.timestamp)
      if let turnId = workTurnId(for: envelope.event) { card.turnId = turnId }
      cards[cardId] = card
    } else {
      cards[cardId] = Card(
        template: envelope,
        itemId: itemId,
        summaryIndex: summaryIndex,
        body: text,
        timestamp: envelope.timestamp,
        turnId: workTurnId(for: envelope.event)
      )
      slots.append(.card(cardId))
    }
  }

  /// The builder input: sparse rows with each reasoning card as one row.
  var rows: [WorkChatEnvelope] {
    slots.compactMap { slot in
      switch slot {
      case .row(let envelope):
        return envelope
      case .card(let id):
        guard let card = cards[id] else { return nil }
        let template = card.template
        return WorkChatEnvelope(
          sessionId: template.sessionId,
          timestamp: card.timestamp,
          sequence: template.sequence,
          event: .reasoning(text: card.body, turnId: card.turnId, itemId: card.itemId, summaryIndex: card.summaryIndex)
        )
      }
    }
  }
}
