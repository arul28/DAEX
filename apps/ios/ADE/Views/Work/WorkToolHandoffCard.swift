import OSLog
import SwiftUI

// A person's hold on one of the chat's tools, in the chat (`tool_handoff`,
// also `browser_login_handoff`): the phone's side of the desktop's
// `ToolHandoffCard`. The hold lives on the brain that runs the chat
// (`shared/types/toolHolds.ts`); Take over and Done — hand back go there as
// `workTools.takeOver` / `workTools.handBack`. While it is held, the brain
// refuses the agent's actions on the tool, for every provider. Nothing here
// polls: the card's own re-emits carry every change.

private let toolHoldLog = Logger(subsystem: "com.ade.ios", category: "tool-hold")

/// What a card says about its hold (`AdeCardToolHold`), or nil for any other card.
struct WorkToolHoldFacts: Hashable {
  let holdId: String
  /// `browser`, `screen`, `ios` or `android`.
  let kind: String
  /// `person` (someone pressed Take over) or `agent` (it handed the tool over).
  let origin: String
  /// `waiting` (the agent asks), `held` (the person has it) or `ended`.
  let phase: String
  let reason: String?
  let laneId: String?
  let startedAt: String?
  let takenAt: String?
  let endedBy: String?
  let note: String?
  /// A browser sign-in hand-off: its tab lives on the desktop, which hands it back.
  let isBrowserSignIn: Bool

  init?(_ raw: AgentChatAdeCardToolHold?) {
    guard let raw, let holdId = nonEmptyTrimmed(raw.holdId),
          let kind = nonEmptyTrimmed(raw.kind), ["browser", "screen", "ios", "android"].contains(kind) else { return nil }
    self.holdId = holdId
    self.kind = kind
    origin = raw.origin == "agent" ? "agent" : "person"
    let phase = raw.phase ?? ""
    self.phase = ["waiting", "held", "ended"].contains(phase) ? phase : "ended"
    reason = nonEmptyTrimmed(raw.reason)
    laneId = nonEmptyTrimmed(raw.laneId)
    startedAt = nonEmptyTrimmed(raw.startedAt)
    takenAt = nonEmptyTrimmed(raw.takenAt)
    endedBy = nonEmptyTrimmed(raw.endedBy)
    note = nonEmptyTrimmed(raw.note)
    isBrowserSignIn = nonEmptyTrimmed(raw.tabId) != nil
  }

  /// The tool in plain words (`toolHoldNoun`).
  var noun: String {
    switch kind {
    case "browser": return "browser"
    case "ios": return "iOS Simulator"
    case "android": return "Android emulator"
    default: return "screen"
    }
  }

  /// The noun at the start of a line: "iOS Simulator" keeps its lowercase i.
  var title: String {
    noun.hasPrefix("iOS") ? noun : noun.prefix(1).uppercased() + noun.dropFirst()
  }

  var symbol: String {
    switch kind {
    case "browser": return "globe"
    case "ios": return "iphone"
    case "android": return "smartphone"
    default: return "desktopcomputer"
    }
  }
}

/// The phone's presses on holds, by hold: a second tap never sends twice, and
/// the answer shows until the card's own re-emit catches up.
@MainActor
final class WorkToolHoldRuns: ObservableObject {
  static let shared = WorkToolHoldRuns()

  enum Run: Equatable {
    case working
    case taken
    case handedBack
    case failed(String)
  }

  @Published private(set) var runs: [String: Run] = [:]
  /// Holds a card says are live that the chat's brain no longer has (it restarted, or they ended unseen).
  @Published private(set) var gone: Set<String> = []
  private var checked: Set<String> = []

  /// One read of the chat's brain for a card that says its hold is live: a
  /// hold it no longer has is over, so the card never offers Take over on it.
  func checkStillOpen(_ facts: WorkToolHoldFacts, sessionId: String) async {
    guard facts.phase != "ended", !facts.isBrowserSignIn, !sessionId.isEmpty,
          !checked.contains(facts.holdId), let sync = SyncService.shared else { return }
    checked.insert(facts.holdId)
    guard let open = await sync.openChatToolHoldIds(chatSessionId: sessionId) else {
      // Unreadable now: the card keeps what it says, and the next open reads again.
      checked.remove(facts.holdId)
      return
    }
    if !open.contains(facts.holdId) { gone.insert(facts.holdId) }
  }

  func takeOver(_ facts: WorkToolHoldFacts, sessionId: String) async {
    guard runs[facts.holdId] != .working, let sync = SyncService.shared else { return }
    runs[facts.holdId] = .working
    do {
      try await sync.takeOverChatTool(chatSessionId: sessionId, kind: facts.kind, laneId: facts.laneId)
      runs[facts.holdId] = .taken
      ADEHaptics.success()
    } catch {
      toolHoldLog.notice("tool_hold take_over failed error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
      runs[facts.holdId] = .failed("\(Brand.name) couldn't take it over: \(error.localizedDescription)")
      ADEHaptics.error()
    }
  }

  func handBack(_ facts: WorkToolHoldFacts, sessionId: String, note: String) async {
    guard runs[facts.holdId] != .working, let sync = SyncService.shared else { return }
    runs[facts.holdId] = .working
    do {
      try await sync.handBackChatTool(chatSessionId: sessionId, kind: facts.kind, note: nonEmptyTrimmed(note))
      runs[facts.holdId] = .handedBack
      ADEHaptics.success()
    } catch {
      toolHoldLog.notice("tool_hold hand_back failed error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
      runs[facts.holdId] = .failed("\(Brand.name) couldn't hand it back: \(error.localizedDescription)")
      ADEHaptics.error()
    }
  }
}

struct WorkToolHandoffCard: View {
  let card: WorkAdeCardModel
  let sessionId: String
  /// False where the phone can't reach the chat's machine (a cross-project quick look).
  var canAct: Bool = true
  @ObservedObject private var runs = WorkToolHoldRuns.shared
  @State private var note = ""

  private let amber = Color(red: 245.0 / 255.0, green: 158.0 / 255.0, blue: 11.0 / 255.0)

  var body: some View {
    if let facts = card.toolHold {
      content(facts)
        .task(id: facts.holdId) {
          if !card.isTerminal { await runs.checkStillOpen(facts, sessionId: sessionId) }
        }
    } else {
      Text(card.fallbackText)
        .font(.system(size: 12.5))
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  /// The phase after this phone's own press, until the card says so itself.
  private func phase(_ facts: WorkToolHoldFacts) -> String {
    if runs.gone.contains(facts.holdId) { return "ended" }
    switch runs.runs[facts.holdId] {
    case .taken? where facts.phase == "waiting": return "held"
    case .handedBack?: return "ended"
    default: return facts.phase
    }
  }

  private func tint(_ phase: String) -> Color {
    phase == "waiting" ? amber : ADEColor.accent
  }

  @ViewBuilder
  private func content(_ facts: WorkToolHoldFacts) -> some View {
    switch phase(facts) {
    case "ended": receipt(facts)
    case "waiting": waiting(facts)
    default: held(facts)
    }
  }

  /// Ended: one line in the transcript — what came back, how long the person had it, their note.
  private func receipt(_ facts: WorkToolHoldFacts) -> some View {
    let noun = facts.title
    // A hold the brain no longer has went back without anyone pressing Done.
    let endedBy = runs.gone.contains(facts.holdId) ? "released" : facts.endedBy
    let timedOut = endedBy == "timeout"
    let what = timedOut
      ? "\(noun) went back to the agent: nobody handed it back"
      : endedBy == "released" ? "\(noun) is the agent's again" : "\(noun) handed back to the agent"
    return HStack(alignment: .firstTextBaseline, spacing: 6) {
      Image(systemName: timedOut ? facts.symbol : "checkmark.circle.fill")
        .font(.system(size: 12, weight: .semibold))
        .foregroundStyle(timedOut ? amber.opacity(0.85) : ADEColor.success.opacity(0.85))
      Text(what)
        .font(.system(size: 12.5))
        .foregroundStyle(ADEColor.textSecondary)
        .layoutPriority(1)
      if let ms = card.durationMs {
        Text(elapsedText(seconds: ms / 1000))
          .font(.system(size: 11, design: .monospaced).monospacedDigit())
          .foregroundStyle(ADEColor.textMuted)
      }
      if let note = facts.note {
        Text("“\(note)”")
          .font(.system(size: 12).italic())
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(1)
          .truncationMode(.tail)
      }
    }
    .accessibilityElement(children: .combine)
  }

  /// Waiting: the agent's ask is the headline, Take over sits beside it.
  private func waiting(_ facts: WorkToolHoldFacts) -> some View {
    let working = runs.runs[facts.holdId] == .working
    let canPress = canAct && !facts.isBrowserSignIn && !sessionId.isEmpty
    return VStack(alignment: .leading, spacing: 6) {
      HStack(alignment: .center, spacing: 10) {
        Image(systemName: facts.symbol)
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(amber)
          .frame(width: 32, height: 32)
          .background(amber.opacity(0.14), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        VStack(alignment: .leading, spacing: 2) {
          HStack(spacing: 5) {
            Circle().fill(amber).frame(width: 5, height: 5)
            Text("Needs you on the \(facts.noun)")
              .font(.system(size: 11, weight: .medium))
              .foregroundStyle(amber)
              .lineLimit(1)
            if let since = facts.startedAt, let start = workActivityTimestamp(since) {
              TimelineView(.periodic(from: .now, by: 1)) { context in
                Text(elapsedText(from: start, to: context.date))
                  .font(.system(size: 11, design: .monospaced).monospacedDigit())
                  .foregroundStyle(ADEColor.textMuted)
              }
            }
          }
          Text(facts.reason ?? card.title)
            .font(.system(size: 14, weight: .semibold))
            .foregroundStyle(ADEColor.textPrimary)
            .fixedSize(horizontal: false, vertical: true)
        }
        Spacer(minLength: 0)
        if canPress {
          Button {
            Task { await runs.takeOver(facts, sessionId: sessionId) }
          } label: {
            Label(working ? "Taking…" : "Take over", systemImage: "hand.raised.fill")
              .font(.system(size: 13, weight: .semibold))
              .foregroundStyle(.black)
              .padding(.horizontal, 11)
              .padding(.vertical, 8)
              .background(amber, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
          }
          .buttonStyle(.plain)
          .disabled(working)
          .accessibilityHint("Opens the live \(facts.noun). The agent stays paused until you hand it back.")
        }
      }
      failure(facts)
    }
    .padding(.vertical, 9)
    .padding(.horizontal, 10)
    .background(amber.opacity(0.07), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(amber.opacity(0.35), lineWidth: 1))
    .accessibilityElement(children: .contain)
  }

  /// Held: the person has it; their note and Done — hand back.
  private func held(_ facts: WorkToolHoldFacts) -> some View {
    let tone = tint("held")
    let working = runs.runs[facts.holdId] == .working
    return VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 6) {
        Text("You have control")
          .font(.system(size: 10.5, weight: .semibold))
          .foregroundStyle(tone)
          .padding(.horizontal, 7)
          .padding(.vertical, 3)
          .background(tone.opacity(0.14), in: Capsule(style: .continuous))
        Text(facts.title)
          .font(.system(size: 11))
          .foregroundStyle(ADEColor.textMuted)
        Spacer(minLength: 0)
        if let since = facts.takenAt ?? facts.startedAt, let start = workActivityTimestamp(since) {
          TimelineView(.periodic(from: .now, by: 1)) { context in
            Text(elapsedText(from: start, to: context.date))
              .font(.system(size: 11, design: .monospaced).monospacedDigit())
              .foregroundStyle(ADEColor.textMuted)
          }
        }
      }
      Text(card.title)
        .font(.system(size: 13.5, weight: .semibold))
        .foregroundStyle(ADEColor.textPrimary)
        .fixedSize(horizontal: false, vertical: true)
      Text(facts.isBrowserSignIn
        ? "Sign in on the computer's \(Brand.name) browser, then hand it back there."
        : "The agent can't touch the \(facts.noun) until you hand it back. Use it on the computer, then hand back here.")
        .font(.system(size: 12))
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
      failure(facts)
      if canAct && !facts.isBrowserSignIn && !sessionId.isEmpty {
        VStack(alignment: .leading, spacing: 6) {
          TextField("Note for the agent (optional)", text: $note)
            .font(.system(size: 12.5))
            .textFieldStyle(.roundedBorder)
            .submitLabel(.done)
            .onSubmit { Task { await runs.handBack(facts, sessionId: sessionId, note: note) } }
          pill(working ? "Handing back…" : "Done — hand back", systemImage: "hand.palm.facing.fill", tone: tone) {
            Task { await runs.handBack(facts, sessionId: sessionId, note: note) }
          }
          .disabled(working)
        }
      }
    }
    .padding(10)
    .background(tone.opacity(0.08), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(tone.opacity(0.55), lineWidth: 1.5))
    .accessibilityElement(children: .contain)
  }

  @ViewBuilder
  private func failure(_ facts: WorkToolHoldFacts) -> some View {
    if case .failed(let text)? = runs.runs[facts.holdId] {
      Text(text)
        .font(.system(size: 12))
        .foregroundStyle(ADEColor.warning)
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  private func pill(_ title: String, systemImage: String, tone: Color, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Label(title, systemImage: systemImage)
        .font(.system(size: 12.5, weight: .semibold))
        .foregroundStyle(tone)
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background(tone.opacity(0.14), in: Capsule(style: .continuous))
        .overlay(Capsule(style: .continuous).stroke(tone.opacity(0.4), lineWidth: 1))
    }
    .buttonStyle(.plain)
  }

  private func elapsedText(from start: Date, to now: Date) -> String {
    elapsedText(seconds: Int(now.timeIntervalSince(start)))
  }

  private func elapsedText(seconds: Int) -> String {
    let total = max(0, seconds)
    let hours = total / 3600
    let minutes = (total % 3600) / 60
    let seconds = total % 60
    return hours > 0
      ? String(format: "%d:%02d:%02d", hours, minutes, seconds)
      : String(format: "%d:%02d", minutes, seconds)
  }
}

extension SyncService {
  /// Take one of a chat's tools on the brain that runs the chat. Never queued:
  /// a take-over replayed later would stop an agent nobody is watching.
  @discardableResult
  func takeOverChatTool(
    chatSessionId: String,
    kind: String,
    laneId: String?,
    acquisitionId: String? = nil
  ) async throws -> WorkToolHoldReceipt? {
    var args: [String: Any] = ["chatSessionId": chatSessionId, "kind": kind]
    if let laneId { args["laneId"] = laneId }
    if let acquisitionId { args["acquisitionId"] = acquisitionId }
    let reply = try await sendToolHoldCommand("workTools.takeOver", chatSessionId: chatSessionId, args: args)
    guard let holdId = nonEmptyTrimmed(reply.hold?.holdId) else { return nil }
    return WorkToolHoldReceipt(holdId: holdId, acquisitionId: nonEmptyTrimmed(reply.hold?.acquisitionId))
  }

  /// Hand it back, with an optional one-line note for the agent.
  func handBackChatTool(
    chatSessionId: String, kind: String, note: String?, holdId: String? = nil, released: Bool = false
  ) async throws {
    var args: [String: Any] = ["chatSessionId": chatSessionId, "kind": kind]
    if let note { args["note"] = note }
    if let holdId { args["holdId"] = holdId }
    if released { args["released"] = true }
    _ = try await sendToolHoldCommand("workTools.handBack", chatSessionId: chatSessionId, args: args)
  }

  /// The hold ids open on the chat's brain now, or nil when it can't say (an older brain, no connection).
  func openChatToolHoldIds(chatSessionId: String) async -> Set<String>? {
    await openChatToolHolds(chatSessionId: chatSessionId).map { Set($0.compactMap { nonEmptyTrimmed($0.holdId) }) }
  }

  /// A lost reply may still mean the host committed the takeover. Never infer
  /// ownership from the chat alone, including on older hosts without attempt IDs.
  func releaseBrowserHold(_ attempt: BrowserToolHold, retryAfterDismissal: Bool) async throws {
    if !retryAfterDismissal { return try await releaseBrowserHoldOnce(attempt) }
    // This task can outlive the sheet. Give a dropped connection a chance to
    // recover without ever replaying the takeover or releasing by session alone.
    for delay in [1, 3, 8] {
      do {
        return try await releaseBrowserHoldOnce(attempt)
      } catch BrowserToolHoldReleaseError.unconfirmedHold {
        // The host answered definitively without an acquisition ID; retrying
        // cannot correlate ownership and must never release by session alone.
        throw BrowserToolHoldReleaseError.unconfirmedHold
      } catch is CancellationError {
        throw CancellationError()
      } catch {
        try await Task.sleep(for: .seconds(delay))
      }
    }
    try await releaseBrowserHoldOnce(attempt)
  }

  private func releaseBrowserHoldOnce(_ attempt: BrowserToolHold) async throws {
    let id: String
    if let receipt = attempt.receipt {
      // Another viewer may already hold the browser, and old hosts do not
      // echo acquisition IDs. Only an explicit Hand back can end those holds.
      guard attempt.explicitHandBack || receipt.acquisitionId == attempt.acquisitionId else { return }
      id = receipt.holdId
    } else {
      guard let holds = await openChatToolHolds(chatSessionId: attempt.sessionId) else {
        throw URLError(.notConnectedToInternet)
      }
      if let match = holds.first(where: {
        $0.kind == "browser" && nonEmptyTrimmed($0.acquisitionId) == attempt.acquisitionId
      }) {
        guard let recovered = nonEmptyTrimmed(match.holdId) else {
          throw BrowserToolHoldReleaseError.unconfirmedHold
        }
        id = recovered
      } else {
        // An open held browser hold without an acquisition ID comes from either
        // a legacy host (pre-acquisitionId) or an unattributed owner. Never
        // release by session alone, and never report unverified cleanup as done.
        let hasUncorrelatedHold = holds.contains {
          $0.kind == "browser"
            && $0.phase != "waiting"
            && nonEmptyTrimmed($0.acquisitionId) == nil
        }
        if hasUncorrelatedHold {
          throw BrowserToolHoldReleaseError.unconfirmedHold
        }
        return
      }
    }
    try await handBackChatTool(
      chatSessionId: attempt.sessionId, kind: "browser", note: nil, holdId: id, released: !attempt.explicitHandBack
    )
  }

  private func openChatToolHolds(chatSessionId: String) async -> [WorkToolHoldList.Entry]? {
    guard supportsChatRemoteAction("workTools.listHolds", sessionId: chatSessionId) else { return nil }
    let scope = chatCommandScope(for: chatSessionId)
    do {
      let list = try await sendDecodableCommand(
        action: "workTools.listHolds",
        args: ["chatSessionId": chatSessionId],
        disconnectOnTimeout: false,
        timeoutNanoseconds: 10 * 1_000_000_000,
        targetProjectId: scope.projectId,
        targetProjectRootPath: scope.rootPath,
        queueWhenOffline: false,
        as: WorkToolHoldList.self
      )
      // Only the brain's own answer (stamped) says a hold is gone.
      guard list.checkedAt != nil else { return nil }
      return list.holds
    } catch {
      toolHoldLog.notice("tool_hold list failed error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
      return nil
    }
  }

  private func sendToolHoldCommand(_ action: String, chatSessionId: String, args: [String: Any]) async throws -> WorkToolHoldReply {
    guard supportsChatRemoteAction(action, sessionId: chatSessionId) else {
      throw NSError(
        domain: "ADE",
        code: 17,
        userInfo: [
          NSLocalizedDescriptionKey: "This needs a newer \(Brand.name) on the chat's computer.",
          "ADEErrorCode": "unsupported_action",
        ]
      )
    }
    let scope = chatCommandScope(for: chatSessionId)
    return try await sendDecodableCommand(
      action: action,
      args: args,
      disconnectOnTimeout: false,
      timeoutNanoseconds: 20 * 1_000_000_000,
      targetProjectId: scope.projectId,
      targetProjectRootPath: scope.rootPath,
      queueWhenOffline: false,
      as: WorkToolHoldReply.self
    )
  }
}

struct WorkToolHoldReceipt {
  let holdId: String
  let acquisitionId: String?
}

enum BrowserToolHoldReleaseError: LocalizedError, Equatable {
  /// The host lists an open browser hold without an acquisition ID, so this
  /// viewer cannot prove ownership or safely release it by session alone.
  case unconfirmedHold

  var errorDescription: String? {
    "Couldn't confirm the browser was handed back. Hand it back in the chat or on your computer if the agent is still paused."
  }
}

struct BrowserToolHold {
  let sessionId: String
  let acquisitionId = UUID().uuidString
  var receipt: WorkToolHoldReceipt?
  var explicitHandBack = false

  var hasUnattributedReceipt: Bool {
    receipt != nil && receipt?.acquisitionId == nil
  }
}

private struct WorkToolHoldReply: Decodable {
  let hold: WorkToolHoldList.Entry?
}

private struct WorkToolHoldList: Decodable {
  struct Entry: Decodable {
    let holdId: String?
    let acquisitionId: String?
    let kind: String?
    let phase: String?
  }
  let holds: [Entry]
  let checkedAt: String?
}
