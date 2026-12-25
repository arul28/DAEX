import SwiftUI

// The CTO thread's calm rendering on iOS: quiet chips for its state changes,
// one working line during a live turn, a "Fresh context" hairline, and the
// floating header pill. Ports desktop `components/chat/cto/` (ctoToolWords,
// CtoToolChips, CtoWorkingLine) and `components/cto/CtoHeaderPill`.

// MARK: - Live state

/// What the CTO is doing, shared by the header pill, the profile sheet and the
/// working line. The thread (`WorkChatSessionView`) writes the turn facts; the
/// CTO tab writes the look, name and machine facts.
@MainActor
final class CtoLiveModel: ObservableObject {
  @Published var look: CtoAvatarLook? = nil
  @Published var name: String = "CTO"
  @Published var turnActive = false
  @Published var streamingText = false
  @Published var awaitingInput = false
  @Published var liveStep: String? = nil
  @Published var runningChildren = 0
  @Published var offline = false
  @Published var noModel = false
  @Published var lastTurnFailed = false
  /// The CTO chat, once the tab has it.
  @Published var sessionId: String? = nil
  /// The prompt box's placeholder ("Message Release Scout…"); nil keeps the chat's own.
  @Published var composerPlaceholder: String? = nil
  /// When the live turn began; nil between turns.
  var turnStartedAt: Date? = nil

  /// Opens the profile sheet (the pill's tap).
  var onOpenProfile: (() -> Void)? = nil
  /// Opens settings (the rail's gear on a phone).
  var onOpenSettings: (() -> Void)? = nil
  /// Fixture only: answers a "Learned" card's Undo without a host. Nil sends
  /// `cto.undoLearned` to the CTO's home machine.
  var fixtureUndoLearned: ((_ learnId: String, _ changeId: String) async -> CtoUndoLearnedResult)? = nil
  /// A scout's thread: its Undo goes to that scout's home (`bots.call`
  /// `undoLearned`), never the project CTO's machine.
  var scoutUndoLearned: ((_ learnId: String, _ changeId: String) async throws -> CtoUndoLearnedResult)? = nil

  init() {}

  /// Wears the look and name this project's CTO last had, from the first frame.
  static func remembered() -> CtoLiveModel {
    let live = CtoLiveModel()
    guard let sync = SyncService.shared else { return live }
    live.offline = sync.presentedConnectionState.isHostUnreachable
    let known: CtoSnapshot? = ScreenMemory.shared.value("cto-snapshot", scope: sync.ctoMemoryScope)
    guard let identity = known?.identity else { return live }
    live.look = identity.avatar
    let name = identity.name.trimmingCharacters(in: .whitespacesAndNewlines)
    if !name.isEmpty { live.name = name }
    live.noModel = identity.needsModelPick
    return live
  }

  var asleep: Bool { offline || noModel }

  /// "Idle", "Working…", "Writing…", "Waiting on you", "Asleep" (desktop `ctoStatusPhrase`).
  var statusPhrase: String { ctoStatusPhrase(asleep: asleep, awaitingInput: awaitingInput, turnActive: turnActive, streamingText: streamingText, runningChildren: runningChildren) }

  var avatarState: CtoAvatarState {
    if asleep { return .asleep }
    if awaitingInput { return .waiting }
    if turnActive { return streamingText ? .thinking : .working }
    if lastTurnFailed { return .error }
    return .idle
  }

  func applyTurn(active: Bool, streaming: Bool, awaiting: Bool, step: String?, failed: Bool) {
    if turnActive != active { turnActive = active }
    if streamingText != streaming { streamingText = streaming }
    if awaitingInput != awaiting { awaitingInput = awaiting }
    if liveStep != step { liveStep = step }
    if lastTurnFailed != failed { lastTurnFailed = failed }
  }
}

/// The CTO thread's turn facts, as the chat view derives them.
struct WorkCtoLiveFacts: Equatable {
  var active: Bool
  var streaming: Bool
  var awaiting: Bool
  var step: String?
}

func ctoStatusPhrase(asleep: Bool, awaitingInput: Bool, turnActive: Bool, streamingText: Bool, runningChildren: Int) -> String {
  if asleep { return "Asleep" }
  if awaitingInput { return "Waiting on you" }
  if turnActive { return streamingText ? "Writing…" : "Working…" }
  if runningChildren > 0 { return "Working on \(runningChildren) \(runningChildren == 1 ? "thing" : "things")" }
  return "Idle"
}

private struct CtoLiveModelKey: EnvironmentKey {
  static let defaultValue: CtoLiveModel? = nil
}

extension EnvironmentValues {
  /// Set on the CTO thread only: the rail draws the CTO pill from it.
  var ctoLiveModel: CtoLiveModel? {
    get { self[CtoLiveModelKey.self] }
    set { self[CtoLiveModelKey.self] = newValue }
  }
}

// MARK: - Shared layout

extension View {
  /// Keep the scroll surface edge to edge and center its contents at chat width.
  func ctoReadingColumn(alignment: Alignment = .leading) -> some View {
    frame(maxWidth: workChatReadableWidth, alignment: alignment)
      .frame(maxWidth: .infinity)
  }
}

// MARK: - Header pill

/// The thread's header: the CTO's live avatar, its name and one status
/// phrase, in the floating capsule. Tapping it opens the profile.
struct CtoHeaderPillLabel: View {
  @ObservedObject var model: CtoLiveModel
  @Environment(\.ctoBotAvatar) private var botAvatar

  var body: some View {
    Button {
      ADEHaptics.light()
      model.onOpenProfile?()
    } label: {
      HStack(spacing: 8) {
        CtoAvatarView(look: model.look, state: model.avatarState, size: 36, motion: .lazy)
          .background { CtoAvatarHalo(color: botAvatar?.look.tintColor ?? model.look.ctoAccent, diameter: 54) }
        VStack(alignment: .leading, spacing: 0) {
          Text(model.name)
            .font(.system(.subheadline, design: .rounded).weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
          Text(model.statusPhrase)
            .font(.caption2.weight(.medium))
            .foregroundStyle(model.avatarState == .waiting ? ADEColor.warningText : ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
      .padding(.leading, 4)
      .padding(.trailing, 14)
      .frame(minHeight: DuoChatHeaderCapsules.height)
      .contentShape(Capsule())
    }
    .buttonStyle(.plain)
    .accessibilityLabel("\(model.name), \(model.statusPhrase.lowercased())")
    .accessibilityHint("Opens \(model.name)'s profile")
    .accessibilityIdentifier("Cto.HeaderPill")
  }
}

// MARK: - Tool words

/// The bare tool name, whatever namespace the provider wrapped it in:
/// `mcp__ade__scheduleWork`, `ade.scheduleWork`, `ade/scheduleWork`, `scheduleWork`.
func ctoToolBaseName(_ toolName: String) -> String {
  let raw = toolName.trimmingCharacters(in: .whitespacesAndNewlines)
  guard !raw.isEmpty else { return "" }
  let parts = raw.replacingOccurrences(of: "__", with: "/")
    .split(whereSeparator: { $0 == "." || $0 == "/" || $0 == ":" })
    .map(String.init)
    .filter { !$0.isEmpty }
  return parts.last ?? raw
}

/// A tool's args or result as an object: JSON text, or MCP text blocks (bare
/// or in `{ content }`) (desktop `shared/toolResultRecord.ts`).
func toolResultJSONObject(_ text: String?) -> [String: Any]? {
  guard let text = text?.trimmingCharacters(in: .whitespacesAndNewlines), text.hasPrefix("{") || text.hasPrefix("["),
        let data = text.data(using: .utf8),
        let parsed = try? JSONSerialization.jsonObject(with: data)
  else { return nil }
  // MCP content blocks, bare (`[{ type: "text", text }]`) or wrapped in
  // `{ content: [...] }`: the JSON result is the first text block.
  func textBlockObject(_ blocks: [[String: Any]]) -> [String: Any]? {
    guard let first = blocks.first(where: { ($0["type"] as? String) == "text" }),
          let inner = first["text"] as? String
    else { return nil }
    return toolResultJSONObject(inner)
  }
  if let blocks = parsed as? [[String: Any]] { return textBlockObject(blocks) }
  guard let object = parsed as? [String: Any] else { return nil }
  if let content = object["content"] as? [[String: Any]], let unwrapped = textBlockObject(content) {
    return unwrapped
  }
  return object
}

/// A result of one of DAEX's own MCP tools (`bots_ask`): `[machine: …]` and/or
/// `[project: …]` lines above one line of JSON (and maybe a `Next:` line), or the full result
/// with the value in `structuredContent.result`. Anything else reads as
/// `toolResultJSONObject` does (desktop `daexToolResultRecord`).
func daexToolResultJSONObject(_ text: String?) -> [String: Any]? {
  guard let text = text?.trimmingCharacters(in: .whitespacesAndNewlines) else { return nil }
  // A call forwarded to another computer has a `[machine: …]` line above the project line.
  func isHead(_ line: String) -> Bool { line.hasPrefix("[machine:") || line.hasPrefix("[project:") }
  if isHead(text) {
    let lines = text.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }
    return lines.first { !$0.isEmpty && !isHead($0) }.flatMap { toolResultJSONObject($0) }
  }
  guard text.hasPrefix("{") || text.hasPrefix("["),
        let data = text.data(using: .utf8),
        let parsed = try? JSONSerialization.jsonObject(with: data)
  else { return nil }
  func textBlockObject(_ blocks: [[String: Any]]) -> [String: Any]? {
    guard let first = blocks.first(where: { ($0["type"] as? String) == "text" }),
          let inner = first["text"] as? String
    else { return nil }
    return daexToolResultJSONObject(inner)
  }
  if let blocks = parsed as? [[String: Any]] { return textBlockObject(blocks) }
  guard let object = parsed as? [String: Any] else { return nil }
  if object["isError"] as? Bool != true,
     let structured = object["structuredContent"] as? [String: Any],
     let result = structured["result"] as? [String: Any] {
    return result
  }
  if let content = object["content"] as? [[String: Any]], let unwrapped = textBlockObject(content) {
    return unwrapped
  }
  return object
}

private func ctoStr(_ value: Any?) -> String? {
  guard let text = value as? String else { return nil }
  let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
  return trimmed.isEmpty ? nil : trimmed
}

/// The first line, clipped at a word to about `max` characters.
func ctoClipWords(_ text: String, max: Int = 48) -> String {
  var line = text.split(whereSeparator: \.isNewline).first.map(String.init)?.trimmingCharacters(in: .whitespaces) ?? ""
  if line.hasPrefix("- ") || line.hasPrefix("* ") { line = String(line.dropFirst(2)) }
  guard line.count > max else { return line }
  let cut = String(line.prefix(max - 1))
  if let space = cut.lastIndex(of: " "), cut.distance(from: cut.startIndex, to: space) > Int(Double(max) * 0.6) {
    return String(cut[..<space]).trimmingCharacters(in: .whitespaces) + "…"
  }
  return cut.trimmingCharacters(in: .whitespaces) + "…"
}

enum CtoChipKind: String {
  case scheduled, cancelled, paused, resumed, tracking, done, waiting, waitStopped
  /// A chat `spawnChat` started on another machine or ADE Cloud: no subagent
  /// card lands here for it, so the call draws the row itself.
  case started

  var verb: String {
    switch self {
    case .waiting: return "Waiting"
    case .waitStopped: return "Stopped waiting"
    case .scheduled: return "Scheduled"
    case .cancelled: return "Cancelled"
    case .paused: return "Paused"
    case .resumed: return "Resumed"
    case .tracking: return "Tracking"
    case .done: return "Closed to-do"
    case .started: return "Started a new task"
    }
  }

  var failedVerb: String {
    switch self {
    case .waiting: return "Couldn't wait"
    case .waitStopped: return "Couldn't stop waiting"
    case .scheduled: return "Couldn't schedule"
    case .cancelled: return "Couldn't cancel"
    case .paused: return "Couldn't pause"
    case .resumed: return "Couldn't resume"
    case .tracking: return "Couldn't track"
    case .done: return "Couldn't close to-do"
    case .started: return "Couldn't start"
    }
  }

  var symbol: String {
    switch self {
    case .waiting: return "bell"
    case .waitStopped: return "bell.slash"
    case .scheduled: return "alarm"
    case .cancelled: return "calendar.badge.minus"
    case .paused: return "pause.circle"
    case .resumed: return "play.circle"
    case .tracking: return "circle"
    case .done: return "checkmark.circle.fill"
    case .started: return "play.circle"
    }
  }
}

struct CtoToolChip: Identifiable, Hashable {
  let id: String
  let kind: CtoChipKind
  let verb: String
  let text: String?
  var detail: String? = nil
  /// The whole text and detail, for the notes sheet.
  var full: String? = nil
  var fullDetail: String? = nil
  let failed: Bool
  /// Display labels alone omit the time, conditions and target of a job.
  var retryIdentity: Data? = nil
  /// `started` on another machine or ADE Cloud only: where the chat runs, so
  /// its row can open it there. Nil for every other chip.
  var remote: CtoRemoteSpawn? = nil
}

/// Metadata for a same-turn `trackWork` linked to a started chat (desktop `CtoTrackedChatInfo`).
struct CtoTrackedChatInfo: Equatable, Hashable {
  let sessionId: String
  let title: String?
  let text: String?
}

struct CtoTurnTrackedSpawns: Equatable {
  let trackedByTurnAndSession: [String: [String: CtoTrackedChatInfo]]
  let suppressedSessionIdsByTurn: [String: Set<String>]

  static let empty = CtoTurnTrackedSpawns(trackedByTurnAndSession: [:], suppressedSessionIdsByTurn: [:])
}

/// A chat `spawnChat` started on another machine or ADE Cloud, read off the
/// call's result. Desktop `CtoToolChip.remote`.
struct CtoRemoteSpawn: Hashable {
  let machineName: String
  let sessionId: String?
  /// The lane id on that machine (not namespaced).
  let laneId: String?
  let provider: String?
}

/// State-changing CTO tools that draw a chip instead of hiding in the tools
/// list. Notes, rules and skills draw none: the turn's "Learned" card lists
/// each of those changes with its Undo (desktop `CHIP_TOOL_NAMES`).
private let ctoChipToolNames: Set<String> = [
  "waitForEvent", "cancelEventWait",
  "scheduleWork", "cancelScheduledWork", "setScheduledWorkPaused", "trackWork", "finishWork",
]

/// Parsed facts for one CTO bookkeeping or spawn tool card, cached per finished
/// turn so streaming frames do not re-parse JSON or re-split tool names.
struct CtoCardFacts {
  let turnId: String?
  let chip: CtoToolChip?
  let trackedChat: CtoTrackedChatInfo?
  let remoteSpawnSessionId: String?
}

/// Parses a card's args and result at most once and derives its chip (before
/// suppression), tracked chat info, and remote spawn session id.
private func ctoCardFacts(for card: WorkToolCardModel) -> CtoCardFacts? {
  let name = ctoToolBaseName(card.toolName)
  if name == "spawnChat" {
    guard card.status != .running else { return nil }
    let result = toolResultJSONObject(card.resultText)
    let args = toolResultJSONObject(card.argsText) ?? [:]
    if let spawn = ctoRemoteSpawn(card, args: args, result: result) {
      let chip = CtoToolChip(
        id: card.id, kind: .started, verb: CtoChipKind.started.verb,
        text: spawn.title.map { ctoClipWords($0) }, failed: false, remote: spawn.remote
      )
      return CtoCardFacts(turnId: card.turnId, chip: chip, trackedChat: nil, remoteSpawnSessionId: spawn.remote.sessionId)
    }
    // A local spawn that started draws its row from its subagent card. One
    // that failed, on any machine, says so in the thread.
    guard ctoToolCardFailed(card, parsedResult: result) else { return nil }
    let title = ctoSpawnTitle(args: args, result: result)
    let chip = CtoToolChip(id: card.id, kind: .started, verb: CtoChipKind.started.failedVerb, text: title.map { ctoClipWords($0) }, failed: true)
    return CtoCardFacts(turnId: card.turnId, chip: chip, trackedChat: nil, remoteSpawnSessionId: nil)
  }
  guard ctoChipToolNames.contains(name), card.status != .running else { return nil }
  let result = toolResultJSONObject(card.resultText)
  if result?["declined"] as? Bool == true || result?["cancelled"] as? Bool == true { return nil }
  let args = toolResultJSONObject(card.argsText) ?? [:]
  let payload = (result?["result"] as? [String: Any]) ?? (result?["item"] as? [String: Any]) ?? result
  let failed = ctoToolCardFailed(card, parsedResult: result)

  var trackedChat: CtoTrackedChatInfo? = nil
  if name == "trackWork", !failed {
    let link = payload?["link"] as? [String: Any]
    let linkKind = ctoStr(link?["kind"])
    if linkKind == nil || linkKind == "chat",
       let sessionId = ctoStr(link?["sessionId"]) ?? ctoStr(args["chatSessionId"]) {
      trackedChat = CtoTrackedChatInfo(
        sessionId: sessionId,
        title: ctoStr(payload?["title"]) ?? ctoStr(args["title"]),
        text: ctoStr(payload?["text"]) ?? ctoStr(args["text"])
      )
    }
  }

  let kind: CtoChipKind
  let text: String?
  var detail: String? = nil
  var fullDetail: String? = nil
  switch name {
  case "waitForEvent", "cancelEventWait":
    kind = name == "waitForEvent" ? .waiting : .waitStopped
    text = ctoStr(payload?["title"]) ?? ctoStr(args["title"]) ?? ctoStr(args["event"])
  case "scheduleWork":
    kind = .scheduled
    text = ctoStr(payload?["title"]) ?? ctoStr(args["reason"]) ?? ctoStr(args["prompt"])
  case "cancelScheduledWork":
    kind = .cancelled
    let schedule = (payload?["schedule"] as? [String: Any]) ?? payload
    text = ctoStr(schedule?["title"]) ?? ctoStr(schedule?["reason"]) ?? ctoStr(schedule?["prompt"]) ?? "Scheduled job"
  case "setScheduledWorkPaused":
    kind = (args["paused"] as? Bool) == false ? .resumed : .paused
    text = ctoStr(payload?["title"]) ?? (args["scheduleId"] == nil ? "every routine on that chat" : nil)
  case "trackWork":
    kind = .tracking
    text = ctoStr(payload?["title"]) ?? ctoStr(args["title"]) ?? ctoStr(args["text"]) ?? ctoStr(payload?["text"])
  case "finishWork":
    kind = .done
    let title = ctoStr(payload?["title"])
    let description = ctoStr(payload?["text"])
    let outcome = ctoStr(payload?["outcome"]) ?? ctoStr(args["outcome"])
    let primary = title ?? description
    text = primary ?? outcome
    if let primary, let outcome, outcome != primary {
      detail = ctoClipWords(outcome, max: 64)
      fullDetail = outcome
    }
  default:
    return nil
  }
  // A corrected tracking description can still refer to the same title and target.
  var objective = args
  if name == "trackWork", ctoStr(args["title"]) != nil { objective.removeValue(forKey: "text") }
  let identity = args.isEmpty ? nil : (try? JSONSerialization.data(withJSONObject: [name: objective], options: .sortedKeys))
  let chip = CtoToolChip(
    id: card.id,
    kind: kind,
    verb: failed ? kind.failedVerb : kind.verb,
    text: text.map { ctoClipWords($0) },
    detail: detail,
    full: text,
    fullDetail: fullDetail,
    failed: failed,
    retryIdentity: identity
  )
  return CtoCardFacts(turnId: card.turnId, chip: chip, trackedChat: trackedChat, remoteSpawnSessionId: nil)
}

private func ctoChips(from facts: [CtoCardFacts], suppressedTrackedSessionIds: Set<String>?) -> [CtoToolChip] {
  facts.compactMap { fact in
    guard let chip = fact.chip else { return nil }
    if let tracked = fact.trackedChat,
       let suppressed = suppressedTrackedSessionIds,
       suppressed.contains(tracked.sessionId) {
      return nil
    }
    return chip
  }
}

/// Matches same-turn `trackWork(chatSessionId)` calls to started chats across
/// local spawns and remote/DAEX Cloud spawns (desktop `deriveCtoTurnTrackedSpawns`).
private func ctoDeriveTurnTrackedSpawns(
  entries: [WorkTimelineEntry],
  activity: WorkTurnToolActivityIndex,
  factsForGroup: (String, [WorkToolGroupMember]) -> [CtoCardFacts]
) -> CtoTurnTrackedSpawns {
  var startedByTurn: [String: Set<String>] = [:]
  func addStarted(turnId: String?, sessionId: String?) {
    guard let turnId = turnId?.trimmingCharacters(in: .whitespacesAndNewlines), !turnId.isEmpty,
          let sid = sessionId?.trimmingCharacters(in: .whitespacesAndNewlines), !sid.isEmpty else { return }
    startedByTurn[turnId, default: []].insert(sid)
  }

  func scanRemoteSpawns(facts: [CtoCardFacts], fallbackTurnId: String?) {
    for fact in facts {
      guard let sessionId = fact.remoteSpawnSessionId else { continue }
      addStarted(turnId: fact.turnId ?? fallbackTurnId, sessionId: sessionId)
    }
  }

  for entry in entries {
    switch entry.payload {
    case .subagent(let row):
      addStarted(turnId: row.snapshot.turnId, sessionId: workChatInfoChildSessionId(row.snapshot))
    case .subagentGrid(let model):
      for row in model.rows {
        addStarted(turnId: row.snapshot.turnId, sessionId: workChatInfoChildSessionId(row.snapshot))
      }
    case .subagentStoppedGroup(let model):
      for row in model.rows {
        addStarted(turnId: row.snapshot.turnId, sessionId: workChatInfoChildSessionId(row.snapshot))
      }
    case .toolGroup(let group):
      scanRemoteSpawns(facts: factsForGroup("group:\(group.id)", group.members), fallbackTurnId: group.turnId)
    case .turnEndMarker(let marker):
      let members = activity.completedByTurnId[marker.turnId]?.members ?? []
      scanRemoteSpawns(facts: factsForGroup("turn:\(marker.turnId)", members), fallbackTurnId: marker.turnId)
    default:
      break
    }
  }

  var trackedByTurnAndSession: [String: [String: CtoTrackedChatInfo]] = [:]
  var suppressedByTurn: [String: Set<String>] = [:]

  func scanTracked(facts: [CtoCardFacts], fallbackTurnId: String?) {
    for fact in facts {
      guard let info = fact.trackedChat,
            let turnId = (fact.turnId ?? fallbackTurnId)?.trimmingCharacters(in: .whitespacesAndNewlines),
            !turnId.isEmpty,
            startedByTurn[turnId]?.contains(info.sessionId) == true else { continue }
      trackedByTurnAndSession[turnId, default: [:]][info.sessionId] = info
      suppressedByTurn[turnId, default: []].insert(info.sessionId)
    }
  }

  for entry in entries {
    switch entry.payload {
    case .toolGroup(let group):
      scanTracked(facts: factsForGroup("group:\(group.id)", group.members), fallbackTurnId: group.turnId)
    case .turnEndMarker(let marker):
      let members = activity.completedByTurnId[marker.turnId]?.members ?? []
      scanTracked(facts: factsForGroup("turn:\(marker.turnId)", members), fallbackTurnId: marker.turnId)
    default:
      break
    }
  }
  return CtoTurnTrackedSpawns(trackedByTurnAndSession: trackedByTurnAndSession, suppressedSessionIdsByTurn: suppressedByTurn)
}

/// A finished call that did not do what it was asked: it failed, or its result
/// says `success: false` or carries an error.
private func ctoToolCardFailed(_ card: WorkToolCardModel, parsedResult: [String: Any]?) -> Bool {
  if card.status == .failed { return true }
  return parsedResult?["success"] as? Bool == false || ctoStr(parsedResult?["error"]) != nil
}

/// A successful `spawnChat` that ran on another machine or ADE Cloud, read off
/// its result; nil for a local spawn (its subagent card draws the row), a
/// failure, or anything else. Desktop `ctoRemoteSpawnForEntry`.
private func ctoRemoteSpawn(
  _ card: WorkToolCardModel,
  args: @autoclosure () -> [String: Any],
  result: [String: Any]?
) -> (title: String?, remote: CtoRemoteSpawn)? {
  guard card.status == .completed, let result, result["success"] as? Bool != false else { return nil }
  let cloud = result["adeCloud"] as? Bool == true
  // Every ADE Cloud lane has its own computer, but the person sees one machine: ADE Cloud.
  guard let machineName = cloud ? "\(Brand.cloudName)" : ctoStr(result["machineName"]) else { return nil }
  let args = args()
  // An ADE Cloud launch result names no provider; the model the CTO asked for does.
  let provider = ctoStr(result["provider"]) ?? ctoProviderId(modelId: result["modelId"]) ?? ctoProviderId(modelId: args["modelId"])
  return (
    ctoSpawnTitle(args: args, result: result),
    CtoRemoteSpawn(machineName: machineName, sessionId: ctoStr(result["sessionId"]), laneId: ctoStr(result["laneId"]), provider: provider)
  )
}

private func ctoSpawnTitle(args: [String: Any], result: [String: Any]?) -> String? {
  ctoStr(result?["requestedTitle"]) ?? ctoStr(args["title"]) ?? ctoStr(result?["laneName"]) ?? ctoStr(args["initialPrompt"])
}

/// The provider id a model id runs on (`anthropic/…` is `claude`), or nil.
private func ctoProviderId(modelId: Any?) -> String? {
  guard let id = ctoStr(modelId), let slash = id.firstIndex(of: "/"), slash != id.startIndex else { return nil }
  let prefix = String(id[..<slash])
  return ["anthropic": "claude", "openai": "codex"][prefix] ?? prefix
}

/// The providers' own subagent tools (Claude `Agent`/`Task`, Codex
/// `spawn_agent`, OpenCode and Cursor `task`, Cursor `subagent`). Never an MCP
/// call: an MCP server's own `task` tool is not a spawn.
private let ctoNativeSpawnToolNames: Set<String> = ["Agent", "Task", "task", "subagent", "spawn_agent"]

/// Spawn calls a spawn row already stands for, so they leave the CTO turn's
/// tool list: a local `spawnChat` that started a chat, or a native subagent
/// tool. A remote spawn draws its own row and a failed one stays. Desktop
/// `isCtoSpawnToolEntry`.
func ctoIsSpawnToolMember(_ member: WorkToolGroupMember) -> Bool {
  guard case .tool(let card) = member, card.status == .completed else { return false }
  let name = ctoToolBaseName(card.toolName)
  if name == "spawnChat" {
    guard let result = toolResultJSONObject(card.resultText),
          ctoRemoteSpawn(card, args: toolResultJSONObject(card.argsText) ?? [:], result: result) == nil
    else { return false }
    return result["success"] as? Bool != false && ctoStr(result["sessionId"]) != nil
  }
  let raw = card.toolName.trimmingCharacters(in: .whitespacesAndNewlines)
  return !raw.hasPrefix("mcp__") && !raw.hasPrefix("mcp.") && ctoNativeSpawnToolNames.contains(name)
}

/// The CTO fold row counts the tools its list shows, spawn calls left out.
func ctoFoldModel(_ model: WorkTurnFoldModel, activity: WorkToolGroupModel?) -> WorkTurnFoldModel {
  guard let activity else { return model }
  let dropped = activity.count - (ctoTurnActivity(activity)?.count ?? 0)
  guard dropped > 0 else { return model }
  var next = model
  next.toolCount = max(0, model.toolCount - dropped)
  return next
}

/// The CTO turn's tool list without the spawn calls its rows stand for.
func ctoTurnActivity(_ group: WorkToolGroupModel?) -> WorkToolGroupModel? {
  guard let group else { return nil }
  let members = group.members.filter { !ctoIsSpawnToolMember($0) }
  if members.count == group.members.count { return group }
  guard !members.isEmpty else { return nil }
  return WorkToolGroupModel(id: group.id, members: members, turnId: group.turnId)
}

/// One running step in plain words: "Checking PR #12", "Reading a chat".
func ctoStepWords(toolName: String, argsText: String?) -> String? {
  let name = ctoToolBaseName(toolName)
  let args = toolResultJSONObject(argsText) ?? [:]
  let prNumber = (args["prNumber"] as? Int) ?? (args["number"] as? Int)
  let pr = prNumber.map { "PR #\($0)" } ?? "a PR"
  switch name {
  case "spawnChat":
    if let modelId = ctoStr(args["modelId"]), let slash = modelId.firstIndex(of: "/") {
      let prefix = String(modelId[..<slash])
      let provider = ["anthropic": "Claude", "openai": "Codex"][prefix] ?? prefix.capitalized
      return "Starting a chat on \(provider)"
    }
    return "Starting a chat"
  case "listChats": return "Looking over the chats"
  case "getChatStatus", "getSessionLifecycle": return "Checking on a chat"
  case "getChatTranscript": return "Reading a chat"
  case "waitForChats":
    let count = (args["sessionIds"] as? [Any])?.count ?? 0
    return count > 1 ? "Waiting on \(count) chats" : "Waiting on a chat"
  case "sendChatMessage", "steerChat": return "Messaging a chat"
  case "interruptChat": return "Stopping a chat"
  case "handoffChatToModel": return "Handing off a chat"
  case "listLanes", "inspectLane": return "Looking at the lanes"
  case "createLane": return "Making a lane"
  case "listPullRequests": return "Checking the PRs"
  case "getPullRequestStatus", "getPullRequestDiff", "watchPullRequest": return "Checking \(pr)"
  case "commentOnPullRequest": return "Commenting on \(pr)"
  case "createPrFromLane": return "Opening a PR"
  case "landPullRequest": return "Landing \(pr)"
  case "approvePullRequest": return "Approving \(pr)"
  case "readWorkspaceFile", "Read": return "Reading a file"
  case "searchWorkspaceText", "searchCodebase", "searchProject", "Grep", "Glob": return "Searching the project"
  case "readHistory": return "Reading our history"
  case "replyNow": return "Replying"
  case "noReply": return "Wrapping up"
  case "react": return "Reacting"
  case "remember": return "Saving a note"
  case "forget": return "Dropping a note"
  case "addRule": return "Saving a rule"
  case "removeRule": return "Dropping a rule"
  case "saveSkill": return "Saving a skill"
  case "readSkill": return "Reading a skill"
  case "deleteSkill": return "Deleting a skill"
  case "trackWork": return "Noting open work"
  case "finishWork": return "Closing out open work"
  case "scheduleWork": return "Scheduling a check-in"
  case "listScheduledWork", "getScheduledWorkState": return "Checking the schedule"
  case "cancelScheduledWork": return "Cancelling a routine"
  case "setScheduledWorkPaused": return (args["paused"] as? Bool) == false ? "Resuming a routine" : "Pausing a routine"
  case "runTests": return "Running tests"
  case "listLinearIssues", "getLinearIssue": return "Reading Linear"
  case "getUsageSnapshot", "getUsageStats", "getBudgetStatus": return "Checking usage"
  case "listMachines": return "Looking at your machines"
  case "runMachineAction": return "Acting on a machine"
  case "listComputerUseArtifacts", "getArtifactPreview", "reviewArtifact": return "Looking at proof"
  case "captureProof": return "Filing proof"
  case "showMedia": return "Adding a picture"
  case "getChatProof": return "Getting a chat's proof"
  case "gitStatus", "gitListRecentCommits", "gitListBranches": return "Checking git"
  case "getProjectStatus": return "Checking the project"
  case "getRecentEvents", "getProjectHealthSummary": return "Catching up on the project"
  case "listSubagents": return "Checking helpers"
  case "Bash", "PowerShell":
    // Claude writes a short plain description for each command ("Count
    // Linear issues by state"); it says more than "Running a command".
    let description = (args["description"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return !description.isEmpty && description.count <= 80 ? description : "Running a command"
  case "ToolSearch", "loadCtoTools": return "Finding the right tool"
  case "WebSearch", "WebFetch": return "Searching the web"
  case "Task", "Agent": return "Starting a helper"
  case "TodoWrite": return "Planning"
  default: return ctoHumanizedToolName(name)
  }
}

private let ctoToolVerbWords: [String: String] = [
  "list": "Looking at", "get": "Checking", "read": "Reading", "search": "Searching", "find": "Finding",
  "inspect": "Looking at", "create": "Making", "update": "Updating", "set": "Setting", "run": "Running",
  "start": "Starting", "send": "Sending", "open": "Opening", "check": "Checking", "review": "Reviewing",
  "fetch": "Fetching",
]

/// `listAutomationRules` → "Looking at automation rules"; nil without a known verb.
private func ctoHumanizedToolName(_ name: String) -> String? {
  var spaced = ""
  var previous: Character? = nil
  for character in name {
    if character.isUppercase, let previous, previous.isLowercase || previous.isNumber { spaced.append(" ") }
    spaced.append(character == "_" || character == "-" ? " " : character)
    previous = character
  }
  let words = spaced.lowercased().split(separator: " ").map(String.init)
  guard words.count >= 2, let verb = ctoToolVerbWords[words[0]] else { return nil }
  return "\(verb) \(words.dropFirst().joined(separator: " "))"
}

/// The newest running step of a live turn, in plain words.
func ctoLatestStepWords(_ members: [WorkToolGroupMember]) -> String? {
  for member in members.reversed() {
    switch member {
    case .tool(let card):
      guard card.status == .running else { continue }
      if let words = ctoStepWords(toolName: card.toolName, argsText: card.argsText) { return words }
    case .command(let card):
      if card.status == .running { return "Running a command" }
    case .fileChange(let card):
      if card.status == .running { return "Editing a file" }
    }
  }
  return nil
}

// MARK: - Notes line

/// Everything a scout did for its own bookkeeping between two messages: to-dos,
/// routines, and what it learned. The thread draws it as one quiet line.
struct CtoNotesModel: Hashable {
  var chips: [CtoToolChip] = []
  var learned: [WorkCtoLearnedModel] = []

  /// What didn't work is news: it keeps a line of its own.
  var failed: [CtoToolChip] { chips.filter(\.failed) }
  var quiet: [CtoToolChip] { chips.filter { !$0.failed } }

  /// One thing names itself; more than one names what changed.
  var summary: String {
    let quiet = quiet
    // A tidy is one thing, however many lines it moved.
    if quiet.isEmpty, learned.count == 1, let tidy = learned.first?.tidy {
      return "Tidied memory · \(tidy.sizes)"
    }
    let changes = learned.flatMap(\.changes)
    if changes.isEmpty, quiet.count > 1, quiet.allSatisfy({ $0.kind == .cancelled }) {
      return "Cancelled \(quiet.count) schedules"
    }
    if quiet.count + changes.count == 1 {
      if let chip = quiet.first { return [chip.verb, chip.text].compactMap { $0 }.joined(separator: " · ") }
      if let change = changes.first {
        // A project note says only that it was saved; its text is a tap away.
        return change.area == .projectNotes ? change.verb : "\(change.verb) · \(ctoClipWords(change.text, max: 80))"
      }
    }
    var areas: [String] = []
    func add(_ area: String) { if !areas.contains(area) { areas.append(area) } }
    for chip in quiet {
      switch chip.kind {
      case .waiting, .waitStopped: add("event waits")
      case .tracking, .done: add("to-dos")
      case .scheduled, .cancelled, .paused, .resumed: add("schedule")
      case .started: break
      }
    }
    for change in changes {
      switch change.area {
      case .projectNotes, .userNotes: add("notes")
      case .rules: add("rules")
      case .skill: add("skills")
      }
    }
    return "Updated its \(ListFormatter.localizedString(byJoining: areas))"
  }
}

private extension CtoLearnedChange {
  var verb: String {
    switch (area, op) {
    case (.projectNotes, .added): return "Saved a note"
    case (.projectNotes, .changed): return "Updated a note"
    case (.projectNotes, .removed): return "Dropped a note"
    case (.userNotes, .added): return "Noted about you"
    case (.userNotes, .changed): return "Updated a note about you"
    case (.userNotes, .removed): return "Forgot about you"
    case (.rules, .added): return "New rule"
    case (.rules, .changed): return "Sharpened a rule"
    case (.rules, .removed): return "Dropped a rule"
    case (.skill, .added): return "Saved a skill"
    case (.skill, .changed): return "Updated a skill"
    case (.skill, .removed): return "Deleted a skill"
    }
  }
}

/// The note a schedule's own row stands for, when no `scheduleWork` call says it.
private func ctoScheduleChip(_ snapshot: WorkScheduledWorkSnapshot) -> CtoToolChip {
  let status = snapshot.status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  var kind = CtoChipKind.scheduled
  var verb: String?
  var failed = false
  switch status {
  case "failed", "missed", "error": (verb, failed) = ("Couldn't run", true)
  case "cancelled", "stopped": kind = .cancelled
  case "paused": kind = .paused
  case "running": verb = "Running"
  case "fired", "completed": verb = "Ran"
  default: break
  }
  return CtoToolChip(
    id: "schedule:\(snapshot.id)", kind: kind, verb: verb ?? kind.verb,
    text: ctoClipWords(snapshot.title), full: snapshot.title, failed: failed
  )
}

/// The CTO thread's rows: what it hides is gone, and each run of bookkeeping
/// rows with no message between them is one `ctoNotes` row.
private func ctoThreadEntries(
  _ entries: [WorkTimelineRenderEntry],
  activity: WorkTurnToolActivityIndex,
  spawns: CtoTurnTrackedSpawns,
  factsForGroup: (String, [WorkToolGroupMember]) -> [CtoCardFacts]
) -> [WorkTimelineRenderEntry] {
  let suppressed = spawns.suppressedSessionIdsByTurn
  func chips(_ entry: WorkTimelineEntry) -> [CtoToolChip]? {
    switch entry.payload {
    case .toolGroup(let group):
      return ctoChips(
        from: factsForGroup("group:\(group.id)", group.members),
        suppressedTrackedSessionIds: group.turnId.flatMap { suppressed[$0] }
      )
    case .turnEndMarker(let marker):
      let members = activity.completedByTurnId[marker.turnId]?.members ?? []
      return ctoChips(
        from: factsForGroup("turn:\(marker.turnId)", members),
        suppressedTrackedSessionIds: suppressed[marker.turnId]
      )
    default:
      return nil
    }
  }

  // A group with a scout ask draws its handoff rows.
  func asksScout(_ source: WorkTimelineEntry?) -> Bool {
    if case .toolGroup(let group)? = source?.payload { return !group.scoutAsks.isEmpty }
    return false
  }
  var drawn: [(entry: WorkTimelineRenderEntry, source: WorkTimelineEntry?, chips: [CtoToolChip]?)] = []
  // What the scout's own calls already say ("Scheduled · Recheck PR #482").
  var said: Set<String> = []
  for entry in entries {
    guard case .entry(let source) = entry.payload else {
      drawn.append((entry, nil, nil))
      continue
    }
    let chips = chips(source)
    if let chips {
      // A scout ask draws its handoff row even with no chip.
      if chips.isEmpty && !asksScout(source) { continue }
      for chip in chips where !chip.failed { if let text = chip.text { said.insert("\(chip.verb) \(text)") } }
    } else if ctoThreadHidesEntry(source) {
      continue
    }
    drawn.append((entry, source, chips))
  }

  // Collect actions at the last ordinary tool row of their turn. Keep
  // remote tasks and scout handoffs where their interactive cards belong.
  var turns: [String: [Int]] = [:]
  for index in drawn.indices {
    guard let source = drawn[index].source, let turn = source.turnId, !turn.isEmpty,
          let chips = drawn[index].chips, !chips.isEmpty, !asksScout(source),
          !chips.contains(where: { $0.remote != nil }) else { continue }
    turns[turn, default: []].append(index)
  }
  var folded = Set<Int>()
  for indices in turns.values {
    guard let last = indices.last else { continue }
    var later = Set<Data>()
    let actions = indices.flatMap { drawn[$0].chips ?? [] }
    let kept = actions.reversed().filter { chip in
      guard let key = chip.retryIdentity else { return true }
      let first = later.insert(key).inserted
      return !chip.failed || first
    }
    drawn[last].chips = Array(kept.reversed())
    folded.formUnion(indices.dropLast())
  }

  var rows: [WorkTimelineRenderEntry] = []
  var run: (first: WorkTimelineRenderEntry, source: WorkTimelineEntry, notes: CtoNotesModel)?
  func flush() {
    guard let open = run else { return }
    run = nil
    let id = "cto-notes:\(open.first.id)"
    let entry = WorkTimelineEntry(id: id, timestamp: open.source.timestamp, rank: open.source.rank, payload: .ctoNotes(open.notes), turnId: open.source.turnId)
    rows.append(WorkTimelineRenderEntry(id: id, sourceEntryId: open.first.sourceEntryId, timestamp: open.first.timestamp, payload: .entry(entry)))
  }
  for (index, row) in drawn.enumerated() where !folded.contains(index) {
    let (entry, source, chips) = row
    var notes = CtoNotesModel()
    switch source?.payload {
    case .scheduledWork(let snapshot):
      let chip = ctoScheduleChip(snapshot)
      // Only the same news twice is dropped: a later pause, cancel or run stays.
      if let text = chip.text, said.contains("\(chip.verb) \(text)") { continue }
      notes.chips = [chip]
    case .eventCard(let card) where card.ctoLearned != nil:
      notes.learned = card.ctoLearned.map { [$0] } ?? []
    default:
      notes.chips = chips ?? []
    }
    // A chat started on another machine is a task row, so its group stays a row.
    // A group with a scout ask stays its own row, so its handoff rows draw.
    guard let source, !asksScout(source), !notes.chips.isEmpty || !notes.learned.isEmpty, !notes.chips.contains(where: { $0.remote != nil }) else {
      flush()
      rows.append(entry)
      continue
    }
    if run == nil { run = (entry, source, CtoNotesModel()) }
    run?.notes.chips += notes.chips
    run?.notes.learned += notes.learned
  }
  flush()
  return ctoFoldQuietTurns(rows, source: entries)
}

// MARK: - Quiet turns

/// One turn the CTO ended telling the person nothing.
struct CtoQuietTurn: Hashable, Identifiable {
  let id: String
  let time: String
  /// What woke it: a scheduled check, or ADE's line for a host message ("A chat it started reported back").
  let title: String
}

/// A run of quiet turns, drawn as one line (desktop `quiet-run` wake chain).
struct CtoQuietRunModel: Hashable {
  var turns: [CtoQuietTurn] = []

  var summary: String {
    "\(turns.count) quiet \(turns.count == 1 ? "check" : "checks"), nothing new"
  }
}

/// What one thread row says about quiet folding: its turn, and whether it is
/// routine (a check's wake, bookkeeping notes, the turn's end) or news (a
/// person's words, a reply, a task, a warning, a failure, a learned rule).
private func ctoQuietRowFacts(_ row: WorkTimelineRenderEntry) -> (turnKey: String?, routine: Bool, wake: WorkChatMessage?) {
  func isWake(_ message: WorkChatMessage) -> Bool {
    message.role == "user" && (message.writtenByAde || message.adeReason != nil)
  }
  switch row.payload {
  case .entry(let source):
    let key = normalizedWorkTurnId(source.turnId)
    switch source.payload {
    case .message(let message):
      let wake = isWake(message)
      return (normalizedWorkTurnId(message.turnId ?? source.turnId), wake, wake ? message : nil)
    case .ctoNotes(let notes):
      return (key, notes.failed.isEmpty && notes.learned.isEmpty, nil)
    case .turnEndMarker, .turnFold:
      return (key, true, nil)
    default:
      return (key, false, nil)
    }
  case .userSegment(let model):
    // A long message drawn in pieces: its first piece stands for it.
    let wake = isWake(model.message)
    return (normalizedWorkTurnId(model.message.turnId ?? model.entry.turnId), wake, wake ? model.message : nil)
  case .assistantMarkdownBlock(let block):
    return (normalizedWorkTurnId(block.turnId), false, nil)
  case .assistantMonospaced(let block):
    return (normalizedWorkTurnId(block.turnId), false, nil)
  }
}

/// The rank of the row a quiet run takes the place of.
private func ctoQuietRunRank(_ row: WorkTimelineRenderEntry) -> Int {
  switch row.payload {
  case .entry(let source): return source.rank
  case .userSegment(let model): return model.entry.rank
  case .assistantMarkdownBlock, .assistantMonospaced: return 0
  }
}

/// Each run of quiet turns (the brain stamped their `done` `quiet`, and they
/// completed) becomes one `ctoQuietRun` row: a schedule's check or a child's
/// report the CTO closed with nothing to say is not news. A turn with any row
/// that is news stays drawn whole (`ctoQuietRowFacts`). Desktop `isQuietTurn`.
func ctoFoldQuietTurns(
  _ rows: [WorkTimelineRenderEntry],
  source entries: [WorkTimelineRenderEntry]
) -> [WorkTimelineRenderEntry] {
  var quietTurnKeys: Set<String> = []
  /// Every ended turn, in order, and when it ended: a child's report has no
  /// message left to read these from (it is dropped before the thread).
  var turnOrder: [String] = []
  var endTimeByTurnKey: [String: String] = [:]
  var wakeByTurnKey: [String: WorkChatMessage] = [:]
  for entry in entries {
    if case .entry(let source) = entry.payload, case .turnEndMarker(let marker) = source.payload {
      guard let key = normalizedWorkTurnId(marker.turnId), endTimeByTurnKey[key] == nil else { continue }
      turnOrder.append(key)
      endTimeByTurnKey[key] = marker.time
      if marker.quiet && marker.status == "completed" { quietTurnKeys.insert(key) }
      continue
    }
    let facts = ctoQuietRowFacts(entry)
    if let key = facts.turnKey, let wake = facts.wake, wakeByTurnKey[key] == nil { wakeByTurnKey[key] = wake }
  }
  var drawnTurnKeys: Set<String> = []
  for row in rows {
    let facts = ctoQuietRowFacts(row)
    guard let key = facts.turnKey else { continue }
    drawnTurnKeys.insert(key)
    if !facts.routine { quietTurnKeys.remove(key) }
  }
  guard !quietTurnKeys.isEmpty else { return rows }
  let turnIndex = Dictionary(uniqueKeysWithValues: turnOrder.enumerated().map { ($1, $0) })
  /// A quiet turn with nothing left to draw (a child's report) joins the run beside it, once.
  var claimedTurnKeys: Set<String> = []
  func joinsRun(_ index: Int) -> Bool {
    guard turnOrder.indices.contains(index) else { return false }
    let key = turnOrder[index]
    return quietTurnKeys.contains(key) && !drawnTurnKeys.contains(key) && !claimedTurnKeys.contains(key)
  }

  var out: [WorkTimelineRenderEntry] = []
  var run: (first: WorkTimelineRenderEntry, turnKeys: [String])?
  func flush() {
    guard let open = run else { return }
    run = nil
    var keys = open.turnKeys
    if var low = keys.first.flatMap({ turnIndex[$0] }), var high = keys.last.flatMap({ turnIndex[$0] }) {
      while joinsRun(low - 1) { low -= 1 }
      while joinsRun(high + 1) { high += 1 }
      keys = turnOrder[low...high].filter { quietTurnKeys.contains($0) && !claimedTurnKeys.contains($0) }
    }
    // Rows of a turn an earlier line already counted (split by a row with no turn) fold into it.
    guard !keys.isEmpty else { return }
    claimedTurnKeys.formUnion(keys)
    let turns = keys.map { key -> CtoQuietTurn in
      let wake = wakeByTurnKey[key]
      let title: String
      if let reason = wake?.adeReason {
        let hostLabel = wake?.adeReasonLabel?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        title = hostLabel.isEmpty ? workAdeMessageReasonLabel(reason) : hostLabel
      } else if let wake {
        title = wake.scheduledWakeLine ?? "Scheduled check"
      } else {
        // No message left: the thread drops a child's report (its notice shows it).
        title = workAdeMessageReasonLabel("cto_child_report")
      }
      return CtoQuietTurn(id: key, time: wake?.timestamp ?? endTimeByTurnKey[key] ?? open.first.timestamp, title: title)
    }
    let id = "cto-quiet:\(open.first.id)"
    let entry = WorkTimelineEntry(
      id: id, timestamp: open.first.timestamp, rank: ctoQuietRunRank(open.first),
      payload: .ctoQuietRun(CtoQuietRunModel(turns: turns)), turnId: open.turnKeys.first
    )
    out.append(WorkTimelineRenderEntry(id: id, sourceEntryId: open.first.sourceEntryId, timestamp: open.first.timestamp, payload: .entry(entry)))
  }
  for row in rows {
    guard let key = ctoQuietRowFacts(row).turnKey, quietTurnKeys.contains(key) else {
      flush()
      out.append(row)
      continue
    }
    if run == nil { run = (row, []) }
    if run?.turnKeys.last != key { run?.turnKeys.append(key) }
  }
  flush()
  return out
}

/// "3 quiet checks, nothing new ›". A tap lists each check.
struct CtoQuietRunLine: View {
  let model: CtoQuietRunModel

  @State private var open = false

  var body: some View {
    Button {
      open = true
    } label: {
      HStack(spacing: 5) {
        Image(systemName: "checkmark.circle")
          .font(.system(size: 10, weight: .semibold))
        Text(model.summary)
          .fixedSize(horizontal: false, vertical: true)
        Image(systemName: "chevron.right")
          .font(.system(size: 8, weight: .semibold))
      }
      .font(.caption)
      .foregroundStyle(ADEColor.textSecondary)
      .frame(minHeight: 44)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .padding(.vertical, -4)
    .frame(maxWidth: .infinity, alignment: .leading)
    .accessibilityLabel(model.summary)
    .accessibilityHint("Lists each check.")
    .accessibilityIdentifier("Cto.QuietRun")
    .sheet(isPresented: $open) {
      ScrollView {
        VStack(alignment: .leading, spacing: 12) {
          Text(model.summary)
            .font(.headline)
            .foregroundStyle(ADEColor.textPrimary)
          ForEach(model.turns) { turn in
            HStack(alignment: .firstTextBaseline, spacing: 10) {
              Text(workTurnSeparatorTimeLabel(turn.time))
                .font(.caption.monospacedDigit())
                .foregroundStyle(ADEColor.textSecondary)
              Text(turn.title)
                .font(.footnote)
                .foregroundStyle(ADEColor.textPrimary)
            }
          }
        }
        .adeKitCard(padding: 18)
        .ctoReadingColumn()
        .padding(.horizontal, 20)
        .padding(.top, 26)
        .padding(.bottom, 44)
      }
      .scrollIndicators(.hidden)
      .adeAtmosphericBackground(.subtle)
      .presentationDetents([.medium, .large])
      .presentationDragIndicator(.visible)
      .presentationBackground(ADEColor.pageBackground)
    }
  }
}

/// A group that started a chat on another machine: its task row, then the rest
/// of what it did as the notes line.
struct CtoToolChipsRow: View {
  let chips: [CtoToolChip]
  let accent: Color
  /// Opens a chat the CTO started on another machine (`WorkSessionDestinationView.openRemoteSpawnedChat`).
  var onOpenRemote: (@MainActor (CtoRemoteSpawn) -> Void)? = nil
  /// Same-turn `trackWork` metadata keyed by chat session id (for remote/cloud spawns).
  var trackedBySessionId: [String: CtoTrackedChatInfo] = [:]

  var body: some View {
    let notes = CtoNotesModel(chips: chips.filter { $0.remote == nil })
    VStack(alignment: .leading, spacing: 6) {
      ForEach(chips) { chip in
        if let remote = chip.remote {
          CtoRemoteTaskRow(
            chip: chip,
            remote: remote,
            tracked: remote.sessionId.flatMap { trackedBySessionId[$0] },
            accent: accent,
            onOpen: onOpenRemote
          )
        }
      }
      if !notes.chips.isEmpty { CtoNotesLine(model: notes, accent: accent) }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(.vertical, 2)
  }
}

/// "Updated its to-dos and schedule ›". A tap lists each thing in full, with
/// Undo for what it learned.
struct CtoNotesLine: View {
  let model: CtoNotesModel
  let accent: Color
  var live: CtoLiveModel? = nil

  @State private var open = false

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      ForEach(model.failed) { chip in
        Label {
          Text([chip.verb, chip.full ?? chip.text, chip.fullDetail ?? chip.detail].compactMap { $0 }.joined(separator: " · "))
        } icon: {
          Image(systemName: "exclamationmark.triangle")
        }
        .font(.footnote)
        .foregroundStyle(ADEColor.warningText)
        .fixedSize(horizontal: false, vertical: true)
      }
      if !model.quiet.isEmpty || !model.learned.isEmpty {
        Button {
          open = true
        } label: {
          HStack(spacing: 5) {
            Text(model.summary)
              .fixedSize(horizontal: false, vertical: true)
            Image(systemName: "chevron.right")
              .font(.system(size: 8, weight: .semibold))
          }
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .frame(minHeight: 44)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(.vertical, -4)
        .accessibilityLabel(model.summary)
        .accessibilityHint("Shows the details.")
        .accessibilityIdentifier("Cto.Notes")
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .sheet(isPresented: $open) {
      CtoNotesSheet(model: model, accent: accent, live: live)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(ADEColor.pageBackground)
    }
  }
}

private struct CtoNotesSheet: View {
  let model: CtoNotesModel
  let accent: Color
  var live: CtoLiveModel? = nil

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 14) {
        ForEach(model.chips) { chip in
          HStack(alignment: .top, spacing: 12) {
            ADESettingsIconTile(
              symbol: chip.failed ? "exclamationmark.triangle" : chip.kind.symbol,
              tint: chip.failed ? .amber : .accent, size: 36
            )
            VStack(alignment: .leading, spacing: 2) {
              Text(chip.verb)
                .font(.caption.weight(.semibold))
                .foregroundStyle(ADEColor.textSecondary)
              if let text = chip.full ?? chip.text {
                Text(text)
                  .font(.footnote)
                  .foregroundStyle(ADEColor.textPrimary)
              }
              if let detail = chip.fullDetail ?? chip.detail {
                Text(detail)
                  .font(.footnote)
                  .foregroundStyle(ADEColor.textSecondary)
              }
            }
            .fixedSize(horizontal: false, vertical: true)
          }
          .adeKitCard()
          .accessibilityElement(children: .combine)
        }
        ForEach(model.learned, id: \.learnId) { learned in
          CtoLearnedList(model: learned, accent: accent, live: live)
            .adeKitCard()
        }
      }
      .ctoReadingColumn()
      .padding(.horizontal, 20)
      .padding(.top, 26)
      .padding(.bottom, 44)
    }
    .scrollIndicators(.hidden)
    .adeAtmosphericBackground(.subtle, accent: accent)
    .scrollBounceBehavior(.basedOnSize)
  }
}

/// The turn's changes in its rules, skills and notes, with an Undo per change.
/// Undo goes to the CTO's (or the scout's) home machine; the host sends the
/// row again with the change marked undone, so the list keeps no undone state
/// of its own beyond the call in flight.
private struct CtoLearnedList: View {
  let model: WorkCtoLearnedModel
  let accent: Color
  var live: CtoLiveModel? = nil

  @State private var pending: String? = nil
  @State private var note: String? = nil

  private var canUndo: Bool {
    live?.fixtureUndoLearned != nil || live?.scoutUndoLearned != nil
      || SyncService.shared?.ctoHomeSupportsAction("cto.undoLearned") == true
  }

  var body: some View {
    let canUndo = canUndo
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 6) {
        Image(systemName: model.tidy == nil ? "lightbulb" : "wand.and.sparkles")
          .font(.system(size: 16, weight: .semibold))
          .foregroundStyle(ADEColor.accentText)
          .frame(width: 36, height: 36)
          .background(accent.opacity(0.10), in: Circle())
        Text(model.tidy == nil ? "Learned" : "Tidied memory")
          .font(.headline)
          .foregroundStyle(ADEColor.textPrimary)
        if let tidy = model.tidy {
          Text(tidy.sizes)
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
        }
      }
      .accessibilityElement(children: .combine)
      .accessibilityAddTraits(.isHeader)
      if let tidy = model.tidy {
        tidyHeader(tidy, canUndo: canUndo)
      }
      VStack(alignment: .leading, spacing: 8) {
        ForEach(model.changes) { change in
          row(change, canUndo: canUndo)
        }
      }
      if let note {
        Text(note)
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
          .accessibilityAddTraits(.updatesFrequently)
      }
    }
  }

  /// What the tidy did, and one Undo that puts every byte back.
  @ViewBuilder
  private func tidyHeader(_ tidy: CtoTidySummary, canUndo: Bool) -> some View {
    let allUndone = !model.changes.isEmpty && model.changes.allSatisfy(\.undone)
    HStack(alignment: .firstTextBaseline, spacing: 10) {
      VStack(alignment: .leading, spacing: 2) {
        if !tidy.detail.isEmpty {
          Text(tidy.detail)
            .font(.footnote)
            .foregroundStyle(ADEColor.textPrimary)
        }
        if let modelName = tidy.model {
          Text("Merged by \(modelName) in one pass; refused unless it came out smaller.")
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .fixedSize(horizontal: false, vertical: true)
      if allUndone {
        Text("Undone")
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
      } else if canUndo {
        Button {
          Task { await undo(id: ctoUndoAllChanges) }
        } label: {
          Text(pending == ctoUndoAllChanges ? "Undoing…" : "Undo all")
            .font(.caption.weight(.medium))
            .foregroundStyle(ADEColor.textSecondary)
            .padding(.horizontal, 9)
            .frame(minHeight: 24)
            .overlay(Capsule().strokeBorder(ADEColor.glassBorder, lineWidth: 0.75))
            .contentShape(Capsule())
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(.vertical, -10)
        .disabled(pending != nil)
        .accessibilityLabel("Undo the whole tidy")
      }
    }
  }

  private func opWord(_ op: CtoLearnedOp) -> String? {
    switch op {
    case .added: return nil
    case .changed: return "Sharpened"
    case .removed: return "Removed"
    }
  }

  private func line(_ change: CtoLearnedChange) -> Text {
    let main = Text(change.text)
      .foregroundStyle(ADEColor.textPrimary)
      .strikethrough(change.op == .removed, color: ADEColor.textSecondary)
    let lead = opWord(change.op).map { Text("\($0) · ").foregroundStyle(ADEColor.textSecondary) } ?? Text("")
    let tail = change.detail.map { Text(" · \($0)").foregroundStyle(ADEColor.textSecondary) } ?? Text("")
    return Text("\(lead)\(main)\(tail)")
  }

  private func row(_ change: CtoLearnedChange, canUndo: Bool) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 10) {
      Text(change.area.label)
        .font(.caption.weight(.semibold))
        .foregroundStyle(ADEColor.textSecondary)
        .frame(width: 64, alignment: .leading)
      line(change)
        .font(.footnote)
        .frame(maxWidth: .infinity, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
        .strikethrough(change.undone, color: ADEColor.textSecondary)
      if change.undone {
        Text("Undone")
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
      } else if canUndo {
        Button {
          Task { await undo(change) }
        } label: {
          Text(pending == change.id ? "Undoing…" : "Undo")
            .font(.caption.weight(.medium))
            .foregroundStyle(ADEColor.textSecondary)
            .padding(.horizontal, 9)
            .frame(minHeight: 24)
            .overlay(Capsule().strokeBorder(ADEColor.glassBorder, lineWidth: 0.75))
            .contentShape(Capsule())
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(.vertical, -10)
        .disabled(pending != nil)
        .accessibilityLabel("Undo: \(change.text)")
      }
    }
    .accessibilityElement(children: .contain)
    .accessibilityHint(change.previous.map { "Was: \($0)" } ?? "")
  }

  private func undo(_ change: CtoLearnedChange) async {
    await undo(id: change.id)
  }

  private func undo(id changeId: String) async {
    pending = changeId
    note = nil
    defer { pending = nil }
    do {
      let result: CtoUndoLearnedResult
      if let fixture = live?.fixtureUndoLearned {
        result = await fixture(model.learnId, changeId)
      } else if let scoutUndo = live?.scoutUndoLearned {
        result = try await scoutUndo(model.learnId, changeId)
      } else if let sync = SyncService.shared {
        result = try await sync.undoCtoLearned(learnId: model.learnId, changeId: changeId)
      } else {
        note = "Couldn't undo that."
        return
      }
      if !result.undone || result.note != nil {
        note = result.note ?? "Couldn't undo that."
      } else {
        ADEHaptics.light()
      }
    } catch {
      note = ctoShortError(error, fallback: "Couldn't undo that.")
      ADEHaptics.error()
    }
  }
}

// MARK: - Greeting

/// What the CTO's empty thread shows: it says hi and offers a start. A
/// starter fills the composer; the person finishes it. Same words as the
/// desktop greeting (`CtoGreeting.tsx`).
struct CtoGreetingView: View {
  @ObservedObject var live: CtoLiveModel
  /// Fills the composer. Nil when this chat can't take a message here.
  var onPick: ((String) -> Void)?

  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.dynamicTypeSize) private var typeSize
  @Environment(\.ctoBotAvatar) private var botAvatar
  @State private var shown = false

  private struct Starter: Hashable {
    let label: String
    let symbol: String
    let prefill: String
  }

  private static let starters: [Starter] = [
    Starter(label: "What's going on?", symbol: "text.bubble", prefill: "What's going on in this project right now?"),
    Starter(label: "Every morning…", symbol: "sunrise", prefill: "Every weekday at 9am, "),
    Starter(label: "Remember that…", symbol: "bookmark", prefill: "Remember that "),
    Starter(label: "Get a chat on it", symbol: "bubble.left.and.bubble.right", prefill: "Start a chat to "),
  ]

  var body: some View {
    let accent = botAvatar?.look.tintColor ?? live.look.ctoAccent
    VStack(spacing: 0) {
      CtoAvatarView(look: live.look, state: .idle, size: 108, motion: .live, label: "\(live.name), idle", blips: false)
        .background { CtoAvatarHalo(color: accent, diameter: 240) }
        .frame(height: 146)
      Text("Hey, I'm \(live.name)")
        .font(.system(.title2, design: .rounded).weight(.bold))
        .foregroundStyle(ADEColor.textPrimary)
        .multilineTextAlignment(.center)
        .fixedSize(horizontal: false, vertical: true)
      Text("Ask me anything, or give me something to do on a schedule.")
        .font(.subheadline)
        .foregroundStyle(ADEColor.textSecondary)
        .multilineTextAlignment(.center)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: 380)
        .padding(.top, 6)
        .padding(.horizontal, 24)
      if let onPick {
        let columns = Array(repeating: GridItem(.flexible(), spacing: 10), count: typeSize.isAccessibilitySize ? 1 : 2)
        LazyVGrid(columns: columns, spacing: 10) {
          ForEach(Self.starters, id: \.label) { starter in
            Button {
              ADEHaptics.light()
              onPick(starter.prefill)
            } label: {
              HStack(spacing: 6) {
                Image(systemName: starter.symbol)
                  .foregroundStyle(ADEColor.accentText)
                  .accessibilityHidden(true)
                Text(starter.label)
                  .foregroundStyle(ADEColor.textPrimary)
                  .fixedSize(horizontal: false, vertical: true)
              }
              .font(.footnote.weight(.medium))
              .padding(.horizontal, 10)
              .padding(.vertical, 6)
              .frame(maxWidth: .infinity, minHeight: 46)
              .background(ADEKit.surface, in: Capsule())
              .overlay(ADEKitRim(shape: Capsule(), tint: accent))
              .contentShape(Capsule())
            }
            .buttonStyle(ADEPressableCardStyle())
            .accessibilityHint("Starts your message with this")
          }
        }
        .frame(maxWidth: 520)
        .padding(.top, 22)
        .padding(.horizontal, 16)
      }
    }
    .ctoReadingColumn(alignment: .center)
    .padding(.top, 24)
    .padding(.bottom, 32)
    .opacity(shown ? 1 : 0)
    .offset(y: shown ? 0 : 10)
    .onAppear {
      guard !shown else { return }
      withAnimation(ADEMotion.animation(.easeOut(duration: 0.24), reduceMotion: reduceMotion, scenePhase: scenePhase)) { shown = true }
    }
    .accessibilityIdentifier("Cto.Greeting")
  }
}

// MARK: - Fresh context

/// ADE gave the CTO a fresh provider thread: a hairline, not a card.
struct CtoFreshContextDivider: View {
  var body: some View {
    HStack(spacing: 10) {
      Rectangle().fill(ADEFlat.hairline).frame(height: 0.5)
      Text("Fresh context")
        .font(.caption.weight(.medium))
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
        .layoutPriority(1)
      Rectangle().fill(ADEFlat.hairline).frame(height: 0.5)
    }
    .padding(.vertical, 10)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("Fresh context")
  }
}

// MARK: - Working line

/// The live turn, with the CTO's own avatar,
/// the step it is on in plain words, and how long the turn has run
/// ("Checking Linear 3m 10s"). No card, no step count. A tap opens the steps
/// so far, with nothing on the line advertising it (desktop `CtoWorkingLine`).
struct CtoWorkingLine: View {
  let look: CtoAvatarLook?
  let members: [WorkToolGroupMember]
  let streamingText: Bool
  /// What it waits for before a turn runs; nil reads the step it is on.
  var words: String? = nil
  let startedAt: Date?
  var onOpenSteps: (() -> Void)? = nil

  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.ctoBotAvatar) private var botAvatar

  /// Thinking before any step or text; working once it acts or writes.
  private var avatarState: CtoAvatarState {
    members.isEmpty && !streamingText ? .thinking : .working
  }

  var body: some View {
    let step = words ?? ctoWorkingLineStep(members: members, streamingText: streamingText)
    let row = HStack(spacing: 9) {
      CtoAvatarView(look: look, state: avatarState, size: 36, motion: .live, blips: false)
        .background { CtoAvatarHalo(color: botAvatar?.look.tintColor ?? look.ctoAccent, diameter: 56) }
      Text(step)
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
      // Only the time ticks, and only while the scene is active.
      if scenePhase == .active {
        TimelineView(.periodic(from: .now, by: 1)) { context in
          Text(WorkActivityIndicator.formatElapsedSeconds(Int(context.date.timeIntervalSince(startedAt ?? context.date))))
            .monospacedDigit()
            .foregroundStyle(ADEColor.textSecondary)
        }
        .fixedSize()
      }
    }
    .font(.caption)
    .padding(.vertical, 2)
    .contentShape(Rectangle())
    Group {
      if let onOpenSteps, !members.isEmpty {
        Button(action: onOpenSteps) { row }
          .buttonStyle(.plain)
          .accessibilityHint("Shows the steps so far")
      } else {
        row
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .accessibilityElement(children: .combine)
    .accessibilityLabel(step)
    .accessibilityIdentifier("Cto.WorkingLine")
  }
}

/// The working line's words: the newest running step, with the providers'
/// generic waits ("Running a command") read as "Working".
func ctoWorkingLineStep(members: [WorkToolGroupMember], streamingText: Bool) -> String {
  if let words = ctoLatestStepWords(members) { return words == "Running a command" ? "Working" : words }
  if streamingText { return "Writing" }
  return members.contains { $0.status == .running } ? "Working" : "Thinking"
}

/// CTO-thread cards that are plumbing, not news: its quiet context refreshes,
/// the "approaching plan limit" warning (the composer's usage ring says the
/// same), its thinking, its task list, hook and config notices, turn details
/// that hold only moderation checks and optional integrations, and a
/// connection recovery that worked or is still trying. What says something is
/// broken stays, as on desktop: a warning notice ("<server> needs a
/// sign-in", "could not compact"), turn details that folded one in, and a
/// recovery that failed.
func ctoThreadHidesCard(_ card: WorkEventCardModel) -> Bool {
  switch card.kind {
  case "ctoFresh", "reasoning", "taskList", "todo":
    return true
  case "turnDiagnostics":
    // Keep it when it folded in a notice the standalone rule shows: a
    // warning, or a rate limit that is not just "Approaching" the limit.
    let warningTitle = noticeTitle(for: "warning")
    let rateLimitTitle = noticeTitle(for: "rate_limit")
    return !card.diagnosticWarnings.contains { warning in
      warning.title == warningTitle
        || (warning.title == rateLimitTitle && !warning.message.hasPrefix("Approaching"))
    }
  case "codexRecoveryReceipt":
    return card.tint != .danger
  case "notice":
    if card.noticeKind == "rate_limit" { return (card.body ?? "").hasPrefix("Approaching") }
    return ["hook", "config"].contains(card.noticeKind?.lowercased() ?? "")
  default:
    return false
  }
}

/// Rows the CTO thread draws nothing for, so they leave no empty row (and its
/// spacing) behind: every tool, command, file-change, background-job and
/// proof row, and the turn-end stats. What stays is the conversation: the
/// replies and the person's messages, questions and approvals that wait on
/// the person, real errors, the spawn rows, and the notes a tool group or turn
/// end carries (`ctoThreadEntries`). A failed turn keeps its fold, so what
/// went wrong can still be opened.
func ctoThreadHidesEntry(_ entry: WorkTimelineEntry) -> Bool {
  switch entry.payload {
  case .eventCard(let card):
    return ctoThreadHidesCard(card)
  case .toolCard, .commandCard, .fileChangeCard, .changedFiles, .backgroundJob, .backgroundJobRun, .proof:
    return true
  case .subagent(let row):
    return row.kind == .backgroundCommand
  case .turnFold(let model):
    return model.status != "failed"
  default:
    return false
  }
}

/// The CTO thread's visible rows and tracked-spawn map, filtered once per
/// thread frame and reusing parsed per-turn facts across streamed frames.
final class CtoVisibleEntriesCache {
  private var key: String?
  private var cachedEntries: [WorkTimelineRenderEntry] = []
  private var cachedSpawns: CtoTurnTrackedSpawns = .empty
  private var factsByGroupKey: [String: (members: [WorkToolGroupMember], facts: [CtoCardFacts])] = [:]

  /// `key` names one frame of one chat; nil builds every time.
  func snapshot(
    key: String?,
    visibleEntries: [WorkTimelineEntry],
    renderEntries: [WorkTimelineRenderEntry],
    activity: WorkTurnToolActivityIndex
  ) -> (entries: [WorkTimelineRenderEntry], spawns: CtoTurnTrackedSpawns) {
    if let key, key == self.key {
      return (cachedEntries, cachedSpawns)
    }
    var touched = Set<String>()
    func facts(forKey groupKey: String, members: [WorkToolGroupMember]) -> [CtoCardFacts] {
      touched.insert(groupKey)
      return self.facts(forKey: groupKey, members: members)
    }
    let spawns = ctoDeriveTurnTrackedSpawns(entries: visibleEntries, activity: activity, factsForGroup: facts)
    let builtEntries = ctoThreadEntries(renderEntries, activity: activity, spawns: spawns, factsForGroup: facts)
    if factsByGroupKey.count != touched.count {
      factsByGroupKey = factsByGroupKey.filter { touched.contains($0.key) }
    }
    self.key = key
    cachedEntries = builtEntries
    cachedSpawns = spawns
    return (builtEntries, spawns)
  }

  func chips(
    forGroupId groupId: String,
    members: [WorkToolGroupMember],
    suppressedTrackedSessionIds: Set<String>?
  ) -> [CtoToolChip] {
    ctoChips(
      from: facts(forKey: "group:\(groupId)", members: members),
      suppressedTrackedSessionIds: suppressedTrackedSessionIds
    )
  }

  func chips(
    forTurnId turnId: String,
    members: [WorkToolGroupMember],
    suppressedTrackedSessionIds: Set<String>?
  ) -> [CtoToolChip] {
    ctoChips(
      from: facts(forKey: "turn:\(turnId)", members: members),
      suppressedTrackedSessionIds: suppressedTrackedSessionIds
    )
  }

  private func facts(forKey groupKey: String, members: [WorkToolGroupMember]) -> [CtoCardFacts] {
    if let existing = factsByGroupKey[groupKey], existing.members == members { return existing.facts }
    let facts = members.compactMap { member -> CtoCardFacts? in
      guard case .tool(let card) = member else { return nil }
      return ctoCardFacts(for: card)
    }
    factsByGroupKey[groupKey] = (members: members, facts: facts)
    return facts
  }
}

// MARK: - Spawn rows

/// A child chat the CTO started for real work. A read-only helper chat, a
/// provider's native subagent or a workflow agent is a background task.
/// Same rule as desktop (`isCtoStartedTask` in `ctoSpawnRules.ts`).
func ctoIsStartedTask(_ snapshot: WorkSubagentSnapshot) -> Bool {
  workChatInfoChildSessionId(snapshot) != nil && !snapshot.readOnly
}

/// The task row's verb. A child whose first start is in an older page came
/// from a later turn's result or restart, so the row says what that turn did,
/// not "Started a new task" a second time. iOS turns the child's "finished
/// its turn" notice into this result, so the row is that turn's only trace;
/// desktop draws the notice line and drops the row (`ctoTranscriptRows`).
func ctoTaskVerb(_ snapshot: WorkSubagentSnapshot) -> String {
  guard snapshot.startNotLoaded else { return "Started a new task" }
  switch snapshot.status {
  case .running: return "Working on"
  case .standby: return "Standing by"
  case .succeeded: return "Finished"
  case .failed: return "Failed"
  case .stopped: return "Stopped"
  }
}

/// The CTO thread's spawn rows, in place of subagent cards: one quiet
/// "Started a new task" row per child chat, and one "N background tasks" row
/// for its helpers, which opens to list them. Same as desktop `CtoSpawnRows`.
struct CtoSpawnRowsView: View {
  let rows: [WorkSubagentTimelineRow]
  /// The CTO's own provider: a native helper runs on it.
  let sessionProvider: String?
  /// Opens a child chat on its machine (`handleSubagentSelection`).
  var onOpen: (@MainActor (WorkSubagentSnapshot) async -> Void)? = nil
  /// Stops a running native helper by its provider task; nil when the chat cannot.
  var onStop: (@MainActor (WorkSubagentSnapshot) async -> Void)? = nil
  /// Opens Chat Info on a native helper's detail, its result.
  var onOpenDetail: (@MainActor (WorkSubagentSnapshot) async -> Void)? = nil
  /// A child chat's current title, when a list knows it (desktop reads the machine's chats).
  var childTitle: (@MainActor (String) -> String?)? = nil
  /// Same-turn `trackWork` metadata keyed by child chat session id.
  var trackedBySessionId: [String: CtoTrackedChatInfo] = [:]
  var accent: Color = ADEColor.ctoAccent

  @State private var helpersOpen = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var scenePhase

  private func taskTitle(_ snapshot: WorkSubagentSnapshot) -> String {
    workChatInfoChildSessionId(snapshot).flatMap { childTitle?($0) } ?? workSubagentMeaningfulName(snapshot)
  }

  var body: some View {
    let tasks = rows.filter { ctoIsStartedTask($0.snapshot) }
    let helpers = rows.filter { !ctoIsStartedTask($0.snapshot) }
    VStack(alignment: .leading, spacing: 4) {
      ForEach(tasks, id: \.id) { row in
        let tracked = workChatInfoChildSessionId(row.snapshot).flatMap { trackedBySessionId[$0] }
        let title = taskTitle(row.snapshot)
        Button {
          Task { await onOpen?(row.snapshot) }
        } label: {
          CtoTaskLabel(
            provider: row.snapshot.provider, title: title, status: ctoTaskVerb(row.snapshot),
            tracked: tracked != nil, accent: accent, canOpen: true
          )
        }
        .buttonStyle(.plain)
        .accessibilityLabel(
          tracked != nil
            ? "\(ctoTaskVerb(row.snapshot)): \(title), tracking on to-do list"
            : "\(ctoTaskVerb(row.snapshot)): \(title)"
        )
        .accessibilityHint("Opens the chat")
        .accessibilityIdentifier("Cto.StartedTask")
      }
      if !helpers.isEmpty {
        helpersRow(helpers)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  /// The collapsed row: running wins, then failed, then stopped, then done.
  private func helpersSummary(_ helpers: [WorkSubagentTimelineRow]) -> (noun: String, summary: String, icon: String, tint: Color) {
    let noun = helpers.count == 1 ? "1 background task" : "\(helpers.count) background tasks"
    func count(_ status: WorkSubagentSnapshot.Status) -> Int { helpers.filter { $0.snapshot.status == status }.count }
    if count(.running) > 0 { return (noun, "\(count(.running)) running", "circle.dotted", ADEColor.accent) }
    if count(.failed) > 0 { return (noun, "\(count(.failed)) failed", "exclamationmark.circle", ADEColor.warning) }
    if count(.stopped) > 0 { return (noun, "\(count(.stopped)) stopped", "stop.circle", ADEColor.textSecondary) }
    if count(.standby) > 0 { return (noun, "\(count(.standby)) standing by", "circle.dotted", ADEColor.textSecondary) }
    return (noun, "done", "checkmark.circle", ADEColor.success)
  }

  private func helpersRow(_ helpers: [WorkSubagentTimelineRow]) -> some View {
    let facts = helpersSummary(helpers)
    return VStack(alignment: .leading, spacing: 2) {
      Button {
        withAnimation(ADEMotion.animation(.snappy(duration: 0.2), reduceMotion: reduceMotion, scenePhase: scenePhase)) { helpersOpen.toggle() }
      } label: {
        HStack(spacing: 7) {
          Image(systemName: facts.icon)
            .font(.system(size: 16, weight: .semibold))
            .foregroundStyle(facts.tint)
            .frame(width: 36, height: 36)
            .background(facts.tint.opacity(0.09), in: Circle())
          Text(facts.noun)
            .fontWeight(.medium)
            .foregroundStyle(ADEColor.textPrimary)
          Text("· \(facts.summary)")
            .foregroundStyle(ADEColor.textSecondary)
          Image(systemName: helpersOpen ? "chevron.down" : "chevron.right")
            .font(.system(size: 9, weight: .semibold))
            .foregroundStyle(ADEColor.textSecondary)
        }
        .font(.footnote)
        .fixedSize(horizontal: false, vertical: true)
        .frame(minHeight: 44)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("\(facts.noun), \(facts.summary)")
      .accessibilityValue(helpersOpen ? "Open" : "Closed")
      .accessibilityIdentifier("Cto.BackgroundTasks")
      if helpersOpen {
        VStack(alignment: .leading, spacing: 0) {
          ForEach(helpers, id: \.id) { row in
            CtoHelperLine(snapshot: row.snapshot, sessionProvider: sessionProvider, onOpen: onOpen, onOpenDetail: onOpenDetail, onStop: onStop)
          }
        }
        .padding(.leading, 10)
        .overlay(alignment: .leading) {
          Rectangle().fill(ADEColor.textPrimary.opacity(0.09)).frame(width: 1)
        }
        .padding(.leading, 6)
      }
    }
  }
}

/// One helper in the opened background-tasks row. A helper chat opens; a
/// native subagent has no chat of its own, so it opens its detail in Chat Info.
private struct CtoHelperLine: View {
  let snapshot: WorkSubagentSnapshot
  let sessionProvider: String?
  var onOpen: (@MainActor (WorkSubagentSnapshot) async -> Void)?
  var onOpenDetail: (@MainActor (WorkSubagentSnapshot) async -> Void)?
  var onStop: (@MainActor (WorkSubagentSnapshot) async -> Void)?

  private var isChat: Bool { workChatInfoChildSessionId(snapshot) != nil }

  private var statusWord: String {
    switch snapshot.status {
    case .running: return "running"
    case .standby: return "standing by"
    case .succeeded: return "done"
    case .failed: return "failed"
    case .stopped: return "stopped"
    }
  }

  private var name: String { workSubagentMeaningfulName(snapshot) }

  private var line: some View {
    HStack(spacing: 7) {
      CtoSpawnAvatar(provider: snapshot.provider ?? (isChat ? nil : sessionProvider))
      Text(name)
        .foregroundStyle(ADEColor.textPrimary)
        .fixedSize(horizontal: false, vertical: true)
      Text(statusWord)
        .foregroundStyle(snapshot.status == .failed ? ADEColor.warningText : ADEColor.textSecondary)
        .fixedSize()
    }
    .font(.caption)
    .frame(minHeight: 44)
  }

  var body: some View {
    HStack(spacing: 2) {
      if isChat {
        Button { Task { await onOpen?(snapshot) } } label: { line.contentShape(Rectangle()) }
          .buttonStyle(.plain)
          .accessibilityLabel("\(name), \(statusWord)")
          .accessibilityHint("Opens the chat")
      } else if let onOpenDetail {
        Button { Task { await onOpenDetail(snapshot) } } label: { line.contentShape(Rectangle()) }
          .buttonStyle(.plain)
          .accessibilityLabel("\(name), \(statusWord)")
          .accessibilityHint("Shows its result")
      } else {
        line
          .accessibilityElement(children: .combine)
      }
      // The same rule as the subagent card's Stop: a native helper's provider task, while it runs.
      if let onStop, workSubagentCanStopTask(snapshot) {
        Button { Task { await onStop(snapshot) } } label: {
          Image(systemName: "stop.fill")
            .font(.system(size: 9, weight: .bold))
            .foregroundStyle(ADEColor.warningText)
            .frame(width: 36, height: 36)
            .background(ADEColor.warning.opacity(0.10), in: Circle())
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(workSubagentStopLabel(snapshot))
      }
    }
  }
}

private struct CtoSpawnTrackedBadge: View {
  let accent: Color

  var body: some View {
    HStack(spacing: 4) {
      Circle()
        .fill(accent.opacity(0.85))
        .frame(width: 5, height: 5)
      Text("Tracking")
        .font(.caption2.weight(.medium))
        .foregroundStyle(ADEColor.textSecondary)
    }
    .padding(.horizontal, 6)
    .frame(minHeight: 22)
    .background(accent.opacity(0.08), in: Capsule())
    .overlay(ADEKitRim(shape: Capsule(), tint: accent))
    .fixedSize()
    .accessibilityIdentifier("Cto.StartedTask.Tracked")
  }
}

/// A chat started on another machine, drawn like a local spawn's row. A tap
/// opens it on that machine, through the Work list that knows its chats.
private struct CtoRemoteTaskRow: View {
  let chip: CtoToolChip
  let remote: CtoRemoteSpawn
  var tracked: CtoTrackedChatInfo? = nil
  var accent: Color = ADEColor.ctoAccent
  var onOpen: (@MainActor (CtoRemoteSpawn) -> Void)?

  private var canOpen: Bool { onOpen != nil && remote.sessionId != nil }

  private var line: some View {
    CtoTaskLabel(
      provider: remote.provider, title: chip.text ?? "a chat",
      status: "Started a new task on \(remote.machineName)",
      tracked: tracked != nil, accent: accent, canOpen: canOpen
    )
  }

  var body: some View {
    if canOpen, let onOpen {
      Button { onOpen(remote) } label: { line }
        .buttonStyle(.plain)
        .accessibilityLabel("Started a new task: \(chip.text ?? "a chat") on \(remote.machineName)")
        .accessibilityHint("Opens the chat")
        .accessibilityIdentifier("Cto.StartedTask")
    } else {
      line
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("Cto.StartedTask")
    }
  }
}

private struct CtoTaskLabel: View {
  let provider: String?
  let title: String
  let status: String
  let tracked: Bool
  let accent: Color
  let canOpen: Bool

  var body: some View {
    HStack(spacing: 10) {
      CtoSpawnAvatar(provider: provider)
      VStack(alignment: .leading, spacing: 2) {
        Text(status)
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
        Text(title)
          .font(.footnote.weight(.medium))
          .foregroundStyle(ADEColor.textPrimary)
      }
      .fixedSize(horizontal: false, vertical: true)
      .frame(maxWidth: .infinity, alignment: .leading)
      if tracked { CtoSpawnTrackedBadge(accent: accent) }
      if canOpen { ADESettingsChevron() }
    }
    .frame(minHeight: 44)
    .contentShape(Rectangle())
  }
}

private struct CtoSpawnAvatar: View {
  let provider: String?

  var body: some View {
    WorkProviderBareLogo(provider: provider, fallbackSymbol: "sparkle", tint: ADEColor.textSecondary, size: 18)
      .frame(width: 36, height: 36)
      .background(ADEKit.track, in: Circle())
      .overlay(ADEKitRim(shape: Circle()))
  }
}
