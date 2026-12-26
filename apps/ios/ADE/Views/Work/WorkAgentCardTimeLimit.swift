import SwiftUI

/// How long the agent itself waits for an answer (`providerMetadata.timeLimit`):
/// an Antigravity subagent gives up after 60 s. It only draws the time; the
/// host closes the card when the agent says that it stopped waiting. Desktop
/// parity: `shared/pendingInputTimeLimit.ts`.
struct WorkAgentCardTimeLimit: Hashable {
  /// On the host's clock, never the phone's.
  let askedAt: Date
  let waits: TimeInterval
  /// The card asks to run a command, so the timed-out words can say so.
  let runsCommand: Bool

  /// The last part of the wait, in the warning color.
  static let ending: TimeInterval = 15

  @MainActor
  func remaining(sessionId: String) -> TimeInterval {
    let hostNow = Date().addingTimeInterval(-WorkHostClock.shared.offset(sessionId: sessionId))
    return min(waits, max(0, waits - hostNow.timeIntervalSince(askedAt)))
  }
}

func workReadAgentCardTimeLimit(_ metadata: [String: Any]) -> WorkAgentCardTimeLimit? {
  guard let limit = metadata["timeLimit"] as? [String: Any],
        let askedAtMs = (limit["askedAtMs"] as? NSNumber)?.doubleValue,
        let waitsMs = (limit["waitsMs"] as? NSNumber)?.doubleValue, waitsMs > 0
  else { return nil }
  let input = metadata["input"] as? [String: Any]
  return WorkAgentCardTimeLimit(
    askedAt: Date(timeIntervalSince1970: askedAtMs / 1000),
    waits: waitsMs / 1000,
    runsCommand: metadata["command"] != nil
      || ["command", "cmd", "CommandLine"].contains { optionalString(input?[$0]) != nil }
  )
}

/// What time it is on the computer a chat runs on. Its clock and the phone's
/// can be minutes apart. Every stamp the host sends is already in the past when
/// it arrives, so the smallest difference seen is the nearest to the truth.
/// Either clock can be set while the app is open, so an estimate that nothing
/// confirmed for a while gives way to the next stamp.
/// Desktop parity: `hostClock.ts`.
@MainActor
@Observable
final class WorkHostClock {
  static let shared = WorkHostClock()
  private static let goodFor: TimeInterval = 5 * 60
  private var offsets: [String: TimeInterval] = [:]
  /// When each estimate was last confirmed, on a clock nobody sets.
  @ObservationIgnored private var seenAt: [String: TimeInterval] = [:]

  func note(sessionId: String, hostTime: String?) {
    guard let host = workParsedDate(hostTime) else { return }
    let offset = Date().timeIntervalSince(host)
    let now = ProcessInfo.processInfo.systemUptime
    if let known = offsets[sessionId] {
      // A smaller change is not worth drawing a card again.
      if abs(known - offset) < 0.25 {
        seenAt[sessionId] = now
        return
      }
      if offset > known, now - (seenAt[sessionId] ?? 0) < Self.goodFor { return }
    }
    offsets[sessionId] = offset
    seenAt[sessionId] = now
  }

  /// How far the phone's clock is ahead of the host's. 0 until the host said its time.
  func offset(sessionId: String) -> TimeInterval { offsets[sessionId] ?? 0 }
}

/// Restarts a card's clock: another card, the app back in front, or the host's
/// time learned after a card from saved history was drawn.
struct WorkCardClockKey: Equatable {
  var itemId = ""
  var scenePhase: ScenePhase?
  let hostOffset: TimeInterval
}

/// Timed-out cards the person closed on this phone with Dismiss or Ask to
/// retry. The host closed them already: their receipt says "Timed out" on
/// every device.
@MainActor
@Observable
final class WorkTimedOutCards {
  static let shared = WorkTimedOutCards()
  private var closed: Set<String> = []

  private func key(_ sessionId: String, _ itemId: String) -> String { "\(sessionId)\u{0}\(itemId)" }
  func isClosed(sessionId: String, itemId: String) -> Bool { closed.contains(key(sessionId, itemId)) }
  func close(sessionId: String, itemId: String) { closed.insert(key(sessionId, itemId)) }
  func reopen(sessionId: String, itemId: String) { closed.remove(key(sessionId, itemId)) }
}

/// Which closed cards still say "Timed out" above the composer, in order. One
/// leaves with the person's next message, with the end of its turn, and with
/// its subagent's next question. Shared by `deriveWorkPendingInputQueue` and
/// the incremental fold. Desktop parity: `derivePendingInputRequests`.
struct WorkTimedOutCardFold {
  /// Open cards with a time limit, and the subagent that asked.
  private var askers: [String: String] = [:]
  private(set) var itemIds: [String] = []

  mutating func consume(_ envelope: WorkChatEnvelope) {
    switch envelope.event {
    case .approvalRequest(_, let detail, let itemId, _):
      guard detail?.contains("\"timeLimit\"") == true, let subagent = workPendingSubagent(detail: detail) else { return }
      itemIds.removeAll { $0 == itemId || askers[$0] == subagent.key }
      askers[itemId] = subagent.key
    case .pendingInputResolved(let itemId, let resolution, _):
      if resolution == "timed_out", askers[itemId] != nil, !itemIds.contains(itemId) { itemIds.append(itemId) }
    case .userMessage:
      // Another agent's message (`sentBy`) is not the person's either.
      if !envelope.userMessageWrittenByAde, !envelope.userMessageFromSideChat, envelope.userMessageProvenance == nil {
        itemIds.removeAll()
      }
    case .status(let turnStatus, _, _):
      if turnStatus == "started", envelope.statusSilentTurn != true { itemIds.removeAll() }
    case .done:
      itemIds.removeAll()
    default:
      break
    }
  }
}

/// The rest of the wait as a thin line along the card's top edge. It runs out
/// smoothly, and turns to the warning color once, for the last 15 seconds.
struct WorkAgentCardTimeLine: View {
  let limit: WorkAgentCardTimeLimit
  let sessionId: String
  let ending: Bool
  let accent: Color

  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var scenePhase
  @State private var fraction: CGFloat?

  var body: some View {
    Rectangle()
      .fill(ending ? ADEColor.warningText : accent)
      .animation(.easeInOut(duration: 0.4), value: ending)
      .frame(height: 2)
      .scaleEffect(x: reduceMotion ? 1 : fraction ?? 1, anchor: .leading)
      .opacity(fraction == nil ? 0 : 1)
      .allowsHitTesting(false)
      .accessibilityHidden(true)
      // Back from the background, a finished animation would show the end of the wait.
      .task(id: WorkCardClockKey(scenePhase: scenePhase, hostOffset: WorkHostClock.shared.offset(sessionId: sessionId))) {
        let remaining = limit.remaining(sessionId: sessionId)
        var still = Transaction()
        still.disablesAnimations = true
        withTransaction(still) { fraction = CGFloat(remaining / limit.waits) }
        await Task.yield()
        withAnimation(.linear(duration: remaining)) { fraction = 0 }
      }
  }
}

/// "Waits ~1 min", then "Expires in ~15 s". Both take their place from the
/// start, so the change moves nothing.
struct WorkAgentCardTimeNote: View {
  let limit: WorkAgentCardTimeLimit
  let ending: Bool

  var body: some View {
    HStack(spacing: 4) {
      Image(systemName: "clock")
        .font(.system(size: 11, weight: .medium))
        .accessibilityHidden(true)
      ZStack(alignment: .leading) {
        Text(WorkAgentCardLabels.timeWaits(limit.waits)).opacity(ending ? 0 : 1).accessibilityHidden(ending)
        Text(WorkAgentCardLabels.timeEnding).opacity(ending ? 1 : 0).accessibilityHidden(!ending)
      }
      .font(.caption2)
      .lineLimit(1)
      .fixedSize()
    }
    .foregroundStyle(ending ? ADEColor.warningText : ADEColor.textSecondary)
    .animation(.easeInOut(duration: 0.4), value: ending)
    .frame(minHeight: 44)
    .accessibilityElement(children: .combine)
  }
}

/// The message "Ask to retry" sends, as the person's own. Same words as
/// desktop's `askToRetryMessage`.
func workAskToRetryMessage(card: WorkAgentCardModel, subagentName: String?) -> String {
  var subject = ""
  if card.kind == .approve, let label = card.subjectLabel {
    let oneLine = label.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    let short = oneLine.count > 80 ? "\(oneLine.prefix(77))…" : oneLine
    if !short.isEmpty { subject = " (\(workRedactCommandLine(short)))" }
  }
  return "\(workTimedOutAsker(subagentName)) asked for permission\(subject), but the question timed out before I answered. Please request that permission again."
}

/// What happened while nobody answered: the line on a timed-out card.
func workStoppedWaitingText(limit: WorkAgentCardTimeLimit, subagentName: String?) -> String {
  WorkAgentCardLabels.stoppedWaiting(
    workTimedOutAsker(subagentName),
    limit.waits,
    limit.runsCommand ? WorkAgentCardLabels.withoutCommand : WorkAgentCardLabels.withoutAnswer
  )
}

private func workTimedOutAsker(_ subagentName: String?) -> String {
  let name = (subagentName ?? "").split(whereSeparator: \.isWhitespace).joined(separator: " ")
  if name.isEmpty || name == "Subagent" { return "The subagent" }
  return name.count > 40 ? "\(name.prefix(39))…" : name
}
