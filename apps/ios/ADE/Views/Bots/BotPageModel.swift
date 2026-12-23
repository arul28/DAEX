import Combine
import Foundation
import SwiftUI

/// What a scout's page last read, kept in `ScreenMemory` per account, so its
/// profile and settings open on their rows. The computer is left out: it shows
/// what is open now. A class: sign-out drops it, and a page still open then
/// writes only to its own copy.
@MainActor
private final class BotPageMemory {
  var identity: CtoIdentity?
  var memory: CtoMemory?
  var children: [AgentChatSessionSummary] = []
  var needs: [CtoNeed] = []
  var outputs: BotOutputs?
  var savedToolUse: [SessionToolUse]?
  var routines: [AgentChatScheduledWorkItem] = []
  var eventTriggers: [BotEventTrigger] = []
  /// The parts read at least once: an empty list there is an answer.
  var parts: Set<String> = []

  static func shared(botId: String) -> BotPageMemory {
    let scope = AccountService.shared.identity?.userId ?? "-"
    if let known: BotPageMemory = ScreenMemory.shared.value("scout-page:\(botId)", scope: scope) { return known }
    let created = BotPageMemory()
    ScreenMemory.shared.store(created, "scout-page:\(botId)", scope: scope)
    return created
  }
}

/// The page's reads of the scout's home: identity, memory, activity, its
/// computer. Each one runs only while the home is live (a read never wakes a
/// resting cloud computer); a write wakes it, as on desktop.
@MainActor
final class BotPageModel: ObservableObject {
  let botId: String
  @Published var identity: CtoIdentity? { didSet { kept?.identity = identity } }
  @Published var memory: CtoMemory? { didSet { kept?.memory = memory } }
  @Published var children: [AgentChatSessionSummary] { didSet { kept?.children = children } }
  @Published var needs: [CtoNeed] { didSet { kept?.needs = needs } }
  /// Its PRs and proof (`chat.listOutputs`); nil until read.
  @Published var outputs: BotOutputs? { didSet { kept?.outputs = outputs } }
  @Published var computer: BotComputerSnapshot?
  /// A resting cloud scout's last saved tools (the account copy); nil until read.
  @Published var savedToolUse: [SessionToolUse]? { didSet { kept?.savedToolUse = savedToolUse } }
  @Published var routines: [AgentChatScheduledWorkItem] { didSet { kept?.routines = routines } }
  /// Webhook and email automations that ring its chat.
  @Published var eventTriggers: [BotEventTrigger] { didSet { kept?.eventTriggers = eventTriggers } }
  private let kept: BotPageMemory?
  /// The parts this page read itself. A remembered part is read again.
  private(set) var readParts: Set<String> = []
  /// Texting from Messages. Its changes are this model's too.
  let texting = ScoutTextsModel()
  @Published var loading: Set<String> = []
  @Published var errors: [String: String] = [:]
  /// Bumped after each saved write: the settings pages say "Saved".
  @Published var savedTick = 0
  /// The preview screens: no host.
  var isFixture = false { didSet { texting.isFixture = isFixture } }
  private var textingChanges: AnyCancellable?

  /// `remembers` is off for a fixture.
  init(botId: String, remembers: Bool = false) {
    self.botId = botId
    let kept = remembers ? BotPageMemory.shared(botId: botId) : nil
    self.kept = kept
    _identity = Published(initialValue: kept?.identity)
    _memory = Published(initialValue: kept?.memory)
    _children = Published(initialValue: kept?.children ?? [])
    _needs = Published(initialValue: kept?.needs ?? [])
    _outputs = Published(initialValue: kept?.outputs)
    _savedToolUse = Published(initialValue: kept?.savedToolUse)
    _routines = Published(initialValue: kept?.routines ?? [])
    _eventTriggers = Published(initialValue: kept?.eventTriggers ?? [])
    textingChanges = texting.objectWillChange.sink { [weak self] in self?.objectWillChange.send() }
  }

  /// Whether `key`'s rows are an answer, from this page or an earlier one.
  /// Without one, an empty list says nothing.
  func knows(_ key: String) -> Bool {
    isFixture || readParts.contains(key) || kept?.parts.contains(key) == true
  }

  private func read<T>(_ key: String, _ body: () async throws -> T, apply: (T) -> Void) async {
    guard !isFixture else { return }
    loading.insert(key)
    defer { loading.remove(key) }
    do {
      apply(try await body())
      readParts.insert(key)
      kept?.parts.insert(key)
      errors.removeValue(forKey: key)
    } catch {
      // The page went away or its computer changed state: nothing failed, and
      // the next visit must not open on an error.
      guard !Task.isCancelled else { return }
      errors[key] = error.localizedDescription
    }
  }

  func loadIdentity(_ bot: BotSummary, sync: SyncService) async {
    guard sync.botHomeView(bot).live else { return }
    await read("identity", { try await sync.botsCall(bot, method: "getState", as: CtoSnapshot.self) }) { identity = $0.identity }
  }

  func loadMemory(_ bot: BotSummary, sync: SyncService) async {
    guard sync.botHomeView(bot).live else { return }
    await read("memory", { try await sync.botsCall(bot, method: "getMemory", as: CtoMemory.self) }) { memory = $0 }
  }

  func loadActivity(_ bot: BotSummary, sync: SyncService) async {
    guard sync.botHomeView(bot).live else { return }
    await read("children", { try await sync.botsCall(bot, method: "chat.listChildren", as: [AgentChatSessionSummary].self) }) { children = $0 }
    await read("needs", { try await sync.botsCall(bot, method: "getNeeds", as: CtoNeedsSnapshot.self) }) { needs = $0.needs }
    await read("outputs", { try await sync.botsCall(bot, method: "chat.listOutputs", as: BotOutputs.self) }) { outputs = $0 }
  }

  func loadComputer(_ bot: BotSummary, sync: SyncService) async {
    let view = sync.botHomeView(bot)
    if view.resting {
      await loadSavedToolUse(bot, sync: sync)
      return
    }
    guard view.live else { return }
    await read("computer", { try await sync.botsCall(bot, method: "computerView", as: BotComputerSnapshot.self) }) {
      sync.noteBotToolSeat($0, botId: bot.id)
      computer = $0
    }
    // A home that answers for a computer it did not wake: what the copy saved.
    if computer?.resting == true { await loadSavedToolUse(bot, sync: sync) }
  }

  /// What a resting cloud scout last had open, from the account copy. Never wakes it.
  private func loadSavedToolUse(_ bot: BotSummary, sync: SyncService) async {
    guard !isFixture else { return }
    await read("saved", {
      guard let client = await sync.cloudServerClient() else { return [SessionToolUse]() }
      let origin = bot.kind == .cto ? bot.project?.origin : nil
      let summary = try await client.botCopyToolUse(botId: bot.id, origin: origin)
      return summary.available ? (summary.copy?.toolUse ?? []) : []
    }) { savedToolUse = $0 }
  }

  /// Every routine, finished ones too: Settings shows what recently ran.
  func loadRoutines(_ bot: BotSummary, sync: SyncService) async {
    guard sync.botHomeView(bot).live else { return }
    await read("routines", {
      try await sync.botsCall(bot, method: "chat.listScheduledWork", args: ["includeTerminal": true], as: [AgentChatScheduledWorkItem].self)
    }) { routines = $0 }
  }

  func setRoutinePaused(_ item: AgentChatScheduledWorkItem, paused: Bool, bot: BotSummary, sync: SyncService) async throws {
    _ = try await sync.botsCall(bot, method: "chat.setScheduledWorkItemPaused", args: ["scheduleId": item.id, "paused": paused])
    savedTick += 1
    await loadRoutines(bot, sync: sync)
  }

  func resumeAllRoutines(bot: BotSummary, sync: SyncService) async throws {
    _ = try await sync.botsCall(bot, method: "chat.setScheduledWorkPaused", args: ["paused": false])
    savedTick += 1
    await loadRoutines(bot, sync: sync)
  }

  func runRoutineNow(_ item: AgentChatScheduledWorkItem, bot: BotSummary, sync: SyncService) async throws -> AgentChatRunScheduledWorkNowResult {
    let result = try await sync.botsCall(bot, method: "chat.runScheduledWorkNow", args: ["scheduleId": item.id], as: AgentChatRunScheduledWorkNowResult.self)
    await loadRoutines(bot, sync: sync)
    return result
  }

  func cancelRoutine(_ item: AgentChatScheduledWorkItem, bot: BotSummary, sync: SyncService) async throws {
    _ = try await sync.botsCall(bot, method: "chat.cancelScheduledWork", args: ["scheduleId": item.id])
    savedTick += 1
    await loadRoutines(bot, sync: sync)
  }

  func updateIdentity(_ patch: CtoIdentityPatch, bot: BotSummary, sync: SyncService) async throws {
    let data = try JSONEncoder().encode(patch)
    let patchArgs = (try JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
    let snapshot = try await sync.botsCall(bot, method: "updateIdentity", args: ["patch": patchArgs], as: CtoSnapshot.self)
    identity = snapshot.identity
    savedTick += 1
  }

  func updateNotes(scope: String, text: String, baseHash: String?, bot: BotSummary, sync: SyncService) async throws {
    var args: [String: Any] = ["scope": scope, "text": text]
    if let baseHash { args["baseHash"] = baseHash }
    memory = try await sync.botsCall(bot, method: "updateNotes", args: args, as: CtoMemory.self)
    savedTick += 1
  }

  func updateOpenWork(op: String, id: String? = nil, text: String? = nil, bot: BotSummary, sync: SyncService) async throws {
    var args: [String: Any] = ["op": op]
    if let id { args["id"] = id }
    if let text { args["text"] = text }
    memory = try await sync.botsCall(bot, method: "updateOpenWork", args: args, as: CtoMemory.self)
    savedTick += 1
  }

  /// One whole skill, or nil when it is gone (the home answers `null`).
  func readSkill(_ name: String, bot: BotSummary, sync: SyncService) async throws -> CtoSkillFile? {
    try await sync.botsCall(bot, method: "getSkill", args: ["name": name], as: CtoSkillFile?.self)
  }

  func writeSkill(_ name: String, text: String, baseHash: String?, bot: BotSummary, sync: SyncService) async throws -> CtoSkillWrite {
    var args: [String: Any] = ["name": name, "text": text]
    if let baseHash { args["baseHash"] = baseHash }
    let write = try await sync.botsCall(bot, method: "writeSkill", args: args, as: CtoSkillWrite.self)
    memory = write.memory
    savedTick += 1
    return write
  }

  func deleteSkill(_ name: String, bot: BotSummary, sync: SyncService) async throws {
    memory = try await sync.botsCall(bot, method: "deleteSkill", args: ["name": name], as: CtoMemory.self)
    savedTick += 1
  }

  func searchArchive(query: String, kinds: [String], before: Int? = nil, bot: BotSummary, sync: SyncService) async throws -> CtoArchivePage {
    var args: [String: Any] = ["limit": 20]
    let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
    if !trimmed.isEmpty { args["query"] = trimmed }
    if !kinds.isEmpty { args["kinds"] = kinds }
    if let before { args["before"] = before }
    return try await sync.botsCall(bot, method: "searchMemoryArchive", args: args, as: CtoArchivePage.self)
  }

  func recallArchived(_ entry: CtoArchiveEntry, bot: BotSummary, sync: SyncService) async throws {
    memory = try await sync.botsCall(bot, method: "recallArchivedNote", args: ["id": entry.id], as: CtoMemory.self)
    savedTick += 1
  }

  func refreshContext(bot: BotSummary, sync: SyncService) async throws -> CtoRefreshContextResult {
    try await sync.botsCall(bot, method: "refreshContext", as: CtoRefreshContextResult.self)
  }

  func previewSystemPrompt(bot: BotSummary, sync: SyncService) async throws -> CtoSystemPromptPreview {
    try await sync.botsCall(bot, method: "previewSystemPrompt", as: CtoSystemPromptPreview.self)
  }

  func noteSaved() { savedTick += 1 }
}
