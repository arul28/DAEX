import SwiftUI

// Delete Lead, as the desktop does it (`deleteLeadPlan.ts`, `DeleteLeadDialog.tsx`):
// the Lead and every lane it works in, one row per lane. The crew's lanes go
// first and the Lead last, so a delete that fails halfway leaves a Lead to try
// again from.

/// One lane of a Lead, or one DAEX Cloud lane with its computer.
struct WorkLeadDeleteRow: Identifiable {
  /// What goes when the row is ticked.
  enum Kind: Equatable {
    /// The lane, on its computer.
    case lane
    /// The lane with its own DAEX Cloud computer.
    case cloud
    /// Only chats: the main checkout, or a lane whose computer is gone. Each has its own tick.
    case chats
    /// Its lane or its computer can't be reached, so it can only be kept.
    case unknown
  }

  let id: String
  let kind: Kind
  /// The lane that the Lead itself is in. The Lead goes with it.
  var own: Bool
  let name: String
  let branch: String?
  /// Nil for a lane of the computer that this phone is on.
  let machineName: String?
  /// What a sentence calls the lane's computer.
  let computer: String
  let place: SyncPlace
  /// The lane's id on its computer, and in this phone's lists.
  let laneId: String
  let listedLaneId: String
  /// The project on the lane's own computer. Every call for the lane names it.
  let target: Target?
  let cloud: CloudLaneDeleteTarget?
  /// Its DAEX Cloud computer sleeps or is gone.
  var resting = false
  /// That computer is gone: these saved copies are the last ones.
  var gone = false
  /// Another computer that is not connected now.
  var off = false
  /// The last saved copies on the Lead's own deleted computer can't outlive it.
  var mustGo = false
  var isMerged = false
  /// The chats that the Lead itself started here. One that stays is let go from the Lead.
  var crew: [TerminalSessionSummary]

  struct Target: Equatable {
    /// Marked with its computer (`syncFleetMarkedProjectId`).
    let projectId: String
    let rootPath: String?
  }
}

/// What a check says of the work that is only in a lane.
enum WorkLeadWorkCheck: Equatable {
  case checking
  /// Nobody could look, which never means "nothing".
  case failed
  case lane(LaneDeleteRisk)
  /// `unpushed` nil: its computer never said.
  case cloud(unpushed: Bool?, restedAt: Double?)
}

/// One chat under its lane.
struct WorkLeadDeleteChat: Identifiable {
  enum Role { case lead, crew, outsider }

  let id: String
  let name: String
  let role: Role
  /// "Running", "Settled", "Archived" or "Terminal", when it matters.
  let word: String?
  var isTerminal = false
  /// The chat that started it.
  let parentId: String?
  let session: TerminalSessionSummary
}

/// How deep a lane's delete goes. Its worktree always goes.
struct WorkLeadDeleteDepth: Equatable {
  var localBranch = true
  var remoteBranch = false
}

struct WorkLeadDeleteFailure: Identifiable, Equatable {
  let id: String
  let name: String
  let reason: String
  /// The lane refused to lose work that its row did not show.
  var needsForce = false
}

@MainActor
final class WorkLeadDeleteModel: ObservableObject {
  enum RowState: Equatable { case deleting, done, failed }

  /// A check that takes longer counts as failed, so a delete never waits without an end.
  static let checkLimit: Duration = .seconds(15)
  private static let leadItself = "lead"
  /// Deletes that run with their sheet hidden: the same Lead opens the same one.
  private static var running: [String: WorkLeadDeleteModel] = [:]

  private var plan: WorkLeadDeletePlan
  var lead: TerminalSessionSummary { plan.lead }
  @Published private(set) var rows: [WorkLeadDeleteRow] = []
  @Published private(set) var work: [String: WorkLeadWorkCheck] = [:]
  /// The chats of each row, the Lead first.
  @Published private(set) var chats: [String: [WorkLeadDeleteChat]] = [:]
  /// The rows whose computer did not say which chats it has.
  @Published private(set) var partial: Set<String> = []
  /// The rows that the person ticked or unticked, and the chats where no lane goes.
  @Published private(set) var ticks: [String: Bool] = [:]
  @Published private(set) var chatTicks: [String: Bool] = [:]
  @Published private(set) var depths: [String: WorkLeadDeleteDepth] = [:]
  @Published private(set) var states: [String: RowState] = [:]
  @Published private(set) var deletedChats: Set<String> = []
  @Published private(set) var failures: [WorkLeadDeleteFailure] = []
  /// A computer still says which chats it has.
  @Published private(set) var reads = 0
  @Published private(set) var isRunning = false
  /// The Lead is gone.
  @Published private(set) var isDone = false
  /// The rows whose computer said which chats it has.
  private var answered: Set<String> = []
  /// The person confirmed once. A row or chat that comes later is not ticked,
  /// so another try takes nothing new.
  @Published private(set) var confirmed = false
  /// The rows whose choices are open; `allKey` is the row for every subagent lane.
  @Published var opened: Set<String> = []
  /// The rows that show every chat.
  @Published var unfolded: Set<String> = []
  static let allKey = "all"

  private let sync: SyncService
  private let onDeleted: @MainActor (WorkLeadDeletePlan) async -> Void
  private var started = false
  private var hidden = false
  private var released = Set<String>()
  /// The chats of a row as its computer listed them, or as this phone knows them.
  private var listed: [String: [TerminalSessionSummary]] = [:]

  static func model(
    for plan: WorkLeadDeletePlan,
    sync: SyncService,
    onDeleted: @escaping @MainActor (WorkLeadDeletePlan) async -> Void
  ) -> WorkLeadDeleteModel {
    if let model = running[plan.id], model.plan.place.isSame(as: plan.place) { return model }
    return WorkLeadDeleteModel(plan: plan, sync: sync, onDeleted: onDeleted)
  }

  private init(
    plan: WorkLeadDeletePlan,
    sync: SyncService,
    onDeleted: @escaping @MainActor (WorkLeadDeletePlan) async -> Void
  ) {
    self.plan = plan
    self.sync = sync
    self.onDeleted = onDeleted
    rows = sync.leadDeleteRows(for: plan)
    for row in rows { listed[row.id] = sync.leadKnownSessions(of: row) }
    rebuildChats()
  }

  // MARK: What the sheet shows

  var title: String {
    let title = plan.lead.title.trimmingCharacters(in: .whitespacesAndNewlines)
    return title.isEmpty ? "Untitled" : title
  }

  /// Whether anything but the Lead goes from it.
  func goes(_ row: WorkLeadDeleteRow) -> Bool {
    switch row.kind {
    case .lane, .cloud: return ticks[row.id] ?? !confirmed
    case .chats: return crewChats(row).contains { goes($0, in: row) }
    case .unknown: return false
    }
  }

  /// Whether all of it goes. Nil: only a part.
  func tick(_ row: WorkLeadDeleteRow) -> Bool? {
    guard row.kind == .chats else { return goes(row) }
    let list = chats[row.id] ?? []
    if list.allSatisfy({ goes($0, in: row) }) { return !list.isEmpty }
    return list.contains { goes($0, in: row) } ? nil : false
  }

  /// Where no lane goes the chat is the choice; anywhere else it goes with its lane.
  func goes(_ chat: WorkLeadDeleteChat, in row: WorkLeadDeleteRow) -> Bool {
    if chat.role == .lead { return true }
    guard row.kind == .chats else { return goes(row) }
    return row.mustGo || (chatTicks[chat.id] ?? !confirmed) || followsParent(chat, in: row)
  }

  /// A saved copy on a deleted computer goes with the chat that started it.
  private func followsParent(_ chat: WorkLeadDeleteChat, in row: WorkLeadDeleteRow) -> Bool {
    guard row.gone else { return false }
    var seen: Set<String> = [chat.id]
    var next = chat.parentId
    while let id = next, seen.insert(id).inserted, let parent = crewChats(row).first(where: { $0.id == id }) {
      if chatTicks[id] ?? !confirmed { return true }
      next = parent.parentId
    }
    return false
  }

  private func crewChats(_ row: WorkLeadDeleteRow) -> [WorkLeadDeleteChat] {
    (chats[row.id] ?? []).filter { $0.role != .lead }
  }

  func isDeleted(_ chat: WorkLeadDeleteChat, in row: WorkLeadDeleteRow) -> Bool {
    row.kind == .chats ? deletedChats.contains(chat.id) : states[row.id] == .done
  }

  func isLocked(_ chat: WorkLeadDeleteChat, in row: WorkLeadDeleteRow) -> Bool {
    isRunning || chat.role == .lead || row.mustGo || deletedChats.contains(chat.id) || followsParent(chat, in: row)
  }

  func isLocked(_ row: WorkLeadDeleteRow) -> Bool {
    isRunning || row.mustGo || row.kind == .unknown || states[row.id] == .done
      || (row.kind == .chats && crewChats(row).allSatisfy { deletedChats.contains($0.id) })
  }

  /// This phone does not know what the lane holds, so only Manage lane, with Force, can delete it.
  func isUncheckable(_ row: WorkLeadDeleteRow) -> Bool { row.kind == .lane && work[row.id] == .failed }

  /// One short line about a lane or a chat.
  struct Fact: Identifiable {
    let text: String
    var warns = false
    var isBranch = false
    var id: String { text }
  }

  /// The row came after the person confirmed.
  func isNew(_ row: WorkLeadDeleteRow) -> Bool { confirmed && ticks[row.id] == nil }

  /// The branch that the delete is about: what the lane's computer said, else what the list knows.
  func branch(_ row: WorkLeadDeleteRow) -> String? {
    if case .lane(let risk) = work[row.id], let branch = nonEmptyTrimmed(risk.branchRef) { return normalizedPrBranchName(branch) }
    return row.branch
  }

  /// What stands under a lane's name.
  func facts(_ row: WorkLeadDeleteRow) -> [Fact] {
    let off = row.off ? "\(row.machineName ?? "Its computer") is off." : nil
    let going = goes(row)
    switch row.kind {
    case .unknown:
      return [off.map { Fact(text: "\($0) Its chats stay there as normal chats.") } ?? Fact(text: "Can’t reach it", warns: true)]
    case .chats:
      return [Fact(text: "\(row.gone ? "Its computer was deleted." : "The lane stays.") Only the ticked chats go.")]
    case .lane, .cloud:
      if !going {
        if let off { return [Fact(text: "\(off) Its chats stay there as normal chats.")] }
        return crewChats(row).isEmpty ? [] : [Fact(text: "Its chats move to your Work list.")]
      }
    }
    var facts: [Fact] = []
    if row.kind == .lane, let branch = branch(row), branch != row.name { facts.append(Fact(text: branch, isBranch: true)) }
    switch work[row.id] {
    case .checking: facts.append(Fact(text: "Checking for unsaved work…"))
    case .failed: facts.append(Fact(text: "Couldn’t check for unsaved work", warns: true))
    case .lane(let risk): if let fact = risk.workFact { facts.append(Fact(text: fact, warns: true)) }
    case .cloud(let unpushed, _):
      if unpushed == true { facts.append(Fact(text: "Work not on GitHub", warns: true)) }
      if unpushed == nil { facts.append(Fact(text: "Couldn’t check for unsaved work", warns: true)) }
    case nil: break
    }
    if isUncheckable(row), let off { facts.append(Fact(text: "\(off) Untick this lane to keep it.")) }
    if row.kind == .lane {
      let depth = depth(row)
      let takesRemote = depth.remoteBranch && remoteBlocked(row) == nil
      if depth.localBranch {
        if takesRemote { facts.append(Fact(text: "Remote branch too")) }
      } else {
        facts.append(Fact(text: takesRemote ? "Keeps its local branch" : "Keeps its branches"))
      }
    }
    return facts
  }

  /// The quiet word at the right of a chat, when its state matters.
  func word(_ chat: WorkLeadDeleteChat, in row: WorkLeadDeleteRow) -> Fact? {
    if isDeleted(chat, in: row) { return Fact(text: "Deleted") }
    if !goes(chat, in: row) { return Fact(text: "Stays") }
    if chat.role == .outsider {
      return Fact(text: ["Not from this Lead", chat.word?.lowercased()].compactMap { $0 }.joined(separator: ", "), warns: true)
    }
    return chat.role == .lead ? nil : chat.word.map { Fact(text: $0) }
  }

  /// What this phone can't say about a lane's chats.
  func chatsNote(_ row: WorkLeadDeleteRow) -> Fact? {
    guard states[row.id] != .done, !row.gone else { return nil }
    if partial.contains(row.id) { return Fact(text: "There can be more chats on \(row.computer).", warns: true) }
    return reads > 0 && !answered.contains(row.id) ? Fact(text: "Checking for more chats…") : nil
  }

  /// Another try of these can only be refused again.
  var stuck: [WorkLeadDeleteFailure] {
    failures.filter { failure in
      failure.needsForce && rows.contains { $0.id == failure.id && goes($0) && isUncheckable($0) }
    }
  }

  func depth(_ row: WorkLeadDeleteRow) -> WorkLeadDeleteDepth { depths[row.id] ?? WorkLeadDeleteDepth() }

  func remoteBlocked(_ row: WorkLeadDeleteRow) -> String? {
    switch work[row.id] {
    case .lane(let risk): return risk.remoteBranchBlocked
    case .failed: return "Couldn’t check the remote"
    default: return nil
    }
  }

  var lanesGoing: [WorkLeadDeleteRow] { rows.filter { $0.kind != .chats && goes($0) && states[$0.id] != .done } }

  /// The chats that go now, without the Lead itself.
  private func chatsGoing(in row: WorkLeadDeleteRow) -> [WorkLeadDeleteChat] {
    crewChats(row).filter { !isDeleted($0, in: row) && goes($0, in: row) }
  }

  private var chatsGoing: [WorkLeadDeleteChat] { rows.flatMap(chatsGoing) }

  /// Nothing goes before the sheet showed every chat and what is only in a lane.
  var isChecking: Bool {
    reads > 0 || lanesGoing.contains { work[$0.id] == nil || work[$0.id] == .checking }
  }

  var line: String {
    if !lanesGoing.isEmpty { return "The ticked lanes and their chats go with it." }
    if !chatsGoing.isEmpty { return "The ticked chats go with it. Every lane stays." }
    return rows.contains { ($0.kind != .chats && $0.kind != .unknown) || !$0.crew.isEmpty }
      ? "Its lanes stay. Their chats move to your Work list."
      : "Only the Lead goes. Its lane stays."
  }

  var confirmLabel: String {
    let chats = chatsGoing
    let terminals = chats.filter(\.isTerminal).count
    let also = [(lanesGoing.count, "lane"), (chats.count - terminals, "chat"), (terminals, "terminal")]
      .filter { $0.0 > 0 }
      .map { "\($0.0) \($0.1)\($0.0 == 1 ? "" : "s")" }
    switch also.count {
    case 0: return "Delete Lead"
    case 1: return "Delete Lead and \(also[0])"
    default: return "Delete Lead, \(also.dropLast().joined(separator: ", ")) and \(also[also.count - 1])"
    }
  }

  /// The ignored files that no copy keeps, in one line.
  var ignoredFilesLine: String? {
    let found = lanesGoing.compactMap { row -> LaneDeleteRisk.IgnoredFiles? in
      guard case .lane(let risk) = work[row.id] else { return nil }
      return risk.ignoredFiles
    }
    guard !found.isEmpty else { return nil }
    var names: [String] = []
    for name in found.flatMap(\.names) where !names.contains(name) { names.append(name) }
    guard !names.isEmpty else { return "Files that Git ignores are not kept." }
    let more = names.count > 3 || found.contains { $0.more == true }
    return "Files that Git ignores are not kept: \(names.prefix(3).joined(separator: ", "))\(more ? " and more" : "")."
  }

  /// The chats that can't come back: their computer is gone.
  var lastCopiesGoing: Int {
    rows.filter(\.gone).reduce(plan.leadComputerGone ? 1 : 0) { $0 + chatsGoing(in: $1).count }
  }

  /// A chat of the Lead's sleeping computer stays, so that computer has to wake.
  var wakesLead: Bool {
    guard plan.leadComputerAsleep, let own = rows.first(where: \.own) else { return plan.leadComputerAsleep }
    return own.kind == .chats || (!goes(own) && states[own.id] != .done)
  }

  /// The computers that these chats borrowed: they go too.
  var borrowed: [CloudServerInstance] {
    var found = sync.cloudBorrowedInstances(deletingChats: [plan.lead.id], keepsSubagents: true)
    for row in rows {
      let ids = Set(chatsGoing(in: row).map(\.id))
      if row.kind == .chats {
        if !ids.isEmpty { found += sync.cloudBorrowedInstances(deletingChats: ids, keepsSubagents: !row.gone) }
      } else if goes(row), states[row.id] != .done {
        found += row.cloud.map { sync.cloudBorrowedInstances(onComputer: $0.instanceId, laneId: $0.laneId) }
          ?? sync.cloudBorrowedInstances(forLaneId: row.listedLaneId, archived: ids)
      }
    }
    var seen = Set<String>()
    return found.filter { seen.insert($0.id).inserted }
  }

  /// The cloud lanes that go and whose work is not known to be on GitHub.
  var cloudLanesWithoutCopy: [WorkLeadDeleteRow] {
    lanesGoing.filter { row in
      guard row.kind == .cloud else { return false }
      if case .cloud(unpushed: false, _) = work[row.id] { return false }
      return true
    }
  }

  // MARK: Subagent lanes together

  var subagentRows: [WorkLeadDeleteRow] { rows.filter { !$0.own && $0.kind != .unknown } }
  private var changeableRows: [WorkLeadDeleteRow] { subagentRows.filter { !$0.mustGo && states[$0.id] != .done } }
  var subagentLanesGoing: [WorkLeadDeleteRow] { subagentRows.filter { $0.kind != .chats && goes($0) && states[$0.id] != .done } }
  var canChangeSubagents: Bool { !isRunning && !changeableRows.isEmpty }
  /// Nil: only a part of them goes.
  var subagentTick: Bool? {
    let ticks = subagentRows.map(tick)
    return ticks.allSatisfy { $0 == true } ? true : ticks.allSatisfy { $0 == false } ? false : nil
  }

  func toggleSubagents(_ tick: Bool) { toggle(changeableRows, tick) }

  func setSubagentDepth(_ change: (inout WorkLeadDeleteDepth) -> Void) {
    for row in subagentRows where row.kind == .lane { setDepth(row, change) }
  }

  // MARK: Choices

  func toggle(_ row: WorkLeadDeleteRow, _ tick: Bool) { toggle([row], tick) }

  private func toggle(_ targets: [WorkLeadDeleteRow], _ tick: Bool) {
    guard !isRunning else { return }
    for row in targets {
      ticks[row.id] = tick
      if row.kind == .chats { for chat in chats[row.id] ?? [] { chatTicks[chat.id] = tick } }
      // A lane that failed and stays now is no problem any more.
      if states[row.id] == .failed { states[row.id] = nil }
      failures.removeAll { $0.id == row.id }
    }
  }

  func toggle(_ chat: WorkLeadDeleteChat, in row: WorkLeadDeleteRow, _ tick: Bool) {
    guard !isRunning else { return }
    chatTicks[chat.id] = tick
    if states[row.id] == .failed { states[row.id] = nil }
    failures.removeAll { $0.id == row.id }
  }

  func setDepth(_ row: WorkLeadDeleteRow, _ change: (inout WorkLeadDeleteDepth) -> Void) {
    guard !isRunning else { return }
    var depth = depth(row)
    change(&depth)
    depths[row.id] = depth
  }

  // MARK: Checks

  func start() {
    hidden = false
    guard !started else { return }
    started = true
    let rests = plan.leadComputerGone || plan.leadComputerAsleep || rows.first(where: \.own)?.off == true
    let home = rests ? nil : sync.leadTarget(for: plan)
    if let home { readHome(home) }
    readOthers(rows, home: home)
    for row in rows { checkWork(row) }
  }

  /// One read of the Lead's own project gives the chats of all its lanes there,
  /// also the settled and archived ones that the lists here leave out.
  private func readHome(_ home: WorkLeadDeleteRow.Target) {
    reads += 1
    Task {
      let sessions = await within { [sync] in try await sync.leadSessionList(in: home, laneId: nil) }
      reads -= 1
      if let sessions, let fuller = sync.leadDeletePlan(plan, adding: sessions) {
        let known = Set(rows.map(\.id))
        plan = fuller
        rows = sync.leadDeleteRows(for: fuller)
        let new = rows.filter { !known.contains($0.id) }
        for row in new { listed[row.id] = sync.leadKnownSessions(of: row) }
        for row in rows where row.target?.projectId == home.projectId {
          answered.insert(row.id)
          listed[row.id] = row.cloud == nil ? sessions.filter { $0.laneId == row.laneId } : sessions
        }
        for row in new { checkWork(row) }
        readOthers(new, home: home)
      } else {
        partial.formUnion(rows.filter { $0.target?.projectId == home.projectId }.map(\.id))
      }
      rebuildChats()
    }
  }

  /// The lanes in other projects and on other computers, one read each. A
  /// computer that sleeps is not asked: that would wake it.
  private func readOthers(_ targets: [WorkLeadDeleteRow], home: WorkLeadDeleteRow.Target?) {
    for row in targets where !row.gone && (home == nil || row.target?.projectId != home?.projectId) {
      if row.resting || row.off || row.target == nil { partial.insert(row.id) } else { readChats(row) }
    }
  }

  private func readChats(_ row: WorkLeadDeleteRow) {
    reads += 1
    Task {
      await readChatsNow(row)
      reads -= 1
    }
  }

  private func readChatsNow(_ row: WorkLeadDeleteRow) async {
    guard let target = row.target else { return }
    let sessions = await within { [sync] in try await sync.leadSessionList(in: target, laneId: row.cloud == nil ? row.laneId : nil) }
    if let sessions {
      listed[row.id] = sessions
      answered.insert(row.id)
      partial.remove(row.id)
    } else {
      partial.insert(row.id)
    }
    rebuildChats()
  }

  private func rebuildChats() {
    let everything = rows.flatMap { ($0.crew + (listed[$0.id] ?? [])) }
    let family = workLeadFamily(of: Set(rows.flatMap { $0.crew.map(\.id) }).union([plan.lead.id]), in: everything)
    for row in rows where states[row.id] != .done {
      chats[row.id] = workLeadDeleteChats(of: row, listed: listed[row.id] ?? [], lead: plan.lead, family: family)
    }
  }

  /// Nil: no answer in time. One that comes later changes nothing on the screen.
  private func within<Answer>(_ read: @escaping @MainActor () async throws -> Answer) async -> Answer? {
    let race = Race<Answer>()
    return await withCheckedContinuation { continuation in
      race.continuation = continuation
      let limit = Task {
        try await Task.sleep(for: Self.checkLimit)
        race.finish(nil)
      }
      Task {
        let answer = try? await read()
        limit.cancel()
        race.finish(answer)
      }
    }
  }

  @MainActor
  private final class Race<Answer> {
    var continuation: CheckedContinuation<Answer?, Never>?

    func finish(_ answer: Answer?) {
      continuation?.resume(returning: answer)
      continuation = nil
    }
  }

  /// An answer after the limit still replaces "couldn't check".
  private func checkWork(_ row: WorkLeadDeleteRow) {
    guard row.kind == .lane || row.kind == .cloud else { return }
    work[row.id] = .checking
    let limit = Task { [weak self] in
      try await Task.sleep(for: Self.checkLimit)
      if self?.work[row.id] == .checking { self?.work[row.id] = .failed }
    }
    Task { [weak self, sync] in
      let answer = await sync.leadWorkCheck(of: row)
      limit.cancel()
      guard let self, !self.isRunning || self.work[row.id] == .checking else { return }
      self.work[row.id] = answer
    }
  }

  // MARK: The delete

  func confirm() {
    guard !isRunning, !isChecking, !isDone else { return }
    guard stuck.isEmpty else { return }
    isRunning = true
    failures = []
    // Another try takes only what is on the screen now.
    ticks = Dictionary(rows.map { ($0.id, goes($0)) }, uniquingKeysWith: { first, _ in first })
    for row in rows where row.kind == .chats {
      for chat in chats[row.id] ?? [] { chatTicks[chat.id] = goes(chat, in: row) }
    }
    confirmed = true
    opened = []
    Self.running[plan.id] = self
    UIAccessibility.post(notification: .announcement, argument: "Deleting Lead")
    Task { await run() }
  }

  private func run() async {
    let own = rows.first(where: \.own)
    let crew = rows.filter { !$0.own || $0.kind == .chats }
    // Each cloud lane has its own computer, so they go together. Lanes of one
    // project share its Git and go in turn.
    async let clouds: Void = runTogether(crew.filter { $0.kind == .cloud })
    async let locals: Void = runInTurn(crew.filter { $0.kind != .cloud })
    _ = await (clouds, locals)
    if failures.isEmpty {
      do { try await releaseUnlisted() } catch { fail(Self.leadItself, title, error) }
    }
    var leadWentWithLane = false
    if failures.isEmpty, let own, own.kind != .chats {
      await run(own)
      leadWentWithLane = states[own.id] == .done
    }
    if failures.isEmpty, !leadWentWithLane {
      // The Lead's lane stays, so the Lead goes alone.
      do { try await sync.deleteLeadChat(plan) } catch { fail(Self.leadItself, title, error) }
    }
    isRunning = false
    Self.running[plan.id] = nil
    try? await sync.refreshLaneSnapshots()
    guard failures.isEmpty else {
      ADEHaptics.error()
      UIAccessibility.post(notification: .announcement, argument: failureTitle)
      if hidden { tellFailures() }
      return
    }
    ADEHaptics.success()
    isDone = true
    CloudLaneActions.shared.toast = ADEToastMessage(text: "Deleted Lead “\(title)”")
    await onDeleted(plan)
  }

  private func runInTurn(_ targets: [WorkLeadDeleteRow]) async {
    for row in targets { await run(row) }
  }

  private func runTogether(_ targets: [WorkLeadDeleteRow]) async {
    await withTaskGroup(of: Void.self) { group in
      for row in targets { group.addTask { await self.run(row) } }
    }
  }

  private func run(_ row: WorkLeadDeleteRow) async {
    guard states[row.id] != .done else { return }
    do {
      for chat in row.crew where !released.contains(chat.id) && !deletedChats.contains(chat.id) && stays(chat, in: row) {
        try await sync.releaseLeadThread(chat, of: plan, at: row.place)
        released.insert(chat.id)
      }
      guard goes(row) else { return }
      switch row.kind {
      case .chats:
        // A subagent starts after its parent, so it goes first: no delete takes
        // one that is not ticked.
        states[row.id] = .deleting
        for chat in chatsGoing(in: row).sorted(by: { $0.session.startedAt > $1.session.startedAt }) {
          let keepsOne = crewChats(row).contains { $0.parentId == chat.id && !goes($0, in: row) }
          try await sync.deleteLeadThread(chat.session, of: row, keepsOne: keepsOne)
          deletedChats.insert(chat.id)
        }
        // Its chats that stay can still go in another try.
        states[row.id] = nil
        return
      case .lane:
        states[row.id] = .deleting
        try await deleteLane(row)
      case .cloud:
        states[row.id] = .deleting
        try await deleteCloudLane(row)
      case .unknown:
        return
      }
      states[row.id] = .done
    } catch {
      states[row.id] = .failed
      // Its branch can be another one now: the open row shows it before the next try.
      if row.kind == .lane { opened.insert(row.id) }
      fail(row.id, row.name, error)
    }
  }

  private func stays(_ session: TerminalSessionSummary, in row: WorkLeadDeleteRow) -> Bool {
    guard row.kind == .chats else { return !goes(row) }
    return chats[row.id]?.first { $0.id == session.id }.map { !goes($0, in: row) } ?? true
  }

  private func deleteLane(_ row: WorkLeadDeleteRow) async throws {
    let depth = depth(row)
    var risk: LaneDeleteRisk?
    if case .lane(let known) = work[row.id] { risk = known }
    do {
      try await sync.deleteLeadLane(row, depth: depth, risk: risk)
    } catch {
      // The lane refused, or its answer was lost. Look again: its row says what
      // is new, and a lane that is gone did not fail.
      let now = await sync.leadWorkCheck(of: row, goneIsNil: true)
      guard let now else { return }
      work[row.id] = now
      // Another try takes what the lane has now, so its row shows that first.
      await readChatsNow(row)
      throw error
    }
  }

  private func deleteCloudLane(_ row: WorkLeadDeleteRow) async throws {
    guard let target = row.cloud else { throw syncPlaceChangedError }
    var restedAt: Double?
    if case .cloud(_, let stamp) = work[row.id] { restedAt = stamp }
    guard let why = await sync.deleteLeadCloudLane(target, onlyIfRestedAt: restedAt) else { return }
    checkWork(row)
    throw NSError(domain: "ADE", code: 50, userInfo: [NSLocalizedDescriptionKey: why])
  }

  /// An archived chat of the Lead whose lane is on no list has no row. It stays.
  private func releaseUnlisted() async throws {
    guard let target = sync.leadTarget(for: plan) else { return }
    let shown = Set(rows.flatMap { $0.crew.map(\.id) })
    for chat in plan.threads where chat.archivedAt != nil && !shown.contains(chat.id) && !released.contains(chat.id) {
      guard isChatSession(chat), sync.cloudSessionRest(for: chat) == nil else { continue }
      try await sync.releaseLeadThread(id: chat.id, in: target)
      released.insert(chat.id)
    }
  }

  // MARK: Failures

  var failureTitle: String {
    "Lead not deleted: \(failures.count) problem\(failures.count == 1 ? "" : "s")"
  }

  private func fail(_ id: String, _ name: String, _ error: Error) {
    // The computer names a switch that this sheet does not have.
    var reason = SyncUserFacingError.message(for: error)
    let force = reason.range(of: "Enable force delete")
    if let force { reason = reason[..<force.lowerBound].trimmingCharacters(in: .whitespaces) }
    failures.append(WorkLeadDeleteFailure(id: id, name: name, reason: reason, needsForce: force != nil))
  }

  func text(of failure: WorkLeadDeleteFailure) -> String {
    let text = "\(failure.name): \(failure.reason)"
    guard failure.needsForce else { return text }
    return stuck.contains(failure)
      ? "\(text) \(Brand.name) couldn’t check it. To delete it anyway, open Manage lane in its row."
      : "\(text) Look at its row, then try again."
  }

  /// Manage lane deleted it, with the choices there.
  func deletedElsewhere(_ row: WorkLeadDeleteRow) {
    states[row.id] = .done
    failures.removeAll { $0.id == row.id }
  }

  /// The sheet closed. What failed must not leave with it.
  func hide() {
    hidden = true
    if !isRunning, !isDone, !failures.isEmpty { tellFailures() }
  }

  private func tellFailures() {
    CloudLaneActions.shared.toast = ADEToastMessage(
      text: failureTitle,
      kind: .failure,
      detail: failures.map(text(of:)).joined(separator: "\n")
    )
  }

  #if DEBUG
  /// A sheet over fixture rows. It asks no computer and deletes nothing.
  init(
    previewPlan plan: WorkLeadDeletePlan,
    rows: [WorkLeadDeleteRow],
    work: [String: WorkLeadWorkCheck],
    listed: [String: [TerminalSessionSummary]],
    partial: Set<String> = [],
    chatTicks: [String: Bool] = [:],
    ticks: [String: Bool] = [:],
    reads: Int = 0,
    states: [String: RowState] = [:],
    failures: [WorkLeadDeleteFailure] = [],
    opened: Set<String> = []
  ) {
    self.plan = plan
    sync = SyncMenuSafePublisher.shared.service
    onDeleted = { _ in }
    started = true
    self.rows = rows
    self.work = work
    self.listed = listed
    self.partial = partial
    self.chatTicks = chatTicks
    self.ticks = ticks
    self.reads = reads
    self.states = states
    self.failures = failures
    self.opened = opened
    rebuildChats()
  }
  #endif
}

/// `start` and every chat that one of them started, at any depth.
func workLeadFamily(of start: Set<String>, in sessions: [TerminalSessionSummary], subagentsOnly: Bool = false) -> Set<String> {
  var family = start
  var grew = true
  while grew {
    grew = false
    for session in sessions where !family.contains(session.id) && (!subagentsOnly || session.spawnKind == .subagent) {
      guard let parent = workParentChatRowId(session.orchestrationParentSessionId), family.contains(parent) else { continue }
      family.insert(session.id)
      grew = true
    }
  }
  return family
}

/// The chats of a row by name: the Lead, what runs, the rest of its crew, then
/// the others that go with the lane, and last what is settled or archived. The
/// desktop has the same order (`deleteLeadPlan.ts`). A chat's own terminals and
/// its side chat are parts of it.
func workLeadDeleteChats(
  of row: WorkLeadDeleteRow,
  listed: [TerminalSessionSummary],
  lead: TerminalSessionSummary,
  family: Set<String>,
  now: Date = Date()
) -> [WorkLeadDeleteChat] {
  let sideChats = Set(listed.compactMap { nonEmptyTrimmed($0.sideChatSessionId) })
  let crew = Set(row.crew.map(\.id))
  var seen: Set<String> = [lead.id]
  var sessions = (listed + row.crew).filter { session in
    let owner = nonEmptyTrimmed(session.chatSessionId)
    return (owner == nil || owner == session.id) && !sideChats.contains(session.id) && seen.insert(session.id).inserted
  }
  if row.kind == .chats || row.kind == .unknown {
    // No lane goes here, so only the Lead's own chats are a choice.
    let own = workLeadFamily(of: crew, in: sessions, subagentsOnly: true)
    sessions.removeAll { !own.contains($0.id) }
  }
  let ranked = sessions.map { session -> (rank: Int, chat: WorkLeadDeleteChat) in
    let phase = workSessionRowPresentation(session: session, summary: nil, now: now).phase
    let isTerminal = ["", "shell"].contains(session.toolType?.trimmingCharacters(in: .whitespaces).lowercased() ?? "")
      && !crew.contains(session.id)
    let isRunning = !row.resting && !row.off && (phase == .running || phase == .starting)
    let isCrew = family.contains(session.id)
    let word = session.archivedAt != nil ? "Archived"
      : phase == .settled ? "Settled"
      : isRunning ? "Running" : isTerminal ? "Terminal" : nil
    let rank = session.archivedAt != nil ? 5 : phase == .settled ? 4 : !isCrew ? 3 : isRunning ? 1 : 2
    return (rank, WorkLeadDeleteChat(
      id: session.id,
      name: nonEmptyTrimmed(session.title) ?? "Untitled chat",
      role: isCrew ? .crew : .outsider,
      word: word,
      isTerminal: isTerminal,
      parentId: workParentChatRowId(session.orchestrationParentSessionId),
      session: session
    ))
  }
  let leadChat = WorkLeadDeleteChat(
    id: lead.id, name: nonEmptyTrimmed(lead.title) ?? "Untitled", role: .lead, word: nil, parentId: nil, session: lead
  )
  return (row.own ? [leadChat] : [])
    + ranked.sorted { ($0.rank, $0.chat.session.startedAt, $0.chat.id) < ($1.rank, $1.chat.session.startedAt, $1.chat.id) }.map(\.chat)
}

// MARK: - Rows and calls

extension SyncService {
  /// One row per lane, or per cloud computer. The Lead's own lane is the first one.
  func leadDeleteRows(for plan: WorkLeadDeletePlan) -> [WorkLeadDeleteRow] {
    let openLanes = Dictionary(localLanes().map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    let pullRequests = Dictionary(grouping: localPullRequests(), by: \.laneId)
    var rows: [WorkLeadDeleteRow] = []

    func add(_ session: TerminalSessionSummary, at place: SyncPlace, gone: Bool, own: Bool) {
      let laneId = workParseRemoteLaneId(session.laneId)?.laneId ?? session.laneId
      let isOpen = place.isSame(as: openProjectPlace)
      let project = leadProject(of: session, at: place)
      let listedLaneId = isOpen ? laneId : place.machineKey.map {
        workRemoteLaneId(machineKey: $0, laneId: laneId, checkoutProjectId: project?.id)
      } ?? session.laneId
      let cloud = gone ? nil : cloudLaneDeleteTarget(laneId: listedLaneId, laneName: session.laneName, sync: self)
      let id = cloud.map { "cloud:\($0.instanceId)" } ?? "\(place.machineKey ?? "")|\(project?.id ?? "")|\(laneId)"
      if let index = rows.firstIndex(where: { $0.id == id }) {
        guard !own else { return }
        rows[index].crew.append(session)
        return
      }
      let openLane = isOpen ? openLanes[laneId] : nil
      let rosterLane = openLane == nil ? project?.lanes.first { $0.id == laneId } : nil
      let isPrimary = (openLane?.laneType ?? rosterLane?.laneType).map { $0 == "primary" }
        ?? (laneShareDisplayLaneName(session.laneName) == "Main checkout")
      let resting = cloudSessionRest(for: session) != nil
      let off = !resting && !gone && place.machineKey.map { machineKey in
        machineKey == focusedMachineKey
          ? presentedConnectionState.isHostUnreachable
          : machineFleet?.isLive(machineKey) != true && machineFleet?.accountShowsAwake(machineKey) != true
      } == true
      let kind: WorkLeadDeleteRow.Kind
      if isPrimary || gone {
        kind = .chats
      } else if cloud != nil {
        kind = .cloud
      } else if openLane != nil || rosterLane != nil, project?.target != nil, !resting {
        kind = .lane
      } else {
        kind = .unknown
      }
      // An archived chat of a lane that is on no list: nothing to choose, so it stays.
      if kind == .unknown, !own, session.archivedAt != nil { return }
      let states = isOpen ? (pullRequests[laneId] ?? []).map { $0.state.lowercased() } : []
      rows.append(WorkLeadDeleteRow(
        id: id,
        kind: kind,
        own: own,
        name: isPrimary ? "Main checkout" : openLane?.displayName ?? rosterLane?.name ?? cloud?.laneName ?? laneShareDisplayLaneName(session.laneName),
        branch: nonEmptyTrimmed(normalizedPrBranchName(openLane?.branchRef ?? rosterLane?.branchRef)),
        machineName: place.machineKey == focusedMachineKey || cloud != nil || gone ? nil : machineName(of: place),
        computer: cloud != nil || place.machineKey.map(isCloudFleetKey) == true ? "its \(Brand.cloudName) computer" : machineName(of: place),
        place: place,
        laneId: laneId,
        listedLaneId: listedLaneId,
        target: project?.target,
        cloud: cloud,
        resting: resting,
        gone: gone,
        off: off,
        mustGo: gone && plan.leadComputerGone && place.isSame(as: plan.place),
        isMerged: states.contains("merged") && states.allSatisfy { $0 == "merged" || $0 == "closed" },
        crew: own ? [] : [session]
      ))
    }

    add(plan.lead, at: plan.place, gone: plan.leadComputerGone, own: true)
    for thread in plan.threads {
      guard let place = plan.threadPlaces[thread.id] else { continue }
      add(thread, at: place, gone: plan.deletedThreadIds.contains(thread.id), own: false)
    }
    // A cloud lane goes with its computer, and so does all that is on it.
    for cloud in rows where cloud.kind == .cloud {
      let with = rows.filter { $0.cloud == nil && $0.place.machineKey == cloud.place.machineKey }
      guard !with.isEmpty, let index = rows.firstIndex(where: { $0.id == cloud.id }) else { continue }
      rows[index].crew += with.flatMap(\.crew)
      rows[index].own = cloud.own || with.contains(where: \.own)
      rows.removeAll { row in with.contains { $0.id == row.id } }
    }
    func order(_ row: WorkLeadDeleteRow) -> Int {
      if row.own { return 0 }
      switch row.kind {
      case .lane, .cloud: return 1
      case .chats: return 2
      case .unknown: return 3
      }
    }
    return (0...3).flatMap { place in rows.filter { order($0) == place } }
  }

  private struct LeadProject {
    let id: String
    let lanes: [RemoteRosterLane]
    let target: WorkLeadDeleteRow.Target?
  }

  /// The project that a row's lane is in, on its own computer.
  private func leadProject(of session: TerminalSessionSummary, at place: SyncPlace) -> LeadProject? {
    guard let machineKey = place.machineKey else { return nil }
    let projects = machineKey == focusedMachineKey
      ? rosterProjectsIncludingOlderChats
      : machineFleet?.machine(for: machineKey)?.projects ?? []
    if place.isSame(as: openProjectPlace), let activeProjectId {
      return LeadProject(
        id: place.projectId ?? activeProjectId,
        lanes: projects.first { $0.projectId == place.projectId }?.lanes ?? [],
        target: WorkLeadDeleteRow.Target(
          projectId: syncFleetMarkedProjectId(machineKey: machineKey, projectId: activeProjectId),
          rootPath: activeProjectRootPath
        )
      )
    }
    // A DAEX Cloud computer has one copy, so its place names no project.
    let location = place.projectId == nil ? leadThreadLocation(session) : nil
    guard let projectId = place.projectId ?? (location?.machineKey == machineKey ? location?.projectId : nil) else { return nil }
    let project = projects.first { $0.projectId == projectId }
    return LeadProject(
      id: projectId,
      lanes: project?.lanes ?? [],
      target: WorkLeadDeleteRow.Target(
        projectId: syncFleetMarkedProjectId(machineKey: machineKey, projectId: projectId),
        rootPath: place.rootPath ?? project?.rootPath
      )
    )
  }

  func leadTarget(for plan: WorkLeadDeletePlan) -> WorkLeadDeleteRow.Target? {
    leadProject(of: plan.lead, at: plan.place)?.target
  }

  /// The chats of a lane, or of the whole project, as their computer lists them.
  func leadSessionList(in target: WorkLeadDeleteRow.Target, laneId: String?) async throws -> [TerminalSessionSummary] {
    var args: [String: Any] = [
      "limit": NSNull(), "includeArchived": true, "conditional": true, "omitNullFields": true,
    ]
    if let laneId { args["laneId"] = laneId }
    let raw = try await sendCommand(
      action: "work.listSessions",
      args: args,
      disconnectOnTimeout: false,
      targetProjectId: target.projectId,
      targetProjectRootPath: target.rootPath,
      queueWhenOffline: false
    )
    // An older computer answers with the bare list.
    return try await decodeHydrationPayloadOffMain(
      (raw as? [String: Any])?["sessions"] ?? raw,
      as: [TerminalSessionSummary].self,
      domainLabel: "Lead chats"
    )
  }

  /// `plan` with the threads that `listed`, a list of the Lead's own project, has more.
  func leadDeletePlan(_ plan: WorkLeadDeletePlan, adding listed: [TerminalSessionSummary]) -> WorkLeadDeletePlan? {
    let project = leadProject(of: plan.lead, at: plan.place)
    let isOpen = plan.place.isSame(as: openProjectPlace)
    let more = listed.map { session -> TerminalSessionSummary in
      guard !isOpen, let machineKey = plan.place.machineKey, let project else { return session }
      var session = session
      session.laneId = workRemoteLaneId(machineKey: machineKey, laneId: session.laneId, checkoutProjectId: project.id)
      session.checkoutProjectId = project.id
      return session
    }
    let known = plan.threads
    guard let found = leadDeletePlan(for: plan.lead, at: plan.place, sessions: more, chatSummaries: [:], listedCount: 0) else { return nil }
    let new = found.threads.filter { thread in !known.contains { $0.id == thread.id } }
    return WorkLeadDeletePlan(
      lead: plan.lead,
      place: plan.place,
      threads: known + new,
      threadPlaces: plan.threadPlaces.merging(found.threadPlaces) { old, _ in old },
      threadCount: max(plan.threadCount, known.count + new.count),
      leadComputerGone: plan.leadComputerGone,
      leadComputerAsleep: plan.leadComputerAsleep,
      deletedThreadIds: plan.deletedThreadIds
    )
  }

  /// The chats of a row's lane that this phone has, with no question to its computer.
  func leadKnownSessions(of row: WorkLeadDeleteRow) -> [TerminalSessionSummary] {
    guard let machineKey = row.place.machineKey else { return [] }
    let projects = machineKey == focusedMachineKey
      ? rosterProjectsIncludingOlderChats
      : ((machineFleet?.machines ?? []) + (machineFleet?.restingCloudMachines ?? []))
        .first { $0.machineKey == machineKey }?.projects ?? []
    return projects
      .flatMap(\.chats)
      .filter { row.cloud != nil || $0.laneId == row.laneId }
      .map { $0.asTerminalSessionSummary(laneName: row.name) }
  }

  func leadWorkCheck(of row: WorkLeadDeleteRow) async -> WorkLeadWorkCheck {
    await leadWorkCheck(of: row, goneIsNil: false) ?? .failed
  }

  /// `goneIsNil`: a lane that its computer does not have any more answers nil.
  func leadWorkCheck(of row: WorkLeadDeleteRow, goneIsNil: Bool) async -> WorkLeadWorkCheck? {
    if let cloud = row.cloud {
      guard let client = await cloudServerClient(), let instance = try? await client.instance(cloud.instanceId) else { return .failed }
      return .cloud(unpushed: instance.laneWork?.unpushed, restedAt: instance.savedRestStamp)
    }
    guard let target = row.target,
          canInvokeRemoteAction("lanes.getDeleteRisk", targetProjectId: target.projectId)
    else { return .failed }
    do {
      return .lane(try await sendDecodableCommand(
        action: "lanes.getDeleteRisk",
        args: ["laneId": row.laneId],
        disconnectOnTimeout: false,
        targetProjectId: target.projectId,
        targetProjectRootPath: target.rootPath,
        queueWhenOffline: false,
        as: LaneDeleteRisk.self
      ))
    } catch {
      let gone = goneIsNil && error.localizedDescription.localizedCaseInsensitiveContains("lane not found")
      return gone ? nil : .failed
    }
  }

  /// Uncommitted work goes only when the row showed it.
  func deleteLeadLane(_ row: WorkLeadDeleteRow, depth: WorkLeadDeleteDepth, risk: LaneDeleteRisk?) async throws {
    guard let target = row.target else { throw syncPlaceChangedError }
    let takesRemote = depth.remoteBranch && risk.map { $0.remoteBranchBlocked == nil } == true
    try await deleteLane(
      row.laneId,
      deleteBranch: depth.localBranch,
      deleteRemoteBranch: takesRemote,
      force: risk?.dirty == true,
      expectedBranch: nonEmptyTrimmed(risk?.branchRef) ?? row.branch,
      expectedRemoteCommit: takesRemote ? risk?.remoteBranchCommit : nil,
      queueWhenOffline: false,
      targetProjectId: target.projectId,
      targetProjectRootPath: target.rootPath
    )
    if let projectId = syncFleetParseMarkedProjectId(target.projectId)?.projectId {
      SyncLaneCheckouts.shared.forget(laneId: row.listedLaneId, projectId: projectId)
    }
  }

  /// Why the lane's computer is still there; nil when it is gone.
  func deleteLeadCloudLane(_ target: CloudLaneDeleteTarget, onlyIfRestedAt: Double?) async -> String? {
    guard let client = await cloudServerClient() else { return "Sign in to \(Brand.name), then try again." }
    if let why = await CloudLaneComputerDelete.notOnThisAccount(target.instanceId, client: client) { return why }
    let outcome = await CloudLaneComputerDelete.run(
      client: client,
      instanceId: target.instanceId,
      accountMachineKey: target.accountMachineKey,
      laneId: target.laneId,
      onlyIfRestedAt: onlyIfRestedAt,
      sync: self
    )
    await refreshCloudServerInstances()
    if outcome.checkAgain {
      return outcome.failure ?? "This computer was used after \(Brand.name) checked its work. Look at its row, then try again."
    }
    return outcome.failure
  }

  /// A chat of the Lead's own project that no list here has.
  func releaseLeadThread(id sessionId: String, in target: WorkLeadDeleteRow.Target) async throws {
    _ = try await sendCommand(
      action: "chat.updateSession",
      args: ["sessionId": sessionId, "spawnKind": AgentChatSpawnKind.peer.wireValue],
      disconnectOnTimeout: false,
      targetProjectId: target.projectId,
      targetProjectRootPath: target.rootPath,
      queueWhenOffline: false
    )
  }

  /// Deletes one chat and leaves the ones that it started, so nothing goes
  /// that is not ticked. Only a computer that is awake can do that, so a
  /// sleeping one wakes when such a chat stays (`keepsOne`).
  func deleteLeadThread(_ chat: TerminalSessionSummary, of row: WorkLeadDeleteRow, keepsOne: Bool) async throws {
    if row.resting {
      guard keepsOne, !row.gone else {
        return try await deleteLeadThread(chat, at: row.place, permanent: row.gone)
      }
      return try await deleteChatSession(sessionId: chat.id, at: row.place, keepSubagents: true)
    }
    guard let target = row.target else { throw syncPlaceChangedError }
    _ = try await sendCommand(
      action: "chat.delete",
      args: ["sessionId": chat.id, "keepSubagents": true],
      disconnectOnTimeout: false,
      targetProjectId: target.projectId,
      targetProjectRootPath: target.rootPath,
      queueWhenOffline: false
    )
    evictWorkExtraRetainedSession(id: chat.id)
    refreshBorrowedAfterDelete()
  }
}
