import OSLog
import SwiftUI

// A person's hold on one of the chat's tools, in the chat (`tool_handoff`,
// also `browser_login_handoff`): the phone's side of the desktop's
// `ToolHandoffCard`. The hold lives on the brain that runs the chat
// (`shared/types/toolHolds.ts`); Take over and Hand back go there as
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
  /// Set on a browser sign-in hand-off: the tab the person has. The computer's
  /// browser holds it, so it goes back through that tab, never `workTools.handBack`.
  let tabId: String?
  var isBrowserSignIn: Bool { tabId != nil }

  init?(_ raw: AgentChatAdeCardToolHold?) {
    guard let raw, let holdId = nonEmptyTrimmed(raw.holdId),
          let kind = nonEmptyTrimmed(raw.kind), ["browser", "screen", "ios", "android"].contains(kind) else { return nil }
    self.holdId = holdId
    self.kind = kind
    origin = raw.origin == "agent" ? "agent" : "person"
    let phase = raw.phase ?? ""
    // A sign-in's tab goes back at its time limit, also when no card said so.
    let expired = nonEmptyTrimmed(raw.tabId) != nil && phase != "ended"
      && (raw.expiresAt.flatMap { BotRegistry.parseISODate($0) } ?? .distantFuture) <= Date()
    self.phase = !expired && ["waiting", "held", "ended"].contains(phase) ? phase : "ended"
    reason = nonEmptyTrimmed(raw.reason)
    laneId = nonEmptyTrimmed(raw.laneId)
    startedAt = nonEmptyTrimmed(raw.startedAt)
    takenAt = nonEmptyTrimmed(raw.takenAt)
    endedBy = expired ? "timeout" : nonEmptyTrimmed(raw.endedBy)
    note = nonEmptyTrimmed(raw.note)
    tabId = nonEmptyTrimmed(raw.tabId)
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
      // Named, so a live view never mistakes this take-over for one it cannot place.
      try await sync.takeOverChatTool(
        chatSessionId: sessionId, kind: facts.kind, laneId: facts.laneId, acquisitionId: UUID().uuidString
      )
      runs[facts.holdId] = .taken
      ADEHaptics.success()
      // The tool's live view reads the same store: it starts control itself.
      await WorkChatToolHoldsStore.shared.refresh(sessionId: sessionId, laneId: facts.laneId, using: sync)
    } catch {
      toolHoldLog.notice("tool_hold take_over failed error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
      runs[facts.holdId] = .failed("\(Brand.name) couldn't take it over: \(error.localizedDescription)")
      ADEHaptics.error()
    }
  }

  /// The person pressed Take over for this hold on this phone, so its live view needs no second press.
  func tookOver(_ holdId: String) -> Bool { runs[holdId] == .taken }

  /// The person took this hold in its live view: a trip out of the app does not end their turn there.
  func noteTaken(_ holdId: String) { runs[holdId] = .taken }

  func clearFailure(_ facts: WorkToolHoldFacts) {
    if case .failed? = runs[facts.holdId] { runs[facts.holdId] = nil }
  }

  func fail(_ facts: WorkToolHoldFacts, _ message: String) {
    runs[facts.holdId] = .failed(message)
    ADEHaptics.error()
  }

  /// The person signed in: the tab goes back to the agent that waits on it.
  func handBackSignIn(_ facts: WorkToolHoldFacts, sessionId: String, laneId: () async -> String?) async {
    guard runs[facts.holdId] != .working, let sync = SyncService.shared, let tabId = facts.tabId else { return }
    runs[facts.holdId] = .working
    guard let startedAt = facts.startedAt, let laneId = await laneId(), !laneId.isEmpty else {
      return fail(facts, "\(Brand.name) couldn't reach the browser. Try again.")
    }
    do {
      let ended = try await sync.sendWorkToolsBrowserTabInput(
        tabId: tabId, laneId: laneId, event: .handBack(.init(chatSessionId: sessionId, startedAt: startedAt))
      )
      guard ended else {
        return fail(facts, "\(Brand.name) couldn't hand it back from here. Hand it back on the computer that shows the page.")
      }
      runs[facts.holdId] = .handedBack
      ADEHaptics.success()
    } catch {
      toolHoldLog.notice("tool_hold sign_in_hand_back failed error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
      fail(facts, "\(Brand.name) couldn't hand it back: \(error.localizedDescription)")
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

/// Where a chat's tools open on this phone, for its hand-off cards. The screen
/// that shows the chat keeps one and sets what it does, so nothing here
/// re-renders a card.
@MainActor
final class WorkHeldTools {
  /// `browser`, `screen`, `ios`, `android`: what this screen can open.
  let kinds: Set<String>
  /// The id the chat's tool commands take as their lane, or nil when its computer does not answer.
  var laneId: () async -> String? = { nil }
  /// Opens the tool live. False when it could not.
  var open: (WorkToolHoldFacts) async -> Bool = { _ in false }

  init(kinds: Set<String>) { self.kinds = kinds }

  /// The screen went away: what it set holds that screen, so it lets go.
  func clear() {
    laneId = { nil }
    open = { _ in false }
  }
}

extension EnvironmentValues {
  @Entry var workHeldTools: WorkHeldTools? = nil
}

struct WorkToolHandoffCard: View {
  let card: WorkAdeCardModel
  let sessionId: String
  /// False where the phone can't reach the chat's machine (a cross-project quick look).
  var canAct: Bool = true
  @ObservedObject private var runs = WorkToolHoldRuns.shared
  @Environment(\.workHeldTools) private var heldTools
  @State private var note = ""
  @State private var writesNote = false
  @FocusState private var noteFocused: Bool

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

  /// Whether this phone can show the tool live, so the person needs no computer for it.
  private func opensHere(_ facts: WorkToolHoldFacts) -> Bool {
    canAct && !sessionId.isEmpty && heldTools?.kinds.contains(facts.kind) == true
  }

  private func open(_ facts: WorkToolHoldFacts) async {
    guard let heldTools, opensHere(facts) else { return }
    if await heldTools.open(facts) {
      runs.clearFailure(facts)
    } else {
      runs.fail(facts, "\(Brand.name) couldn't open the \(facts.noun). Try again.")
    }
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
    // A hold the brain no longer has went back without anyone pressing Hand back.
    let endedBy = runs.gone.contains(facts.holdId) ? "released" : facts.endedBy
    let timedOut = endedBy == "timeout"
    let what = timedOut
      ? "\(noun) went back to the agent: nobody handed it back"
      : endedBy == "released" ? "\(noun) is the agent's again" : "\(noun) handed back to the agent"
    return HStack(alignment: .firstTextBaseline, spacing: 7) {
      Image(systemName: timedOut ? facts.symbol : "checkmark.circle.fill")
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(timedOut ? amber.opacity(0.85) : ADEColor.success.opacity(0.85))
      VStack(alignment: .leading, spacing: 2) {
        HStack(alignment: .firstTextBaseline, spacing: 7) {
          Text(what)
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
          if let ms = card.durationMs {
            Text(elapsedText(seconds: ms / 1000))
              .monospacedDigit()
              .foregroundStyle(ADEColor.textMuted)
              .fixedSize()
          }
        }
        if let note = facts.note {
          Text("“\(note)”")
            .foregroundStyle(ADEColor.textMuted)
            .lineLimit(3)
        }
      }
      .font(.system(size: 13))
    }
    .accessibilityElement(children: .combine)
  }

  /// Waiting: the agent's ask over the whole width, then one button. The
  /// button never shares a row with the words, so no word is cut or split.
  private func waiting(_ facts: WorkToolHoldFacts) -> some View {
    let working = runs.runs[facts.holdId] == .working
    let canPress = canAct && !facts.isBrowserSignIn && !sessionId.isEmpty
    return VStack(alignment: .leading, spacing: 14) {
      heading(
        facts, tone: amber, title: facts.reason ?? "The agent needs you on the \(facts.noun)",
        line: "Waiting for you", since: facts.startedAt, timeAfterLine: true
      )
      failure(facts)
      if canPress {
        actionButton(working ? "Taking over…" : "Take over", fill: amber, ink: .black) {
          Task {
            await runs.takeOver(facts, sessionId: sessionId)
            if runs.tookOver(facts.holdId) { await open(facts) }
          }
        }
        .disabled(working)
        .accessibilityHint("Opens the live \(facts.noun). The agent stays paused until you hand it back.")
      }
    }
    .modifier(WorkToolHandoffFrame())
  }

  /// Held: what the person has, then open it or hand it back.
  private func held(_ facts: WorkToolHoldFacts) -> some View {
    let working = runs.runs[facts.holdId] == .working
    let canHandBack = canAct && !sessionId.isEmpty && (!facts.isBrowserSignIn || opensHere(facts))
    return VStack(alignment: .leading, spacing: 14) {
      heading(
        facts, tone: ADEColor.accent, title: "You have the \(facts.noun)",
        line: heldLine(facts), since: facts.takenAt ?? facts.startedAt
      )
      failure(facts)
      if canHandBack {
        VStack(alignment: .leading, spacing: 10) {
          if writesNote {
            TextField("Note for the agent", text: $note, axis: .vertical)
              .font(.system(size: 15))
              .lineLimit(1...4)
              .focused($noteFocused)
              .padding(.horizontal, 12)
              .padding(.vertical, 11)
              .background(ADEColor.recessedBackground, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
          }
          // Side by side where they fit: a large text size stacks them.
          ViewThatFits(in: .horizontal) {
            HStack(spacing: 10) { heldActions(facts, working: working) }
            VStack(spacing: 10) { heldActions(facts, working: working) }
          }
          if !facts.isBrowserSignIn && !writesNote {
            Button("Add a note") {
              writesNote = true
              noteFocused = true
            }
            .buttonStyle(.plain)
            .font(.system(size: 13))
            .foregroundStyle(ADEColor.textMuted)
            .frame(maxWidth: .infinity, minHeight: 28)
            .contentShape(Rectangle())
          }
        }
      }
    }
    .modifier(WorkToolHandoffFrame())
  }

  /// The tool's icon, one headline and one quiet line. The time follows the
  /// line that names it ("Waiting for you"), else it ends the headline's row.
  private func heading(
    _ facts: WorkToolHoldFacts, tone: Color, title: String, line: String, since: String?, timeAfterLine: Bool = false
  ) -> some View {
    HStack(alignment: .top, spacing: 12) {
      Image(systemName: facts.symbol)
        .font(.system(size: 17, weight: .semibold))
        .foregroundStyle(tone)
        .frame(width: 36, height: 36)
        .background(tone.opacity(0.14), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .accessibilityLabel(facts.title)
      VStack(alignment: .leading, spacing: 3) {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
          Text(Self.breakable(title))
            .font(.system(size: 16, weight: .semibold))
            .foregroundStyle(ADEColor.textPrimary)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityLabel(title)
          if !timeAfterLine {
            Spacer(minLength: 0)
            elapsed(since)
          }
        }
        HStack(alignment: .firstTextBaseline, spacing: 8) {
          Text(Self.breakable(line))
            .font(.system(size: 13))
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityLabel(line)
          if timeAfterLine { elapsed(since) }
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
    }
  }

  @ViewBuilder
  private func elapsed(_ since: String?) -> some View {
    if let since, let start = workActivityTimestamp(since) {
      TimelineView(.periodic(from: .now, by: 1)) { context in
        Text(elapsedText(from: start, to: context.date))
          .font(.system(size: 13).monospacedDigit())
          .foregroundStyle(ADEColor.textMuted)
      }
      .fixedSize()
    }
  }

  /// A long address breaks after its "/" and ".", not inside a word.
  static func breakable(_ text: String) -> String {
    text.split(separator: " ", omittingEmptySubsequences: false).map { word in
      guard word.count > 18 else { return String(word) }
      return word.replacingOccurrences(of: "([/.?&=_-])(?=[^/])", with: "$1\u{200B}", options: .regularExpression)
    }.joined(separator: " ")
  }

  private func heldLine(_ facts: WorkToolHoldFacts) -> String {
    if facts.isBrowserSignIn && !opensHere(facts) {
      return "Sign in on the computer, in its \(Brand.name) browser. Then hand it back there."
    }
    if let reason = facts.reason { return reason }
    return opensHere(facts)
      ? "The agent waits until you hand it back."
      : "Use it on the computer, then hand it back here."
  }

  @ViewBuilder
  private func heldActions(_ facts: WorkToolHoldFacts, working: Bool) -> some View {
    if opensHere(facts) {
      actionButton("Open \(facts.noun)", short: "Open", fill: ADEColor.textPrimary.opacity(0.08), ink: ADEColor.textPrimary) {
        Task { await open(facts) }
      }
    }
    actionButton(working ? "Handing back…" : "Hand back", fill: ADEColor.accent, ink: ADEColor.pageBackground) {
      Task { await handBack(facts) }
    }
    .disabled(working)
  }

  private func handBack(_ facts: WorkToolHoldFacts) async {
    guard facts.isBrowserSignIn else { return await runs.handBack(facts, sessionId: sessionId, note: note) }
    await runs.handBackSignIn(facts, sessionId: sessionId) { [heldTools] in await heldTools?.laneId() }
  }

  @ViewBuilder
  private func failure(_ facts: WorkToolHoldFacts) -> some View {
    if case .failed(let text)? = runs.runs[facts.holdId] {
      Text(text)
        .font(.system(size: 13))
        .foregroundStyle(ADEColor.warningText)
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  /// `short`: what it says where the whole title would be cut (the card's title names the tool).
  private func actionButton(_ title: String, short: String? = nil, fill: Color, ink: Color, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      ViewThatFits(in: .horizontal) {
        Text(title)
        if let short { Text(short) }
      }
        .font(.system(size: 15, weight: .semibold))
        .foregroundStyle(ink)
        .lineLimit(1)
        .padding(.horizontal, 12)
        .frame(maxWidth: .infinity, minHeight: 44)
        .background(fill, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(title)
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

/// The card's quiet frame: colour stays on the icon and the button.
private struct WorkToolHandoffFrame: ViewModifier {
  func body(content: Content) -> some View {
    content
      .padding(14)
      .frame(maxWidth: 460, alignment: .leading)
      .background(ADEColor.surfaceBackground, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(ADEColor.glassBorder, lineWidth: 1))
      .accessibilityElement(children: .contain)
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
