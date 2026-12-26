import Foundation

/// Same-lane `spawnKind == .subagent` chats nest under their parent in the
/// by-lane Work list: they leave the list and live only in the parent's Chat
/// Info, while the parent row shows one mark for them. In a Lead's crew every
/// chat the crew started stays under the Lead, at any depth, in any lane and on
/// any computer (`workCrewLeadId`). Mirrors
/// `apps/desktop/src/shared/sessionSpawnNesting.ts` so a demote, a
/// quiet-parent pull-up, or a grandchild flatten cannot disagree with desktop.

struct WorkSpawnNestingIndex: Equatable {
  var childrenByRootParentId: [String: [TerminalSessionSummary]]
  var nestedChildIds: Set<String>
  var nestedChildToRootParentId: [String: String]

  static let empty = WorkSpawnNestingIndex(
    childrenByRootParentId: [:],
    nestedChildIds: [],
    nestedChildToRootParentId: [:]
  )
}

/// Whether a child subagent still keeps its parent's work open: mid-turn (not
/// stalled) or parked on a pending scheduled wake. Archived, snoozed, settled,
/// stale, turn-stalled (without a pending wake), finished, or failed children
/// do not — a stale or dead child must not lift a resting cross-lane or
/// cross-machine parent into Waiting and bury the parent/group in Working.
/// Mirrors desktop `subagentKeepsParentBusy`.
private func workSubagentKeepsParentBusy(
  _ child: TerminalSessionSummary,
  summary: AgentChatSessionSummary?,
  archivedSessionIds: Set<String>,
  now: Date
) -> Bool {
  let archivedAt = child.archivedAt?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  guard archivedAt.isEmpty,
        !archivedSessionIds.contains(child.id),
        !child.isFiledAsSnoozed(summary: summary, now: now)
  else { return false }
  let phase = workCanonicalSessionState(
    session: child,
    summary: summary,
    now: now
  ).phase
  let effectiveNextWakeAt = workEffectiveNextWakeAt(session: child, summary: summary)
  switch phase {
  case .starting, .running:
    let stalled = workTurnIsStalled(
      currentTurnStartedAt: summary?.currentTurnStartedAt ?? child.currentTurnStartedAt,
      lastActivityAt: summary?.lastActivityAt ?? child.lastActivityAt,
      turnOpenWorkCount: workEffectiveTurnOpenWorkCount(session: child, summary: summary),
      now: now
    )
    return !stalled || workScheduledWakeIsPending(effectiveNextWakeAt, now: now)
  case .ready, .idle:
    return workScheduledWakeIsPending(effectiveNextWakeAt, now: now)
  case .stale, .needsYou, .failed, .stopped, .ended, .settled:
    return false
  }
}

/// The chat that owns or launched `session`, unwrapping cross-machine
/// `remote:<deviceId>:<chatId>` ids. Mirrors desktop `sessionParentOrLauncherId`.
func workUnwrappedLauncherSessionId(
  _ session: TerminalSessionSummary,
  summary: AgentChatSessionSummary?
) -> String? {
  let candidates = [
    session.orchestrationParentSessionId,
    session.resumeMetadata?.orchestrationParentSessionId,
    summary?.orchestrationParentSessionId,
    session.launchedBySessionId,
    summary?.launchedBySessionId,
  ]
  for raw in candidates {
    if let resolved = workParentChatRowId(raw) {
      return resolved
    }
  }
  return nil
}

/// Chats kept busy by at least one live `spawnKind == .subagent` across
/// same-lane, cross-lane, OR cross-machine (`remote:<deviceId>:<chatId>`)
/// boundaries, plus resting chats whose `awaitingOwnWorkAt` verdict is backed
/// by a busy launched child. Mirrors desktop `parentsWithAnyBusySubagents`
/// without altering same-lane visual nesting (`workIndexNestedSubagents`).
func workParentsWithAnyBusySubagents(
  sessions: [TerminalSessionSummary],
  chatSummaries: [String: AgentChatSessionSummary],
  archivedSessionIds: Set<String> = [],
  now: Date
) -> Set<String> {
  guard !sessions.isEmpty else { return [] }
  let byId = Dictionary(sessions.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
  var parents: Set<String> = []
  for session in sessions {
    let summary = chatSummaries[session.id]
    let directParentId = workSpawnKind(session, summary: summary) == .subagent
      ? workParentChatRowId(workOrchestrationParentId(session, summary: summary))
      : nil
    let launcherId = workUnwrappedLauncherSessionId(session, summary: summary)
    if (directParentId == nil || directParentId == session.id)
      && (launcherId == nil || launcherId == session.id) {
      continue
    }
    guard workSubagentKeepsParentBusy(
      session,
      summary: summary,
      archivedSessionIds: archivedSessionIds,
      now: now
    ) else { continue }
    if let directParentId, directParentId != session.id {
      var cursor: String? = directParentId
      var seen: Set<String> = [session.id]
      while let currentId = cursor, seen.insert(currentId).inserted {
        guard let parent = byId[currentId], isWorkChatToolType(parent.toolType) else { break }
        parents.insert(parent.id)
        let parentSummary = chatSummaries[parent.id]
        cursor = workSpawnKind(parent, summary: parentSummary) == .subagent
          ? workParentChatRowId(workOrchestrationParentId(parent, summary: parentSummary))
          : nil
      }
    }
    if let launcherId, launcherId != session.id,
       let launcher = byId[launcherId],
       isWorkChatToolType(launcher.toolType) {
      if workEffectiveAwaitingOwnWork(session: launcher, summary: chatSummaries[launcherId]) {
        parents.insert(launcher.id)
      }
    }
  }
  return parents
}

/// Desktop keeps an armed wake pending for two minutes after its fire time so
/// small scheduler/delivery delays do not make a row jump to Done.
func workScheduledWakeIsPending(_ nextWakeAt: String?, now: Date) -> Bool {
  guard let wakeAt = workParsedDate(nextWakeAt) else { return false }
  return now < wakeAt.addingTimeInterval(120)
}

func workSessionChildSectionId(parentId: String) -> String {
  "chat:\(parentId)"
}

/// A chat's shell drawer defaults to COLLAPSED: a busy agent can hang a dozen
/// App Control shells off one chat. Same inverted shape as the quiet shelves:
/// an explicit open writes `drawer-open:<id>` into `collapsedSectionIds`, so a
/// plain `chat:<id>` entry is inert. Desktop has no drawer (it lists attached
/// shells in the chat's actions pane), so this marker is iOS's own.
func workNestedDrawerOpenMarker(sectionId: String) -> String {
  "drawer-open:\(sectionId)"
}

func workIsNestedDrawerCollapsed(sectionId: String, collapsedSectionIds: Set<String>) -> Bool {
  !collapsedSectionIds.contains(workNestedDrawerOpenMarker(sectionId: sectionId))
}

/// Whether `session` is an active DAEX Lead that renders on the top Leads
/// shelf and owns its own subtree instead of tucking under its spawner. A Lead
/// is never settled or snoozed, so only the archive takes it off the shelf.
/// Mirrors desktop `isActiveEffectiveLead` in `sessionSpawnNesting.ts`.
func workIsActiveEffectiveLead(
  _ session: TerminalSessionSummary,
  archivedSessionIds: Set<String> = []
) -> Bool {
  session.isLead && !workIsArchivedSession(session, archivedSessionIds: archivedSessionIds)
}

private func workIsArchivedSession(_ session: TerminalSessionSummary, archivedSessionIds: Set<String>) -> Bool {
  if archivedSessionIds.contains(session.id) { return true }
  let archivedAt = session.archivedAt?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  return !archivedAt.isEmpty
}

/// Whether a session still belongs with the chat that started it, for display
/// only: a subagent, or a peer that nobody took out by hand. A host that does
/// not say (an older one) leaves the peer a row of its own. Mirrors desktop
/// `staysWithSpawner` and `spawnTakeoverMark`.
private func workStaysWithSpawner(
  _ session: TerminalSessionSummary,
  summary: AgentChatSessionSummary?
) -> Bool {
  switch workSpawnKind(session, summary: summary) {
  case .subagent: return true
  case .peer:
    if let takenOver = session.reportingTakenOver { return !takenOver }
    // A summary made from a roster row knows no more than that row.
    guard let summary, summary.spawnKind == .peer, summary.rosterDerived != true else { return false }
    if let takenOver = summary.reportingTakenOver { return !takenOver }
    return summary.takeoverUnknown != true && summary.subagentTakeoverPromptShownAt == nil
  default: return false
  }
}

/// The Lead whose crew `session` belongs to: the first Lead up its chain of
/// parents, across lanes and computers, at any depth. Nil when a person took a
/// chat on the way out, or when the chain leaves the listed sessions: the row
/// then stands on its own, never hidden. Mirrors desktop `crewLeadIdOf`.
private func workCrewLeadId(
  _ session: TerminalSessionSummary,
  byId: [String: TerminalSessionSummary],
  chatSummaries: [String: AgentChatSessionSummary],
  archivedSessionIds: Set<String>
) -> String? {
  var seen: Set<String> = [session.id]
  var current = session
  while workStaysWithSpawner(current, summary: chatSummaries[current.id]) {
    guard let parent = workListedParent(current, byId: byId, chatSummaries: chatSummaries),
          seen.insert(parent.id).inserted,
          !workIsArchivedSession(parent, archivedSessionIds: archivedSessionIds)
    else { return nil }
    if parent.isLead, isWorkChatToolType(parent.toolType) { return parent.id }
    current = parent
  }
  return nil
}

/// The listed session that `session` names as its parent. A parent id of
/// another computer names it (`remote:<device>:<chat>`); a plain one is a chat
/// of the row's own copy of the project, never the chat with the same id in
/// another one.
private func workListedParent(
  _ session: TerminalSessionSummary,
  byId: [String: TerminalSessionSummary],
  chatSummaries: [String: AgentChatSessionSummary]
) -> TerminalSessionSummary? {
  let rawParentId = workOrchestrationParentId(session, summary: chatSummaries[session.id])
  guard let parentId = workParentChatRowId(rawParentId), parentId != session.id, let parent = byId[parentId] else { return nil }
  let isForeign = workParseForeignCallerSessionId(rawParentId) != nil
  return isForeign || workSessionCopy(parent, focusedMachineKey: nil).mayBe(workSessionCopy(session, focusedMachineKey: nil))
    ? parent : nil
}

func workIndexNestedSubagents(
  sessions: [TerminalSessionSummary],
  chatSummaries: [String: AgentChatSessionSummary],
  archivedSessionIds: Set<String> = [],
  now: Date,
  visibleParentIds: Set<String>
) -> WorkSpawnNestingIndex {
  guard !sessions.isEmpty else { return .empty }
  let byId = Dictionary(uniqueKeysWithValues: sessions.map { ($0.id, $0) })
  // A quiet parent never holds a child that is not done.
  func pullsUp(_ childId: String, from parentId: String) -> Bool {
    guard let parent = byId[parentId], let child = byId[childId] else { return false }
    return workIsQuietParent(parent, summary: chatSummaries[parentId], now: now)
      && workIsNotDone(child, summary: chatSummaries[childId], now: now)
  }
  func isEffectiveLeadId(_ id: String) -> Bool {
    byId[id]?.isLead == true
  }
  var nestUnderImmediate: [String: String] = [:]
  for session in sessions {
    guard workStaysWithSpawner(session, summary: chatSummaries[session.id]),
          // Active Leads render on the top Leads shelf and own their own subtree,
          // so they must not tuck under their spawner.
          !workIsActiveEffectiveLead(session, archivedSessionIds: archivedSessionIds)
    else { continue }
    func holds(_ parentId: String) -> Bool {
      guard let parent = byId[parentId] else { return false }
      // An archived row leaves the list: what it started must not leave with it.
      if workIsArchivedSession(parent, archivedSessionIds: archivedSessionIds),
         !workIsArchivedSession(session, archivedSessionIds: archivedSessionIds) { return false }
      return !pullsUp(session.id, from: parentId)
    }
    if let spawnerId = workImmediateSubagentParentId(session: session, byId: byId, chatSummaries: chatSummaries),
       holds(spawnerId) {
      nestUnderImmediate[session.id] = spawnerId
    } else if let leadId = workCrewLeadId(
      session, byId: byId, chatSummaries: chatSummaries, archivedSessionIds: archivedSessionIds
    ), holds(leadId) {
      // Its own spawner does not file it (a peer, another lane, or a quiet
      // spawner): the Lead above does.
      nestUnderImmediate[session.id] = leadId
    }
  }

  // The same rule against the ROOT parent (or nearest effective Lead ancestor):
  // a working grandchild under a done child of a quiet root is a top-level row,
  // and its own children stay nested under it. Shallowest first, so the result
  // does not depend on the order of `sessions`. A direct child has its root as
  // its parent and passed the rule above, so only deeper rows are read here.
  let deepChildIds = nestUnderImmediate.keys
    .map { (id: $0, depth: workSpawnDepth(sessionId: $0, nestUnderImmediate: nestUnderImmediate, shouldStopAt: isEffectiveLeadId)) }
    .filter { $0.depth > 1 }
    .sorted { $0.depth < $1.depth }
    .map(\.id)
  for childId in deepChildIds {
    guard let rootParentId = workFlattenToRootParentId(
      sessionId: childId,
      nestUnderImmediate: nestUnderImmediate,
      shouldStopAt: isEffectiveLeadId
    ), pullsUp(childId, from: rootParentId) else { continue }
    nestUnderImmediate[childId] = nil
  }

  var childrenByRootParentId: [String: [TerminalSessionSummary]] = [:]
  var nestedChildIds: Set<String> = []
  var nestedChildToRootParentId: [String: String] = [:]
  for session in sessions {
    guard let rootParentId = workFlattenToRootParentId(
      sessionId: session.id,
      nestUnderImmediate: nestUnderImmediate,
      shouldStopAt: isEffectiveLeadId
    ) else { continue }
    guard visibleParentIds.contains(rootParentId) else { continue }
    nestedChildIds.insert(session.id)
    nestedChildToRootParentId[session.id] = rootParentId
    childrenByRootParentId[rootParentId, default: []].append(session)
  }
  // Filing order, oldest first, as desktop's `sortNestedChildren`: Chat Info
  // appends missing children in this order.
  for parentId in childrenByRootParentId.keys {
    childrenByRootParentId[parentId]?.sort(by: workNestedChildSort)
  }
  return WorkSpawnNestingIndex(
    childrenByRootParentId: childrenByRootParentId,
    nestedChildIds: nestedChildIds,
    nestedChildToRootParentId: nestedChildToRootParentId
  )
}

/// The chat an attached shell (`chatSessionId`) files under: its own chat when
/// that chat is a DAEX Lead (even if nested), else that chat's root
/// parent when the chat is itself a filed subagent. A chat is never a shell,
/// whatever `chatSessionId` it carries.
func workAttachedShellNestParentId(
  session: TerminalSessionSummary,
  nestedChildToRootParentId: [String: String],
  rosterById: [String: TerminalSessionSummary]? = nil
) -> String? {
  guard !isWorkChatToolType(session.toolType),
    let directParentId = normalizedWorkParentChatSessionId(session.chatSessionId),
    directParentId != session.id
  else { return nil }
  if let directParent = rosterById?[directParentId], directParent.isLead {
    return directParentId
  }
  return nestedChildToRootParentId[directParentId] ?? directParentId
}

/// One child's contribution to a nested mark: failed or needs you from the
/// row the child would paint, else running, else nothing. Same rule as desktop
/// `nestedSubagentStatus`: Failed is the red word the row paints, not raw
/// phase `failed`, so a usage-limit resume that remaps that phase off red
/// counts as nothing. One row presentation per child; its phase answers
/// running.
private func workNestedChildStatus(
  _ child: TerminalSessionSummary,
  chatSummaries: [String: AgentChatSessionSummary],
  now: Date
) -> WorkNestedStatus {
  let row = workSessionRowPresentation(
    session: child,
    summary: chatSummaries[child.id],
    now: now
  )
  if let status = row.status, activityStatusShoutsLabel(glyph: status.glyph, tone: status.tone) {
    return status.tone == .red ? .failed : .needsYou
  }
  switch row.phase {
  case .running, .starting: return .running
  default: return .none
  }
}

/// The worst child state plus how many children are in it ("1 needs you").
/// One `workNestedChildStatus` per child.
private func workNestedStatusAndCount(
  _ children: [TerminalSessionSummary],
  chatSummaries: [String: AgentChatSessionSummary],
  now: Date
) -> (status: WorkNestedStatus, count: Int) {
  var worst = WorkNestedStatus.none
  var count = 0
  for child in children {
    let status = workNestedChildStatus(child, chatSummaries: chatSummaries, now: now)
    if status > worst {
      worst = status
      count = 1
    } else if status == worst, status != .none {
      count += 1
    }
  }
  return (worst, count)
}

/// How an attached shell files. One rule for the list and for the count that
/// decides a lane's header, so the two cannot disagree.
private enum WorkAttachedShellPlacement {
  /// A row of its own.
  case topLevel
  /// Under this chat, which is in the same list.
  case filed(parentId: String)
  /// A shell a chat on another machine runs here (`remote:<device>:<chat>`)
  /// belongs to that chat, which lists it on its own machine; it is never a
  /// top-level row. Mirrors desktop `buildWorkNesting`.
  case listedElsewhere
}

private func workAttachedShellPlacement(
  _ session: TerminalSessionSummary,
  rosterById: [String: TerminalSessionSummary],
  nestedChildToRootParentId: [String: String],
  chatSummaries: [String: AgentChatSessionSummary],
  now: Date
) -> WorkAttachedShellPlacement {
  if session.chatSessionId?.hasPrefix("remote:") == true { return .listedElsewhere }
  guard let parentId = workAttachedShellNestParentId(
    session: session,
    nestedChildToRootParentId: nestedChildToRootParentId,
    rosterById: rosterById
  ), let parent = rosterById[parentId] else { return .topLevel }
  // A shell that waits on the user leaves a quiet chat: its drawer would hide
  // the question on the Snoozed or Settled shelf. A dead, archived one asks
  // nothing.
  if !workIsArchivedAttachedShell(session),
    workCanonicalSessionState(session: session, summary: chatSummaries[session.id], now: now).phase == .needsYou,
    workIsQuietParent(parent, summary: chatSummaries[parentId], now: now)
  {
    return .topLevel
  }
  return .filed(parentId: parentId)
}

private func workIsArchivedAttachedShell(_ session: TerminalSessionSummary) -> Bool {
  let archivedAt = session.archivedAt?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  return !archivedAt.isEmpty
}

private func workSpawnKind(
  _ session: TerminalSessionSummary,
  summary: AgentChatSessionSummary?
) -> AgentChatSpawnKind? {
  session.spawnKind ?? session.resumeMetadata?.spawnKind ?? summary?.spawnKind
}

private func workOrchestrationParentId(
  _ session: TerminalSessionSummary,
  summary: AgentChatSessionSummary?
) -> String? {
  let fromSession = session.orchestrationParentSessionId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  if !fromSession.isEmpty { return fromSession }
  let fromResume = session.resumeMetadata?.orchestrationParentSessionId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  if !fromResume.isEmpty { return fromResume }
  let fromSummary = summary?.orchestrationParentSessionId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  return fromSummary.isEmpty ? nil : fromSummary
}

private func workImmediateSubagentParentId(
  session: TerminalSessionSummary,
  byId: [String: TerminalSessionSummary],
  chatSummaries: [String: AgentChatSessionSummary]
) -> String? {
  guard workSpawnKind(session, summary: chatSummaries[session.id]) == .subagent else { return nil }
  guard let rawParentId = workOrchestrationParentId(session, summary: chatSummaries[session.id]) else {
    return nil
  }
  // Unwrap `remote:<deviceId>:<chatId>` so a Lead on one machine can tuck its
  // managed lanes even when they carry a cross-machine parent reference.
  // Mirrors `immediateSubagentParentId` in `apps/desktop/src/shared/sessionSpawnNesting.ts`.
  let isForeign = workParseForeignCallerSessionId(rawParentId) != nil
  guard let parentId = workParentChatRowId(rawParentId),
        parentId != session.id,
        let parent = byId[parentId],
        // Ordinary Work chats file only same-lane subagents; a Lead also tucks
        // its managed cross-lane children into Chat Info -> Managing. A plain
        // parent id is a chat of the row's own copy of the project, never the
        // Lead with the same id in another one.
        parent.laneId == session.laneId || (parent.isLead && (isForeign
          || workSessionCopy(parent, focusedMachineKey: nil).mayBe(workSessionCopy(session, focusedMachineKey: nil)))),
        // Only a chat lists its subagents (Chat Info). A child of a tracked CLI or
        // a shell stays a top-level row, or nothing would show it.
        isWorkChatToolType(parent.toolType)
  else { return nil }
  return parent.id
}

/// How many parents a filed session has above it, before any pull-up. Stops at
/// any ancestor matched by `shouldStopAt` (e.g. a DAEX Lead) or a cycle.
private func workSpawnDepth(
  sessionId: String,
  nestUnderImmediate: [String: String],
  shouldStopAt: (String) -> Bool = { _ in false }
) -> Int {
  var depth = 0
  var current = sessionId
  var seen: Set<String> = [sessionId]
  while let parentId = nestUnderImmediate[current], seen.insert(parentId).inserted {
    depth += 1
    if shouldStopAt(parentId) { break }
    current = parentId
  }
  return depth
}

private func workFlattenToRootParentId(
  sessionId: String,
  nestUnderImmediate: [String: String],
  shouldStopAt: (String) -> Bool = { _ in false }
) -> String? {
  guard var parentId = nestUnderImmediate[sessionId] else { return nil }
  var stoppedAt: String?
  var seen: Set<String> = [sessionId]
  while nestUnderImmediate[parentId] != nil {
    if seen.contains(parentId) { return nil }
    if stoppedAt == nil, shouldStopAt(parentId) { stoppedAt = parentId }
    seen.insert(parentId)
    guard let next = nestUnderImmediate[parentId] else { break }
    parentId = next
  }
  return stoppedAt ?? parentId
}

private func workIsQuietParent(
  _ session: TerminalSessionSummary,
  summary: AgentChatSessionSummary?,
  now: Date
) -> Bool {
  if session.isFiledAsSnoozed(summary: summary, now: now) { return true }
  return workCanonicalSessionState(session: session, summary: summary, now: now).phase == .settled
}

private func workIsNotDone(
  _ session: TerminalSessionSummary,
  summary: AgentChatSessionSummary?,
  now: Date
) -> Bool {
  switch workCanonicalSessionState(session: session, summary: summary, now: now).phase {
  case .starting, .running, .needsYou, .failed, .stale: return true
  case .stopped, .ready, .idle, .ended, .settled: return false
  }
}

private func normalizedWorkParentChatSessionId(_ value: String?) -> String? {
  let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  return trimmed.isEmpty ? nil : trimmed
}

func workIsTopLevelWorkSession(
  session: TerminalSessionSummary,
  rosterById: [String: TerminalSessionSummary],
  nesting: WorkSpawnNestingIndex,
  chatSummaries: [String: AgentChatSessionSummary],
  now: Date
) -> Bool {
  if nesting.nestedChildIds.contains(session.id) { return false }
  switch workAttachedShellPlacement(
    session,
    rosterById: rosterById,
    nestedChildToRootParentId: nesting.nestedChildToRootParentId,
    chatSummaries: chatSummaries,
    now: now
  ) {
  case .topLevel: return true
  case .filed, .listedElsewhere: return false
  }
}

/// Nested status, highest first: failed > needs you > running > nothing.
/// Declared lowest to highest so `Comparable` ranks them.
/// Matches desktop `NESTED_SUBAGENT_STATUS_RANK` for ordinary Work rows and
/// shell drawers. Leads apply their own `needsYou > running > failed`
/// precedence using `WorkNestedSubagentMark.needsYouCount` and `runningCount`.
enum WorkNestedStatus: Int, Comparable {
  case none
  case running
  case needsYou
  case failed

  static func < (lhs: WorkNestedStatus, rhs: WorkNestedStatus) -> Bool {
    lhs.rawValue < rhs.rawValue
  }
}

/// A chat's shell drawer: the attached shells rendered under its Work row.
struct WorkShellDrawer: Equatable, Identifiable {
  let children: [TerminalSessionSummary]
  let collapsedSectionId: String
  let status: WorkNestedStatus

  var id: String { collapsedSectionId }

  var label: String {
    children.count == 1 ? "1 shell" : "\(children.count) shells"
  }
}

/// Every attached shell whose chat is visible is FILED under that chat, so it
/// is not a top-level row. The one exception is a shell that waits on the user
/// under a quiet chat. An archived one is left out of the drawer: dead agent
/// shells are archived on purpose to keep it quiet. Filing mirrors desktop
/// `groupAttachedShellsByParentId`.
struct WorkAttachedShellFiling {
  var groupsByParentId: [String: WorkShellDrawer]
  var filedShellIds: Set<String>
}

func workAttachedShellGroupsByParentId(
  sessions: [TerminalSessionSummary],
  nestedChildToRootParentId: [String: String],
  chatSummaries: [String: AgentChatSessionSummary],
  now: Date
) -> WorkAttachedShellFiling {
  let rosterById = Dictionary(sessions.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
  var childrenByParentId: [String: [TerminalSessionSummary]] = [:]
  var filedShellIds: Set<String> = []
  for session in sessions {
    switch workAttachedShellPlacement(
      session,
      rosterById: rosterById,
      nestedChildToRootParentId: nestedChildToRootParentId,
      chatSummaries: chatSummaries,
      now: now
    ) {
    case .topLevel:
      continue
    case .listedElsewhere:
      filedShellIds.insert(session.id)
    case .filed(let parentId):
      filedShellIds.insert(session.id)
      if workIsArchivedAttachedShell(session) { continue }
      childrenByParentId[parentId, default: []].append(session)
    }
  }

  let groups = Dictionary(uniqueKeysWithValues: childrenByParentId.map { parentId, children in
    let ordered = children.sorted(by: workNestedChildSort)
    return (
      parentId,
      WorkShellDrawer(
        children: ordered,
        collapsedSectionId: workSessionChildSectionId(parentId: parentId),
        status: workNestedStatusAndCount(ordered, chatSummaries: chatSummaries, now: now).status
      )
    )
  })
  return WorkAttachedShellFiling(groupsByParentId: groups, filedShellIds: filedShellIds)
}

/// Re-keys any shell drawer whose owning parent is itself nested (for example,
/// an archived subagent Lead under its archived spawner) onto the nearest rendered
/// ancestor so non-asking attached CLIs remain reachable in the by-lane list
/// while preserving the Lead boundary for pull-up and ownership checks.
func workRemapHiddenShellDrawers(
  _ groupsByParentId: [String: WorkShellDrawer],
  nestedChildToRootParentId: [String: String],
  chatSummaries: [String: AgentChatSessionSummary],
  now: Date
) -> [String: WorkShellDrawer] {
  guard !groupsByParentId.isEmpty,
        groupsByParentId.keys.contains(where: { nestedChildToRootParentId[$0] != nil })
  else {
    return groupsByParentId
  }
  var childrenByRenderedParentId: [String: [TerminalSessionSummary]] = [:]
  for (parentId, drawer) in groupsByParentId {
    var targetId = parentId
    var seen: Set<String> = [parentId]
    while let next = nestedChildToRootParentId[targetId], seen.insert(next).inserted {
      targetId = next
    }
    childrenByRenderedParentId[targetId, default: []].append(contentsOf: drawer.children)
  }
  return Dictionary(uniqueKeysWithValues: childrenByRenderedParentId.map { parentId, rawChildren in
    var seenIds: Set<String> = []
    let deduped = rawChildren.filter { seenIds.insert($0.id).inserted }
    let ordered = deduped.sorted(by: workNestedChildSort)
    return (
      parentId,
      WorkShellDrawer(
        children: ordered,
        collapsedSectionId: workSessionChildSectionId(parentId: parentId),
        status: workNestedStatusAndCount(ordered, chatSummaries: chatSummaries, now: now).status
      )
    )
  })
}

/// Each root parent's one mark for the subagents the index files under it,
/// folded with `settledSubagentCount` when a compact list omits settled
/// subagents. Mirrors desktop `nestedSubagentMark`. Pass `onlyParentIds` to
/// skip computing marks for parents the caller does not need (e.g. non-Lead
/// rows outside `.byLane`).
func workNestedSubagentMarks(
  from index: WorkSpawnNestingIndex,
  sessions: [TerminalSessionSummary] = [],
  chatSummaries: [String: AgentChatSessionSummary],
  onlyParentIds: Set<String>? = nil,
  excludingChildIds: Set<String> = [],
  now: Date
) -> [String: WorkNestedSubagentMark] {
  if let onlyParentIds, onlyParentIds.isEmpty { return [:] }
  var hostSettledCountByParentId: [String: Int] = [:]
  for session in sessions {
    if let onlyParentIds, !onlyParentIds.contains(session.id) { continue }
    if let count = session.settledSubagentCount, count > 0 {
      hostSettledCountByParentId[session.id] = count
    }
  }
  var parentIds = Set(index.childrenByRootParentId.keys)
  parentIds.formUnion(hostSettledCountByParentId.keys)
  if let onlyParentIds {
    parentIds.formIntersection(onlyParentIds)
  }
  var marks: [String: WorkNestedSubagentMark] = [:]
  for parentId in parentIds {
    let rawChildren = index.childrenByRootParentId[parentId] ?? []
    let children = excludingChildIds.isEmpty
      ? rawChildren
      : rawChildren.filter { !excludingChildIds.contains($0.id) }
    let hostSettled = hostSettledCountByParentId[parentId] ?? 0
    if children.isEmpty && hostSettled == 0 { continue }
    var inListSettled = 0
    var worst = WorkNestedStatus.none
    var statusCount = 0
    var runningCount = 0
    var needsYouCount = 0
    for child in children {
      let row = workSessionRowPresentation(
        session: child,
        summary: chatSummaries[child.id],
        now: now
      )
      if row.phase == .settled { inListSettled += 1 }
      let status: WorkNestedStatus
      if let rowStatus = row.status, activityStatusShoutsLabel(glyph: rowStatus.glyph, tone: rowStatus.tone) {
        status = rowStatus.tone == .red ? .failed : .needsYou
      } else if row.phase == .running || row.phase == .starting {
        status = .running
      } else {
        status = .none
      }
      if status == .running {
        // A child that only watches a pull request is not at work.
        if !row.restingOnPrWatch { runningCount += 1 }
      } else if status == .needsYou {
        needsYouCount += 1
      }
      if status > worst {
        worst = status
        statusCount = 1
      } else if status == worst, status != .none {
        statusCount += 1
      }
    }
    let inListUnsettled = children.count - inListSettled
    let totalCount = inListUnsettled + max(inListSettled, hostSettled)
    guard totalCount > 0 else { continue }
    marks[parentId] = WorkNestedSubagentMark(
      count: totalCount,
      status: worst,
      statusCount: statusCount,
      runningCount: runningCount,
      needsYouCount: needsYouCount
    )
  }
  return marks
}

/// The threads a Lead manages: every row that reports straight to it, on any
/// machine. Its delete is about these; a thread's own subagents follow the thread.
///
/// A plain parent id is a chat of the thread's own copy of the project, so it
/// names this Lead only from the Lead's copy: another copy can have a Lead with
/// the same id. From another machine the parent id names the Lead's machine
/// (`remote:<device>:<chat>`), and `remoteParentIsLead` says whether that is
/// this Lead.
func workLeadThreads(
  leadId: String,
  leadCopy: WorkSessionCopy,
  sessions: [TerminalSessionSummary],
  chatSummaries: [String: AgentChatSessionSummary],
  copyOf: (TerminalSessionSummary) -> WorkSessionCopy,
  remoteParentIsLead: (_ deviceId: String) -> Bool
) -> [TerminalSessionSummary] {
  var seen: Set<String> = [leadId]
  return sessions.filter { session in
    let summary = chatSummaries[session.id]
    let rawParentId = workOrchestrationParentId(session, summary: summary)
    guard session.archivedAt == nil,
          workSpawnKind(session, summary: summary) == .subagent,
          workParentChatRowId(rawParentId) == leadId
    else { return false }
    if let foreign = workParseForeignCallerSessionId(rawParentId) {
      guard copyOf(session).machineKey != leadCopy.machineKey, remoteParentIsLead(foreign.peerDeviceId) else { return false }
    } else {
      guard copyOf(session) == leadCopy else { return false }
    }
    return seen.insert(session.id).inserted
  }
}

private func workNestedChildSort(_ lhs: TerminalSessionSummary, _ rhs: TerminalSessionSummary) -> Bool {
  let lhsDate = workParsedDate(lhs.startedAt)
  let rhsDate = workParsedDate(rhs.startedAt)
  if let lhsDate, let rhsDate, lhsDate != rhsDate {
    return lhsDate < rhsDate
  }
  if lhs.startedAt != rhs.startedAt {
    return lhs.startedAt < rhs.startedAt
  }
  return lhs.id < rhs.id
}

/// The one mark a parent's Work row shows for its nested subagents: how many,
/// the worst state among them (`failed > needsYou > running` for ordinary Work
/// rows), plus exact `runningCount` and `needsYouCount` so Lead surfaces can
/// apply desktop's `needsYou > running > failed` precedence.
struct WorkNestedSubagentMark: Hashable {
  let count: Int
  let status: WorkNestedStatus
  /// Children in `status`; 0 when `status` is `.none`.
  let statusCount: Int
  /// Active running children count, even when another child is `.needsYou` or `.failed`.
  let runningCount: Int
  /// Children waiting on user input, even when another child is `.failed`.
  let needsYouCount: Int

  init(
    count: Int,
    status: WorkNestedStatus,
    statusCount: Int,
    runningCount: Int,
    needsYouCount: Int
  ) {
    self.count = count
    self.status = status
    self.statusCount = statusCount
    self.runningCount = runningCount
    self.needsYouCount = needsYouCount
  }

  /// "2 subagents, 1 needs you". Mirrors desktop `nestedSubagentMarkLabel`.
  var accessibilityLabel: String {
    let base = count == 1 ? "1 subagent" : "\(count) subagents"
    guard statusCount > 0 else { return base }
    switch status {
    case .failed: return "\(base), \(statusCount) failed"
    case .needsYou: return "\(base), \(statusCount) \(statusCount == 1 ? "needs you" : "need you")"
    case .running: return "\(base), \(statusCount) running"
    case .none: return base
    }
  }
}

// MARK: - Child chats in the parent's Chat Info

/// What a chat's Chat Info reads about its child chats, handed down by the
/// Work root from the same rows the list holds. A row from another machine
/// carries that machine's namespaced lane id (`fleet|<machineKey>|<laneId>`),
/// so a child found here opens on its own machine. Holds only this chat's
/// children, so churn elsewhere in the list leaves it equal.
struct WorkChatChildRoster: Equatable {
  /// Every session the nesting index files under this chat (grandchildren
  /// included), in filing order. The Work list leaves them out, so Chat Info
  /// is where they are reached. Mirrors desktop `filedSubagentsOf`.
  var filed: [TerminalSessionSummary]
  /// Chats in another lane that report back to this chat, and for a Lead its
  /// whole crew there, oldest first. Chat Info lists them under Managing. Mirrors desktop `buildChatChildRoster`.
  var managed: [TerminalSessionSummary] = []
  /// The filed children plus every row of the chat's copy of the project that
  /// names it as its parent (any lane, any spawn kind), for the rows the
  /// transcript names.
  var childrenById: [String: TerminalSessionSummary]
  var summaries: [String: AgentChatSessionSummary]
  /// The children in `childrenById` that report back from another lane: their
  /// rows go under Managing, not Subagents.
  var managedIds: Set<String> = []

  static let empty = WorkChatChildRoster(filed: [], childrenById: [:], summaries: [:])

  /// This roster with newer rows laid over it. A row it does not have yet is
  /// only looked up by id: the transcript names that child.
  func withLiveRows(_ rows: [String: TerminalSessionSummary]) -> WorkChatChildRoster {
    guard !rows.isEmpty else { return self }
    var next = self
    next.filed = filed.map { rows[$0.id] ?? $0 }
    next.managed = managed.map { rows[$0.id] ?? $0 }
    next.childrenById.merge(rows) { _, live in live }
    return next
  }
}

/// Parses a cross-machine parent id (`remote:<deviceId>:<chatId | "terminal">`),
/// mirroring desktop `parseForeignCallerSessionId` in `runtimeClientNames.ts`.
func workParseForeignCallerSessionId(
  _ value: String?
) -> (peerDeviceId: String, chatSessionId: String?)? {
  guard let raw = value?.trimmingCharacters(in: .whitespacesAndNewlines),
        raw.hasPrefix("remote:")
  else { return nil }
  let parts = raw.dropFirst("remote:".count).split(separator: ":", omittingEmptySubsequences: false)
  guard parts.count == 2 else { return nil }
  let device = String(parts[0])
  let chat = String(parts[1])
  guard !device.isEmpty, !chat.isEmpty else { return nil }
  return (peerDeviceId: device, chatSessionId: chat == "terminal" ? nil : chat)
}

/// The parent chat's own session id, unwrapping `remote:<deviceId>:<chatId>`
/// when the child was started from another machine. Mirrors desktop
/// `parentChatRowId`. Nil for empty strings and `"terminal"` callers.
func workParentChatRowId(_ parentId: String?) -> String? {
  guard let raw = parentId?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
    return nil
  }
  if let foreign = workParseForeignCallerSessionId(raw) {
    return foreign.chatSessionId
  }
  return raw
}

func workChatChildRoster(
  parentId: String,
  sessions: [TerminalSessionSummary],
  chatSummaries: [String: AgentChatSessionSummary],
  archivedSessionIds: Set<String> = [],
  focusedMachineKey: String?,
  now: Date
) -> WorkChatChildRoster {
  guard let parent = sessions.first(where: { $0.id == parentId }) else { return .empty }
  // Nesting stays scoped to the chat's own copy of the project: cross-machine
  // children stay top-level rows in the Work list, while `childrenById` below
  // still resolves them for Chat Info status, titles, and tap-to-open. Another
  // copy on the same machine can have a chat with this one's id, so its
  // children are not this chat's.
  let parentCopy = workSessionCopy(parent, focusedMachineKey: focusedMachineKey)
  var copySessions: [TerminalSessionSummary] = []
  var otherMachineSessions: [TerminalSessionSummary] = []
  for session in sessions {
    let copy = workSessionCopy(session, focusedMachineKey: focusedMachineKey)
    if copy.machineKey != parentCopy.machineKey {
      otherMachineSessions.append(session)
    } else if copy.mayBe(parentCopy) {
      copySessions.append(session)
    }
  }
  func isArchived(_ session: TerminalSessionSummary) -> Bool {
    workIsArchivedSession(session, archivedSessionIds: archivedSessionIds)
  }
  // A Lead lists its whole crew, at any depth and on any computer. The chat's
  // own copy goes first: it wins over a row with the same id elsewhere.
  var crewIds: Set<String> = []
  if parent.isLead {
    let byId = Dictionary((copySessions + otherMachineSessions).map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    for session in byId.values where session.id != parentId
      && workCrewLeadId(session, byId: byId, chatSummaries: chatSummaries, archivedSessionIds: archivedSessionIds) == parentId {
      crewIds.insert(session.id)
    }
  }
  let parentLaneId = parent.laneId.trimmingCharacters(in: .whitespacesAndNewlines)
  func reportsFromOtherLane(_ session: TerminalSessionSummary) -> Bool {
    let laneId = session.laneId.trimmingCharacters(in: .whitespacesAndNewlines)
    return !parentLaneId.isEmpty && !laneId.isEmpty && laneId != parentLaneId
      && (crewIds.contains(session.id) || workSpawnKind(session, summary: chatSummaries[session.id]) == .subagent)
  }
  var filed = workIndexNestedSubagents(
    sessions: copySessions,
    chatSummaries: chatSummaries,
    archivedSessionIds: archivedSessionIds,
    now: now,
    visibleParentIds: Set(copySessions.map(\.id))
  ).childrenByRootParentId[parentId] ?? []
  var filedIds = Set(filed.map(\.id))
  var appendedActiveSameLaneLead = false
  let copyById = Dictionary(copySessions.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
  func sameLaneSubagentFlattensToParent(_ session: TerminalSessionSummary) -> Bool {
    guard !reportsFromOtherLane(session),
          workSpawnKind(session, summary: chatSummaries[session.id]) == .subagent,
          var cursor = workParentChatRowId(workOrchestrationParentId(session, summary: chatSummaries[session.id]))
    else { return false }
    var seen: Set<String> = [session.id]
    while seen.insert(cursor).inserted {
      if cursor == parentId { return true }
      guard let ancestor = copyById[cursor],
            !ancestor.isLead,
            !reportsFromOtherLane(ancestor),
            workSpawnKind(ancestor, summary: chatSummaries[ancestor.id]) == .subagent,
            let next = workParentChatRowId(workOrchestrationParentId(ancestor, summary: chatSummaries[ancestor.id]))
      else { return false }
      cursor = next
    }
    return false
  }
  // Active same-lane promoted subagent Leads (including grandchildren through
  // non-Lead same-lane subagents) stay on the top Leads shelf instead of
  // nesting in the Work list, so include them in `filed` here so their
  // spawner's Chat Info still lists them if the spawn scrolled out.
  for session in copySessions where session.id != parentId
    && !filedIds.contains(session.id)
    && session.isLead
    && !isArchived(session)
    && sameLaneSubagentFlattensToParent(session)
  {
    filedIds.insert(session.id)
    filed.append(session)
    appendedActiveSameLaneLead = true
  }
  if appendedActiveSameLaneLead {
    filed.sort(by: workNestedChildSort)
  }
  var childrenById = Dictionary(filed.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
  for session in copySessions where session.id != parentId && childrenById[session.id] == nil {
    let launchedBy = session.launchedBySessionId?.trimmingCharacters(in: .whitespacesAndNewlines)
    guard crewIds.contains(session.id)
      || workOrchestrationParentId(session, summary: chatSummaries[session.id]) == parentId
      || launchedBy == parentId
    else { continue }
    childrenById[session.id] = session
  }
  for session in otherMachineSessions where session.id != parentId && childrenById[session.id] == nil {
    let rawParent = workOrchestrationParentId(session, summary: chatSummaries[session.id])
    guard crewIds.contains(session.id) || workParseForeignCallerSessionId(rawParent)?.chatSessionId == parentId else { continue }
    childrenById[session.id] = session
  }
  var summaries: [String: AgentChatSessionSummary] = [:]
  for id in childrenById.keys {
    if let summary = chatSummaries[id] { summaries[id] = summary }
  }
  // A child in another lane that reports back is a managed chat. The Work list
  // keeps it as its own row, so Chat Info lists every one of them, not only the
  // ones the transcript still names.
  let managedIds = Set(childrenById.values.filter(reportsFromOtherLane).map(\.id))
  let managed = childrenById.values
    // A child on another machine stores `remote:<device>:<chat>`; resolve it the
    // way `childrenById` did so one row's parent test matches both shapes.
    .filter { managedIds.contains($0.id) && !isArchived($0)
      && (crewIds.contains($0.id)
        || workParentChatRowId(workOrchestrationParentId($0, summary: chatSummaries[$0.id])) == parentId) }
    .sorted { $0.startedAt == $1.startedAt ? $0.id < $1.id : $0.startedAt < $1.startedAt }
  return WorkChatChildRoster(
    filed: filed,
    managed: managed,
    childrenById: childrenById,
    summaries: summaries,
    managedIds: managedIds
  )
}

/// The child session id a Chat Info row's `taskId` names (`chat:<id>`), or nil
/// for a native in-thread subagent.
func workChatInfoChildSessionId(_ snapshot: WorkSubagentSnapshot) -> String? {
  let taskId = snapshot.taskId.trimmingCharacters(in: .whitespacesAndNewlines)
  guard taskId.hasPrefix("chat:") else { return nil }
  return workDroppingChatPrefix(taskId)
}

/// `raw` trimmed, with one leading `chat:` dropped; nil when nothing is left.
private func workDroppingChatPrefix(_ raw: String) -> String? {
  var id = raw.trimmingCharacters(in: .whitespacesAndNewlines)
  if id.hasPrefix("chat:") {
    id = String(id.dropFirst("chat:".count)).trimmingCharacters(in: .whitespacesAndNewlines)
  }
  return id.isEmpty ? nil : id
}

/// The ids a Chat Info row may name a child chat by: its `taskId`, then its
/// `agentId`, each with a leading `chat:` dropped (desktop
/// `orphanRowChildSessionCandidate`).
private func workChatInfoRowCandidateIds(_ snapshot: WorkSubagentSnapshot) -> [String] {
  [snapshot.taskId, snapshot.agentId ?? ""].compactMap(workDroppingChatPrefix)
}

/// The child chat behind a Chat Info row, when the row names one of this
/// chat's children on its machine (including a sleeping CLI saved copy whose
/// row id wraps the raw session id the parent transcript recorded).
func workChatInfoRosterChildId(_ snapshot: WorkSubagentSnapshot, roster: WorkChatChildRoster) -> String? {
  let candidates = workChatInfoRowCandidateIds(snapshot)
  if let direct = candidates.first(where: { roster.childrenById[$0] != nil }) {
    return direct
  }
  for candidate in candidates {
    if let saved = roster.childrenById.values.first(where: { cloudSessionCopyRef(rowId: $0.id)?.sessionId == candidate }) {
      return saved.id
    }
  }
  return nil
}

/// The Chat Info status of a child chat with this canonical phase. Mirrors
/// desktop `childChatPaneStatus`.
func workChildChatInfoStatus(_ phase: CanonicalSessionPhase) -> WorkSubagentSnapshot.Status {
  switch phase {
  case .starting, .running, .stale, .needsYou: return .running
  case .failed: return .failed
  case .stopped: return .stopped
  case .ready, .idle, .ended, .settled: return .succeeded
  }
}

/// Chat Info's subagent list with the parent's child chats folded in.
///
/// The parent's transcript names each child it spawned. Two gaps remain, and
/// both are filled from the children's own Work rows: a filed child the
/// transcript has no row for (a grandchild, a peer turned subagent, a spawn
/// windowed out of the transcript) is appended in filing order, and any row
/// whose child chat waits on the user reads "Needs you", even after its spawn
/// result landed. A row's status follows its child chat unless the child is
/// working (desktop `settleChildRowsLikeCards`). `summary` returns the
/// freshest summary the caller holds.
func workChatInfoSubagentsWithChildChats(
  _ snapshots: [WorkSubagentSnapshot],
  roster: WorkChatChildRoster,
  summary: (String) -> AgentChatSessionSummary?,
  now: Date = Date()
) -> [WorkSubagentSnapshot] {
  guard !roster.childrenById.isEmpty else { return snapshots }
  func phase(_ child: TerminalSessionSummary) -> CanonicalSessionPhase {
    workCanonicalSessionState(session: child, summary: summary(child.id), now: now).phase
  }
  func waitsLine(_ child: TerminalSessionSummary) -> String? {
    let state = workCanonicalSessionState(session: child, summary: summary(child.id), now: now)
    guard state.restingOnPrWatch || state.phase == .idle || state.phase == .ready else { return nil }
    return workSessionWaitsLine(session: child, summary: summary(child.id), now: now)
  }
  var named: Set<String> = []
  var result = snapshots.map { snapshot -> WorkSubagentSnapshot in
    named.formUnion(workChatInfoRowCandidateIds(snapshot))
    guard let childId = workChatInfoRosterChildId(snapshot, roster: roster),
          let child = roster.childrenById[childId]
    else { return snapshot }
    var next = snapshot
    if !workChatInfoRowCandidateIds(snapshot).contains(child.id) {
      // Transcript names the raw CLI session id while the sleeping computer holds
      // its prefixed saved copy id: point the row at the saved copy so tap opens it.
      next.taskId = "chat:\(child.id)"
      next.agentId = child.id
    }
    let childPhase = phase(child)
    next.needsInput = childPhase == .needsYou
    next.childStatusNote = child.statusNote
    next.childWaitsLine = waitsLine(child)
    // The row says what the child chat's card and Work row say. A row the
    // transcript left "running" (a child that never got a prompt, or whose
    // turn ended without a report) follows the child, which is idle. A child
    // that is working leaves the row as the transcript wrote it.
    let childStatus = workChildChatInfoStatus(childPhase)
    if childStatus != .running {
      next.status = childStatus
    }
    return next
  }
  for child in roster.filed + roster.managed where !named.contains(child.id)
    && !(cloudSessionCopyRef(rowId: child.id).map { named.contains($0.sessionId) } ?? false)
  {
    named.insert(child.id)
    let childSummary = summary(child.id)
    let childPhase = phase(child)
    let title = (childSummary?.title ?? child.title).trimmingCharacters(in: .whitespacesAndNewlines)
    result.append(WorkSubagentSnapshot(
      taskId: "chat:\(child.id)",
      agentId: child.id,
      agentType: nil,
      provider: childSummary?.provider,
      parentToolUseId: nil,
      description: title,
      background: false,
      label: title.isEmpty ? nil : title,
      model: childSummary?.model,
      reasoningEffort: nil,
      status: workChildChatInfoStatus(childPhase),
      lastToolName: nil,
      latestSummary: nil,
      turnId: nil,
      startedAt: child.startedAt.isEmpty ? nil : child.startedAt,
      updatedAt: child.lastActivityAt,
      spawnKind: .subagent,
      needsInput: childPhase == .needsYou,
      childStatusNote: child.statusNote,
      childWaitsLine: waitsLine(child)
    ))
  }
  return result
}
