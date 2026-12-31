import Foundation

// MARK: - The turn a card goes under (`sponsoredTurn.ts`)

/// A card is asked for only under a reply this recent: an old chat opened later gets none.
let cloudSponsoredTurnFreshSeconds: TimeInterval = 24 * 60 * 60
/// Stopped or failed long runs only count after 2 minutes (server enforces the same guard on its clock).
let cloudSponsoredMinStoppedTurnSeconds: TimeInterval = 2 * 60
/// How long after a chat's first turn ends a routed `not_cloud` still retries (`ROUTED_FIRST_TURN_AFTER_MS`).
let cloudSponsoredFirstTurnAfterSeconds: TimeInterval = 2 * 60

/// The chat's last turn when it finished well (or ran 2+ min before stopping) and nothing came after it.
struct CloudSponsoredTurn: Equatable {
  let turnId: String
  let finishedAt: Date?
  /// The person's request and the agent's reply, the only text an ad request sends.
  let messages: [CloudSponsoredMessage]
  /// True when the turn was stopped/failed after >= 2 min of cloud work.
  let stopped: Bool
  /// When the turn began (its first message, or its start): a cloud iPhone that ended before it backs no card.
  let startedAt: Date?

  init(turnId: String, finishedAt: Date?, messages: [CloudSponsoredMessage], stopped: Bool = false, startedAt: Date? = nil) {
    self.turnId = turnId
    self.finishedAt = finishedAt
    self.messages = messages
    self.stopped = stopped
    self.startedAt = startedAt
  }

  func isFresh(now: Date = Date()) -> Bool {
    guard let finishedAt else { return false }
    return now.timeIntervalSince(finishedAt) < cloudSponsoredTurnFreshSeconds
  }
}

/// An in-flight turn whose first user message (or Codex turn start) carries a valid `turnId`:
/// used for `phase: "send"` and `phase: "timed"`.
struct CloudSponsoredSentTurn: Equatable {
  let turnId: String
  let startedAt: Date?
  let messages: [CloudSponsoredMessage]
}

/// The variant of the card an agent's `cloud.recommend` posts (`SPONSORED_PICK_CARD_VARIANT`).
let cloudSponsoredPickVariant = "sponsored_pick"

/// Formats a lane name for sponsored captions and explanations: never leaks raw `"Primary"`.
func cloudSponsoredLaneDisplayName(_ raw: String?) -> String? {
  guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else { return nil }
  return trimmed.lowercased() == "primary" ? "Main checkout" : trimmed
}

/// A message the model got (or gets in this turn): never queued, failed, or unprocessed.
private func cloudSponsoredReachesModel(deliveryState: String?) -> Bool {
  deliveryState != "queued" && deliveryState != "failed" && deliveryState != "unprocessed"
}

/// The account server's id rule (`ROW_ID`, `^[A-Za-z0-9._:-]{1,160}$`).
private func cloudSponsoredValidTurnId(_ raw: String?) -> String? {
  guard let raw else { return nil }
  let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
  guard !trimmed.isEmpty, trimmed.count <= 160 else { return nil }
  for scalar in trimmed.unicodeScalars {
    let ok = (scalar.value >= 0x30 && scalar.value <= 0x39)
      || (scalar.value >= 0x41 && scalar.value <= 0x5A)
      || (scalar.value >= 0x61 && scalar.value <= 0x7A)
      || scalar == "." || scalar == "_" || scalar == ":" || scalar == "-"
    if !ok { return nil }
  }
  return trimmed
}

/// Finds the currently running turn when it has a valid `turnId` (from its first user message, or
/// from a named `.status(turnStatus: "started")` after it for Codex). Mirrors `sentTurn` on desktop.
func cloudSponsoredSentTurn(_ events: [WorkChatEnvelope], now: Date = Date()) -> CloudSponsoredSentTurn? {
  var firstIndex: Int?
  var firstTurnId: String?
  var newestIndex: Int?
  var starts: [(index: Int, turnId: String?)] = []

  scan: for index in events.indices.reversed() {
    switch events[index].event {
    case .done:
      break scan
    case .status(let turnStatus, _, let turnId) where turnStatus == "started":
      starts.append((index: index, turnId: turnId))
    case .userMessage(let text, _, let turnId, _, let deliveryState, _):
      guard cloudSponsoredReachesModel(deliveryState: deliveryState) else { continue }
      firstIndex = index
      firstTurnId = turnId
      if newestIndex == nil, !cloudSponsoredTail(text).isEmpty {
        newestIndex = index
      }
    default:
      continue
    }
  }

  guard let firstIndex, let newestIndex else { return nil }
  guard let sentAt = workActivityTimestamp(events[newestIndex].timestamp),
        now.timeIntervalSince(sentAt) <= cloudSponsoredTurnFreshSeconds else { return nil }

  let resolvedTurnId: String?
  if let direct = firstTurnId, !direct.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
    resolvedTurnId = cloudSponsoredValidTurnId(direct)
  } else {
    let namedStart = starts.reversed().first { start in
      start.index > firstIndex && cloudSponsoredValidTurnId(start.turnId) != nil
    }
    resolvedTurnId = namedStart.flatMap { cloudSponsoredValidTurnId($0.turnId) }
  }
  guard let turnId = resolvedTurnId else { return nil }

  // Earliest user message time in this turn (`turnStartedAt` parity).
  var startedAt = sentAt
  var cursor = newestIndex - 1
  while cursor >= 0 {
    switch events[cursor].event {
    case .done:
      cursor = -1
      continue
    case .userMessage(_, _, _, _, let deliveryState, _) where cloudSponsoredReachesModel(deliveryState: deliveryState):
      if let at = workActivityTimestamp(events[cursor].timestamp) {
        startedAt = at
      }
    default:
      break
    }
    cursor -= 1
  }

  // Previous assistant reply before the message, then the newest user message (`sentMessageText` parity).
  let asked: String
  if case .userMessage(let text, _, _, _, _, _) = events[newestIndex].event {
    asked = cloudSponsoredTail(text)
  } else {
    asked = ""
  }
  guard !asked.isEmpty else { return nil }
  var before: [String] = []
  var back = newestIndex - 1
  while back >= 0 {
    switch events[back].event {
    case .userMessage:
      back = -1
      continue
    case .assistantText(let text, _, _):
      before.append(text)
    default:
      break
    }
    back -= 1
  }
  let reply = cloudSponsoredTail(before.reversed().joined())
  let messages = reply.isEmpty
    ? [CloudSponsoredMessage(role: "user", content: asked)]
    : [CloudSponsoredMessage(role: "assistant", content: reply), CloudSponsoredMessage(role: "user", content: asked)]

  return CloudSponsoredSentTurn(turnId: turnId, startedAt: startedAt, messages: messages)
}

/// Messages from the currently running turn (user prompt + partial reply so far) for `phase: "timed"`.
func cloudSponsoredRunningTurnMessages(_ events: [WorkChatEnvelope], turnId: String) -> [CloudSponsoredMessage] {
  var request = ""
  var reply: [String] = []
  scan: for index in events.indices.reversed() {
    switch events[index].event {
    case .done:
      break scan
    case .userMessage(let text, _, _, _, let deliveryState, _):
      if request.isEmpty, cloudSponsoredReachesModel(deliveryState: deliveryState) {
        request = text
      }
    case .assistantText(let text, let ownTurnId, _):
      let own = ownTurnId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      if own.isEmpty || own == turnId { reply.append(text) }
    default:
      continue
    }
  }
  let asked = cloudSponsoredTail(request)
  let partial = cloudSponsoredTail(reply.reversed().joined())
  var result: [CloudSponsoredMessage] = []
  if !asked.isEmpty { result.append(CloudSponsoredMessage(role: "user", content: asked)) }
  if !partial.isEmpty { result.append(CloudSponsoredMessage(role: "assistant", content: partial)) }
  return result
}

/// Last user prompt (+ optional assistant reply) in `events` within 24 h for `phase: "routed"` context.
func cloudSponsoredLastContextMessages(_ events: [WorkChatEnvelope], now: Date = Date()) -> [CloudSponsoredMessage] {
  var userText = ""
  var userAt: Date?
  var replyText = ""
  for index in events.indices.reversed() {
    switch events[index].event {
    case .userMessage(let text, _, _, _, let deliveryState, _):
      if userText.isEmpty, cloudSponsoredReachesModel(deliveryState: deliveryState) {
        let trimmed = cloudSponsoredTail(text)
        if !trimmed.isEmpty {
          userText = trimmed
          userAt = workActivityTimestamp(events[index].timestamp)
        }
      }
    case .assistantText(let text, _, _):
      if replyText.isEmpty { replyText = cloudSponsoredTail(text) }
    default:
      continue
    }
    if !userText.isEmpty && !replyText.isEmpty { break }
  }
  guard !userText.isEmpty, let userAt, now.timeIntervalSince(userAt) <= cloudSponsoredTurnFreshSeconds else {
    return []
  }
  var result = [CloudSponsoredMessage(role: "user", content: userText)]
  if !replyText.isEmpty { result.append(CloudSponsoredMessage(role: "assistant", content: replyText)) }
  return result
}

/// Whether the chat is still in its first turn, or ended it under `cloudSponsoredFirstTurnAfterSeconds` ago.
func cloudSponsoredInFirstTurn(
  _ events: [WorkChatEnvelope], cli: Bool = false, sentTurn: CloudSponsoredSentTurn? = nil,
  turn: CloudSponsoredTurn? = nil, now: Date = Date()
) -> Bool {
  // A terminal has no chat events. Without a host turn there is no grace
  // period, and a stuck active flag must not extend it indefinitely.
  if cli {
    guard turn?.finishedAt == nil, let start = sentTurn?.startedAt else { return false }
    return now.timeIntervalSince(start) < 15 * 60
  }
  var endedAt: Date?
  for envelope in events {
    guard case .done = envelope.event else { continue }
    if endedAt != nil { return false }
    endedAt = workActivityTimestamp(envelope.timestamp)
  }
  guard let endedAt else { return true }
  return now.timeIntervalSince(endedAt) < cloudSponsoredFirstTurnAfterSeconds
}

/// The chat's last turn when it finished well (`done`, `completed`) — or ran 2+ min before
/// stopping/failing (`allowStoppedLongTurn`) — and nothing came after it. Mirrors `lastFinishedTurn`.
func cloudSponsoredLastFinishedTurn(
  _ events: [WorkChatEnvelope],
  pausedRecovery: Bool = false,
  historyBefore: Bool = false,
  allowStoppedLongTurn: Bool = false
) -> CloudSponsoredTurn? {
  var doneIndex: Int?
  var doneTurnId = ""
  var refusedForAds = false
  var stoppedTurn = false
  scan: for index in events.indices.reversed() {
    switch events[index].event {
    case .userMessage:
      return nil
    case .done(let status, _, _, let turnId, _, _, _):
      if status != "completed" {
        if pausedRecovery, cloudSponsoredTurnRefusedForAds(events, doneIndex: index, turnId: turnId) {
          refusedForAds = true
        } else if allowStoppedLongTurn {
          stoppedTurn = true
        } else {
          return nil
        }
      }
      doneIndex = index
      doneTurnId = turnId
      break scan
    default:
      continue
    }
  }
  guard let doneIndex, !doneTurnId.isEmpty else { return nil }
  var reply: [String] = []
  var request = ""
  var startedAt: Date?
  var reachedRequest = false
  var index = doneIndex - 1
  back: while index >= 0 {
    switch events[index].event {
    case .done:
      break back
    case .userMessage(let text, _, _, _, let deliveryState, _):
      guard cloudSponsoredReachesModel(deliveryState: deliveryState) else {
        index -= 1
        continue back
      }
      request = text
      if let at = workActivityTimestamp(events[index].timestamp) {
        startedAt = startedAt.map { min($0, at) } ?? at
      }
      reachedRequest = true
      break back
    case .status(let turnStatus, _, let statusTurnId) where turnStatus == "started":
      let own = statusTurnId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      if (own.isEmpty || own == doneTurnId), let at = workActivityTimestamp(events[index].timestamp) {
        startedAt = startedAt.map { min($0, at) } ?? at
      }
    case .assistantText(let text, let turnId, _):
      let own = turnId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      if own.isEmpty || own == doneTurnId { reply.append(text) }
    case .adeCard(let card):
      if card.variant == cloudSponsoredPickVariant { return nil }
    default:
      break
    }
    index -= 1
  }
  // The request is the turn's newest message, but the turn began at its first (a message sent mid-turn steers it).
  if reachedRequest {
    var earlier = index - 1
    start: while earlier >= 0 {
      switch events[earlier].event {
      case .done:
        break start
      case .userMessage(_, _, _, _, let deliveryState, _):
        if cloudSponsoredReachesModel(deliveryState: deliveryState), let at = workActivityTimestamp(events[earlier].timestamp) {
          startedAt = startedAt.map { min($0, at) } ?? at
        }
      case .status(let turnStatus, _, let statusTurnId) where turnStatus == "started":
        let own = statusTurnId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if (own.isEmpty || own == doneTurnId), let at = workActivityTimestamp(events[earlier].timestamp) {
          startedAt = startedAt.map { min($0, at) } ?? at
        }
      default:
        break
      }
      earlier -= 1
    }
  }
  let answer = cloudSponsoredTail(reply.reversed().joined())
  let asked = cloudSponsoredTail(request)
  let finishedAt = workActivityTimestamp(events[doneIndex].timestamp)
  if stoppedTurn {
    guard let finishedAt, let startedAt,
          finishedAt.timeIntervalSince(startedAt) >= cloudSponsoredMinStoppedTurnSeconds else { return nil }
  }
  // The request is older than the window this phone holds: the reply alone.
  if !reachedRequest, historyBefore, !answer.isEmpty {
    return CloudSponsoredTurn(turnId: doneTurnId, finishedAt: finishedAt, messages: [CloudSponsoredMessage(role: "assistant", content: answer)], stopped: stoppedTurn, startedAt: startedAt)
  }
  guard !asked.isEmpty, !answer.isEmpty || refusedForAds || stoppedTurn else { return nil }
  return CloudSponsoredTurn(
    turnId: doneTurnId,
    finishedAt: finishedAt,
    messages: answer.isEmpty
      ? [CloudSponsoredMessage(role: "user", content: asked)]
      : [CloudSponsoredMessage(role: "user", content: asked), CloudSponsoredMessage(role: "assistant", content: answer)],
    stopped: stoppedTurn,
    startedAt: startedAt
  )
}

/// The turn ending at `doneIndex` failed with a refusal an ad can end (`free_models_no_cards`, `free_models_no_ads`).
private func cloudSponsoredTurnRefusedForAds(_ events: [WorkChatEnvelope], doneIndex: Int, turnId: String) -> Bool {
  var index = doneIndex - 1
  while index >= 0 {
    switch events[index].event {
    case .userMessage:
      return false
    case .error(let message, let detail, _, let errorTurnId, _, _):
      let own = errorTurnId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      if own.isEmpty || turnId.isEmpty || own == turnId {
        let text = [message, detail ?? ""].joined(separator: " ")
        if text.contains("free_models_no_cards")
          || text.contains("free_models_no_ads")
          || text.range(of: "Free Models are paid for by the|(can't|unable to) serve ads on this connection|ads aren't loading on this connection", options: [.regularExpression, .caseInsensitive]) != nil {
          return true
        }
      }
    default:
      break
    }
    index -= 1
  }
  return false
}

/// The end of a message within the server's limit, counted as it counts
/// (UTF-16 units, like the desktop's string length), never splitting a character.
private func cloudSponsoredTail(_ text: String) -> String {
  let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
  guard trimmed.utf16.count > cloudSponsoredMessageMaxChars else { return trimmed }
  var units = 0
  var start = trimmed.endIndex
  while start > trimmed.startIndex {
    let previous = trimmed.index(before: start)
    let width = trimmed[previous...].prefix(1).utf16.count
    if units + width > cloudSponsoredMessageMaxChars { break }
    units += width
    start = previous
  }
  return String(trimmed[start...])
}
