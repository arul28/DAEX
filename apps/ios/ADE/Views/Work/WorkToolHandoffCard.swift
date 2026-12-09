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
    isBrowserSignIn = holdId.hasPrefix("browser-login-handoff:")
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
    } else {
      Text(card.fallbackText)
        .font(.system(size: 12.5))
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  /// The phase after this phone's own press, until the card says so itself.
  private func phase(_ facts: WorkToolHoldFacts) -> String {
    switch runs.runs[facts.holdId] {
    case .taken? where facts.phase == "waiting": return "held"
    case .handedBack?: return "ended"
    default: return facts.phase
    }
  }

  private func tint(_ phase: String) -> Color {
    switch phase {
    case "waiting": return amber
    case "held": return ADEColor.accent
    default: return ADEColor.textMuted
    }
  }

  private func badge(_ phase: String, _ facts: WorkToolHoldFacts) -> String {
    switch phase {
    case "waiting": return "Waiting for you"
    case "held": return "You have control"
    default:
      switch facts.endedBy {
      case "timeout": return "Timed out"
      case "released": return "Released"
      default: return "Handed back"
      }
    }
  }

  @ViewBuilder
  private func content(_ facts: WorkToolHoldFacts) -> some View {
    let phase = phase(facts)
    let tone = tint(phase)
    let working = runs.runs[facts.holdId] == .working
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 6) {
        Image(systemName: facts.symbol)
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(tone)
        Text(card.title)
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(2)
        Spacer(minLength: 0)
        Text(badge(phase, facts))
          .font(.system(size: 10.5, weight: .semibold))
          .foregroundStyle(tone)
          .padding(.horizontal, 7)
          .padding(.vertical, 3)
          .background(tone.opacity(0.14), in: Capsule(style: .continuous))
      }
      if phase != "ended", let since = facts.takenAt ?? facts.startedAt, let start = workActivityTimestamp(since) {
        TimelineView(.periodic(from: .now, by: 1)) { context in
          Text("\(phase == "held" ? "Yours for" : "Waiting") \(elapsedText(from: start, to: context.date))")
            .font(.system(size: 11.5).monospacedDigit())
            .foregroundStyle(ADEColor.textMuted)
        }
      }
      if let reason = facts.reason, phase == "waiting" {
        Text(reason)
          .font(.system(size: 12.5))
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      if phase == "held" {
        Text(facts.isBrowserSignIn
          ? "Sign in on the computer's \(Brand.name) browser, then hand it back there."
          : "The agent can't touch the \(facts.noun) until you hand it back. Use it on the computer, then hand back here.")
          .font(.system(size: 12))
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      if phase == "ended", let note = facts.note {
        Text("“\(note)”")
          .font(.system(size: 12).italic())
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      if case .failed(let text)? = runs.runs[facts.holdId] {
        Text(text)
          .font(.system(size: 12))
          .foregroundStyle(ADEColor.warning)
          .fixedSize(horizontal: false, vertical: true)
      }
      if canAct && !facts.isBrowserSignIn && !sessionId.isEmpty {
        if phase == "waiting" {
          pill(working ? "Taking over…" : "Take over", systemImage: "hand.raised.fill", tone: amber) {
            Task { await runs.takeOver(facts, sessionId: sessionId) }
          }
          .disabled(working)
        } else if phase == "held" {
          VStack(alignment: .leading, spacing: 6) {
            TextField("Note for the agent (optional)", text: $note)
              .font(.system(size: 12.5))
              .textFieldStyle(.roundedBorder)
              .submitLabel(.done)
              .onSubmit { Task { await runs.handBack(facts, sessionId: sessionId, note: note) } }
            pill(working ? "Handing back…" : "Done — hand back", systemImage: "hand.palm.facing.fill", tone: ADEColor.accent) {
              Task { await runs.handBack(facts, sessionId: sessionId, note: note) }
            }
            .disabled(working)
          }
        }
      }
    }
    .padding(10)
    .background(tone.opacity(phase == "ended" ? 0.04 : 0.08), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 10, style: .continuous)
        .stroke(tone.opacity(phase == "held" ? 0.55 : 0.22), lineWidth: phase == "held" ? 1.5 : 1)
    )
    .accessibilityElement(children: .contain)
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
    let total = max(0, Int(now.timeIntervalSince(start)))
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
  func takeOverChatTool(chatSessionId: String, kind: String, laneId: String?) async throws {
    var args: [String: Any] = ["chatSessionId": chatSessionId, "kind": kind]
    if let laneId { args["laneId"] = laneId }
    try await sendToolHoldCommand("workTools.takeOver", chatSessionId: chatSessionId, args: args)
  }

  /// Hand it back, with an optional one-line note for the agent.
  func handBackChatTool(chatSessionId: String, kind: String, note: String?) async throws {
    var args: [String: Any] = ["chatSessionId": chatSessionId, "kind": kind]
    if let note { args["note"] = note }
    try await sendToolHoldCommand("workTools.handBack", chatSessionId: chatSessionId, args: args)
  }

  private func sendToolHoldCommand(_ action: String, chatSessionId: String, args: [String: Any]) async throws {
    guard supportsRemoteAction(action) else {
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
    _ = try await sendDecodableCommand(
      action: action,
      args: args,
      disconnectOnTimeout: false,
      timeoutNanoseconds: 20 * 1_000_000_000,
      targetProjectId: scope.projectId,
      targetProjectRootPath: scope.rootPath,
      queueWhenOffline: false,
      as: CloudPhoneAck.self
    )
  }
}
