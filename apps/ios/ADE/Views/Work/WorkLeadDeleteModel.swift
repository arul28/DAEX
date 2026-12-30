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
  /// What a sentence calls the lane's computer.
  let computer: String
  let place: SyncPlace
  /// The lane's id on its computer, and in this phone's lists.
  let laneId: String
  let listedLaneId: String
  /// The project on the lane's own computer. Every call for the lane names it.
  let target: Target?
  let cloud: CloudLaneDeleteTarget?
  /// Its DAEX Cloud computer is not connected here, or is gone.
  var resting = false
  /// The account says that this computer sleeps.
  var asleep = false
  /// That computer is gone: these saved copies are the last ones.
  var gone = false
  /// Another computer that is not connected now.
  var off = false
  /// The last saved copies on the Lead's own deleted computer can't outlive it.
  var mustGo = false
  var isMerged = false
  /// The lane's look in the Work list.
  var color: String?
  var icon: LaneIcon?
  var emoji: String?
  /// What its DAEX Cloud computer is, as far as the account said.
  var machine: Machine?
  /// The Lead's subagents here, at each depth. One that stays is let go.
  var crew: [TerminalSessionSummary]

  struct Machine: Equatable {
    /// "Linux, full computer, Large".
    var facts: String?
  }

  struct Target: Equatable {
    /// Marked with its computer (`syncFleetMarkedProjectId`).
    let projectId: String
    let rootPath: String?
  }
}

/// One project on one computer, and how to ask it.
struct WorkLeadCopy {
  let place: SyncPlace
  let target: WorkLeadDeleteRow.Target
  let computer: String
}

/// What a check says of the work that is only in a lane.
enum WorkLeadWorkCheck: Equatable {
  case checking
  /// Nobody could look, which never means "nothing".
  case failed
  case lane(LaneDeleteRisk)
  /// `unpushed` nil: its computer never said.
  case cloud(unpushed: Bool?, restedAt: Double?, asleep: Bool = false)
}

/// The check of each lane. Only its newest one counts: the answer or the time
/// limit of an older one changes nothing.
struct WorkLeadWorkChecks {
  private(set) var answers: [String: WorkLeadWorkCheck] = [:]
  private var current: [String: Int] = [:]
  /// The last answer about a cloud lane's computer. A check that fails later
  /// takes nothing from the rest that the person saw.
  private var computers: [String: WorkLeadWorkCheck] = [:]

  init(_ answers: [String: WorkLeadWorkCheck] = [:]) { self.answers = answers }

  mutating func start(_ lane: String) -> Int {
    let check = (current[lane] ?? 0) + 1
    current[lane] = check
    answers[lane] = .checking
    return check
  }

  mutating func timeOut(_ check: Int, of lane: String) {
    if current[lane] == check, answers[lane] == .checking { answers[lane] = .failed }
  }

  /// Also after the time limit: an answer is better than "couldn't check".
  mutating func finish(_ check: Int, of lane: String, _ answer: WorkLeadWorkCheck) {
    guard current[lane] == check else { return }
    answers[lane] = answer
    if case .cloud = answer { computers[lane] = answer }
  }

  /// What a cloud delete may count on. Nil: nobody ever read the computer.
  func computer(_ lane: String) -> WorkLeadWorkCheck? {
    if case .cloud = answers[lane] { return answers[lane] }
    return computers[lane]
  }
}

/// What the owner of a lane says directly before the lane goes.
enum WorkLeadOwnerAnswer {
  /// Every chat of the lane's project now.
  case chats([TerminalSessionSummary])
  /// The same DAEX Cloud computer still sleeps, so nothing new can be on it.
  case asleep
  /// That computer woke, slept again or is another one by now.
  case changed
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

extension WorkLeadDeleteDepth {
  mutating func set(_ part: LaneDeleteChecklist.Part, _ on: Bool) {
    switch part {
    case .worktree: break
    case .localBranch: localBranch = on
    case .remoteBranch: remoteBranch = on
    }
  }
}

struct WorkLeadDeleteFailure: Identifiable, Equatable {
  let id: String
  let name: String
  let reason: String
  /// The lane refused to lose work that its row did not show.
  var needsForce = false
}

/// Ordered blocker surfaced in the fixed footer bar so the user can jump directly to it.
struct WorkLeadBlocker: Identifiable, Equatable {
  enum Kind: Equatable { case hard, confirm, failure }

  let rowId: String
  let laneName: String
  let kind: Kind
  let reason: String
  var id: String { "\(rowId):\(reason)" }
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
  @Published private var checks = WorkLeadWorkChecks()
  var work: [String: WorkLeadWorkCheck] { checks.answers }
  /// The checks as the person saw them at the press. An answer that comes
  /// during the delete is for the next press.
  private var confirmedChecks = WorkLeadWorkChecks()
  /// The chats of each row, the Lead first.
  @Published private(set) var chats: [String: [WorkLeadDeleteChat]] = [:]
  /// The rows whose computer did not say which chats it has.
  @Published private(set) var partial: Set<String> = []
  /// The rows that the person ticked or unticked, and the chats where no lane goes.
  @Published private(set) var ticks: [String: Bool] = [:]
  @Published private(set) var chatTicks: [String: Bool] = [:]
  @Published private(set) var depths: [String: WorkLeadDeleteDepth] = [:]
  /// Per-row extra branch selections (e.g. checked-out branch on a mismatch or reflog branches).
  @Published private(set) var extraBranchesByRow: [String: LaneDeleteExtraBranches] = [:]
  /// Last seeded branch identity per row so refreshed branch switches re-seed safely.
  private var seededBranchIdentityByRow: [String: String] = [:]
  @Published private(set) var states: [String: RowState] = [:]
  @Published private(set) var deletedChats: Set<String> = []
  @Published private(set) var failures: [WorkLeadDeleteFailure] = []
  /// The projects whose computer still says which chats it has.
  @Published private(set) var reading: Set<String> = []
  /// Whether the DAEX Cloud server retains a 30-day copy of deleted cloud lanes.
  @Published private(set) var cloudKeepsDeletedLanes = false
  /// Why the last press deleted nothing: a chat came that was not on screen.
  @Published private(set) var stopped: String?
  @Published private(set) var newChats: Set<String> = []
  @Published private(set) var isRunning = false
  /// The Lead is gone.
  @Published private(set) var isDone = false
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
  /// What was asked, the Lead's own project first, and each answer, by project.
  private var asked: [WorkLeadCopy] = []
  private var answers: [String: [TerminalSessionSummary]] = [:]
  private var unread: Set<String> = []
  /// The computers that this sheet showed as off. One that comes back adds nothing.
  private var wasOff: Set<String?> = []
  /// The chats that the person confirmed, by row. One that came since then
  /// stops the delete of its lane, also when it has a line by now.
  private var seen: [String: Set<String>]?
  /// The lanes that the last press left, each with the reason.
  private var held: [String: Hold] = [:]
  private enum Hold { case newChats, silent, changed }
  /// A lane did not go because of its `Hold`, which is no failure.
  private struct Held: Error {}
  /// The chats that the lists here had before any computer was asked.
  private let live: Set<String>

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
    live = Set(plan.threads.map(\.id))
    rows = sync.leadDeleteRows(for: plan, live: live)
    for row in rows { listed[row.id] = sync.leadKnownSessions(of: row) }
    rebuildChats()
  }

  // MARK: What the sheet shows

  var title: String {
    let title = plan.lead.title.trimmingCharacters(in: .whitespacesAndNewlines)
    return title.isEmpty ? "Untitled" : title
  }

  /// What the person did not choose goes, but only when it was there before the
  /// first press and its computer was on all the time.
  private func isTickedAtFirst(_ row: WorkLeadDeleteRow) -> Bool { !confirmed && !wasOff.contains(row.place.machineKey) }

  /// Whether anything but the Lead goes from it.
  func goes(_ row: WorkLeadDeleteRow) -> Bool {
    guard !row.off else { return false }
    switch row.kind {
    case .lane, .cloud: return ticks[row.id] ?? isTickedAtFirst(row)
    case .chats: return crewChats(row).contains { goes($0, in: row) }
    case .unknown: return false
    }
  }

  /// True when individual helper chats inside this row have their own checkboxes:
  /// always on `.chats` rows (Main checkout / gone computer), and also on the Lead's own
  /// worktree lane when the person unchecked deleting that lane.
  func allowsPerChatSelection(_ row: WorkLeadDeleteRow) -> Bool {
    row.kind == .chats || (row.own && row.kind != .chats && !goes(row) && !row.off)
  }

  /// Where no lane goes (or Lead's own lane was unchecked), each chat has its own choice;
  /// anywhere else a chat goes with its lane.
  func goes(_ chat: WorkLeadDeleteChat, in row: WorkLeadDeleteRow) -> Bool {
    if chat.role == .lead { return true }
    if row.kind == .chats {
      guard !row.off else { return false }
      return row.mustGo || (chatTicks[chat.id] ?? isTickedAtFirst(row)) || followsParent(chat, in: row)
    }
    if row.own && !goes(row) {
      guard !row.off, chat.role != .outsider else { return false }
      return chatTicks[chat.id] ?? false
    }
    return goes(row)
  }

  /// A saved copy on a deleted computer goes with the chat that started it,
  /// which can be in another lane there.
  private func followsParent(_ chat: WorkLeadDeleteChat, in row: WorkLeadDeleteRow) -> Bool {
    goneAncestors(of: chat, in: row).contains { chatTicks[$0] ?? isTickedAtFirst(row) }
  }

  private func goneAncestors(of chat: WorkLeadDeleteChat, in row: WorkLeadDeleteRow) -> Set<String> {
    guard row.gone else { return [] }
    // Account-side saved deletes cascade across ALL gone computers, not just one machineKey.
    let there = rows.filter(\.gone).flatMap(descendantCrewChats)
    var found: Set<String> = []
    var next = chat.parentId
    while let id = next, id != chat.id, let parent = there.first(where: { $0.id == id }), found.insert(id).inserted {
      next = parent.parentId
    }
    return found
  }

  private func crewChats(_ row: WorkLeadDeleteRow) -> [WorkLeadDeleteChat] {
    (chats[row.id] ?? []).filter { $0.role != .lead }
  }

  /// Actual descendants of the Lead in this row (excludes unrelated `.outsider` chats).
  private func descendantCrewChats(_ row: WorkLeadDeleteRow) -> [WorkLeadDeleteChat] {
    (chats[row.id] ?? []).filter { $0.role == .crew }
  }

  /// True when deleting `rootId` at rest on `rootMachineKey` could cascade into
  /// a kept transitive descendant (on the same sleeping machine, on a gone
  /// machine, on a cloud computer scheduled for deletion, or on another sleeping
  /// cloud computer that is no longer confirmed alive in `sync.cloudServerInstances`).
  private func hasKeptCascadeDescendant(of rootId: String, onMachine rootMachineKey: String?) -> Bool {
    let liveCloudKeys = Set(sync.cloudServerInstances.compactMap { $0.machineKey?.lowercased() })
    var childrenByParent: [String: [(row: WorkLeadDeleteRow, chat: WorkLeadDeleteChat)]] = [:]
    for other in rows {
      for chat in descendantCrewChats(other) {
        if let parentId = chat.parentId {
          childrenByParent[parentId, default: []].append((other, chat))
        }
      }
    }
    var visited: Set<String> = [rootId]
    var queue: [String] = [rootId]
    while !queue.isEmpty {
      let current = queue.removeFirst()
      for (other, child) in childrenByParent[current] ?? [] {
        guard visited.insert(child.id).inserted else { continue }
        queue.append(child.id)
        let kept = !deletedChats.contains(child.id) && !goes(child, in: other)
        guard kept else { continue }
        let sameMachine = rootMachineKey != nil && other.place.machineKey == rootMachineKey
        let deletingCloudComputer = other.kind == .cloud && goes(other) && states[other.id] != .done
        let resolvedOtherAccountKey = other.place.machineKey.flatMap {
          sync.cloudAccountMachineKey(fleetKey: $0) ?? $0
        }?.lowercased()
        let unprotectedOtherCloud = other.resting && !sameMachine
          && (resolvedOtherAccountKey == nil || !liveCloudKeys.contains(resolvedOtherAccountKey!))
        if other.gone || sameMachine || deletingCloudComputer || unprotectedOtherCloud {
          return true
        }
      }
    }
    return false
  }

  /// True when the sleeping Lead can safely delete at rest without waking its
  /// cloud computer: every known thread is present and reachable in the parent
  /// graph (no truncated inventory or unlinked parent metadata) and no descendant
  /// on the same machine, a gone machine, an unprotected cloud box, or a deleting
  /// cloud box stays.
  private var leadCanDeleteAtRest: Bool {
    guard plan.leadComputerAsleep, !plan.leadComputerGone else { return false }
    let own = rows.first(where: \.own)
    let knownDescendants = rows.flatMap(descendantCrewChats)
    let knownDescendantIds = Set(knownDescendants.map(\.id))
    guard knownDescendantIds.count >= plan.threadCount else { return false }
    // Verify every known descendant is reachable from `plan.lead.id` via `parentId`
    // so an unlinked saved child can never slip past `hasKeptCascadeDescendant`.
    var childrenByParent: [String: [String]] = [:]
    for chat in knownDescendants {
      if let parentId = chat.parentId {
        childrenByParent[parentId, default: []].append(chat.id)
      }
    }
    var reachable: Set<String> = [plan.lead.id]
    var queue: [String] = [plan.lead.id]
    while !queue.isEmpty {
      let current = queue.removeFirst()
      for childId in childrenByParent[current] ?? [] where reachable.insert(childId).inserted {
        queue.append(childId)
      }
    }
    reachable.remove(plan.lead.id)
    guard reachable.isSuperset(of: knownDescendantIds) else { return false }
    return !hasKeptCascadeDescendant(of: plan.lead.id, onMachine: own?.place.machineKey)
  }

  func isDeleted(_ chat: WorkLeadDeleteChat, in row: WorkLeadDeleteRow) -> Bool {
    allowsPerChatSelection(row) ? deletedChats.contains(chat.id) : states[row.id] == .done
  }

  func isLocked(_ chat: WorkLeadDeleteChat, in row: WorkLeadDeleteRow) -> Bool {
    isRunning || row.off || chat.role == .lead || row.mustGo || deletedChats.contains(chat.id) || followsParent(chat, in: row)
      || (row.own && row.kind != .chats && !goes(row) && chat.role == .outsider)
  }

  func isLocked(_ row: WorkLeadDeleteRow) -> Bool {
    isRunning || row.off || row.mustGo || row.kind == .unknown || states[row.id] == .done
  }

  /// This phone does not know what the lane holds, so only Manage lane can delete it.
  func isUncheckable(_ row: WorkLeadDeleteRow) -> Bool { row.kind == .lane && !row.off && work[row.id] == .failed }

  func laneRisk(_ row: WorkLeadDeleteRow) -> LaneDeleteRisk? {
    if case .lane(let risk) = work[row.id] { return risk }
    return nil
  }

  func branches(for row: WorkLeadDeleteRow) -> [LaneDeleteBranchInfo] {
    guard row.kind == .lane else { return [] }
    if let risk = laneRisk(row) {
      return risk.effectiveBranches(fallbackBranch: row.branch)
    }
    guard let name = branch(row), !name.isEmpty else { return [] }
    return [LaneDeleteBranchInfo(
      name: name,
      isLaneBranch: true,
      isCheckedOut: true,
      existsLocal: true,
      existsRemote: nil,
      otherLaneNames: []
    )]
  }

  func extraBranches(for row: WorkLeadDeleteRow) -> LaneDeleteExtraBranches {
    extraBranchesByRow[row.id] ?? LaneDeleteExtraBranches()
  }

  func setExtraBranch(_ row: WorkLeadDeleteRow, branch: String, scope: LaneDeleteExtraBranches.Scope, on: Bool) {
    guard !isRunning else { return }
    var next = extraBranches(for: row)
    next.set(branch, scope: scope, on: on)
    extraBranchesByRow[row.id] = next
  }

  func selectedExtraLocalBranches(for row: WorkLeadDeleteRow) -> [String] {
    let extra = extraBranches(for: row)
    return branches(for: row)
      .filter { $0.isLaneBranch != true && $0.isProtected != true && $0.existsLocal != false && extra.local.contains($0.name) }
      .map(\.name)
  }

  func selectedExtraRemoteBranches(for row: WorkLeadDeleteRow) -> [String] {
    guard laneRisk(row)?.resolvedRemoteHostKind.isLocalOnly != true else { return [] }
    let extra = extraBranches(for: row)
    return branches(for: row)
      .filter { $0.isLaneBranch != true && $0.isProtected != true && $0.existsRemote == true && extra.remote.contains($0.name) }
      .map(\.name)
  }

  private func seedExtraBranchesIfNeeded(for rowId: String, risk: LaneDeleteRisk) {
    let identity = "\(risk.branchMismatch == true)|\(risk.branchRef ?? "")|\(risk.checkedOutBranchRef ?? "")"
    guard seededBranchIdentityByRow[rowId] != identity else { return }
    if risk.branchMismatch == true {
      // Delete the branch the worktree is on now; the lane's recorded branch is opt-in.
      var depth = depths[rowId] ?? WorkLeadDeleteDepth()
      depth.localBranch = false
      depth.remoteBranch = false
      depths[rowId] = depth
    } else if seededBranchIdentityByRow[rowId] != nil {
      var depth = depths[rowId] ?? WorkLeadDeleteDepth()
      depth.localBranch = true
      depths[rowId] = depth
    }
    let fallback = rows.first { $0.id == rowId }?.branch
    extraBranchesByRow[rowId] = LaneDeleteExtraBranches.initial(
      for: risk.effectiveBranches(fallbackBranch: fallback),
      branchMismatch: risk.branchMismatch == true
    )
    seededBranchIdentityByRow[rowId] = identity
  }

  /// Structured per-row risk assessment (hard blockers, inline warnings, recovery truth).
  /// Clicking Delete IS the confirmation — there is no separate Discard checkbox.
  func assessment(for row: WorkLeadDeleteRow) -> LaneDeleteRowAssessment {
    guard states[row.id] != .done else { return .clean }
    if row.kind == .chats {
      guard row.gone else { return .clean }
      let count = chatsGoing(in: row).count + (row.own && plan.leadComputerGone ? 1 : 0)
      return LaneDeleteRowAssessment.goneChats(count: count)
    }
    guard goes(row), !row.off else { return .clean }
    switch row.kind {
    case .lane:
      let d = depth(row)
      let takesRemote = d.remoteBranch && remoteBlocked(row) == nil
      switch work[row.id] {
      case .lane(let risk):
        let protected = risk.isPrimaryBranchProtected
        let extraLocal = selectedExtraLocalBranches(for: row)
        return LaneDeleteRowAssessment.local(
          laneName: row.name,
          branchName: branch(row),
          risk: risk,
          checkFailed: false,
          deleteLocalBranch: (d.localBranch || !extraLocal.isEmpty) && !protected,
          deleteRemoteBranch: takesRemote && !protected,
          extraRemoteBranches: selectedExtraRemoteBranches(for: row),
          deleteOriginalLocalBranch: d.localBranch && !protected,
          extraLocalBranches: extraLocal
        )
      case .failed:
        return LaneDeleteRowAssessment.local(
          laneName: row.name,
          branchName: branch(row),
          risk: nil,
          checkFailed: true,
          deleteLocalBranch: d.localBranch || !selectedExtraLocalBranches(for: row).isEmpty,
          deleteRemoteBranch: false
        )
      case .checking, .cloud, nil:
        return .clean
      }
    case .cloud:
      switch work[row.id] {
      case .cloud(let unpushed, _, let asleep):
        return LaneDeleteRowAssessment.cloud(
          laneName: row.name,
          unpushed: unpushed,
          asleep: asleep || row.asleep,
          copyKept: cloudKeepsDeletedLanes,
          missingChatsNote: missingChatsFact(row)?.text
        )
      case .failed:
        return LaneDeleteRowAssessment.cloud(
          laneName: row.name,
          unpushed: nil,
          asleep: row.asleep,
          copyKept: cloudKeepsDeletedLanes,
          missingChatsNote: missingChatsFact(row)?.text
        )
      case .checking, .lane, nil:
        return .clean
      }
    case .chats, .unknown:
      return .clean
    }
  }

  func recheckWork(_ row: WorkLeadDeleteRow) {
    guard !isRunning else { return }
    failures.removeAll { $0.id == row.id }
    if states[row.id] == .failed { states[row.id] = nil }
    checkWork(row)
  }

  func rowFailure(_ row: WorkLeadDeleteRow) -> WorkLeadDeleteFailure? {
    failures.first { $0.id == row.id }
  }

  /// Problems not tied to a specific lane row (e.g. Lead-level or new-chat halt).
  var leadLevelProblems: [String] {
    var out: [String] = []
    if let stopped { out.append(stopped) }
    for failure in failures where failure.id == Self.leadItself || !rows.contains(where: { $0.id == failure.id }) {
      out.append(text(of: failure))
    }
    return out
  }

  /// Ordered list of active blockers on selected rows for footer jump navigation.
  var blockers: [WorkLeadBlocker] {
    var out: [WorkLeadBlocker] = []
    for row in rows where states[row.id] != .done {
      let assessed = assessment(for: row)
      if let hard = assessed.hardBlockers.first {
        out.append(WorkLeadBlocker(rowId: row.id, laneName: row.name, kind: .hard, reason: hard.title))
        continue
      }
      if let failure = rowFailure(row) {
        out.append(WorkLeadBlocker(rowId: row.id, laneName: row.name, kind: .failure, reason: failure.reason))
      }
    }
    return out
  }

  /// True when every hard blocker is resolved and the Lead's computer is reachable.
  var canConfirm: Bool {
    !isRunning && !isChecking && !isDone && leadComputerOff == nil && stuck.isEmpty
      && !blockers.contains(where: { $0.kind == .hard })
  }

  /// Partial-delete progress counts when a previous attempt deleted some items.
  var partialProgress: (deleted: Int, remaining: Int)? {
    let doneLanes = rows.filter { states[$0.id] == .done }.count
    let deleted = doneLanes + deletedChats.count
    guard deleted > 0 else { return nil }
    let remaining = 1 + lanesGoing.count + chatsGoing.count
    return (deleted: deleted, remaining: remaining)
  }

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

  /// What stands under a lane's name. What is the same for more lanes stands once.
  func facts(_ row: WorkLeadDeleteRow) -> [Fact] {
    var facts: [Fact] = []
    switch states[row.id] {
    case .deleting: facts.append(Fact(text: "Deleting…"))
    case .done: facts.append(Fact(text: "Deleted"))
    case .failed: facts.append(Fact(text: "Not deleted", warns: true))
    case nil: break
    }
    if row.off {
      let isFirst = rows.first { $0.off && $0.place.machineKey == row.place.machineKey }?.id == row.id
      if isFirst, row.computer != leadComputerOff {
        facts.append(Fact(text: "Nothing on \(checkName(row)) goes. Its chats become normal chats."))
      }
    } else if row.kind == .unknown {
      facts.append(Fact(text: "Can’t reach it, so it stays"))
    } else if row.kind == .chats {
      facts.append(Fact(text: "\(row.gone ? "Its computer was deleted." : "The lane stays.") Only the ticked chats go."))
    } else if isNew(row) {
      facts.append(Fact(text: "New lane"))
    }
    if row.machine != nil, let missing = missingChatsFact(row) { facts.append(missing) }
    if hasDepth(row) {
      let work = workFact(row)
      if let work { facts.append(work) } else if row.isMerged { facts.append(Fact(text: "Merged")) }
      if row.kind == .lane {
        let depth = depth(row)
        let takesRemote = depth.remoteBranch && remoteBlocked(row) == nil
        if !depth.localBranch {
          facts.append(Fact(text: takesRemote ? "Keeps its local branch" : "Keeps its branches"))
        } else if takesRemote {
          facts.append(Fact(text: "Remote branch too"))
        }
        // The branch goes with the lane, so it is on screen also in a closed row.
        if let branch = branch(row), branch != row.name { facts.append(Fact(text: branch, isBranch: true)) }
      }
    }
    if let machine = row.machine?.facts { facts.append(Fact(text: machine)) }
    return facts
  }

  private func workFact(_ row: WorkLeadDeleteRow) -> Fact? {
    switch work[row.id] {
    case .failed, .cloud(unpushed: nil, _, _): return Fact(text: "Couldn’t check for unsaved work", warns: true)
    case .lane(let risk): return risk.workFact.map { Fact(text: $0, warns: true) }
    case .cloud(let unpushed, _, _): return unpushed == true ? Fact(text: "Work not on GitHub", warns: true) : nil
    case .checking, nil: return nil
    }
  }

  /// Whether there is something to choose for a lane that goes.
  func hasDepth(_ row: WorkLeadDeleteRow) -> Bool {
    goes(row) && row.kind != .chats && states[row.id] != .done && states[row.id] != .deleting
  }

  /// Without its computer the Lead can't go, so nothing goes.
  var leadComputerOff: String? {
    guard !plan.leadComputerGone, !plan.leadComputerAsleep, sync.leadComputerIsOff(plan.place) else { return nil }
    return sync.machineName(of: plan.place)
  }

  /// Which rows are on a computer that is off at this moment.
  var offNow: Set<String> {
    Set(rows.filter { !$0.resting && !$0.gone && sync.leadComputerIsOff($0.place) }.map(\.id))
  }

  /// A computer went off or came back while the sheet was open.
  func computersChanged() {
    guard started, !isRunning, !isDone else { return }
    refresh()
  }

  /// The quiet word at the right of a chat, when its state matters.
  func word(_ chat: WorkLeadDeleteChat, in row: WorkLeadDeleteRow) -> Fact? {
    // Of a lane that is gone, the lane says so.
    if isDeleted(chat, in: row) { return allowsPerChatSelection(row) ? Fact(text: "Deleted") : nil }
    if chat.role == .lead { return Fact(text: "This Lead") }
    let new = newChats.contains(chat.id) ? "New" : nil
    let stranger = chat.role == .outsider ? "Other chat" : nil
    let going = goes(chat, in: row)
    let words = [new, going ? stranger : nil, chat.word].compactMap { $0 }
    guard let first = words.first else { return nil }
    return Fact(
      text: ([first] + words.dropFirst().map { $0 == stranger ? "other chat" : $0.lowercased() }).joined(separator: ", "),
      warns: going && (stranger != nil || new != nil)
    )
  }

  /// The list of a selected lane can miss chats. Only a computer that sleeps
  /// takes them with its lane: an awake one is asked again before its lane goes.
  private func missingChatsFact(_ row: WorkLeadDeleteRow) -> Fact? {
    guard mayMissChats(row) else { return nil }
    if row.kind == .cloud, isAsleep(row) {
      return Fact(text: "\(row.name) is asleep. Deleting it also deletes any chats missing from this list.", warns: true)
    }
    return isChecking ? nil : Fact(text: "Couldn’t check for other chats", warns: true)
  }

  private func mayMissChats(_ row: WorkLeadDeleteRow) -> Bool {
    partial.contains(row.id) && goes(row) && states[row.id] != .done && states[row.id] != .deleting
  }

  /// The account's list or its last answer says so. A computer that is only
  /// not connected here does not count.
  private func isAsleep(_ row: WorkLeadDeleteRow) -> Bool {
    guard row.resting else { return false }
    if case .cloud(_, _, asleep: true) = checks.computer(row.id) { return true }
    return row.asleep
  }

  /// The person's own computers that did not say which chats they have, in one line.
  var uncheckedChatsLine: String? {
    guard !isChecking else { return nil }
    let open = rows.filter { $0.machine == nil && mayMissChats($0) }
    let named = Set(rows.compactMap { $0.target?.projectId })
    let others = asked.filter { unread.contains($0.target.projectId) && !named.contains($0.target.projectId) }
    let computers = unique(open.map(\.computer) + others.map(\.computer))
    return computers.isEmpty ? nil : "Couldn’t check for other chats on \(computers.formatted(.list(type: .and)))."
  }

  private func checkName(_ row: WorkLeadDeleteRow) -> String {
    row.machine == nil ? row.computer : "the \(Brand.cloudName) computer of \(row.name)"
  }

  private func unique(_ names: [String]) -> [String] {
    var seen = Set<String>()
    return names.filter { seen.insert($0).inserted }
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
    case .checking, nil: return row.kind == .lane ? "Checking the remote…" : nil
    case .cloud: return nil
    }
  }

  var lanesGoing: [WorkLeadDeleteRow] { rows.filter { $0.kind != .chats && goes($0) && states[$0.id] != .done } }

  /// The chats that go now, without the Lead itself.
  private func chatsGoing(in row: WorkLeadDeleteRow) -> [WorkLeadDeleteChat] {
    crewChats(row).filter { !isDeleted($0, in: row) && goes($0, in: row) }
  }

  var chatsGoing: [WorkLeadDeleteChat] { rows.flatMap(chatsGoing) }

  /// Nothing goes before the sheet showed every chat and what is only in a lane.
  var isChecking: Bool {
    !reading.isEmpty || lanesGoing.contains { work[$0.id] == nil || work[$0.id] == .checking }
  }

  var line: String {
    if !lanesGoing.isEmpty {
      let chatsMove = rows.contains { $0.kind != .chats && $0.kind != .unknown && !$0.off && !goes($0) && !crewChats($0).isEmpty }
      return (lanesGoing.count == 1 ? "The ticked lane and its chats go with it." : "The ticked lanes and their chats go with it.")
        + (chatsMove ? " Chats in the other lanes move to your Work list." : "")
    }
    if !chatsGoing.isEmpty { return "The ticked chats go with it. Every lane stays." }
    return rows.contains { ($0.kind != .chats && $0.kind != .unknown) || !$0.crew.isEmpty }
      ? "Its lanes stay. Their chats move to your Work list."
      : "Only the Lead goes. Its lane stays."
  }

  var liveCountsLine: String {
    let chats = chatsGoing
    let terminals = chats.filter(\.isTerminal).count
    let helperChats = chats.count - terminals
    let stayedLanes = rows.filter { $0.kind != .chats && states[$0.id] != .done && !goes($0) }.count
    var parts = ["Lead"]
    if lanesGoing.count > 0 { parts.append("\(lanesGoing.count) lane\(lanesGoing.count == 1 ? "" : "s")") }
    if helperChats > 0 { parts.append("\(helperChats) chat\(helperChats == 1 ? "" : "s")") }
    if terminals > 0 { parts.append("\(terminals) terminal\(terminals == 1 ? "" : "s")") }
    var text = "Deletes " + parts.joined(separator: ", ")
    if stayedLanes > 0 {
      text += " · \(stayedLanes) lane\(stayedLanes == 1 ? " stays" : "s stay")"
    }
    return text
  }

  var confirmLabel: String {
    hasProblems || partialProgress != nil ? "Retry remaining" : "Delete Lead"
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

  /// A chat of the Lead's sleeping computer stays (or inventory is incomplete), so that computer has to wake.
  var wakesLead: Bool {
    guard plan.leadComputerAsleep else { return false }
    if let own = rows.first(where: \.own), own.kind != .chats, goes(own) || states[own.id] == .done {
      return false
    }
    return !leadCanDeleteAtRest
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
      } else if allowsPerChatSelection(row), !ids.isEmpty {
        found += sync.cloudBorrowedInstances(deletingChats: ids, keepsSubagents: !row.gone)
      }
    }
    var seen = Set<String>()
    return found.filter { seen.insert($0.id).inserted }
  }

  /// The cloud lanes that go and whose work is not known to be on GitHub.
  var cloudLanesWithoutCopy: [WorkLeadDeleteRow] {
    lanesGoing.filter { row in
      guard row.kind == .cloud else { return false }
      if case .cloud(unpushed: false, _, _) = work[row.id] { return false }
      return true
    }
  }

  // MARK: Subagent lanes together

  /// The lanes that one tick stands for. A main checkout is not one of them: its
  /// chats have their own ticks, and a kept one must not come back with the lanes.
  var subagentLanes: [WorkLeadDeleteRow] {
    rows.filter { !$0.own && !$0.off && !$0.mustGo && ($0.kind == .lane || $0.kind == .cloud) }
  }
  private var openSubagentLanes: [WorkLeadDeleteRow] { subagentLanes.filter { states[$0.id] != .done } }
  var subagentLanesGoing: [WorkLeadDeleteRow] { openSubagentLanes.filter(goes) }
  var canChangeSubagents: Bool { !isRunning && !openSubagentLanes.isEmpty }
  /// Nil: only a part of them goes.
  var subagentTick: Bool? {
    let ticks = openSubagentLanes.map(goes)
    return ticks.allSatisfy { $0 } ? true : ticks.contains(true) ? nil : false
  }

  func toggleSubagents(_ tick: Bool) { toggle(openSubagentLanes, tick) }

  /// The ticked lanes whose branches can go. The remote one only where the
  /// lane's computer said that it is there.
  func subagentLanes(for part: LaneDeleteChecklist.Part) -> [WorkLeadDeleteRow] {
    subagentLanesGoing.filter { $0.kind == .lane && (part != .remoteBranch || remoteBlocked($0) == nil) }
  }

  func setSubagentDepth(_ part: LaneDeleteChecklist.Part, _ on: Bool) {
    for row in subagentLanes(for: part) { setDepth(row) { $0.set(part, on) } }
  }

  // MARK: Choices

  func toggle(_ row: WorkLeadDeleteRow, _ tick: Bool) { toggle([row], tick) }

  private func toggle(_ targets: [WorkLeadDeleteRow], _ tick: Bool) {
    guard !isRunning else { return }
    for row in targets {
      ticks[row.id] = tick
      if !tick && row.own && row.kind != .chats {
        // Auto-expand the Lead's own lane when unchecked so helper chats can be picked individually.
        opened.insert(row.id)
      } else if tick {
        // The person looked at these.
        seen?[row.id, default: []].formUnion((chats[row.id] ?? []).map(\.id))
      }
      // A lane that failed and stays now is no problem any more.
      if states[row.id] == .failed { states[row.id] = nil }
      failures.removeAll { $0.id == row.id }
    }
  }

  func toggle(_ chat: WorkLeadDeleteChat, in row: WorkLeadDeleteRow, _ tick: Bool) {
    guard !isRunning else { return }
    chatTicks[chat.id] = tick
    if tick { seen?[row.id, default: []].insert(chat.id) }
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
    readNew()
    markPartial()
    for row in rows { checkWork(row) }
    if rows.contains(where: { $0.kind == .cloud }) {
      Task { [weak self, sync] in
        guard let client = await sync.cloudServerClient() else { return }
        let keeps = await client.keepsDeletedLanes()
        self?.cloudKeepsDeletedLanes = keeps
      }
    }
  }

  /// Asks each project that can have a chat of this Lead, once: the ones of the
  /// rows, and the other copies of the Lead's repository. One list has all chats
  /// there, also the settled and archived ones that the lists here leave out.
  private func readNew() {
    guard !isRunning else { return }
    let known = Set(asked.map(\.target.projectId))
    let new = sync.leadCopies(for: plan, rows: rows).filter { !known.contains($0.target.projectId) }
    guard !new.isEmpty else { return }
    asked += new
    reading.formUnion(new.map(\.target.projectId))
    for copy in new { Task { await read(copy) } }
  }

  private func read(_ copy: WorkLeadCopy) async {
    let id = copy.target.projectId
    if let sessions = await within({ [sync] in try await sync.leadSessionList(in: copy.target) }) {
      answers[id] = sessions
      unread.remove(id)
    } else {
      unread.insert(id)
    }
    reading.remove(id)
    refresh()
  }

  /// The rows and chats again, with what the computers said until now.
  private func refresh() {
    plan = sync.leadDeletePlan(plan, adding: asked.compactMap { copy in answers[copy.target.projectId].map { (copy, $0) } })
    let before = Dictionary(rows.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    // What went stays on screen as it was.
    let done = rows.filter { states[$0.id] == .done }
    var fresh = sync.leadDeleteRows(for: plan, live: live, without: Set(done.flatMap { $0.crew.map(\.id) }))
    fresh.removeAll { states[$0.id] == .done }
    if confirmed {
      let byId = Dictionary(fresh.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
      rows = rows.map { byId[$0.id] ?? $0 } + fresh.filter { before[$0.id] == nil }
    } else {
      rows = fresh
    }
    for row in before.values where row.off {
      wasOff.insert(row.place.machineKey)
      ticks[row.id] = false
      for chat in chats[row.id] ?? [] { chatTicks[chat.id] = false }
    }
    for row in rows where states[row.id] != .done {
      listed[row.id] = sessions(of: row)
      // A new row, or one whose computer is on again.
      if before[row.id].map({ $0.off && !row.off }) ?? true { checkWork(row) }
      // It stays now, so it is no problem any more.
      if row.off, states[row.id] == .failed { states[row.id] = nil }
    }
    markPartial()
    rebuildChats()
    readNew()
  }

  private func sessions(of row: WorkLeadDeleteRow) -> [TerminalSessionSummary] {
    guard let sessions = row.target.flatMap({ answers[$0.projectId] }) else { return sync.leadKnownSessions(of: row) }
    return row.cloud == nil ? sessions.filter { $0.laneId == row.laneId } : sessions
  }

  private func markPartial() {
    partial = Set(rows.filter { row in
      !row.gone && (row.resting || row.off || row.target.map { unread.contains($0.projectId) } ?? true)
    }.map(\.id))
  }

  private func rebuildChats() {
    for row in rows where states[row.id] != .done {
      chats[row.id] = workLeadDeleteChats(of: row, listed: listed[row.id] ?? [], lead: plan.lead)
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
        var answer: Answer?
        do { answer = try await read() } catch { noteLeadDeleteFailure("chat list failed", error) }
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

  private func checkWork(_ row: WorkLeadDeleteRow) {
    guard row.kind == .lane || row.kind == .cloud else { return }
    // Nobody asks a computer that is off, and nothing waits for it.
    guard !row.off else { return }
    let check = checks.start(row.id)
    depths[row.id]?.remoteBranch = false
    let limit = Task { [weak self] in
      try await Task.sleep(for: Self.checkLimit)
      self?.checks.timeOut(check, of: row.id)
    }
    Task { [weak self, sync] in
      let answer = await sync.leadWorkCheck(of: row)
      limit.cancel()
      self?.checks.finish(check, of: row.id, answer)
      if case .lane(let risk) = answer {
        self?.seedExtraBranchesIfNeeded(for: row.id, risk: risk)
      }
    }
  }

  // MARK: The delete

  func confirm() {
    guard canConfirm else { return }
    isRunning = true
    stopped = nil
    newChats = []
    held = [:]
    Self.running[plan.id] = self
    // This try and every later one take only what is ticked at this moment.
    // What comes while the computers answer stays.
    ticks = Dictionary(rows.map { ($0.id, $0.kind != .chats && goes($0)) }, uniquingKeysWith: { first, _ in first })
    for row in rows where allowsPerChatSelection(row) {
      for chat in chats[row.id] ?? [] { chatTicks[chat.id] = goes(chat, in: row) }
    }
    if seen == nil { seen = chats.mapValues { Set($0.map(\.id)) } }
    confirmedChecks = checks
    confirmed = true
    Task {
      if await holdsAny() {
        isRunning = false
        Self.running[plan.id] = nil
        readNew()
        ADEHaptics.warning()
        if let stopped { UIAccessibility.post(notification: .announcement, argument: stopped) }
        if hidden { tellFailures() }
        return
      }
      failures = []
      opened = []
      UIAccessibility.post(notification: .announcement, argument: "Deleting Lead")
      await run()
    }
  }

  /// Compares two risk snapshots symmetrically for any checkout transition
  /// (match<->mismatch, branch B->C, or detached<->branch), without stripping `origin/`.
  static func checkoutIdentityChanged(prior: LaneDeleteRisk, fresh: LaneDeleteRisk) -> Bool {
    func rawCheckout(_ ref: String?) -> String? {
      guard let trimmed = ref?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else { return nil }
      return trimmed.hasPrefix("refs/heads/") ? String(trimmed.dropFirst("refs/heads/".count)) : trimmed
    }
    let priorMismatch = prior.branchMismatch == true
    let freshMismatch = fresh.branchMismatch == true
    if priorMismatch != freshMismatch { return true }
    let priorOut = rawCheckout(prior.checkedOutBranchRef)
    let freshOut = rawCheckout(fresh.checkedOutBranchRef)
    return priorOut != freshOut
  }

  /// Before the first lane goes, the owners and live git state of every selected
  /// lane are checked, so branch mismatches, new dirty files, or new chats stop
  /// the delete while every lane is still intact.
  private func holdsAny() async -> Bool {
    let targets = lanesGoing
    let choices = rows.filter { $0.kind == .chats && goes($0) }
    let priorAssessments = Dictionary(
      targets.filter { $0.kind == .lane }.map { ($0.id, assessment(for: $0)) },
      uniquingKeysWith: { first, _ in first }
    )
    let priorRisks = Dictionary(
      targets.filter { $0.kind == .lane }.compactMap { row -> (String, LaneDeleteRisk)? in
        guard case .lane(let risk) = confirmedChecks.answers[row.id] ?? work[row.id] else { return nil }
        return (row.id, risk)
      },
      uniquingKeysWith: { first, _ in first }
    )
    reading.insert(Self.leadItself)
    async let saidTask = ask(targets)
    async let freshWorkTask = preflightWorkChecks(for: targets.filter { $0.kind == .lane })
    let (said, freshWork) = await (saidTask, freshWorkTask)
    refresh()
    reading.remove(Self.leadItself)
    for row in targets { hold(row, said[row.id]) }
    for (rowId, fresh) in freshWork {
      guard let row = rows.first(where: { $0.id == rowId }), goes(row) else { continue }
      let prior = priorAssessments[rowId] ?? .clean
      let priorRisk = priorRisks[rowId]
      let checkoutChanged: Bool = {
        guard case .lane(let freshRisk) = fresh, let priorRisk else { return false }
        return Self.checkoutIdentityChanged(prior: priorRisk, fresh: freshRisk)
      }()
      let token = checks.start(rowId)
      checks.finish(token, of: rowId, fresh)
      confirmedChecks = checks
      let assessed = assessment(for: row)
      if checkoutChanged || assessed.hasUnseenRiskCompared(to: prior) {
        held[rowId] = .changed
        opened.insert(rowId)
      }
    }
    // The ticked chats of a computer that went off are not left out without a word.
    for row in rows where row.off && choices.contains(where: { $0.id == row.id }) { held[row.id] = .silent }
    for row in rows where row.kind == .chats { holdNewChats(in: row) }
    tellHeld()
    return stopped != nil
  }

  private func preflightWorkChecks(for localTargets: [WorkLeadDeleteRow]) async -> [String: WorkLeadWorkCheck] {
    guard !localTargets.isEmpty else { return [:] }
    var out: [String: WorkLeadWorkCheck] = [:]
    await withTaskGroup(of: (String, WorkLeadWorkCheck).self) { group in
      for row in localTargets {
        group.addTask { [sync] in
          (row.id, await sync.leadWorkCheck(of: row))
        }
      }
      for await (id, check) in group {
        out[id] = check
      }
    }
    return out
  }

  /// A lane takes every chat in it, and an earlier delete can take minutes. So
  /// its owner is asked again directly before it goes.
  private func recheck(_ row: WorkLeadDeleteRow) async throws {
    hold(row, await ask([row])[row.id])
    if held[row.id] != nil { throw Held() }
  }

  /// Lanes of one project get one answer. No entry: nobody could say.
  private func ask(_ targets: [WorkLeadDeleteRow]) async -> [String: WorkLeadOwnerAnswer] {
    let owners = Dictionary(grouping: targets) { $0.cloud == nil ? $0.target?.projectId ?? $0.id : $0.id }
    var said: [String: WorkLeadOwnerAnswer] = [:]
    await withTaskGroup(of: ([WorkLeadDeleteRow], WorkLeadOwnerAnswer?).self) { group in
      for lanes in owners.values {
        let row = lanes[0], known = confirmedChecks.computer(lanes[0].id)
        group.addTask { [sync] in (lanes, await self.within { try await sync.leadOwnerAnswer(for: row, confirmed: known) }) }
      }
      for await (lanes, answer) in group {
        for row in lanes { said[row.id] = answer }
        guard let projectId = lanes[0].target?.projectId else { continue }
        if case .chats(let sessions) = answer {
          answers[projectId] = sessions
          unread.remove(projectId)
        } else if answer == nil {
          unread.insert(projectId)
        }
      }
    }
    return said
  }

  /// Notes why a confirmed lane can't go now, if there is a reason. A lane that
  /// went off, or that no list names any more, is not left out without a word.
  private func hold(_ confirmed: WorkLeadDeleteRow, _ answer: WorkLeadOwnerAnswer?) {
    let row = rows.first { $0.id == confirmed.id }
    if let row, row.resting == confirmed.resting, row.kind == confirmed.kind, goes(row), let answer {
      switch answer {
      case .changed:
        held[row.id] = .changed
      case .chats, .asleep:
        listed[row.id] = sessions(of: row)
        chats[row.id] = workLeadDeleteChats(of: row, listed: listed[row.id] ?? [], lead: plan.lead)
        return holdNewChats(in: row)
      }
    } else {
      held[confirmed.id] = row.map { $0.resting != confirmed.resting } == true ? .changed : .silent
    }
    // The next press is about what its computer is by then.
    if held[confirmed.id] == .changed { checkWork(row ?? confirmed) }
    tellHeld()
  }

  private func holdNewChats(in row: WorkLeadDeleteRow) {
    let new = chatsGoing(in: row).map(\.id).filter { seen?[row.id]?.contains($0) != true }
    guard !new.isEmpty else { return }
    held[row.id] = .newChats
    newChats.formUnion(new)
    unfolded.insert(row.id)
    // They are on screen from now on.
    seen?[row.id, default: []].formUnion(new)
    tellHeld()
  }

  private func tellHeld() {
    func names(_ hold: Hold) -> [String] { unique(rows.filter { held[$0.id] == hold }.map(checkName)) }
    var texts: [String] = []
    if !newChats.isEmpty {
      texts.append(newChats.count == 1
        ? "1 new chat. Check it, then try again."
        : "\(newChats.count) new chats. Check them, then try again.")
    }
    let silent = names(.silent), changed = names(.changed)
    if !silent.isEmpty {
      texts.append("Couldn’t read the chats on \(silent.formatted(.list(type: .and))). Untick \(silent.count == 1 ? "its" : "their") lanes, or try again.")
    }
    if !changed.isEmpty {
      texts.append("This changed after you looked: \(changed.formatted(.list(type: .and))). Check \(changed.count == 1 ? "its lane" : "their lanes"), then try again.")
    }
    stopped = texts.isEmpty ? nil : texts.joined(separator: " ")
  }

  private func run() async {
    let own = rows.first(where: \.own)
    let off = leadComputerOff
    let crew = off == nil ? rows.filter { !$0.own || $0.kind == .chats } : []
    if let off { fail(Self.leadItself, title, leadComputerOffError(off)) }
    // Each cloud lane has its own computer, so they go together. Lanes of one
    // project share its Git and go in turn.
    async let clouds: Void = runTogether(crew.filter { $0.kind == .cloud })
    async let locals: Void = runInTurn(crew.filter { $0.kind != .cloud })
    _ = await (clouds, locals)
    if !hasProblems {
      do { try await releaseUnlisted() } catch { fail(Self.leadItself, title, error) }
    }
    var leadWentWithLane = false
    if !hasProblems, let own, own.kind != .chats {
      await run(own)
      leadWentWithLane = states[own.id] == .done
    }
    if !hasProblems, !leadWentWithLane {
      // The Lead's lane stays, so the Lead goes alone. Only wake a sleeping
      // DAEX Cloud computer when inventory is incomplete or a transitive
      // descendant on that computer / a gone computer / a deleting cloud box stays.
      let allowAtRest = leadCanDeleteAtRest
      let ownTarget = own?.target
      let leadPlace = plan.place
      let expectedLeadLaneId = workParseRemoteLaneId(plan.lead.laneId)?.laneId ?? plan.lead.laneId
      let leadId = plan.lead.id
      let syncRef = sync
      let verifyLeadBeforeRetry: @MainActor () async throws -> ChatDeleteRetryPreflight = {
        let resolvedTarget: WorkLeadDeleteRow.Target
        if let target = ownTarget {
          resolvedTarget = target
        } else {
          let scope = try syncRef.commandTarget(ofSession: leadId, at: leadPlace)
          guard let projectId = scope.projectId else { throw syncPlaceChangedError }
          resolvedTarget = WorkLeadDeleteRow.Target(projectId: projectId, rootPath: scope.rootPath)
        }
        let fresh = try await syncRef.leadSessionList(in: resolvedTarget)
        guard let live = fresh.first(where: { $0.id == leadId }) else {
          let deleted = try await syncRef.listDeletedChats(
            targetProjectId: resolvedTarget.projectId,
            targetProjectRootPath: resolvedTarget.rootPath
          )
          if deleted.contains(where: { $0.id == leadId }) {
            return .alreadyDeleted
          }
          throw NSError(
            domain: "ADE",
            code: 50,
            userInfo: [NSLocalizedDescriptionKey: "Couldn’t verify whether this Lead was already deleted after the connection dropped. Check its state before retrying."]
          )
        }
        let liveLaneId = workParseRemoteLaneId(live.laneId)?.laneId ?? live.laneId
        if liveLaneId != expectedLeadLaneId {
          throw NSError(
            domain: "ADE",
            code: 50,
            userInfo: [NSLocalizedDescriptionKey: "This Lead moved to another lane. Reopen Delete Lead."]
          )
        }
        return .proceed
      }
      do {
        try await sync.deleteLeadChat(plan, allowAtRest: allowAtRest, beforeRetry: verifyLeadBeforeRetry)
      } catch {
        fail(Self.leadItself, title, error)
      }
    }
    // The next press can come during a wait below, and it clears the problems.
    // So this one is over first, and what it did is not read again later.
    guard !hasProblems else {
      let computerChanged = held.values.contains(.changed)
      isRunning = false
      Self.running[plan.id] = nil
      refresh()
      ADEHaptics.error()
      UIAccessibility.post(notification: .announcement, argument: "Lead not deleted")
      if hidden { tellFailures() }
      try? await sync.refreshLaneSnapshots()
      if computerChanged { await sync.refreshCloudServerInstances() }
      if !isRunning, !isDone { refresh() }
      return
    }
    try? await sync.refreshLaneSnapshots()
    isRunning = false
    Self.running[plan.id] = nil
    isDone = true
    ADEHaptics.success()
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
      // A computer that is off keeps its chats as they are: without their Lead
      // they are normal chats. One that went off after the press did not delete.
      if sync.leadComputerIsOff(row.place), !row.resting, !row.gone {
        if !goes(row) {
        // When the Lead's own worktree lane stays, still delete any individually ticked helper chats inside it.
        if row.own && row.kind != .chats {
          let tickedHelpers = chatsGoing(in: row).sorted(by: { $0.session.startedAt > $1.session.startedAt })
          if !tickedHelpers.isEmpty {
            states[row.id] = .deleting
            for chat in tickedHelpers {
              let keepsOne = hasKeptCascadeDescendant(of: chat.id, onMachine: row.place.machineKey)
              try await sync.deleteLeadThread(chat.session, of: row, keepsOne: keepsOne)
              deletedChats.insert(chat.id)
            }
            states[row.id] = nil
          }
        }
        return
      }
        // The account says more about a cloud lane's computer (`recheck`).
        if row.kind != .cloud { throw leadComputerOffError(row.computer) }
      }
      for chat in row.crew where !released.contains(chat.id) && !deletedChats.contains(chat.id) && stays(chat, in: row) && !keepsParent(chat) {
        if let target = row.target, !row.resting, !row.gone {
          if isChatSession(chat) { try await sync.releaseLeadThread(id: chat.id, in: target) }
        } else {
          try await sync.releaseLeadThread(chat, of: plan, at: row.place)
        }
        released.insert(chat.id)
      }
      if !goes(row) {
        // When the Lead's own worktree lane stays, still delete any individually ticked helper chats inside it.
        if row.own && row.kind != .chats {
          let tickedHelpers = chatsGoing(in: row).sorted(by: { $0.session.startedAt > $1.session.startedAt })
          if !tickedHelpers.isEmpty {
            states[row.id] = .deleting
            for chat in tickedHelpers {
              let keepsOne = hasKeptCascadeDescendant(of: chat.id, onMachine: row.place.machineKey)
              try await sync.deleteLeadThread(chat.session, of: row, keepsOne: keepsOne)
              deletedChats.insert(chat.id)
            }
            states[row.id] = nil
          }
        }
        return
      }
      switch row.kind {
      case .chats:
        // A subagent starts after its parent, so it goes first: no delete takes
        // one that is not ticked.
        states[row.id] = .deleting
        for chat in chatsGoing(in: row).sorted(by: { $0.session.startedAt > $1.session.startedAt }) {
          let keepsOne = hasKeptCascadeDescendant(of: chat.id, onMachine: row.place.machineKey)
          try await sync.deleteLeadThread(chat.session, of: row, keepsOne: keepsOne)
          deletedChats.insert(chat.id)
          // The last saved copies that it started went with it, in every lane.
          for other in rows where other.gone {
            for child in crewChats(other) where goneAncestors(of: child, in: other).contains(chat.id) { deletedChats.insert(child.id) }
          }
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
    } catch is Held {
      states[row.id] = nil
    } catch {
      states[row.id] = .failed
      // Its branch can be another one now: the open row shows it before the next try.
      if row.kind == .lane { opened.insert(row.id) }
      fail(row.id, row.name, error)
    }
  }

  private func stays(_ session: TerminalSessionSummary, in row: WorkLeadDeleteRow) -> Bool {
    guard allowsPerChatSelection(row) else { return !goes(row) }
    return chats[row.id]?.first { $0.id == session.id }.map { !goes($0, in: row) } ?? true
  }

  /// One whose own parent stays too still reports to it.
  private func keepsParent(_ session: TerminalSessionSummary) -> Bool {
    guard let parentId = workParentChatRowId(session.orchestrationParentSessionId) else { return false }
    return rows.contains { row in crewChats(row).contains { $0.id == parentId && !goes($0, in: row) } }
  }

  private func deleteLane(_ row: WorkLeadDeleteRow) async throws {
    var effectiveDepth = depth(row)
    var risk: LaneDeleteRisk?
    if case .lane(let known) = confirmedChecks.answers[row.id] { risk = known }
    if risk?.isPrimaryBranchProtected == true {
      effectiveDepth.localBranch = false
      effectiveDepth.remoteBranch = false
    }
    if let nested = risk?.nestedRepoWarning, !nested.isEmpty {
      throw NSError(domain: "ADE", code: 50, userInfo: [NSLocalizedDescriptionKey: nested])
    }
    let assessed = assessment(for: row)
    let extraLocal = selectedExtraLocalBranches(for: row)
    let extraRemote = selectedExtraRemoteBranches(for: row)
    try await recheck(row)
    if let confirmedRisk = risk {
      guard case .lane(let freshRisk) = await sync.leadWorkCheck(of: row) else {
        throw NSError(
          domain: "ADE",
          code: 50,
          userInfo: [NSLocalizedDescriptionKey: "Couldn’t re-check \(row.name) before deleting. Check your connection and try again."]
        )
      }
      if Self.checkoutIdentityChanged(prior: confirmedRisk, fresh: freshRisk) {
        throw NSError(
          domain: "ADE",
          code: 50,
          userInfo: [NSLocalizedDescriptionKey: "\(row.name) switched branches since it was checked. Reopen Delete Lead to review its branches."]
        )
      }
    }
    do {
      try await sync.deleteLeadLane(
        row,
        depth: effectiveDepth,
        risk: risk,
        force: assessed.hasUnsavedOrUnknown,
        allowBranchMismatch: risk?.branchMismatch == true,
        extraLocalBranches: extraLocal,
        extraRemoteBranches: extraRemote
      )
    } catch {
      // The lane refused, or its answer was lost. Look again: its row says what
      // is new, and a lane that is gone did not fail.
      let check = checks.start(row.id)
      let now = await sync.leadWorkCheck(of: row, goneIsNil: true)
      guard let now else { return }
      checks.finish(check, of: row.id, now)
      throw error
    }
  }

  private func deleteCloudLane(_ row: WorkLeadDeleteRow) async throws {
    guard let target = row.cloud else { throw syncPlaceChangedError }
    var restedAt: Double?
    if case .cloud(_, let stamp, _) = confirmedChecks.computer(row.id) { restedAt = stamp }
    let why = try await sync.deleteLeadCloudLane(target, onlyIfRestedAt: restedAt) { try await self.recheck(row) }
    guard let why else { return }
    checkWork(row)
    throw NSError(domain: "ADE", code: 50, userInfo: [NSLocalizedDescriptionKey: why])
  }

  /// A chat that reports to the Lead and whose lane is on no list has no row. It stays.
  private func releaseUnlisted() async throws {
    guard let target = sync.leadTarget(for: plan) else { return }
    let shown = Set(rows.flatMap { $0.crew.map(\.id) })
    for chat in plan.threads where !shown.contains(chat.id) && !released.contains(chat.id) {
      guard isChatSession(chat), sync.cloudSessionRest(for: chat) == nil,
            workParentChatRowId(chat.orchestrationParentSessionId) == plan.lead.id,
            plan.threadPlaces[chat.id]?.isSame(as: plan.place) == true
      else { continue }
      try await sync.releaseLeadThread(id: chat.id, in: target)
      released.insert(chat.id)
    }
  }

  // MARK: Failures

  /// Why the last press did not delete the Lead.
  var problems: [String] { [stopped].compactMap { $0 } + failures.map(text(of:)) }
  private var hasProblems: Bool { stopped != nil || !failures.isEmpty }

  func hideProblems() {
    stopped = nil
    failures = []
  }

  private func fail(_ id: String, _ name: String, _ error: Error) {
    noteLeadDeleteFailure("delete failed", error)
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
      text: "Lead not deleted",
      kind: .failure,
      detail: problems.joined(separator: "\n")
    )
  }

  #if DEBUG
  /// A sheet over fixture rows. It asks no computer and deletes nothing.
  init(
    previewPlan plan: WorkLeadDeletePlan,
    sync: SyncService? = nil,
    rows: [WorkLeadDeleteRow],
    work: [String: WorkLeadWorkCheck],
    listed: [String: [TerminalSessionSummary]],
    partial: Set<String> = [],
    chatTicks: [String: Bool] = [:],
    ticks: [String: Bool] = [:],
    reads: Bool = false,
    newChats: Set<String> = [],
    stopped: String? = nil,
    states: [String: RowState] = [:],
    failures: [WorkLeadDeleteFailure] = [],
    opened: Set<String> = []
  ) {
    self.plan = plan
    self.sync = sync ?? SyncMenuSafePublisher.shared.service
    onDeleted = { _ in }
    started = true
    self.rows = rows
    checks = WorkLeadWorkChecks(work)
    self.listed = listed
    self.partial = partial
    self.chatTicks = chatTicks
    self.ticks = ticks
    if reads { reading = ["preview"] }
    self.newChats = newChats
    self.stopped = stopped
    live = []
    rebuildChats()
    self.states = states
    self.failures = failures
    self.opened = opened
    for (rowId, answer) in work {
      if case .lane(let risk) = answer {
        seedExtraBranchesIfNeeded(for: rowId, risk: risk)
      }
    }
  }
  #endif
}

/// The sheet shows each of these, so a report of a later error only names them.
private func noteLeadDeleteFailure(_ message: String, _ error: Error) {
  CrashReporting.breadcrumb("lead.delete", message: message, data: ["error": CrashReporting.redactedErrorDescription(error)])
}

private func leadComputerOffError(_ computer: String) -> NSError {
  NSError(domain: "ADE", code: 50, userInfo: [NSLocalizedDescriptionKey: "\(computer) is off. Turn it on, then try again."])
}

/// The chats of a row by name: the Lead, what runs, the rest of its crew, then
/// the others that go with the lane, and last what is settled or archived. The
/// desktop has the same order (`deleteLeadPlan.ts`). A chat's own terminals and
/// its side chat are parts of it.
func workLeadDeleteChats(
  of row: WorkLeadDeleteRow,
  listed: [TerminalSessionSummary],
  lead: TerminalSessionSummary,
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
    sessions.removeAll { !crew.contains($0.id) }
  }
  let ranked = sessions.map { session -> (rank: Int, chat: WorkLeadDeleteChat) in
    let phase = workSessionRowPresentation(session: session, summary: nil, now: now).phase
    let isTerminal = ["", "shell"].contains(session.toolType?.trimmingCharacters(in: .whitespaces).lowercased() ?? "")
      && !crew.contains(session.id)
    let isRunning = !row.resting && !row.gone && !row.off && (phase == .running || phase == .starting)
    let isCrew = crew.contains(session.id)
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

extension CloudLaneDeleteTarget {
  /// Whether `now` is the computer that the person confirmed: the same lane's,
  /// and still awake, or still in the rest whose saved work the sheet showed.
  func isUnchanged(_ now: CloudServerInstance, resting: Bool, restedAt: Double?) -> Bool {
    now.id == instanceId && now.laneId == laneId && now.machineKey?.lowercased() == accountMachineKey?.lowercased()
      && (resting ? now.isResting && now.savedRestStamp == restedAt : now.isAwake)
  }
}

// MARK: - Rows and calls

extension SyncService {
  /// One row per lane, or per cloud computer. The Lead's own lane is the first
  /// one. `live`: the chats of the lists here. An older chat whose lane is
  /// archived or gone has nothing to delete, so it makes no row.
  func leadDeleteRows(for plan: WorkLeadDeletePlan, live: Set<String>, without done: Set<String> = []) -> [WorkLeadDeleteRow] {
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
      let off = !resting && !gone && leadComputerIsOff(place)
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
      if kind == .unknown, !own, session.archivedAt != nil || !(off || resting || live.contains(session.id)) { return }
      let states = isOpen ? (pullRequests[laneId] ?? []).map { $0.state.lowercased() } : []
      rows.append(WorkLeadDeleteRow(
        id: id,
        kind: kind,
        own: own,
        name: isPrimary ? "Main checkout" : openLane?.displayName ?? rosterLane?.name ?? cloud?.laneName ?? laneShareDisplayLaneName(session.laneName),
        branch: nonEmptyTrimmed(normalizedPrBranchName(openLane?.branchRef ?? rosterLane?.branchRef)),
        computer: cloud != nil || place.machineKey.map(isCloudFleetKey) == true ? "its \(Brand.cloudName) computer" : machineName(of: place),
        place: place,
        laneId: laneId,
        listedLaneId: listedLaneId,
        target: project?.target,
        cloud: cloud,
        resting: resting,
        asleep: cloud.map { cloud in cloudServerInstances.contains { $0.id == cloud.instanceId && $0.isResting } } ?? false,
        gone: gone,
        off: off,
        mustGo: gone && plan.leadComputerGone && place.isSame(as: plan.place),
        isMerged: states.contains("merged") && states.allSatisfy { $0 == "merged" || $0 == "closed" },
        color: openLane?.color ?? rosterLane?.color,
        icon: openLane?.icon ?? rosterLane?.icon.map { LaneIcon(rawValue: $0) ?? .unknown },
        emoji: openLane?.emoji ?? rosterLane?.emoji,
        machine: cloud != nil || place.machineKey.map(isCloudFleetKey) == true ? leadCloudMachine(cloud?.instanceId, at: place) : nil,
        crew: own ? [] : [session]
      ))
    }

    add(plan.lead, at: plan.place, gone: plan.leadComputerGone, own: true)
    for thread in plan.threads where !done.contains(thread.id) {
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
      if row.off { return 2 }
      switch row.kind {
      case .lane, .cloud: return 1
      case .chats: return 3
      case .unknown: return 4
      }
    }
    return (0...4).flatMap { place in rows.filter { order($0) == place } }
  }

  private func leadCloudMachine(_ instanceId: String?, at place: SyncPlace) -> WorkLeadDeleteRow.Machine {
    let key = place.machineKey?.lowercased()
    guard let instance = cloudServerInstances.first(where: { instance in
      instanceId.map { instance.id == $0 } ?? (key != nil && instance.machineKey?.lowercased() == key)
    }) else { return WorkLeadDeleteRow.Machine() }
    if instance.os == "mac" { return WorkLeadDeleteRow.Machine(facts: "Mac") }
    let kind = cloudSizeKind(computerType: instance.type)
    let size = instance.resources.map { shape in
      let cpu = "\(shape.cpu) CPU, \(cloudGbText(shape.memory)) GB"
      return kind.flatMap { cloudSizeKey(shapeId: "\($0 == .full ? "vm" : "c")-\(shape.cpu)x\(cloudGbText(shape.memory))", sizeId: nil) }
        .flatMap(cloudPhoneTierLabel(id:)) ?? cpu
    }
    return WorkLeadDeleteRow.Machine(
      facts: ["Linux", kind.map { "\($0.label.lowercased()) computer" }, size].compactMap { $0 }.joined(separator: ", ")
    )
  }

  private struct LeadProject {
    let id: String
    let lanes: [RemoteRosterLane]
    let target: WorkLeadDeleteRow.Target?
  }

  /// The project that a row's lane is in, on its own computer.
  private func leadProject(of session: TerminalSessionSummary, at place: SyncPlace) -> LeadProject? {
    guard let machineKey = place.machineKey else { return nil }
    let projects = machineKey == workspaceMachineKey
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
    guard let projectId = place.projectId ?? (location?.machineKey == machineKey ? location?.projectId : nil)
      ?? session.checkoutProjectId else { return nil }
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

  /// Whether nothing can be asked of a computer now, because it is off.
  func leadComputerIsOff(_ place: SyncPlace) -> Bool {
    guard let machineKey = place.machineKey else { return false }
    return machineKey == workspaceMachineKey
      ? presentedConnectionState.isHostUnreachable
      : machineFleet?.isLive(machineKey) != true && machineFleet?.accountShowsAwake(machineKey) != true
  }

  /// Each project to ask for its chats, the Lead's own first: the ones of the
  /// rows, and every copy of the Lead's repository. Never one on a computer that
  /// sleeps or is off: that would wake it.
  func leadCopies(for plan: WorkLeadDeletePlan, rows: [WorkLeadDeleteRow]) -> [WorkLeadCopy] {
    var copies: [WorkLeadCopy] = []
    func add(_ place: SyncPlace, _ target: WorkLeadDeleteRow.Target?) {
      guard let target, !copies.contains(where: { $0.target.projectId == target.projectId }) else { return }
      copies.append(WorkLeadCopy(place: place, target: target, computer: machineName(of: place)))
    }
    if !plan.leadComputerGone, !plan.leadComputerAsleep, !leadComputerIsOff(plan.place) {
      add(plan.place, leadTarget(for: plan))
    }
    for row in rows where !row.resting && !row.gone && !row.off { add(row.place, row.target) }
    for copy in leadRepositoryCopies(plan) {
      // The account can still show a cloud computer awake that went to sleep.
      let isOn = copy.machineKey == workspaceMachineKey
        ? !presentedConnectionState.isHostUnreachable : machineFleet?.isLive(copy.machineKey) == true
      guard isOn else { continue }
      let place = place(machineKey: copy.machineKey, projectId: copy.projectId, rootPath: copy.rootPath)
      add(place, place.isSame(as: openProjectPlace) ? openLeadTarget : WorkLeadDeleteRow.Target(
        projectId: syncFleetMarkedProjectId(machineKey: copy.machineKey, projectId: copy.projectId),
        rootPath: copy.rootPath
      ))
    }
    return copies
  }

  private var openLeadTarget: WorkLeadDeleteRow.Target? {
    guard let machineKey = workspaceMachineKey, let activeProjectId else { return nil }
    return WorkLeadDeleteRow.Target(
      projectId: syncFleetMarkedProjectId(machineKey: machineKey, projectId: activeProjectId),
      rootPath: activeProjectRootPath
    )
  }

  /// Every known copy of the repository that the Lead works in.
  private func leadRepositoryCopies(_ plan: WorkLeadDeletePlan) -> [(machineKey: String, projectId: String, rootPath: String?)] {
    let open = openProjectPlace
    let others = workspaceMachineOtherCheckouts() + remoteReposForActiveProject()
    let isOpenRepository = plan.place.isSame(as: open) || others.contains {
      plan.place.isSame(as: place(machineKey: $0.machineKey, projectId: $0.projectId, rootPath: $0.rootPath))
    }
    if isOpenRepository {
      let here = open.machineKey.flatMap { key in (open.projectId ?? activeProjectId).map { (key, $0, open.rootPath) } }
      return [here].compactMap { $0 } + others.map { ($0.machineKey, $0.projectId, $0.rootPath) }
    }
    let machines = (machineFleet?.machines ?? []).filter { $0.machineKey != workspaceMachineKey }.map { ($0.machineKey, $0.projects) }
      + (workspaceMachineKey.map { [($0, rosterProjectsIncludingOlderChats)] } ?? [])
    let homeId = leadTarget(for: plan).flatMap { syncFleetParseMarkedProjectId($0.projectId)?.projectId }
    let home = machines.first { $0.0 == plan.place.machineKey }?.1.first { $0.projectId == homeId }
    guard let identity = workRepoIdentity(originUrl: home?.repoOriginUrl) else { return [] }
    return machines.flatMap { machineKey, projects in
      projects.filter { workRepoIdentity(originUrl: $0.repoOriginUrl) == identity }.map { (machineKey, $0.projectId, $0.rootPath) }
    }
  }

  /// All chats of a project, as its computer lists them.
  func leadSessionList(in target: WorkLeadDeleteRow.Target) async throws -> [TerminalSessionSummary] {
    let args: [String: Any] = [
      "limit": NSNull(), "includeArchived": true, "conditional": true, "omitNullFields": true,
    ]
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

  /// What a lane's owner says of it now. It wakes nothing: the account says
  /// what a DAEX Cloud computer does, and only one that is awake is asked for
  /// its chats. `confirmed`: what the person saw of a cloud lane's computer.
  func leadOwnerAnswer(for row: WorkLeadDeleteRow, confirmed work: WorkLeadWorkCheck?) async throws -> WorkLeadOwnerAnswer {
    if let cloud = row.cloud {
      guard let client = await cloudServerClient() else { throw syncPlaceChangedError }
      var restedAt: Double?
      if case .cloud(_, let stamp, _) = work {
        restedAt = stamp
      } else if row.resting {
        // Nobody saw which rest this is.
        return .changed
      }
      guard cloud.isUnchanged(try await client.instance(cloud.instanceId), resting: row.resting, restedAt: restedAt) else { return .changed }
      if row.resting { return .asleep }
    } else {
      guard !row.resting, !leadComputerIsOff(row.place) else { throw leadComputerOffError(row.computer) }
      // The account can still show a cloud computer awake that went to sleep.
      if let key = row.place.machineKey, key != workspaceMachineKey, isCloudFleetKey(key), machineFleet?.isLive(key) != true {
        throw leadComputerOffError(row.computer)
      }
    }
    guard let target = row.target else { throw syncPlaceChangedError }
    return .chats(try await leadSessionList(in: target))
  }

  /// `plan` with the chats that the computers' own lists have more, at each depth.
  func leadDeletePlan(
    _ plan: WorkLeadDeletePlan,
    adding lists: [(copy: WorkLeadCopy, sessions: [TerminalSessionSummary])]
  ) -> WorkLeadDeletePlan {
    let more = lists.flatMap { copy, sessions -> [TerminalSessionSummary] in
      guard !copy.place.isSame(as: openProjectPlace), let machineKey = copy.place.machineKey,
            let projectId = syncFleetParseMarkedProjectId(copy.target.projectId)?.projectId
      else { return sessions }
      return sessions.map { session in
        var session = session
        session.laneId = workRemoteLaneId(machineKey: machineKey, laneId: session.laneId, checkoutProjectId: projectId)
        session.checkoutProjectId = projectId
        return session
      }
    }
    guard let found = leadDeletePlan(
      for: plan.lead,
      at: plan.place,
      sessions: leadDeleteCandidateSessions(of: plan.lead, additional: plan.threads + more),
      chatSummaries: chatSummaryCache,
      listedCount: 0
    ) else { return plan }
    let known = Set(plan.threads.map(\.id))
    let new = found.threads.filter { !known.contains($0.id) }
    return WorkLeadDeletePlan(
      lead: plan.lead,
      place: plan.place,
      threads: plan.threads + new,
      threadPlaces: plan.threadPlaces.merging(found.threadPlaces) { old, _ in old },
      threadCount: max(plan.threadCount, plan.threads.count + new.count),
      leadComputerGone: plan.leadComputerGone,
      leadComputerAsleep: plan.leadComputerAsleep,
      deletedThreadIds: plan.deletedThreadIds.union(found.deletedThreadIds.subtracting(known))
    )
  }

  /// The chats of a row's lane that this phone has, with no question to its computer.
  func leadKnownSessions(of row: WorkLeadDeleteRow) -> [TerminalSessionSummary] {
    guard let machineKey = row.place.machineKey else { return [] }
    let projects = machineKey == workspaceMachineKey
      ? rosterProjectsIncludingOlderChats
      : ((machineFleet?.machines ?? []) + (machineFleet?.restingCloudMachines ?? []))
        .first { $0.machineKey == machineKey }?.projects ?? []
    return projects
      // A copied folder has lanes with the same ids.
      .filter { row.place.projectId == nil || $0.projectId == row.place.projectId }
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
      return .cloud(unpushed: instance.laneWork?.unpushed, restedAt: instance.savedRestStamp, asleep: instance.isResting)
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
      if !gone { noteLeadDeleteFailure("work check failed", error) }
      return gone ? nil : .failed
    }
  }

  /// Deletes one worktree lane as part of Delete Lead, forwarding branch-mismatch consent and extra branches.
  func deleteLeadLane(
    _ row: WorkLeadDeleteRow,
    depth: WorkLeadDeleteDepth,
    risk: LaneDeleteRisk?,
    force: Bool,
    allowBranchMismatch: Bool = false,
    extraLocalBranches: [String] = [],
    extraRemoteBranches: [String] = []
  ) async throws {
    guard let target = row.target else { throw syncPlaceChangedError }
    let takesRemote = depth.remoteBranch && risk.map { $0.remoteBranchBlocked == nil && !$0.resolvedRemoteHostKind.isLocalOnly } == true
    try await deleteLane(
      row.laneId,
      deleteBranch: depth.localBranch,
      deleteRemoteBranch: takesRemote,
      force: force,
      allowBranchMismatch: allowBranchMismatch,
      extraLocalBranches: extraLocalBranches,
      extraRemoteBranches: extraRemoteBranches,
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

  /// Reads delete-risk preflight facts for a single lane in Manage Lane / Batch Manage.
  /// Returns nil when the host predates `lanes.getDeleteRisk` or cannot be reached.
  func laneDeleteRisk(for laneId: String, at place: SyncPlace) async -> LaneDeleteRisk? {
    guard let target = try? commandTarget(ofLane: laneId, at: place) else { return nil }
    guard canInvokeRemoteAction("lanes.getDeleteRisk", targetProjectId: target.projectId, laneId: laneId) else { return nil }
    do {
      // Preserve namespaced remote lane IDs so `routeOrStripFleetTarget` routes
      // the command to the lane's owning remote machine and strips the prefix there.
      return try await sendDecodableCommand(
        action: "lanes.getDeleteRisk",
        args: ["laneId": laneId],
        disconnectOnTimeout: false,
        targetProjectId: target.projectId,
        targetProjectRootPath: target.rootPath,
        queueWhenOffline: false,
        as: LaneDeleteRisk.self
      )
    } catch {
      if !(error is CancellationError) {
        noteLeadDeleteFailure("single lane risk check failed", error)
      }
      return nil
    }
  }

  /// Why the lane's computer is still there; nil when it is gone.
  /// `recheck` is the last thing before the delete.
  func deleteLeadCloudLane(
    _ target: CloudLaneDeleteTarget,
    onlyIfRestedAt: Double?,
    recheck: () async throws -> Void
  ) async throws -> String? {
    guard let client = await cloudServerClient() else { return "Sign in to \(Brand.name), then try again." }
    if let why = await CloudLaneComputerDelete.notOnThisAccount(target.instanceId, client: client) { return why }
    try await recheck()
    let outcome = await CloudLaneComputerDelete.run(
      client: client,
      instanceId: target.instanceId,
      accountMachineKey: target.accountMachineKey,
      laneId: target.laneId,
      name: target.laneName,
      onlyIfRestedAt: onlyIfRestedAt,
      sync: self
    )
    await refreshCloudServerInstances()
    if outcome.keptByPerson {
      return "Kept. Unselect this lane to delete the rest."
    }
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
    let expectedLaneId = workParseRemoteLaneId(chat.laneId)?.laneId ?? chat.laneId
    let expectedParent = chat.orchestrationParentSessionId
    let expectedSpawnKind = chat.spawnKind
    let verifyHelperOwnership: @MainActor () async throws -> ChatDeleteRetryPreflight = { [weak self] in
      guard let self else { throw syncPlaceChangedError }
      let resolvedTarget: WorkLeadDeleteRow.Target
      if let target = row.target {
        resolvedTarget = target
      } else {
        let scope = try self.commandTarget(ofSession: chat.id, at: row.place)
        guard let projectId = scope.projectId else { throw syncPlaceChangedError }
        resolvedTarget = WorkLeadDeleteRow.Target(projectId: projectId, rootPath: scope.rootPath)
      }
      let fresh = try await self.leadSessionList(in: resolvedTarget)
      guard let live = fresh.first(where: { $0.id == chat.id }) else {
        let deleted = try await self.listDeletedChats(
          targetProjectId: resolvedTarget.projectId,
          targetProjectRootPath: resolvedTarget.rootPath
        )
        if deleted.contains(where: { $0.id == chat.id }) {
          return .alreadyDeleted
        }
        throw NSError(
          domain: "ADE",
          code: 50,
          userInfo: [NSLocalizedDescriptionKey: "Couldn’t confirm whether a chat was already deleted after the connection dropped. Reopen Delete Lead to check its state."]
        )
      }
      let liveLaneId = workParseRemoteLaneId(live.laneId)?.laneId ?? live.laneId
      if liveLaneId != expectedLaneId
        || live.orchestrationParentSessionId != expectedParent
        || live.spawnKind != expectedSpawnKind
      {
        throw NSError(
          domain: "ADE",
          code: 50,
          userInfo: [NSLocalizedDescriptionKey: "A chat moved or changed ownership. Reopen Delete Lead."]
        )
      }
      return .proceed
    }
    if row.resting {
      if keepsOne && row.gone {
        throw NSError(
          domain: "ADE",
          code: 50,
          userInfo: [
            NSLocalizedDescriptionKey: "Can’t delete this saved chat while one of its descendants on a deleted computer is kept.",
          ]
        )
      }
      guard keepsOne, !row.gone else {
        return try await deleteLeadThread(chat, at: row.place, permanent: row.gone)
      }
      return try await deleteChatSession(
        sessionId: chat.id,
        at: row.place,
        keepSubagents: true,
        queueWhenOffline: false,
        beforeRetry: verifyHelperOwnership
      )
    }
    guard let target = row.target else { throw syncPlaceChangedError }
    try await sendIdempotentChatDelete(
      sessionId: chat.id,
      keepSubagents: true,
      targetProjectId: target.projectId,
      targetProjectRootPath: target.rootPath,
      queueWhenOffline: false,
      beforeRetry: verifyHelperOwnership
    )
    evictWorkExtraRetainedSession(id: chat.id)
    refreshBorrowedAfterDelete()
  }
}
