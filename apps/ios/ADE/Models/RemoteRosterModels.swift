import Combine
import Foundation

// Codable mirrors of the all-projects chat roster wire types defined in
// `apps/desktop/src/shared/types/sync.ts` (search `SyncRoster`). The roster is a
// lightweight, machine-wide projection of every project's lanes + chat sessions
// so the mobile hub can render all projects' chats-grouped-by-lane at once
// without activating each project. Transcripts are NOT included — they load on
// demand when a chat is opened. Pushed over `roster_snapshot` / `roster_delta`
// envelopes; see SyncService+Roster.swift for the store + subscribe handshake.

/// Status of a roster chat row. For an un-booted project (no live runtime) the
/// truthful states are `idle` / `ended` / `awaiting` (last persisted to disk);
/// `running` and live `awaiting` are only emitted for a booted scope.
enum RemoteRosterChatStatus: String, Codable, Equatable {
  case running
  case awaiting
  case idle
  case ended
  case failed

  /// Tolerate unknown future status strings by collapsing to `.idle`.
  init(from decoder: Decoder) throws {
    let raw = try decoder.singleValueContainer().decode(String.self)
    self = RemoteRosterChatStatus(rawValue: raw) ?? .idle
  }

  /// Running vs idle is turn liveness, not a lifecycle marker. The host
  /// computes it live; a phone-built row can only derive it from the
  /// phone-only `runtime_state` column, which nothing but a full
  /// `work.listSessions` refresh writes.
  var isTurnLiveness: Bool { self == .running || self == .idle }

  /// A local chat row with this live roster turn state laid over it.
  ///
  /// A chat's `terminal_sessions` row holds `status = "running"` between turns
  /// on purpose, and the host never replicates `runtime_state`, so a turn
  /// starting or finishing changes nothing in the replica: without this the
  /// Work row kept its last pull-to-refresh state ("Done" while the agent was
  /// working). Settle, attention and failure columns DO replicate (and carry
  /// the phone's pending overlays), so `.ended`/`.failed` leave the row alone.
  ///
  /// Returns the row untouched when it already agrees, so the common case (no
  /// turn change) copies nothing.
  func applyingTurnState(to session: TerminalSessionSummary) -> TerminalSessionSummary {
    switch self {
    case .running:
      guard session.status != "running" || session.runtimeState != "running" || session.chatIdleSinceAt != nil
      else { return session }
      var next = session
      next.status = "running"
      next.runtimeState = "running"
      next.chatIdleSinceAt = nil
      return next
    case .awaiting:
      guard session.runtimeState != "waiting-input" || session.chatIdleSinceAt != nil else { return session }
      var next = session
      next.runtimeState = "waiting-input"
      next.chatIdleSinceAt = nil
      return next
    case .idle:
      // Only a live chat can go quiet; an ended row stays ended. The host
      // writes `status` lowercase, so no per-row case folding is needed.
      guard session.status == "running", session.runtimeState != "idle" else { return session }
      var next = session
      next.runtimeState = "idle"
      return next
    case .ended, .failed:
      // The host says this chat is not working: its turn failed, or the row is
      // closed. The replica's `runtime_state` defaults to "running" and is
      // written only by a full `work.listSessions` refresh, so a row last
      // refreshed mid-turn would otherwise claim a live turn here and hide a
      // real failure from the shared derivation (which treats a live turn as
      // Working). Ending states are not liveness.
      guard session.status == "running", session.runtimeState == "running" else { return session }
      var next = session
      next.runtimeState = "idle"
      return next
    }
  }
}

struct RemoteRosterChat: Codable, Equatable, Identifiable {
  var id: String // sessionId
  var laneId: String
  var chatSessionId: String?
  /// Spawn lineage, so a same-lane subagent of a chat on another machine files
  /// under its parent here the way it does on that machine. Older hosts omit
  /// both; an unknown kind decodes as `.legacyUntyped`, which never nests.
  var spawnKind: AgentChatSpawnKind? = nil
  var orchestrationParentSessionId: String? = nil
  /// `TerminalSessionSummary.reportingTakenOver`. Older hosts omit it.
  var reportingTakenOver: Bool? = nil
  var title: String?
  var provider: String?
  var model: String?
  var toolType: String?
  var status: RemoteRosterChatStatus
  var awaitingInput: Bool?
  var pinned: Bool?
  var archived: Bool?
  var lastActivityAt: String?
  /// Latest lifecycle event, excluding agent-authored activity reports.
  var lifecycleUpdatedAt: String? = nil
  var preview: String?
  // Additive settled-lifecycle projection. Defaults preserve decoding and
  // memberwise-call compatibility with hosts/builds that predate the fields.
  var settledAt: String? = nil
  var statusNote: String? = nil
  var activityStatus: SessionActivityReport? = nil
  /// Host timestamp of the latest activity report set or explicit clear.
  var activityStatusChangedAt: String? = nil
  var attentionRequestedAt: String? = nil
  var attentionMessage: String? = nil
  var lastTurnFailedAt: String? = nil
  /// The Workstream Group this chat belongs to, from `SyncRosterChat.workGroup`.
  /// Nil on older hosts and on chats nobody grouped. Optional so every existing
  /// decode keeps working.
  var workGroup: SessionWorkGroup? = nil
  /// Lead configuration (`SyncRosterChat.lead`). Nil on older hosts and
  /// non-Lead chats.
  var lead: SessionLeadConfig? = nil
  /// Phone-only: an ADE Cloud saved chat whose running turn ADE stopped when
  /// its computer slept, stopped or was deleted (saved status `interrupted`).
  /// Its Work row reads Stopped, as on desktop. Hosts never send it.
  var stoppedForRest: Bool? = nil
  var exitCode: Int? = nil
  // Settle override + snooze visibility overlay (ADE-125 lifecycle). Same
  // additive contract: hosts that predate the fields simply omit them.
  var settleOverride: String? = nil
  var snoozedUntil: String? = nil
  var snoozedAt: String? = nil
  var wokeAt: String? = nil
  var wokeReason: String? = nil
  /// The chat's next scheduled wake, from a booted host. A finished chat with a
  /// pending wake files under Waiting. Optional: older hosts omit it.
  var nextWakeAt: String? = nil
  /// Short human-readable purpose of the next scheduled wake, when known. Optional.
  var nextWakePurpose: String? = nil
  /// CTO/identity sessions have a dedicated surface and must not enter the
  /// ordinary project roster. The field is optional so older hosts remain
  /// decodable; clients use it to reject stale or legacy leaked rows.
  var identityKey: String? = nil
  /// This chat's side chat (`/side`) while it has one. Side chats are never
  /// roster rows of their own; this drives the row's side-chat mark and the
  /// chat's Side chat chip. Older hosts omit it.
  var sideChatSessionId: String? = nil
  /// How far that side chat is behind the chat. Omitted when current.
  var sideChatTurnsBehind: Int? = nil
  /// That side chat is answering now. Omitted otherwise.
  var sideChatAnswering: Bool? = nil
  /// The key state of a paid OpenCode chat, for a chat this phone opens before it has the summary.
  var openCodeRecovery: AgentChatOpenCodeRecovery? = nil
  var inheritedUnattended: Bool? = nil
  /// `chatLogV2` hosts: bumped whenever the host rewrites this chat's history
  /// in place; a cached thread with another generation must be dropped.
  var historyGeneration: Int? = nil
  /// Client-only: the setup rail of a chat launch that still owns this row
  /// (`hubRosterOverlayingChatLaunches`). Hosts never send it.
  var launchRail: [ChatLaunchRailSegment]? = nil
  /// Booted chats: the tools the chat uses now (possibly none) and its running
  /// turn's start (`SyncRosterChat.toolUse`), so its row's marks follow the
  /// roster between Work refreshes. Nil when the host does not say (an
  /// unbooted project, an older host). A malformed list decodes as nil and
  /// never drops the row.
  var toolUse: RosterSessionToolUse? = nil
  var currentTurnStartedAt: String? = nil
  /// Client-only: the composer settings an ADE Cloud chat's saved copy
  /// carries (`CloudSavedChatRow.settings`), for its stand-in summary while
  /// its computer rests. Hosts never send it.
  var savedSettings: [String: RemoteJSONValue]? = nil
  /// Client-only: a saved Lead's whole status line (`TerminalSessionSummary.savedLeadLine`).
  var savedLeadLine: String? = nil
  /// Stable chat creation timestamp (`TerminalSessionSummary.startedAt`), so
  /// Created-mode sort order does not mutate on every message. Optional for
  /// older hosts that omit it.
  var startedAt: String? = nil
  /// Passive attribution for `--no-parent` launched chats (`launchedBySessionId`).
  /// Optional for older hosts that omit it.
  var launchedBySessionId: String? = nil
  /// Live Jev coordinator verdict (`awaitingOwnWorkAt`) for cross-machine chats.
  /// Optional for older hosts that omit it.
  var awaitingOwnWorkAt: String? = nil
  /// Open work count for a live turn (`turnOpenWorkCount`, `0` enables 5m
  /// turn-stall detection on cross-machine chats). Optional for older hosts.
  var turnOpenWorkCount: Int? = nil
  /// A running row whose foreground turn is over. Absent on older hosts.
  var restingPrWatch: SessionActivePrWatch? = nil
  var usageLimitResume: AgentChatUsageLimitResume? = nil
  var backgroundWork: SessionBackgroundWork? = nil
  var backgroundWorkSince: String? = nil
}

extension RemoteRosterChat {
  /// Only an explicit watch between turns can downgrade a running roster row.
  var turnStatus: RemoteRosterChatStatus {
    status == .running && restingPrWatch != nil ? .idle : status
  }

  /// Work and Activity can receive this roster before the first full summary.
  func reconcilingWatch(in cached: AgentChatSessionSummary?) -> AgentChatSessionSummary? {
    guard var summary = cached else {
      return restingPrWatch != nil || usageLimitResume != nil ? rosterChatSummary : nil
    }
    applyRestingWatch(to: &summary)
    return summary
  }

  private func applyRestingWatch(to summary: inout AgentChatSessionSummary) {
    if let usageLimitResume {
      // Retain the full details when the cached summary already has this limit.
      if summary.usageLimitResume?.updatedAt != usageLimitResume.updatedAt
        || summary.usageLimitResume?.state != usageLimitResume.state
        || summary.usageLimitResume?.fireAt != usageLimitResume.fireAt {
        summary.usageLimitResume = usageLimitResume
      }
      summary.usageLimitResumeWasCleared = false
    } else if restingPrWatch != nil, summary.usageLimitResume != nil {
      summary.usageLimitResume = nil
      summary.usageLimitResumeWasCleared = true
    }
    if status == .running, let restingPrWatch {
      summary.activePrWatch = restingPrWatch
      summary.backgroundWork = backgroundWork
      summary.activeBackgroundTaskCount = backgroundWork.map { $0.workingCount + $0.monitoringCount }
      summary.backgroundWorkSince = backgroundWorkSince
    } else if (status == .idle || status == .ended) && summary.activePrWatch != nil {
      // The last watch stopped. Don't revive it from the previous full summary.
      summary.activePrWatch = nil
      summary.backgroundWork = nil
      summary.activeBackgroundTaskCount = nil
      summary.backgroundWorkSince = nil
    }
  }

  /// Lifecycle data and agent detail have independent clocks. Older hosts only
  /// sent `lastActivityAt`, which could include a non-null activity report; drop
  /// that report timestamp from the fallback when it is the value that won.
  private var lifecycleFreshness: RemoteRosterTimestamp? {
    if let lifecycleUpdatedAt = RemoteRosterTimestamp.parse(lifecycleUpdatedAt) {
      return lifecycleUpdatedAt
    }
    guard let lastActivity = RemoteRosterTimestamp.parse(lastActivityAt) else { return nil }
    if let activity = activityStatusFreshness, lastActivity.date <= activity.date {
      return nil
    }
    return lastActivity
  }

  private var activityStatusFreshness: RemoteRosterTimestamp? {
    RemoteRosterTimestamp.parse(activityStatusChangedAt ?? activityStatus?.updatedAt)
  }

  /// Merge a local roster snapshot without allowing activity detail freshness
  /// to overwrite lifecycle fields. A clear carries `activityStatusChangedAt`
  /// even though `activityStatus` is nil, so it wins over an older report.
  /// Pass `preserveRemoteTurnLiveness: false` when `self` came from a cached or
  /// locally-built roster (no live host roster on this connection yet), so a
  /// fresher local refresh can update `.running` / `.idle` instead of freezing
  /// turn liveness across pull-to-refresh.
  func merging(local: RemoteRosterChat, preserveRemoteTurnLiveness: Bool = true) -> RemoteRosterChat {
    var merged = self
    let localLifecycle = local.lifecycleFreshness
    let remoteLifecycle = lifecycleFreshness
    if let localLifecycle,
       remoteLifecycle.map({ localLifecycle.date >= $0.date }) ?? true {
      // Lifecycle transitions (settle, attention, failure) follow freshness,
      // but running vs idle on both sides is liveness, which only a live host
      // roster knows authoritatively: the local side read it off `runtime_state`.
      if !(preserveRemoteTurnLiveness && local.status.isTurnLiveness && status.isTurnLiveness) {
        merged.status = local.status
      }
      merged.awaitingInput = local.awaitingInput ?? awaitingInput
      merged.pinned = local.pinned ?? pinned
      merged.archived = local.archived ?? archived
      merged.title = nonEmptyRosterValue(local.title) ?? title
      merged.preview = nonEmptyRosterValue(local.preview) ?? preview
      merged.settledAt = local.settledAt
      merged.statusNote = local.statusNote
      merged.attentionRequestedAt = local.attentionRequestedAt
      merged.attentionMessage = local.attentionMessage
      merged.lastTurnFailedAt = local.lastTurnFailedAt
      // A group change does not move the lifecycle timestamp, so a tie says
      // nothing about it: a local nil only wins when the local row is strictly
      // newer (it left the group). Otherwise a group just set on another
      // computer would vanish until its row syncs here.
      let localStrictlyNewer = remoteLifecycle.map { localLifecycle.date > $0.date } ?? true
      merged.workGroup = local.workGroup ?? (localStrictlyNewer ? nil : workGroup)
      merged.lead = local.lead ?? (localStrictlyNewer ? nil : lead)
      merged.exitCode = local.exitCode
      merged.lifecycleUpdatedAt = local.lifecycleUpdatedAt ?? localLifecycle.timestamp
    }

    let localActivity = local.activityStatusFreshness
    let remoteActivity = activityStatusFreshness
    if let localActivity,
       remoteActivity.map({ localActivity.date >= $0.date }) ?? true {
      merged.activityStatus = local.activityStatus
      merged.activityStatusChangedAt = local.activityStatusChangedAt ?? local.activityStatus?.updatedAt
    }

    merged.lastActivityAt = newestRosterTimestamp(
      lastActivityAt,
      local.lastActivityAt,
      activityStatusChangedAt,
      activityStatus?.updatedAt,
      local.activityStatusChangedAt,
      local.activityStatus?.updatedAt
    ) ?? lastActivityAt ?? local.lastActivityAt
    merged.provider = nonEmptyRosterValue(provider) ?? local.provider
    merged.model = nonEmptyRosterValue(model) ?? local.model
    merged.toolType = nonEmptyRosterValue(toolType) ?? local.toolType
    merged.chatSessionId = nonEmptyRosterValue(chatSessionId) ?? local.chatSessionId
    merged.identityKey = nonEmptyRosterValue(identityKey) ?? local.identityKey
    merged.reportingTakenOver = reportingTakenOver ?? local.reportingTakenOver
    merged.startedAt = nonEmptyRosterValue(startedAt) ?? nonEmptyRosterValue(local.startedAt)
    merged.launchedBySessionId = nonEmptyRosterValue(launchedBySessionId) ?? nonEmptyRosterValue(local.launchedBySessionId)
    // The roster is authoritative here: every host that sends this field omits
    // it once the side chat ends, and a host too old to send it has none. A
    // local fallback would bring an ended side chat back.
    merged.sideChatSessionId = nonEmptyRosterValue(sideChatSessionId)
    merged.sideChatTurnsBehind = merged.sideChatSessionId == nil ? nil : sideChatTurnsBehind
    merged.sideChatAnswering = merged.sideChatSessionId == nil ? nil : sideChatAnswering
    merged.applyLocalSnoozeOverlay(local)
    return merged
  }
}

struct RemoteRosterTimestamp: Equatable, Sendable {
  let timestamp: String
  let date: Date

  static func parse(_ raw: String?) -> RemoteRosterTimestamp? {
    guard let timestamp = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !timestamp.isEmpty else {
      return nil
    }
    guard let date = parseDate(timestamp) else { return nil }
    return RemoteRosterTimestamp(timestamp: timestamp, date: date)
  }

  /// Parse an RFC 3339 / ISO-8601 timestamp with exact UTC instant parity to
  /// `ISO8601DateFormatter` (`.withInternetDateTime` + optional `.withFractionalSeconds`).
  /// Uses a lock-protected bounded 2-generation cache and a fast ASCII RFC 3339
  /// parser before falling back to locked `ISO8601DateFormatter` for unusual forms.
  static func parseDate(_ raw: String?) -> Date? {
    guard let raw, !raw.isEmpty else { return nil }
    let trimmed = raw.first?.isWhitespace == true || raw.last?.isWhitespace == true
      ? raw.trimmingCharacters(in: .whitespacesAndNewlines)
      : raw
    guard !trimmed.isEmpty else { return nil }
    return RemoteRosterTimestampCache.shared.parse(trimmed)
  }

  /// Fast ASCII RFC 3339 parser exposed internally for unit-test parity checks.
  /// Returns `nil` for any non-canonical or unusual format so callers fall back
  /// to `ISO8601DateFormatter`.
  static func fastParseASCII(_ raw: String) -> Date? {
    guard let epochSeconds = fastParseASCIIEpochSeconds(raw) else { return nil }
    return Date(timeIntervalSince1970: epochSeconds)
  }

  private static func fastParseASCIIEpochSeconds(_ raw: String) -> TimeInterval? {
    // Minimum RFC 3339 length: "YYYY-MM-DDTHH:MM:SSZ" = 20 bytes.
    // Maximum handled here: "YYYY-MM-DDTHH:MM:SS.mmm+HH:MM" = 29 bytes.
    let utf8 = raw.utf8
    let count = utf8.count
    guard count >= 20 && count <= 32 else { return nil }
    return raw.withCString { cstr -> TimeInterval? in
      let p = UnsafeRawPointer(cstr).assumingMemoryBound(to: UInt8.self)
      // Verify exact byte count matches UTF-8 length (reject embedded NUL).
      guard p[count] == 0 else { return nil }

      @inline(__always)
      func digit(_ idx: Int) -> Int? {
        let b = p[idx]
        guard b >= 48 && b <= 57 else { return nil }
        return Int(b - 48)
      }

      @inline(__always)
      func twoDigits(_ idx: Int) -> Int? {
        guard let a = digit(idx), let b = digit(idx + 1) else { return nil }
        return a * 10 + b
      }

      guard let y0 = digit(0), let y1 = digit(1), let y2 = digit(2), let y3 = digit(3),
            p[4] == 45, // '-'
            let month = twoDigits(5),
            p[7] == 45, // '-'
            let day = twoDigits(8),
            p[10] == 84, // 'T' (lowercase 't' falls back to ISO8601DateFormatter for OS parity)
            let hour = twoDigits(11),
            p[13] == 58, // ':'
            let minute = twoDigits(14),
            p[16] == 58, // ':'
            let second = twoDigits(17)
      else { return nil }

      let year = y0 * 1000 + y1 * 100 + y2 * 10 + y3
      // Keep fast path within modern proleptic Gregorian years; fall back to
      // ICU for historical or far-future dates.
      guard year >= 1970 && year <= 2200,
            month >= 1 && month <= 12,
            hour >= 0 && hour <= 23,
            minute >= 0 && minute <= 59,
            second >= 0 && second <= 59
      else { return nil }

      let isLeap = (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
      let maxDay: Int
      switch month {
      case 1, 3, 5, 7, 8, 10, 12: maxDay = 31
      case 4, 6, 9, 11: maxDay = 30
      case 2: maxDay = isLeap ? 29 : 28
      default: return nil
      }
      guard day >= 1 && day <= maxDay else { return nil }

      var pos = 19
      var fracSeconds: Double = 0.0
      if pos < count && p[pos] == 46 { // '.'
        pos += 1
        let fracStart = pos
        var fracValue = 0
        var fracDigits = 0
        while pos < count, let d = digit(pos) {
          fracDigits += 1
          // ISO8601DateFormatter preserves millisecond precision (1..3 digits).
          // Fall back to ISO8601DateFormatter for >3 fractional digits to keep
          // bit-exact parity across OS versions.
          if fracDigits > 3 { return nil }
          fracValue = fracValue * 10 + d
          pos += 1
        }
        guard fracStart < pos else { return nil }
        if fracDigits == 1 {
          fracValue *= 100
        } else if fracDigits == 2 {
          fracValue *= 10
        }
        fracSeconds = Double(fracValue) / 1000.0
      }

      guard pos < count else { return nil }
      let tzByte = p[pos]
      let tzOffsetSeconds: Int
      if tzByte == 90 { // 'Z' (lowercase 'z' falls back to ISO8601DateFormatter for OS parity)
        guard pos + 1 == count else { return nil }
        tzOffsetSeconds = 0
      } else if tzByte == 43 || tzByte == 45 { // '+' or '-'
        guard pos + 6 == count,
              p[pos + 3] == 58, // ':'
              let tzHour = twoDigits(pos + 1),
              let tzMin = twoDigits(pos + 4),
              tzHour >= 0 && tzHour <= 23,
              tzMin >= 0 && tzMin <= 59
        else { return nil }
        let sign = tzByte == 43 ? 1 : -1
        tzOffsetSeconds = sign * (tzHour * 3600 + tzMin * 60)
      } else {
        return nil
      }

      // Howard Hinnant's civil-to-days algorithm (exact days since 1970-01-01).
      let yAdj = month <= 2 ? year - 1 : year
      let era = (yAdj >= 0 ? yAdj : yAdj - 399) / 400
      let yoe = yAdj - era * 400
      let mAdj = month > 2 ? month - 3 : month + 9
      let doy = (153 * mAdj + 2) / 5 + day - 1
      let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy
      let days = era * 146_097 + doe - 719_468

      let wholeSeconds = Int64(days) * 86_400
        + Int64(hour * 3600 + minute * 60 + second - tzOffsetSeconds)
      return Double(wholeSeconds) + fracSeconds
    }
  }
}

private func nonEmptyRosterValue(_ value: String?) -> String? {
  guard let value = value?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else { return nil }
  return value
}

private func newestRosterTimestamp(_ values: String?...) -> String? {
  var newest: RemoteRosterTimestamp?
  for value in values {
    guard let candidate = RemoteRosterTimestamp.parse(value) else { continue }
    if newest == nil || candidate.date > newest!.date { newest = candidate }
  }
  return newest?.timestamp
}

private final class RemoteRosterTimestampCache: @unchecked Sendable {
  static let shared = RemoteRosterTimestampCache()

  private let lock = NSLock()
  private var current: [String: Date?] = [:]
  private var previous: [String: Date?] = [:]
  private let generationLimit = 8192

  private let fractionalFormatter: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter
  }()

  private let wholeSecondsFormatter: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime]
    return formatter
  }()

  func parse(_ key: String) -> Date? {
    lock.lock()
    if let hit = current[key] {
      lock.unlock()
      return hit
    }
    if let hit = previous[key] {
      promoteLocked(key, value: hit)
      lock.unlock()
      return hit
    }
    lock.unlock()

    // Fast ASCII RFC 3339 path runs completely lock-free.
    let parsed: Date?
    if let fast = RemoteRosterTimestamp.fastParseASCII(key) {
      parsed = fast
    } else {
      lock.lock()
      parsed = fractionalFormatter.date(from: key) ?? wholeSecondsFormatter.date(from: key)
      promoteLocked(key, value: parsed)
      lock.unlock()
      return parsed
    }

    lock.lock()
    promoteLocked(key, value: parsed)
    lock.unlock()
    return parsed
  }

  private func promoteLocked(_ key: String, value: Date?) {
    if current.count >= generationLimit {
      previous = current
      current.removeAll(keepingCapacity: true)
    }
    current[key] = .some(value)
  }
}

struct RemoteRosterLane: Codable, Equatable, Identifiable {
  var id: String
  var name: String
  var color: String?
  var icon: String?
  var emoji: String? = nil
  var laneType: String?
  var branchRef: String?
  /// Why a running chat in this lane waits rather than works: the lane's open
  /// PR has CI running (`ci`) or a review requested (`review`). Older hosts
  /// omit it.
  var prWaitingReason: String? = nil
}

struct RemoteRosterProject: Codable, Equatable, Identifiable {
  var projectId: String
  var rootPath: String?
  var displayName: String
  var iconDataUrl: String?
  var lastOpenedAt: String?
  var booted: Bool
  var runningCount: Int
  var attentionCount: Int
  var lanes: [RemoteRosterLane]
  var chats: [RemoteRosterChat]
  /// Normalized git origin of the project's repository (newer hosts). The
  /// Work tab matches the same repository across machines on it.
  var repoOriginUrl: String? = nil
  /// The account project this folder is a copy of (newer hosts, signed in to
  /// the same account). The Hub joins on it first.
  var accountProjectId: String? = nil
  var githubRepoId: Int? = nil
  /// How many chats the host has for this project (`rosterChatPagesV1`):
  /// `chats` then holds only the head rows, and `roster_chats_request` returns
  /// the rest. Nil from hosts that send every chat.
  var chatTotal: Int? = nil

  var id: String { projectId }
}

/// `roster_chats`: chats of one project beyond its head rows.
struct RemoteRosterChatsPayload: Codable, Equatable {
  var projectId: String
  var chats: [RemoteRosterChat]
  var hasMore: Bool
  var next: RemoteRosterChatsCursor? = nil
  var total: Int
}

/// Where the next `roster_chats_request` page starts.
struct RemoteRosterChatsCursor: Codable, Equatable {
  var lastActivityAt: String?
  var id: String

  var payload: [String: Any] {
    ["lastActivityAt": lastActivityAt ?? NSNull(), "id": id]
  }
}

/// Older chats of one project that the user loaded on demand. Kept apart from
/// the roster's own rows, which deltas replace and reorder.
struct RosterOlderChats: Equatable {
  var chats: [RemoteRosterChat] = []
  /// Nil before the first page; then the next page's start, or nil at the end.
  var next: RemoteRosterChatsCursor? = nil
  var reachedEnd = false
  var loading = false
  /// Kept over a full roster snapshot and not read again since.
  var isStale = false
}

/// The older chats after a full snapshot. The computer may have changed or
/// deleted some of them, so they are stale, but they stay on the screen until
/// `rosterOlderChatsReadAgain` answers. The rows the snapshot's head no longer
/// carries stay with them.
func rosterOlderChatsAfterSnapshot(
  _ older: [String: RosterOlderChats],
  previous: [RemoteRosterProject],
  next: [RemoteRosterProject]
) -> [String: RosterOlderChats] {
  guard !older.isEmpty else { return [:] }
  var kept: [String: RosterOlderChats] = [:]
  // With no chat left to load, the head has them all.
  for project in next where project.unloadedChatCount > 0 {
    guard var rows = older[project.projectId] else { continue }
    let known = Set(project.chats.map(\.id)).union(rows.chats.map(\.id))
    let previousHead = previous.first { $0.projectId == project.projectId }?.chats ?? []
    rows.chats += previousHead.filter { !known.contains($0.id) }
    rows.isStale = true
    kept[project.projectId] = rows
  }
  return kept
}

/// Reads as many older chats of a project again as `stale` holds, then the
/// ones among them that lie deeper, by id. A chat the computer no longer has is
/// in neither answer. Nil when a read failed.
@MainActor
func rosterOlderChatsReadAgain(
  _ stale: RosterOlderChats,
  project: RemoteRosterProject,
  request: @MainActor ([String: Any]) async -> RemoteRosterChatsPayload?
) async -> RosterOlderChats? {
  let headIds = Set(project.chats.map(\.id))
  let staleIds = stale.chats.map(\.id).filter { !headIds.contains($0) }
  // A page was on its way when the snapshot came: it is part of this read.
  let wanted = staleIds.count + (stale.loading ? 100 : 0)
  var fresh = RosterOlderChats()
  while fresh.chats.count < wanted, !fresh.reachedEnd {
    var payload: [String: Any] = [
      "projectId": project.projectId,
      "limit": min(500, max(100, wanted - fresh.chats.count)),
    ]
    if let next = fresh.next { payload["before"] = next.payload }
    guard let page = await request(payload), page.projectId == project.projectId else { return nil }
    fresh = fresh.adding(page, isIdRequest: false)
  }
  guard !fresh.reachedEnd else { return fresh }
  let freshIds = Set(fresh.chats.map(\.id))
  let deeper = staleIds.filter { !freshIds.contains($0) }
  for start in stride(from: 0, to: deeper.count, by: 500) {
    let ids = Array(deeper[start..<min(start + 500, deeper.count)])
    guard let page = await request(["projectId": project.projectId, "ids": ids]),
          page.projectId == project.projectId else { return nil }
    fresh = fresh.adding(page, isIdRequest: true)
  }
  return fresh
}

extension RemoteRosterProject {
  /// Chats the host has that this app does not hold yet.
  var unloadedChatCount: Int {
    guard let chatTotal else { return 0 }
    return max(0, chatTotal - chats.count)
  }

  /// This project with the older chats the user loaded after its own rows. A
  /// row the roster carries wins over a loaded copy of the same chat.
  func mergingOlderChats(_ older: RosterOlderChats?) -> RemoteRosterProject {
    guard let older, !older.chats.isEmpty else { return self }
    let rosterIds = Set(chats.map(\.id))
    let extra = older.chats.filter { !rosterIds.contains($0.id) && !$0.isIdentityChat }
    guard !extra.isEmpty else { return self }
    var next = self
    next.chats.append(contentsOf: extra)
    return next
  }
}

extension RosterOlderChats {
  /// `older` after one `roster_chats` page: new rows added, a known row
  /// replaced by the newer copy.
  func adding(_ page: RemoteRosterChatsPayload, isIdRequest: Bool) -> RosterOlderChats {
    var next = self
    var indexById: [String: Int] = [:]
    for (index, chat) in next.chats.enumerated() { indexById[chat.id] = index }
    for chat in page.chats {
      if let index = indexById[chat.id] {
        next.chats[index] = chat
      } else {
        indexById[chat.id] = next.chats.count
        next.chats.append(chat)
      }
    }
    if !isIdRequest {
      let noProgress = page.hasMore && page.next != nil && page.next == next.next
      next.next = (page.hasMore && !noProgress) ? page.next : nil
      next.reachedEnd = !page.hasMore || page.next == nil || noProgress
    }
    next.loading = false
    return next
  }
}

struct RosterSessionNavigationTarget: Equatable {
  let project: MobileProjectSummary
  let lane: RemoteRosterLane?
  let chat: RemoteRosterChat
}

/// SwiftUI task identity for repository-scoped session routing. Catalog rows
/// often arrive first without origin coordinates and are then upgraded in
/// place by the live host; include every field that can change resolution so
/// Hub retries even when the project id/root are unchanged.
func rosterNavigationCatalogRevisionKey(
  _ projects: [MobileProjectSummary]
) -> String {
  projects.map { project in
    [
      project.id,
      project.rootPath ?? "",
      project.displayName,
      project.repoOwner ?? "",
      project.repoName ?? "",
    ].map { "\($0.utf8.count):\($0)" }.joined()
  }.joined(separator: "|")
}

/// Resolve a session deeplink against the machine roster. Session id is the
/// primary identity unless the link names a repository, in which case that
/// repository is a hard project boundary. Lane ids and branch names are only
/// fallback hints inside that boundary. A synthetic non-chat row intentionally
/// forces project activation + real row hydration when the roster has not
/// announced the session yet.
func resolveRosterSessionNavigationTarget(
  projects: [MobileProjectSummary],
  rosterProjects: [RemoteRosterProject],
  sessionId: String,
  laneId: String?,
  repoOwner: String?,
  repoName: String?,
  branch: String?
) -> RosterSessionNavigationTarget? {
  let normalizedLaneId = laneId?.trimmingCharacters(in: .whitespacesAndNewlines)
  let normalizedBranch = branch?.trimmingCharacters(in: .whitespacesAndNewlines)
  let normalizedRepoOwner = repoOwner?.trimmingCharacters(in: .whitespacesAndNewlines)
  let normalizedRepoName = repoName?.trimmingCharacters(in: .whitespacesAndNewlines)
  let safeRosterProjects = rosterProjects.map { $0.excludingIdentityChats() }

  func catalogProjects(owner: String?, named name: String) -> [MobileProjectSummary] {
    projects.filter { project in
      if let owner, !owner.isEmpty {
        guard let projectOwner = project.repoOwner?.trimmingCharacters(in: .whitespacesAndNewlines),
              !projectOwner.isEmpty,
              projectOwner.caseInsensitiveCompare(owner) == .orderedSame,
              let projectRepoName = project.repoName?.trimmingCharacters(in: .whitespacesAndNewlines),
              !projectRepoName.isEmpty,
              projectRepoName.caseInsensitiveCompare(name) == .orderedSame else {
          return false
        }
        return true
      }
      let displayMatches = project.displayName.caseInsensitiveCompare(name) == .orderedSame
      let rootName = project.rootPath.map {
        let component = URL(fileURLWithPath: $0).lastPathComponent
        return component.lowercased().hasSuffix(".git")
          ? String(component.dropLast(4))
          : component
      }
      return displayMatches || rootName?.caseInsensitiveCompare(name) == .orderedSame
    }
  }

  let scopedCatalogProject: MobileProjectSummary? = {
    guard let normalizedRepoName, !normalizedRepoName.isEmpty else { return nil }
    let matches = catalogProjects(owner: normalizedRepoOwner, named: normalizedRepoName)
    return matches.count == 1 ? matches[0] : nil
  }()
  // A named repository must resolve unambiguously. Never let a globally
  // unique branch (often `main`) override an explicit repository envelope.
  if normalizedRepoName?.isEmpty == false, scopedCatalogProject == nil {
    return nil
  }

  let candidateRosterProjects: [RemoteRosterProject] = {
    guard let scopedCatalogProject else { return safeRosterProjects }
    let catalogRoot = syncNormalizedProjectRootScope(scopedCatalogProject.rootPath)
    let exactMatches = safeRosterProjects.filter { project in
      if project.projectId == scopedCatalogProject.id { return true }
      guard let catalogRoot else { return false }
      return syncNormalizedProjectRootScope(project.rootPath) == catalogRoot
    }
    if !exactMatches.isEmpty { return exactMatches }

    // Cached/older catalog payloads can use different derived ids and omit the
    // root. A unique display-name match is the final compatibility bridge only
    // for legacy name-only links. Once an owner was supplied and verified by
    // the catalog, a same-named roster from another owner is never safe.
    if normalizedRepoOwner?.isEmpty == false { return [] }
    guard let normalizedRepoName else { return [] }
    let nameMatches = safeRosterProjects.filter {
      $0.displayName.caseInsensitiveCompare(normalizedRepoName) == .orderedSame
    }
    return nameMatches.count == 1 ? nameMatches : []
  }()

  var rosterProject = candidateRosterProjects.first { project in
    project.chats.contains { $0.id == sessionId && !$0.isIdentityChat }
  }
  if rosterProject == nil, let normalizedLaneId, !normalizedLaneId.isEmpty {
    rosterProject = candidateRosterProjects.first { project in
      project.lanes.contains { $0.id == normalizedLaneId }
    }
  }
  if rosterProject == nil, let normalizedBranch, !normalizedBranch.isEmpty {
    let matches = candidateRosterProjects.filter { project in
      project.lanes.contains {
        $0.branchRef?.caseInsensitiveCompare(normalizedBranch) == .orderedSame
      }
    }
    if matches.count == 1 { rosterProject = matches[0] }
  }
  if rosterProject == nil, scopedCatalogProject != nil, candidateRosterProjects.count == 1 {
    rosterProject = candidateRosterProjects[0]
  }

  let catalogProject: MobileProjectSummary? = {
    if let scopedCatalogProject { return scopedCatalogProject }
    if let rosterProject {
      if let direct = projects.first(where: { $0.id == rosterProject.projectId }) {
        return direct
      }
      let rosterRoot = syncNormalizedProjectRootScope(rosterProject.rootPath)
      if let rosterRoot,
         let rootMatch = projects.first(where: {
           syncNormalizedProjectRootScope($0.rootPath) == rosterRoot
         }) {
        return rootMatch
      }
    }
    return nil
  }()
  guard let catalogProject else { return nil }

  let resolvedRoster = rosterProject ?? safeRosterProjects.first { project in
    project.projectId == catalogProject.id
      || (
        syncNormalizedProjectRootScope(project.rootPath) != nil
          && syncNormalizedProjectRootScope(project.rootPath)
            == syncNormalizedProjectRootScope(catalogProject.rootPath)
      )
  }
  let rosterChat = resolvedRoster?.chats.first { $0.id == sessionId && !$0.isIdentityChat }
  let resolvedLane: RemoteRosterLane? = {
    guard let resolvedRoster else { return nil }
    // Once the authoritative chat exists, its lane owns the relationship.
    // Envelope hints may be stale and must only guide a synthetic fallback.
    if let rosterChat {
      return resolvedRoster.lanes.first { $0.id == rosterChat.laneId }
    }
    return resolvedRoster.lanes.first { lane in
      if let normalizedLaneId, !normalizedLaneId.isEmpty, lane.id == normalizedLaneId { return true }
      if let normalizedBranch, !normalizedBranch.isEmpty {
        return lane.branchRef?.caseInsensitiveCompare(normalizedBranch) == .orderedSame
      }
      return false
    }
  }()
  let chat = rosterChat ?? RemoteRosterChat(
    id: sessionId,
    laneId: resolvedLane?.id ?? normalizedLaneId ?? "",
    chatSessionId: nil,
    title: nil,
    provider: nil,
    model: nil,
    toolType: nil,
    status: .idle,
    awaitingInput: nil,
    pinned: nil,
    archived: nil,
    lastActivityAt: nil,
    preview: nil
  )
  return RosterSessionNavigationTarget(project: catalogProject, lane: resolvedLane, chat: chat)
}

/// Full roster snapshot — `roster_snapshot` envelope payload.
struct RemoteRosterSnapshotPayload: Codable, Equatable {
  var seq: Int
  var projects: [RemoteRosterProject]
}

/// Incremental roster update — `roster_delta` envelope payload.
struct RemoteRosterDeltaPayload: Codable, Equatable {
  var seq: Int
  var changed: [RemoteRosterProject]?
  var removed: [String]?
  /// Per-chat updates (`rosterChatDeltaV1`): sent only to an app that declares
  /// the capability. Older hosts never send it.
  var patched: [RemoteRosterProjectPatch]? = nil
}

extension RemoteRosterDeltaPayload {
  /// Every project id this delta changes, removes or patches.
  var touchedProjectIds: Set<String> {
    Set((changed ?? []).map(\.projectId))
      .union(removed ?? [])
      .union((patched ?? []).map(\.projectId))
  }

  /// The chat rows this delta carries, as projects (whole changed projects,
  /// and each patched project with only its upserted chats). `projects` is the
  /// store after the delta was applied.
  func deliveredChatRows(in projects: [RemoteRosterProject]) -> [RemoteRosterProject] {
    var rows = changed ?? []
    for patch in patched ?? [] {
      guard var project = projects.first(where: { $0.projectId == patch.projectId }) else { continue }
      project.chats = patch.chats ?? []
      rows.append(project)
    }
    return rows
  }
}

/// Every roster project field except `chats`.
struct RemoteRosterProjectHead: Codable, Equatable {
  var projectId: String
  var rootPath: String?
  var displayName: String
  var iconDataUrl: String?
  var lastOpenedAt: String?
  var booted: Bool
  var runningCount: Int
  var attentionCount: Int
  var lanes: [RemoteRosterLane]
  var repoOriginUrl: String? = nil
  var accountProjectId: String? = nil
  var githubRepoId: Int? = nil
  var chatTotal: Int? = nil
}

/// A per-chat change to a project the app already holds. Apply the head, then
/// upsert `chats` by id, drop `removedChatIds`, then reorder by `order`.
struct RemoteRosterProjectPatch: Codable, Equatable {
  var projectId: String
  var head: RemoteRosterProjectHead?
  var chats: [RemoteRosterChat]?
  var removedChatIds: [String]?
  /// Every chat id in display order; absent when the order did not change.
  var order: [String]?
}

extension RemoteRosterProject {
  mutating func apply(head: RemoteRosterProjectHead) {
    rootPath = head.rootPath
    displayName = head.displayName
    iconDataUrl = head.iconDataUrl
    lastOpenedAt = head.lastOpenedAt
    booted = head.booted
    runningCount = head.runningCount
    attentionCount = head.attentionCount
    lanes = head.lanes
    repoOriginUrl = head.repoOriginUrl
    accountProjectId = head.accountProjectId
    githubRepoId = head.githubRepoId
    chatTotal = head.chatTotal
  }

  /// This project with `patch` applied, or nil when the patch is for another
  /// project.
  func applying(_ patch: RemoteRosterProjectPatch) -> RemoteRosterProject? {
    guard patch.projectId == projectId else { return nil }
    var next = self
    if let head = patch.head { next.apply(head: head) }
    var rows = next.chats
    if let upserts = patch.chats, !upserts.isEmpty {
      if upserts.count <= 4 {
        for chat in upserts {
          if let index = rows.lastIndex(where: { $0.id == chat.id }) {
            rows[index] = chat
          } else {
            rows.append(chat)
          }
        }
      } else {
        var indexById: [String: Int] = [:]
        indexById.reserveCapacity(rows.count + upserts.count)
        for index in rows.indices { indexById[rows[index].id] = index }
        for chat in upserts {
          if let index = indexById[chat.id] {
            rows[index] = chat
          } else {
            indexById[chat.id] = rows.count
            rows.append(chat)
          }
        }
      }
    }
    if let removed = patch.removedChatIds, !removed.isEmpty {
      if removed.count == 1 {
        let removedId = removed[0]
        rows.removeAll { $0.id == removedId }
      } else {
        let removedIds = Set(removed)
        rows.removeAll { removedIds.contains($0.id) }
      }
    }
    if let order = patch.order {
      var byId: [String: RemoteRosterChat] = [:]
      byId.reserveCapacity(rows.count)
      for index in rows.indices { byId[rows[index].id] = rows[index] }
      // The host's order is authoritative. An id this app does not hold is an
      // identity chat it filtered out, so it is skipped.
      rows = order.compactMap { byId[$0] }
    }
    next.chats = rows
    return next
  }
}

/// Result of applying a `roster_delta` against the current store. Kept as a pure
/// value (no SyncService dependency) so the resync-correctness logic is unit
/// testable — see `RosterDeltaTests`.
enum RosterDeltaOutcome: Equatable {
  /// Apply these projects and advance the watermark to `seq`.
  case applied(projects: [RemoteRosterProject], seq: Int)
  /// Duplicate / out-of-order replay — ignore.
  case dropped
  /// No baseline or a seq gap — must request a fresh snapshot before applying.
  case needsSnapshot
}

/// Project ids whose lightweight roster projection changed between two
/// snapshots. Used to invalidate an active Work surface without making
/// unrelated-project agent activity rebuild it.
func rosterChangedProjectIds(
  previous: [RemoteRosterProject],
  next: [RemoteRosterProject]
) -> Set<String> {
  var previousById: [String: RemoteRosterProject] = [:]
  var nextById: [String: RemoteRosterProject] = [:]
  for project in previous { previousById[project.projectId] = project }
  for project in next { nextById[project.projectId] = project }
  return Set(
    Set(previousById.keys).union(nextById.keys).filter {
      previousById[$0] != nextById[$0]
    }
  )
}

/// The Hub's project order: attention first, then most-recently-active, then
/// name — so the projects that need the user float to the top. Each
/// project's newest activity is read once, before sorting.
func rosterHubOrdered(_ projects: [RemoteRosterProject]) -> [RemoteRosterProject] {
  guard projects.count > 1 else { return projects }
  let newestByProject = RosterProjectIndexCache.shared.newestActivities(for: projects)
  var keys: [(index: Int, attention: Bool, activity: String)] = []
  keys.reserveCapacity(projects.count)
  for index in projects.indices {
    keys.append((
      index: index,
      attention: projects[index].attentionCount > 0,
      activity: newestByProject[index] ?? projects[index].lastOpenedAt ?? ""
    ))
  }
  func isOrderedBefore(
    _ lhs: (index: Int, attention: Bool, activity: String),
    _ rhs: (index: Int, attention: Bool, activity: String)
  ) -> Bool {
    if lhs.attention != rhs.attention {
      return lhs.attention
    }
    if lhs.activity != rhs.activity {
      return lhs.activity > rhs.activity
    }
    return projects[lhs.index].displayName.localizedCaseInsensitiveCompare(
      projects[rhs.index].displayName
    ) == .orderedAscending
  }
  var alreadyOrdered = true
  for index in 1..<keys.count {
    if isOrderedBefore(keys[index], keys[index - 1]) {
      alreadyOrdered = false
      break
    }
  }
  if alreadyOrdered { return projects }
  keys.sort(by: isOrderedBefore)
  var ordered: [RemoteRosterProject] = []
  ordered.reserveCapacity(projects.count)
  for key in keys {
    ordered.append(projects[key.index])
  }
  return ordered
}

/// `rosterApplyDelta` for the project connection's Hub roster: the applied
/// projects come back without identity chats and in `rosterHubOrdered` order.
func rosterHubApplyDelta(
  current: [RemoteRosterProject],
  currentSeq: Int?,
  delta: RemoteRosterDeltaPayload
) -> RosterDeltaOutcome {
  let outcome = rosterApplyDelta(current: current, currentSeq: currentSeq, delta: delta)
  guard case let .applied(projects, seq) = outcome else { return outcome }
  // `rosterApplyDelta` already left out every identity chat.
  return .applied(projects: rosterHubOrdered(projects), seq: seq)
}

/// Pure delta-merge with the same sinceSeq discipline as chat_event: never apply
/// onto an unknown baseline or across a gap (request a snapshot instead), drop
/// duplicates, and upsert `changed` / drop `removed` only for `currentSeq + 1`.
///
/// Runs in O(P + changed projects): untouched projects are preserved verbatim
/// in their existing order (they were already sanitized on snapshot ingest),
/// and only incoming `changed` / `patched` projects are scanned for identity
/// chats.
func rosterApplyDelta(
  current: [RemoteRosterProject],
  currentSeq: Int?,
  delta: RemoteRosterDeltaPayload
) -> RosterDeltaOutcome {
  guard let currentSeq else { return .needsSnapshot }
  if delta.seq <= currentSeq { return .dropped }
  if delta.seq > currentSeq + 1 { return .needsSnapshot }

  let removedList = delta.removed ?? []
  let changedList = delta.changed ?? []
  let patchedList = delta.patched ?? []

  var result: [RemoteRosterProject] = []
  result.reserveCapacity(current.count + changedList.count)
  var indexById: [String: Int] = [:]
  indexById.reserveCapacity(current.count + changedList.count)
  for project in current {
    if let existingIdx = indexById[project.projectId] {
      result[existingIdx] = project
    } else {
      indexById[project.projectId] = result.count
      result.append(project)
    }
  }

  var removedIndices: Set<Int> = []
  if !removedList.isEmpty {
    for projectId in removedList {
      if let idx = indexById.removeValue(forKey: projectId) {
        removedIndices.insert(idx)
      }
    }
  }

  for project in changedList {
    let sanitized = project.excludingIdentityChats()
    if let idx = indexById[sanitized.projectId] {
      result[idx] = sanitized
    } else {
      indexById[sanitized.projectId] = result.count
      result.append(sanitized)
    }
  }

  for patch in patchedList {
    // A patch is relative to a project this app holds; without it the
    // baseline is unknown, so ask for a fresh snapshot.
    guard let idx = indexById[patch.projectId],
          let patched = result[idx].applying(patch) else { return .needsSnapshot }
    result[idx] = patched.excludingIdentityChats()
  }

  if !removedIndices.isEmpty {
    result = result.enumerated().compactMap { removedIndices.contains($0.offset) ? nil : $0.element }
  }

  return .applied(projects: result, seq: delta.seq)
}

// MARK: - Convenience

extension RemoteRosterChat {
  /// Identity sessions (currently the per-project CTO) have their own tab and
  /// attention endpoint. They are never ordinary Work or Hub rows.
  var isIdentityChat: Bool {
    guard let identityKey, !identityKey.isEmpty else { return false }
    if identityKey.first?.isWhitespace == true || identityKey.last?.isWhitespace == true {
      return !identityKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
    return true
  }

  /// Only explicit chat tool types stream the chat-event surface. An unknown or
  /// missing toolType must NOT read as a chat: routing a CLI (terminal) session
  /// through the chat transcript path yields a permanently blank screen (CLI
  /// sessions have no chat JSONL). The activation/terminal path handles both
  /// kinds, so it is the safe default.
  var isChatTool: Bool {
    guard let toolType, !toolType.isEmpty else { return false }
    if toolType == "claude-chat" || toolType == "codex-chat" || toolType == "cursor" || toolType == "chat" {
      return true
    }
    if toolType == "claude" || toolType == "codex" {
      return false
    }
    let trimmed = (toolType.first?.isWhitespace == true || toolType.last?.isWhitespace == true)
      ? toolType.trimmingCharacters(in: .whitespacesAndNewlines)
      : toolType
    guard !trimmed.isEmpty else { return false }
    let raw = trimmed.utf8.allSatisfy({ $0 < 65 || $0 > 90 }) ? trimmed : trimmed.lowercased()
    return raw == "cursor"
      || raw.hasSuffix("-chat")
      || raw == "chat"
  }

  /// Agent CLI tool types (desktop `isTrackedAgentCliToolType`).
  private static let agentCliToolTypes: Set<String> = [
    "claude", "codex", "cursor-cli", "droid", "opencode", "pi", "muse", "qwen", "kimi",
    "grok", "copilot", "devin", "claude-orchestrated", "codex-orchestrated", "opencode-orchestrated",
  ]

  /// Whether this row should drive an attention bubble on the hub. Chat rows
  /// (and shells attached to a chat) count — attention feeds the hub's
  /// attention-first project sort, and a standalone CLI session that exited
  /// non-zero long ago must not pin its project to the top forever (CLI rows
  /// have no mobile archive/clear affordance). A running agent CLI that waits
  /// on the person (no exit code yet) counts like a chat: that hand is current.
  /// Mirrors the host rosterBuilder.
  var needsAttention: Bool {
    guard awaitingInput == true || status == .awaiting || status == .failed else { return false }
    if isChatTool { return true }
    if let rawParent = chatSessionId, !rawParent.isEmpty {
      let parentId = (rawParent.first?.isWhitespace == true || rawParent.last?.isWhitespace == true)
        ? rawParent.trimmingCharacters(in: .whitespacesAndNewlines)
        : rawParent
      if !parentId.isEmpty && parentId != id { return true }
    }
    guard status == .awaiting, exitCode == nil, let toolType, !toolType.isEmpty else { return false }
    let trimmed = (toolType.first?.isWhitespace == true || toolType.last?.isWhitespace == true)
      ? toolType.trimmingCharacters(in: .whitespacesAndNewlines)
      : toolType
    let raw = trimmed.utf8.allSatisfy({ $0 < 65 || $0 > 90 }) ? trimmed : trimmed.lowercased()
    return Self.agentCliToolTypes.contains(raw)
  }

  var isRunning: Bool {
    status == .running || status == .awaiting
  }

  /// Host `runningCount` rule: live running, not snoozed. Awaiting is
  /// attention (`needsAttention`), not a working tally. A snoozed running
  /// chat is idle on every other Activity surface.
  var countsTowardRunning: Bool {
    status == .running && !isSessionSnoozed(snoozeState)
  }

  /// The row's snooze. A Lead is never snoozed, whatever an older host sends.
  var snoozeState: SessionSnoozeState {
    lead == nil ? SessionSnoozeState(snoozedUntil: snoozedUntil, snoozedAt: snoozedAt) : SessionSnoozeState()
  }

  /// Snooze is a visibility overlay and does not bump `lastActivityAt`, so the
  /// overlay merge must copy it from local even when remote looks fresher.
  /// A local row with no snooze or wake fields is not an unsnooze: applying
  /// those nils would erase a remote snooze and revive the chat as working.
  mutating func applyLocalSnoozeOverlay(_ local: RemoteRosterChat) {
    let localHasOverlay = local.snoozedUntil != nil
      || local.snoozedAt != nil
      || local.wokeAt != nil
      || local.wokeReason != nil
    guard localHasOverlay else { return }
    snoozedUntil = local.snoozedUntil
    snoozedAt = local.snoozedAt
    wokeAt = local.wokeAt
    wokeReason = local.wokeReason
  }

  /// Provider key for the glyph: prefer the sidecar provider, else derive from
  /// the tool type (e.g. `claude-chat` → `claude`).
  var providerKey: String? {
    if let provider, !provider.isEmpty { return provider }
    guard let toolType, !toolType.isEmpty else { return nil }
    if toolType.hasSuffix("-chat") { return String(toolType.dropLast("-chat".count)) }
    return toolType
  }

  /// Normalized status string consumed by `workChatStatusTint` / `workChatStatusIcon`.
  var normalizedStatusString: String {
    if awaitingInput == true || status == .awaiting { return "awaiting-input" }
    switch status {
    case .running: return "active"
    case .idle: return "idle"
    case .ended: return "ended"
    case .failed: return "ended"
    case .awaiting: return "awaiting-input"
    }
  }
}

private extension Array where Element == RemoteRosterChat {
  /// A page and a snapshot must apply the same rule before recording any live metadata.
  func excludingIdentityChats(known: Set<String> = []) -> [RemoteRosterChat] {
    guard !known.isEmpty || contains(where: \.isIdentityChat) else { return self }
    var identitySessionIds = known
    for chat in self where chat.isIdentityChat { identitySessionIds.insert(chat.id) }
    var identityDescendantAdded = true
    while identityDescendantAdded {
      identityDescendantAdded = false
      for chat in self {
        guard let parentId = chat.chatSessionId?.trimmingCharacters(in: .whitespacesAndNewlines),
              !parentId.isEmpty,
              identitySessionIds.contains(parentId) else { continue }
        if identitySessionIds.insert(chat.id).inserted {
          identityDescendantAdded = true
        }
      }
    }
    return filter { !identitySessionIds.contains($0.id) }
  }
}

extension RemoteRosterChatsPayload {
  func excludingIdentityChats(known: Set<String> = []) -> Self {
    var page = self
    page.chats = chats.excludingIdentityChats(known: known)
    return page
  }
}

extension RemoteRosterProject {
  /// Remove identity rows from any roster boundary and repair the derived
  /// counts that older hosts may have computed before filtering them.
  func excludingIdentityChats() -> RemoteRosterProject {
    let filteredChats = chats.excludingIdentityChats()
    guard filteredChats.count != chats.count else { return self }

    var sanitized = self
    sanitized.chats = filteredChats
    sanitized.runningCount = filteredChats.filter(\.countsTowardRunning).count
    sanitized.attentionCount = filteredChats.filter(\.needsAttention).count
    return sanitized
  }

  /// Chats for one lane, freshest first. Archived rows are filtered out for the
  /// hub's at-a-glance view.
  func chats(forLaneId laneId: String) -> [RemoteRosterChat] {
    chats
      .filter { $0.laneId == laneId && $0.archived != true && !$0.isIdentityChat }
      .sorted { ($0.lastActivityAt ?? "") > ($1.lastActivityAt ?? "") }
  }

  /// Lanes that actually have at least one non-archived chat, preserving the
  /// brain-provided order (primary lane first).
  var lanesWithChats: [RemoteRosterLane] {
    lanes.filter { lane in
      chats.contains { $0.laneId == lane.id && $0.archived != true && !$0.isIdentityChat }
    }
  }
}

// MARK: - Conversions to existing Work types
//
// Lets the hub reuse the Work tab's lane picker + session rows without a
// bespoke renderer. These are display-only synthesizations — the real synced
// LaneSummary / session is used once the user opens the project or chat.

extension RemoteRosterLane {
  func asLaneSummary() -> LaneSummary {
    LaneSummary(
      id: id,
      name: name,
      description: nil,
      laneType: laneType ?? "primary",
      baseRef: "",
      branchRef: branchRef ?? "",
      worktreePath: "",
      attachedRootPath: nil,
      isEditProtected: false,
      status: LaneStatus(dirty: false, ahead: 0, behind: 0, remoteBehind: 0, rebaseInProgress: false),
      color: color,
      icon: icon.flatMap(LaneIcon.init(rawValue:)),
      emoji: emoji,
      tags: [],
      folder: nil,
      linearIssue: nil,
      linearIssueLinks: nil,
      createdAt: "",
      archivedAt: nil,
      devicesOpen: nil
    )
  }
}

extension RemoteRosterChat {
  /// (session.status, session.runtimeState) pair that drives the Work row's
  /// status dot via `rawWorkChatSessionStatus`.
  private var sessionStatusStrings: (status: String, runtimeState: String) {
    // A shell or CLI row keeps the "running" status for as long as its terminal
    // is open, as on its own machine; only a chat rests with an "idle" status.
    // Without this, an open shell at its prompt reads as ended.
    let terminalRow = !isWorkChatToolType(toolType)
    switch status {
    case .running: return ("running", turnStatus == .idle ? "idle" : "running")
    case .awaiting: return terminalRow ? ("running", "waiting-input") : ("awaiting-input", "running")
    case .idle: return terminalRow ? ("running", "idle") : ("idle", "idle")
    case .ended: return ("completed", "exited")
    case .failed: return ("failed", "failed")
    }
  }

  func asTerminalSessionSummary(laneName: String) -> TerminalSessionSummary {
    let strings = sessionStatusStrings
    let lifecycleTimestamp = lifecycleFreshness?.timestamp ?? ""
    let effectiveStartedAt = nonEmptyRosterValue(startedAt) ?? lifecycleTimestamp
    var session = TerminalSessionSummary(
      id: id,
      laneId: laneId,
      laneName: laneName,
      ptyId: nil,
      tracked: false,
      pinned: pinned ?? false,
      manuallyNamed: nil,
      goal: nil,
      toolType: toolType,
      title: (title?.isEmpty == false ? title! : "Untitled chat"),
      // "disposed" is the Stopped phase (`workCanonicalSessionState`).
      status: stoppedForRest == true ? "disposed" : strings.status,
      startedAt: effectiveStartedAt,
      endedAt: status == .ended || stoppedForRest == true ? lifecycleTimestamp : nil,
      lastActivityAt: lifecycleTimestamp.isEmpty ? nil : lifecycleTimestamp,
      archivedAt: archived == true ? lifecycleTimestamp : nil,
      settledAt: settledAt,
      statusNote: statusNote,
      activityStatus: activityStatus,
      activityStatusChangedAt: activityStatusChangedAt,
      attentionRequestedAt: attentionRequestedAt,
      attentionMessage: attentionMessage,
      lastTurnFailedAt: lastTurnFailedAt,
      settleOverride: settleOverride,
      snoozedUntil: snoozedUntil,
      snoozedAt: snoozedAt,
      wokeAt: wokeAt,
      wokeReason: wokeReason,
      exitCode: exitCode,
      transcriptPath: "",
      headShaStart: nil,
      headShaEnd: nil,
      lastOutputPreview: preview,
      summary: nil,
      runtimeState: strings.runtimeState,
      resumeCommand: nil,
      resumeMetadata: nil,
      chatIdleSinceAt: nil,
      chatSessionId: chatSessionId,
      pendingInputItemId: nil,
      sideChatSessionId: nonEmptyRosterValue(sideChatSessionId)
    )
    session.spawnKind = spawnKind
    session.orchestrationParentSessionId = orchestrationParentSessionId
    session.reportingTakenOver = reportingTakenOver
    session.savedLeadLine = savedLeadLine
    session.launchedBySessionId = nonEmptyRosterValue(launchedBySessionId)
    session.workGroup = workGroup
    session.lead = lead
    session.isRosterProjected = true
    if session.sideChatSessionId != nil {
      session.sideChatTurnsBehind = sideChatTurnsBehind
      session.sideChatAnswering = sideChatAnswering
    }
    // The row's tool marks and their VoiceOver names: another computer's rows
    // are built only from here.
    session.toolUse = toolUse?.uses
    session.currentTurnStartedAt = currentTurnStartedAt
    session.nextWakeAt = nonEmptyRosterValue(nextWakeAt)
    session.nextWakePurpose = nonEmptyRosterValue(nextWakePurpose)
    session.awaitingOwnWorkAt = nonEmptyRosterValue(awaitingOwnWorkAt)
    session.turnOpenWorkCount = turnOpenWorkCount
    // The roster says "waiting on you" without the pending item the owning
    // machine holds. The provider asked, so the row reads Needs you here as it
    // does on that machine, not as a quiet chat.
    if status == .awaiting, attentionRequestedAt == nil {
      session.attentionSource = "provider_structured"
    }
    return session
  }
}

extension RemoteRosterChat {
  /// The provider and model this roster row already carries, as a stand-in
  /// chat summary. A chat on another machine has no summary on this phone
  /// until its own machine answers `chat.getSummary`; this keeps the composer's
  /// model pill and provider colour on screen meanwhile (and when that machine
  /// cannot answer). Its access mode is unknown, so it is marked
  /// `rosterDerived` and the composer shows no mode for it. A row without
  /// a provider falls back to its tool type's family, and a row without a
  /// model shows the provider with a generic "Model" label. Nil only for a row
  /// that names no provider at all.
  var rosterChatSummary: AgentChatSessionSummary? {
    guard let provider = nonEmptyTrimmed(provider) ?? workChatProviderFamilyFromToolType(toolType) else { return nil }
    let model = nonEmptyTrimmed(model) ?? ""
    let at = lastActivityAt ?? lifecycleUpdatedAt ?? ""
    let summaryStatus: String
    switch turnStatus {
    case .running, .awaiting: summaryStatus = "active"
    case .idle: summaryStatus = "idle"
    case .ended, .failed: summaryStatus = "ended"
    }
    var payload: [String: Any] = [
      "sessionId": id,
      "laneId": laneId,
      "provider": provider,
      "model": model,
      "status": summaryStatus,
      "startedAt": nonEmptyRosterValue(startedAt) ?? at,
      "lastActivityAt": at,
    ]
    if let title = nonEmptyTrimmed(title) { payload["title"] = title }
    if let preview = nonEmptyTrimmed(preview) { payload["lastOutputPreview"] = preview }
    if let identityKey { payload["identityKey"] = identityKey }
    if let sideChatSessionId = nonEmptyRosterValue(sideChatSessionId) {
      payload["sideChatSessionId"] = sideChatSessionId
      if let sideChatTurnsBehind, sideChatTurnsBehind > 0 { payload["sideChatTurnsBehind"] = sideChatTurnsBehind }
      if sideChatAnswering == true { payload["sideChatAnswering"] = true }
    }
    if let spawnKind = spawnKind?.wireValue { payload["spawnKind"] = spawnKind }
    if let recovery = openCodeRecovery, let data = try? JSONEncoder().encode(recovery) {
      payload["openCodeRecovery"] = try? JSONSerialization.jsonObject(with: data)
    }
    if inheritedUnattended == true { payload["inheritedUnattended"] = true }
    if let parentId = nonEmptyTrimmed(orchestrationParentSessionId) {
      payload["orchestrationParentSessionId"] = parentId
    }
    if let launcherId = nonEmptyRosterValue(launchedBySessionId) {
      payload["launchedBySessionId"] = launcherId
    }
    if let nextWakeAt = nonEmptyRosterValue(nextWakeAt) {
      payload["nextWakeAt"] = nextWakeAt
    }
    if let awaitingOwnWorkAt = nonEmptyRosterValue(awaitingOwnWorkAt) {
      payload["awaitingOwnWorkAt"] = awaitingOwnWorkAt
    }
    if let turnOpenWorkCount {
      payload["turnOpenWorkCount"] = turnOpenWorkCount
    }
    if let currentTurnStartedAt = nonEmptyRosterValue(currentTurnStartedAt) {
      payload["currentTurnStartedAt"] = currentTurnStartedAt
    }
    // A resting ADE Cloud chat's saved settings: its own thinking level and
    // Fast, not the defaults. Only the keys the summary reads as text or a
    // flag, so an unknown or mistyped value never fails the decode.
    for (key, value) in savedSettings ?? [:] where rosterSavedSettingKeys.contains(key) {
      switch value {
      case .string(let text): payload[key] = text
      case .bool(let flag) where key == "fastMode": payload[key] = flag
      case .null: payload[key] = NSNull()
      default: continue
      }
    }
    // Only the account slot can travel with a resting chat. A local key's
    // name would identify a different credential on another computer.
    if case .string("default")? = savedSettings?["credentialId"] { payload["credentialId"] = "default" }
    if let modelId = payload["modelId"] as? String, !modelId.isEmpty, model.isEmpty { payload["model"] = modelId }
    guard var summary = rosterDerivedChatSummary(payload) else { return nil }
    applyRestingWatch(to: &summary)
    return summary
  }
}

/// The saved-row settings a stand-in summary takes: the keys of
/// `CLOUD_CHAT_ROW_TEXT_SETTINGS` (account-directory `contract.ts`, same
/// order) plus `fastMode`, the only flag. Left out: `acpPermissionMode`,
/// `cursorCloudServiceTier` and `fastTier`, which this summary has no field
/// for. Each kept key is a `String?` or `Bool?` on `AgentChatSessionSummary`.
private let rosterSavedSettingKeys: Set<String> = [
  "modelId", "presetId", "reasoningEffort", "fastMode", "executionMode", "interactionMode", "permissionMode",
  "claudePermissionMode", "codexApprovalPolicy", "codexSandbox", "codexConfigSource", "opencodePermissionMode",
  "droidPermissionMode", "copilotPermissionMode", "copilotContextTier", "copilotAutoTier", "musePermissionMode",
  "cursorModeId",
]

/// A chat summary built from what this phone already knows (a roster row, or a
/// side chat's main chat), marked `rosterDerived` so the composer claims no
/// access mode for it. Nil when the payload lacks a required field.
func rosterDerivedChatSummary(_ payload: [String: Any]) -> AgentChatSessionSummary? {
  guard let data = try? JSONSerialization.data(withJSONObject: payload),
        var summary = try? JSONDecoder().decode(AgentChatSessionSummary.self, from: data)
  else { return nil }
  summary.rosterDerived = true
  return summary
}

extension RemoteRosterLane {
  /// The name every screen shows; the primary lane reads "Main checkout".
  var displayName: String {
    laneType == "primary" ? "Main checkout" : name
  }
}

/// `RemoteRosterChat.toolUse`, decoded leniently: a list this build cannot
/// read is nil, never a failed roster row.
struct RosterSessionToolUse: Codable, Equatable {
  var uses: [SessionToolUse]?

  init(uses: [SessionToolUse]?) { self.uses = uses }

  init(from decoder: Decoder) throws {
    uses = try? decoder.singleValueContainer().decode([SessionToolUse].self)
  }

  func encode(to encoder: Encoder) throws {
    var container = encoder.singleValueContainer()
    try container.encode(uses ?? [])
  }
}

// MARK: - Live meta (streaming preview and activity time)

/// What a row shows of the fields a streaming chat changes several times a
/// second: its preview line and its activity time. A roster update that
/// changes nothing else a row or a list order depends on
/// (`rosterChangeIsLiveMetaOnly`) lands here, not in the published roster, so
/// the app's roster observers (every screen behind `SyncService` and
/// `MachineFleet`) stay still while a chat streams. The rows that draw these
/// fields read them from here.
struct RosterChatLiveMeta: Equatable {
  var preview: String?
  var lastActivityAt: String?
}

/// One chat's live meta. Each row observes only its own chat's box, so a
/// streaming chat redraws its own label and nothing else.
@MainActor
final class RosterChatLiveMetaBox: ObservableObject {
  @Published fileprivate(set) var meta: RosterChatLiveMeta?

  fileprivate init(meta: RosterChatLiveMeta?) {
    self.meta = meta
  }

  /// `session` (a roster chat's Work row) with this chat's newest preview and
  /// activity time.
  func applying(to session: TerminalSessionSummary) -> TerminalSessionSummary {
    guard let meta else { return session }
    let nextActivityAt = lastActivityAt(fallback: session.lastActivityAt)
    guard meta.preview != session.lastOutputPreview || nextActivityAt != session.lastActivityAt else {
      return session
    }
    var next = session
    next.lastOutputPreview = meta.preview
    next.lastActivityAt = nextActivityAt
    return next
  }

  /// The newer of this chat's live activity time and `fallback` (the row's own
  /// value, which can come from a newer source such as the replica).
  func lastActivityAt(fallback: String?) -> String? {
    guard let live = meta?.lastActivityAt else { return fallback }
    guard let fallback else { return live }
    return live > fallback ? live : fallback
  }
}

/// Every roster chat's newest live meta, by session id. Fed with every roster
/// row the app takes in (snapshots, deltas, structural or not), so it is never
/// older than the published roster. Session ids are host-minted UUIDs, so one
/// key per session is enough across computers.
@MainActor
final class RosterChatLiveMetaStore {
  static let shared = RosterChatLiveMetaStore()

  private final class WeakBox {
    weak var value: RosterChatLiveMetaBox?
    init(_ value: RosterChatLiveMetaBox) { self.value = value }
  }

  private var metas: [String: RosterChatLiveMeta] = [:]
  private var boxes: [String: WeakBox] = [:]

  init() {}

  func box(for sessionId: String) -> RosterChatLiveMetaBox {
    if let box = boxes[sessionId]?.value { return box }
    let box = RosterChatLiveMetaBox(meta: metas[sessionId])
    boxes[sessionId] = WeakBox(box)
    return box
  }

  func meta(for sessionId: String) -> RosterChatLiveMeta? {
    metas[sessionId]
  }

  /// Takes in every chat of `projects`. A box publishes only when its chat's
  /// values changed.
  func ingest(_ projects: [RemoteRosterProject]) {
    for project in projects {
      ingest(project.chats)
    }
  }

  /// Takes in a slice of roster chats (e.g. a paged `roster_chats` response).
  func ingest(_ chats: [RemoteRosterChat]) {
    for chat in chats {
      let next = RosterChatLiveMeta(preview: chat.preview, lastActivityAt: chat.lastActivityAt)
      guard metas[chat.id] != next else { continue }
      metas[chat.id] = next
      if let entry = boxes[chat.id] {
        if let box = entry.value {
          box.meta = next
        } else {
          boxes.removeValue(forKey: chat.id)
        }
      }
    }
  }

  /// Forget everything (an account left the phone): rows fall back to their own values.
  func removeAll() {
    metas.removeAll()
    RosterProjectIndexCache.shared.removeAll()
    for (id, entry) in boxes {
      if let box = entry.value {
        if box.meta != nil { box.meta = nil }
      } else {
        boxes.removeValue(forKey: id)
      }
    }
  }
}

extension RemoteRosterChat {
  /// This chat without what a working chat moves all the time. Older hosts
  /// send no `lifecycleUpdatedAt`: then the Work row's times and order read
  /// `lastActivityAt` (`lifecycleFreshness`), which makes it structural.
  fileprivate var withoutLiveMeta: RemoteRosterChat {
    var copy = self
    copy.preview = nil
    if lifecycleUpdatedAt != nil {
      copy.lastActivityAt = nil
      // The host moves this one with every message too. An ended, stopped or
      // archived row shows it as its end time; for the rest it only orders the
      // Work list, and `rosterTimeOrderHolds` checks that.
      if status != .ended, stoppedForRest != true, archived != true { copy.lifecycleUpdatedAt = "" }
    }
    if let toolUse {
      copy.toolUse = RosterSessionToolUse(
        uses: rosterDrawnToolUse(toolUse.uses, currentTurnStartedAt: currentTurnStartedAt)
      )
    }
    return copy
  }
}

/// The marks a row can draw for `uses`, without their times: a tool used once
/// more moves only those, and no row shows them.
func rosterDrawnToolUse(_ uses: [SessionToolUse]?, currentTurnStartedAt: String?) -> [SessionToolUse] {
  liveSessionToolUse(uses, runtimeState: "running", currentTurnStartedAt: currentTurnStartedAt).map { use in
    var mark = use
    mark.since = ""
    mark.lastUsedAt = ""
    return mark
  }
}

/// A chat that differs between two rosters, at its place in the older one.
private struct RosterChatChange {
  let offset: Int
  let old: RemoteRosterChat
  let new: RemoteRosterChat
}

/// Per-project CoW-buffer-keyed index for `rosterHubOrdered` and
/// `rosterTimeOrderHolds`. Because unchanged projects keep the exact same
/// `[RemoteRosterChat]` CoW backing buffer across deltas, matching by live
/// buffer identity is O(1) and avoids scanning thousands of unchanged chats
/// on every 250 ms streaming delta.
private struct RosterChatTimeEntry {
  let time: String
  let localOffset: Int
  let working: Bool
}

private final class RosterProjectSortedIndex {
  let sortedByActivity: [RosterChatTimeEntry]
  /// Nil when no chat in the project has a non-nil `lifecycleUpdatedAt`, so
  /// `lifecycleUpdatedAt ?? lastActivityAt ?? ""` equals `sortedByActivity`.
  let sortedByLifecycle: [RosterChatTimeEntry]?

  init(chats: [RemoteRosterChat]) {
    var byActivity: [RosterChatTimeEntry] = []
    byActivity.reserveCapacity(chats.count)
    var hasLifecycleOverride = false
    for index in chats.indices {
      if chats[index].lifecycleUpdatedAt != nil { hasLifecycleOverride = true }
      byActivity.append(RosterChatTimeEntry(
        time: chats[index].lastActivityAt ?? "",
        localOffset: index,
        working: chats[index].status == .running
      ))
    }
    byActivity.sort { $0.time < $1.time }
    self.sortedByActivity = byActivity

    if hasLifecycleOverride {
      var byLifecycle: [RosterChatTimeEntry] = []
      byLifecycle.reserveCapacity(chats.count)
      for index in chats.indices {
        byLifecycle.append(RosterChatTimeEntry(
          time: chats[index].lifecycleUpdatedAt ?? chats[index].lastActivityAt ?? "",
          localOffset: index,
          working: chats[index].status == .running
        ))
      }
      byLifecycle.sort { $0.time < $1.time }
      self.sortedByLifecycle = byLifecycle
    } else {
      self.sortedByLifecycle = nil
    }
  }
}

/// Drops cached per-project roster timestamp indices on logout or memory warning.
func rosterResetProjectIndexCache() {
  RosterProjectIndexCache.shared.removeAll()
}

private final class RosterProjectIndex {
  let projectId: String
  let chats: [RemoteRosterChat]
  let newestActivity: String?
  /// Guarded by `RosterProjectIndexCache.lock`.
  var sortedIndex: RosterProjectSortedIndex?
  /// Intrusive LRU links guarded by `RosterProjectIndexCache.lock`.
  weak var prev: RosterProjectIndex?
  var next: RosterProjectIndex?
  var inCache: Bool = false

  init(
    projectId: String,
    chats: [RemoteRosterChat],
    newestActivity: String?,
    sortedIndex: RosterProjectSortedIndex? = nil
  ) {
    self.projectId = projectId
    self.chats = chats
    self.newestActivity = newestActivity
    self.sortedIndex = sortedIndex
  }

  func matches(_ other: [RemoteRosterChat]) -> Bool {
    guard chats.count == other.count else { return false }
    if chats.isEmpty { return true }
    return chats.withUnsafeBufferPointer { lhs in
      other.withUnsafeBufferPointer { rhs in
        lhs.baseAddress == rhs.baseAddress
      }
    }
  }
}

private func computeNewestChatActivity(_ chats: [RemoteRosterChat]) -> String? {
  var newest: String?
  for index in chats.indices {
    guard let at = chats[index].lastActivityAt else { continue }
    if let current = newest {
      if at > current { newest = at }
    } else {
      newest = at
    }
  }
  return newest
}

private final class RosterProjectIndexCache: @unchecked Sendable {
  static let shared = RosterProjectIndexCache()

  private let lock = NSLock()
  private var buckets: [String: [RosterProjectIndex]] = [:]
  private var lruHead: RosterProjectIndex?
  private var lruTail: RosterProjectIndex?
  private var totalEntries: Int = 0
  private var totalCachedChats: Int = 0
  private var purgeGeneration: UInt64 = 0
  /// Sized for a 200-project, 4-machine hub working set without rotation
  /// thrashing while strictly capping retained `[RemoteRosterChat]` arrays by
  /// entry count, per-project slot count, and total cached chats.
  private let maxEntries = 256
  private let maxSlotsPerProject = 4
  private let maxCachedChats = 32_000

  func removeAll() {
    lock.lock()
    purgeGeneration &+= 1
    var node = lruHead
    while let current = node {
      let next = current.next
      current.prev = nil
      current.next = nil
      current.inCache = false
      node = next
    }
    lruHead = nil
    lruTail = nil
    buckets.removeAll(keepingCapacity: false)
    totalEntries = 0
    totalCachedChats = 0
    lock.unlock()
  }

  func newestActivities(for projects: [RemoteRosterProject]) -> [String?] {
    var results = Array<String?>(repeating: nil, count: projects.count)
    var misses: [Int] = []

    lock.lock()
    let capturedGeneration = purgeGeneration
    for index in projects.indices {
      if projects[index].chats.isEmpty { continue }
      let projectId = projects[index].projectId
      if let hit = findLocked(projectId: projectId, chats: projects[index].chats) {
        results[index] = hit.newestActivity
      } else {
        misses.append(index)
      }
    }
    lock.unlock()

    guard !misses.isEmpty else { return results }
    var built: [RosterProjectIndex] = []
    built.reserveCapacity(misses.count)
    for index in misses {
      let chats = projects[index].chats
      let newest = computeNewestChatActivity(chats)
      results[index] = newest
      built.append(RosterProjectIndex(
        projectId: projects[index].projectId,
        chats: chats,
        newestActivity: newest
      ))
    }

    lock.lock()
    // Anti-resurrection: drop writes if `removeAll()` ran while computing.
    if purgeGeneration == capturedGeneration {
      for entry in built {
        insertLocked(entry)
      }
    }
    lock.unlock()
    return results
  }

  func sortedIndices(for projects: [RemoteRosterProject]) -> [RosterProjectSortedIndex?] {
    var results = Array<RosterProjectSortedIndex?>(repeating: nil, count: projects.count)
    var existingNeedingSort: [(index: Int, entry: RosterProjectIndex)] = []
    var fullMisses: [Int] = []

    lock.lock()
    let capturedGeneration = purgeGeneration
    for index in projects.indices {
      if projects[index].chats.isEmpty { continue }
      let projectId = projects[index].projectId
      if let hit = findLocked(projectId: projectId, chats: projects[index].chats) {
        if let sorted = hit.sortedIndex {
          results[index] = sorted
        } else {
          existingNeedingSort.append((index: index, entry: hit))
        }
      } else {
        fullMisses.append(index)
      }
    }
    lock.unlock()

    if existingNeedingSort.isEmpty && fullMisses.isEmpty { return results }

    var attachedSorts: [(entry: RosterProjectIndex, sorted: RosterProjectSortedIndex)] = []
    attachedSorts.reserveCapacity(existingNeedingSort.count)
    for item in existingNeedingSort {
      let sorted = RosterProjectSortedIndex(chats: projects[item.index].chats)
      results[item.index] = sorted
      attachedSorts.append((entry: item.entry, sorted: sorted))
    }

    var built: [RosterProjectIndex] = []
    built.reserveCapacity(fullMisses.count)
    for index in fullMisses {
      let chats = projects[index].chats
      let newest = computeNewestChatActivity(chats)
      let sorted = RosterProjectSortedIndex(chats: chats)
      results[index] = sorted
      built.append(RosterProjectIndex(
        projectId: projects[index].projectId,
        chats: chats,
        newestActivity: newest,
        sortedIndex: sorted
      ))
    }

    lock.lock()
    // Anti-resurrection: drop writes if `removeAll()` ran while computing.
    if purgeGeneration == capturedGeneration {
      for item in attachedSorts where item.entry.inCache {
        item.entry.sortedIndex = item.sorted
      }
      for entry in built {
        insertLocked(entry)
      }
    }
    lock.unlock()
    return results
  }

  private func findLocked(projectId: String, chats: [RemoteRosterChat]) -> RosterProjectIndex? {
    guard var bucket = buckets[projectId] else { return nil }
    for idx in bucket.indices where bucket[idx].matches(chats) {
      let entry = bucket[idx]
      if idx != bucket.count - 1 {
        bucket.remove(at: idx)
        bucket.append(entry)
        buckets[projectId] = bucket
      }
      touchLocked(entry)
      return entry
    }
    return nil
  }

  private func insertLocked(_ entry: RosterProjectIndex) {
    // Skip oversized single-project snapshots that cannot fit in the chat budget
    // so one huge roster never wipes the working set.
    guard entry.chats.count <= maxCachedChats else { return }

    var bucket = buckets[entry.projectId] ?? []
    if let existingIndex = bucket.firstIndex(where: { $0.matches(entry.chats) }) {
      let existing = bucket[existingIndex]
      if entry.sortedIndex == nil, let existingSort = existing.sortedIndex {
        entry.sortedIndex = existingSort
      }
      unlinkLocked(existing)
      bucket.remove(at: existingIndex)
    } else if bucket.count >= maxSlotsPerProject {
      let evicted = bucket.removeFirst()
      unlinkLocked(evicted)
    }
    bucket.append(entry)
    buckets[entry.projectId] = bucket
    appendToTailLocked(entry)

    while totalEntries > maxEntries || totalCachedChats > maxCachedChats {
      guard let oldest = lruHead, oldest !== entry else { break }
      unlinkLocked(oldest)
      removeFromBucketLocked(oldest)
    }
  }

  private func appendToTailLocked(_ entry: RosterProjectIndex) {
    entry.prev = lruTail
    entry.next = nil
    if let tail = lruTail {
      tail.next = entry
    } else {
      lruHead = entry
    }
    lruTail = entry
    entry.inCache = true
    totalEntries += 1
    totalCachedChats += entry.chats.count
  }

  private func touchLocked(_ entry: RosterProjectIndex) {
    guard entry.inCache, lruTail !== entry else { return }
    let prev = entry.prev
    let next = entry.next
    if let prev {
      prev.next = next
    } else {
      lruHead = next
    }
    next?.prev = prev
    entry.prev = lruTail
    entry.next = nil
    lruTail?.next = entry
    lruTail = entry
  }

  private func unlinkLocked(_ entry: RosterProjectIndex) {
    guard entry.inCache else { return }
    let prev = entry.prev
    let next = entry.next
    if let prev {
      prev.next = next
    } else {
      lruHead = next
    }
    if let next {
      next.prev = prev
    } else {
      lruTail = prev
    }
    entry.prev = nil
    entry.next = nil
    entry.inCache = false
    totalEntries -= 1
    totalCachedChats -= entry.chats.count
  }

  private func removeFromBucketLocked(_ entry: RosterProjectIndex) {
    guard var bucket = buckets[entry.projectId] else { return }
    if let idx = bucket.firstIndex(where: { $0 === entry }) {
      bucket.remove(at: idx)
      if bucket.isEmpty {
        buckets.removeValue(forKey: entry.projectId)
      } else {
        buckets[entry.projectId] = bucket
      }
    }
  }
}

/// True when `next` differs from `previous` at most in its chats' live meta
/// (`RosterChatLiveMeta`), their lifecycle times, and the order of chats that
/// work now: the same projects with the same heads, the same chats with the
/// same structural fields, and every list that sorts them (the Hub and the Duo
/// by `lastActivityAt`, Work by lifecycle time) still in the same order.
///
/// Two working chats that pass each other are not a new order. Each message
/// makes its chat the newest, so with two of them at work every delta would
/// be one, and rows that swap places several times a second are noise. The
/// rows take their order from the next structural change.
///
/// When `changedProjectIds` is given only those projects are compared
/// structurally: a delta leaves the rest as they were.
func rosterChangeIsLiveMetaOnly(
  previous: [RemoteRosterProject],
  next: [RemoteRosterProject],
  changedProjectIds: Set<String>? = nil
) -> Bool {
  guard previous.count == next.count else { return false }

  var sameProjectOrder = true
  for index in previous.indices {
    if previous[index].projectId != next[index].projectId {
      sameProjectOrder = false
      break
    }
  }

  var changes: [RosterChatChange] = []
  var chatCount = 0

  func diffProject(_ old: RemoteRosterProject, _ new: RemoteRosterProject, base: Int) -> Bool {
    if let changedProjectIds, !changedProjectIds.contains(new.projectId) { return true }
    guard old != new else { return true }
    var oldHead = old
    var newHead = new
    oldHead.chats = []
    newHead.chats = []
    guard oldHead == newHead, old.chats.count == new.chats.count else { return false }

    var sameChatOrder = true
    for index in old.chats.indices {
      if old.chats[index].id != new.chats[index].id {
        sameChatOrder = false
        break
      }
    }
    if sameChatOrder {
      for index in old.chats.indices where old.chats[index] != new.chats[index] {
        guard old.chats[index].withoutLiveMeta == new.chats[index].withoutLiveMeta else { return false }
        changes.append(RosterChatChange(offset: base + index, old: old.chats[index], new: new.chats[index]))
      }
      return true
    }

    guard let chats = rosterPairsInOrder(old.chats, new.chats, isWorking: { $0.status == .running }) else {
      return false
    }
    for (index, pair) in chats.enumerated() where pair.old != pair.new {
      guard pair.old.withoutLiveMeta == pair.new.withoutLiveMeta else { return false }
      changes.append(RosterChatChange(offset: base + index, old: pair.old, new: pair.new))
    }
    return true
  }

  if sameProjectOrder {
    for index in previous.indices {
      let base = chatCount
      chatCount += previous[index].chats.count
      guard diffProject(previous[index], next[index], base: base) else { return false }
    }
  } else {
    guard let projects = rosterPairsInOrder(
      previous, next, isWorking: { project in
        for index in project.chats.indices where project.chats[index].status == .running { return true }
        return false
      }
    ) else { return false }
    for (old, new) in projects {
      let base = chatCount
      chatCount += old.chats.count
      guard diffProject(old, new, base: base) else { return false }
    }
  }

  guard !changes.isEmpty else { return true }

  if chatCount <= 64 {
    return rosterTimeOrderHoldsDirect(previous: previous, next: next, chatCount: chatCount, changes: changes, useLifecycle: false)
      && rosterTimeOrderHoldsDirect(previous: previous, next: next, chatCount: chatCount, changes: changes, useLifecycle: true)
  }

  let sortedIndices = RosterProjectIndexCache.shared.sortedIndices(for: previous)
  guard rosterTimeOrderHoldsIndexed(
    previous: previous,
    next: next,
    sortedIndices: sortedIndices,
    chatCount: chatCount,
    changes: changes,
    useLifecycle: false
  ) else { return false }

  let needsLifecyclePass = changes.contains { $0.old.lifecycleUpdatedAt != nil || $0.new.lifecycleUpdatedAt != nil }
    || sortedIndices.contains { $0?.sortedByLifecycle != nil }
  guard needsLifecyclePass else { return true }

  return rosterTimeOrderHoldsIndexed(
    previous: previous,
    next: next,
    sortedIndices: sortedIndices,
    chatCount: chatCount,
    changes: changes,
    useLifecycle: true
  )
}

/// The items of both lists paired by id, in the order of `previous`. Nil when
/// an item came or went, or moved past one that is not working.
private func rosterPairsInOrder<Item: Identifiable>(
  _ previous: [Item],
  _ next: [Item],
  isWorking: (Item) -> Bool
) -> [(old: Item, new: Item)]? where Item.ID == String {
  guard previous.count == next.count else { return nil }
  if zip(previous, next).allSatisfy({ $0.id == $1.id }) {
    return zip(previous, next).map { (old: $0, new: $1) }
  }
  // The order holds when each item keeps its number of resting items before it.
  var places: [String: (index: Int, restingBefore: Int)] = [:]
  places.reserveCapacity(next.count)
  var resting = 0
  for (index, item) in next.enumerated() {
    guard places.updateValue((index, resting), forKey: item.id) == nil else { return nil }
    if !isWorking(item) { resting += 1 }
  }
  var pairs: [(old: Item, new: Item)] = []
  pairs.reserveCapacity(previous.count)
  resting = 0
  for item in previous {
    guard let place = places.removeValue(forKey: item.id), place.restingBefore == resting else { return nil }
    pairs.append((old: item, new: next[place.index]))
    if !isWorking(item) { resting += 1 }
  }
  return pairs
}

private struct RosterTimeMove {
  let offset: Int
  let working: Bool
  let from: String
  let to: String
}

private let rosterTimePairwiseLimit = 24

@inline(__always)
private func rosterTimeIsBefore(_ lhs: String, _ lhsOffset: Int, _ rhs: String, _ rhsOffset: Int) -> Bool {
  lhs != rhs ? lhs > rhs : lhsOffset < rhsOffset
}

private func rosterBuildTimeMoves(
  changes: [RosterChatChange],
  useLifecycle: Bool
) -> [RosterTimeMove] {
  var moves: [RosterTimeMove] = []
  moves.reserveCapacity(changes.count)
  for change in changes {
    let from = useLifecycle
      ? (change.old.lifecycleUpdatedAt ?? change.old.lastActivityAt ?? "")
      : (change.old.lastActivityAt ?? "")
    let to = useLifecycle
      ? (change.new.lifecycleUpdatedAt ?? change.new.lastActivityAt ?? "")
      : (change.new.lastActivityAt ?? "")
    guard from != to else { continue }
    moves.append(RosterTimeMove(offset: change.offset, working: change.new.status == .running, from: from, to: to))
  }
  return moves
}

private func rosterShouldUsePairwiseTimeCheck(moveCount: Int, chatCount: Int) -> Bool {
  let projectedPairs = (moveCount * (moveCount - 1)) / 2 + moveCount * max(0, chatCount - moveCount)
  return moveCount <= 4
    || (moveCount <= rosterTimePairwiseLimit && projectedPairs <= max(chatCount * 4, 1_024))
}

/// Checks pairwise consistency among `moves` themselves and returns their
/// `[oldest, newest]` time bounds, or `nil` when two moved chats swapped
/// across a resting chat.
private func rosterMovesTimeRange(_ moves: [RosterTimeMove]) -> (oldest: String, newest: String)? {
  guard let first = moves.first else { return nil }
  var oldest = first.from
  var newest = first.from
  for index in moves.indices {
    let move = moves[index]
    if move.from < oldest { oldest = move.from }
    if move.to < oldest { oldest = move.to }
    if move.from > newest { newest = move.from }
    if move.to > newest { newest = move.to }
    for otherIndex in (index + 1)..<moves.count {
      let other = moves[otherIndex]
      if move.working && other.working { continue }
      guard rosterTimeIsBefore(move.from, move.offset, other.from, other.offset)
        == rosterTimeIsBefore(move.to, move.offset, other.to, other.offset)
      else { return nil }
    }
  }
  return (oldest, newest)
}

/// Direct zero-copy scan for tiny rosters (`chatCount <= 64`).
private func rosterTimeOrderHoldsDirect(
  previous: [RemoteRosterProject],
  next: [RemoteRosterProject],
  chatCount: Int,
  changes: [RosterChatChange],
  useLifecycle: Bool
) -> Bool {
  let moves = rosterBuildTimeMoves(changes: changes, useLifecycle: useLifecycle)
  guard !moves.isEmpty else { return true }

  guard rosterShouldUsePairwiseTimeCheck(moveCount: moves.count, chatCount: chatCount) else {
    let time: (RemoteRosterChat) -> String = useLifecycle
      ? { $0.lifecycleUpdatedAt ?? $0.lastActivityAt ?? "" }
      : { $0.lastActivityAt ?? "" }
    return rosterPairsInOrder(
      rosterChatsNewestFirst(previous, time: time),
      rosterChatsNewestFirst(next, time: time),
      isWorking: { $0.status == .running }
    ) != nil
  }

  guard let range = rosterMovesTimeRange(moves) else { return false }

  var cursor = 0
  var offset = -1
  for projectIndex in previous.indices {
    let chats = previous[projectIndex].chats
    for chatIndex in chats.indices {
      offset += 1
      if cursor < moves.count, moves[cursor].offset == offset {
        cursor += 1
        continue
      }
      let at = useLifecycle
        ? (chats[chatIndex].lifecycleUpdatedAt ?? chats[chatIndex].lastActivityAt ?? "")
        : (chats[chatIndex].lastActivityAt ?? "")
      guard at >= range.oldest, at <= range.newest else { continue }
      let working = chats[chatIndex].status == .running
      for move in moves where !(move.working && working) {
        guard rosterTimeIsBefore(move.from, move.offset, at, offset)
          == rosterTimeIsBefore(move.to, move.offset, at, offset)
        else { return false }
      }
    }
  }
  return true
}

/// Binary-search check over cached per-project sorted timestamp indices so
/// checking a 50-project × 100-chat roster inspects only entries inside
/// `[oldest, newest]` instead of scanning all 5,000 chats.
private func rosterTimeOrderHoldsIndexed(
  previous: [RemoteRosterProject],
  next: [RemoteRosterProject],
  sortedIndices: [RosterProjectSortedIndex?],
  chatCount: Int,
  changes: [RosterChatChange],
  useLifecycle: Bool
) -> Bool {
  let moves = rosterBuildTimeMoves(changes: changes, useLifecycle: useLifecycle)
  guard !moves.isEmpty else { return true }

  guard rosterShouldUsePairwiseTimeCheck(moveCount: moves.count, chatCount: chatCount) else {
    let time: (RemoteRosterChat) -> String = useLifecycle
      ? { $0.lifecycleUpdatedAt ?? $0.lastActivityAt ?? "" }
      : { $0.lastActivityAt ?? "" }
    return rosterPairsInOrder(
      rosterChatsNewestFirst(previous, time: time),
      rosterChatsNewestFirst(next, time: time),
      isWorking: { $0.status == .running }
    ) != nil
  }

  guard let range = rosterMovesTimeRange(moves) else { return false }
  let oldest = range.oldest
  let newest = range.newest

  var base = 0
  for projectIndex in previous.indices {
    let projectChatCount = previous[projectIndex].chats.count
    defer { base += projectChatCount }
    guard let index = sortedIndices[projectIndex] else { continue }
    let entries = useLifecycle ? (index.sortedByLifecycle ?? index.sortedByActivity) : index.sortedByActivity
    guard let first = entries.first, let last = entries.last, last.time >= oldest, first.time <= newest else {
      continue
    }

    var lo = 0
    var hi = entries.count
    while lo < hi {
      let mid = lo + (hi - lo) / 2
      if entries[mid].time < oldest {
        lo = mid + 1
      } else {
        hi = mid
      }
    }

    var idx = lo
    while idx < entries.count {
      let entry = entries[idx]
      if entry.time > newest { break }
      idx += 1
      let offset = base + entry.localOffset
      var isMoved = false
      for move in moves where move.offset == offset {
        isMoved = true
        break
      }
      if isMoved { continue }
      for move in moves where !(move.working && entry.working) {
        guard rosterTimeIsBefore(move.from, move.offset, entry.time, offset)
          == rosterTimeIsBefore(move.to, move.offset, entry.time, offset)
        else { return false }
      }
    }
  }
  return true
}

private func rosterChatsNewestFirst(
  _ projects: [RemoteRosterProject],
  time: (RemoteRosterChat) -> String
) -> [RemoteRosterChat] {
  projects.flatMap(\.chats).enumerated()
    .map { (offset: $0.offset, at: time($0.element), chat: $0.element) }
    .sorted { $0.at != $1.at ? $0.at > $1.at : $0.offset < $1.offset }
    .map(\.chat)
}
