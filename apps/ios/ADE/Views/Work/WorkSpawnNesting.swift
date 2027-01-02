import Foundation

/// Same-lane `spawnKind == .subagent` chats nest under their parent in the
/// by-lane Work list: they leave the list and live only in the parent's Chat
/// Info, while the parent row shows one mark for them. In a Lead's crew every
/// chat the crew started stays under the Lead, at any depth, in any lane and on
/// any computer (`WorkSessionParents.crewLeadId`). Mirrors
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

/// The first of a session's parent and launcher references that names a chat.
private func workLauncherReference(
  _ session: TerminalSessionSummary,
  summary: AgentChatSessionSummary?
) -> String? {
  [
    session.orchestrationParentSessionId,
    session.resumeMetadata?.orchestrationParentSessionId,
    summary?.orchestrationParentSessionId,
    session.launchedBySessionId,
    summary?.launchedBySessionId,
  ].lazy.compactMap { $0 }.first { workParentChatRowId($0) != nil }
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
  parentage: WorkSessionParents? = nil,
  now: Date
) -> Set<String> {
  guard !sessions.isEmpty else { return [] }
  let parentage = parentage ?? WorkSessionParents(sessions: sessions, chatSummaries: chatSummaries, workspaceMachineKey: nil)
  func reportsTo(_ session: TerminalSessionSummary) -> TerminalSessionSummary? {
    workSpawnKind(session, summary: chatSummaries[session.id]) == .subagent ? parentage.parent(of: session) : nil
  }
  var parents: Set<String> = []
  for session in sessions {
    let summary = chatSummaries[session.id]
    let directParent = reportsTo(session)
    let launcher = parentage.launcher(of: session)
    if directParent == nil, launcher == nil { continue }
    guard workSubagentKeepsParentBusy(
      session,
      summary: summary,
      archivedSessionIds: archivedSessionIds,
      now: now
    ) else { continue }
    var cursor = directParent
    var seen: Set<String> = [session.id]
    while let parent = cursor, isWorkChatToolType(parent.toolType), seen.insert(parent.id).inserted {
      parents.insert(parent.id)
      cursor = reportsTo(parent)
    }
    if let launcher, isWorkChatToolType(launcher.toolType),
       workEffectiveAwaitingOwnWork(session: launcher, summary: chatSummaries[launcher.id]) {
      parents.insert(launcher.id)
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

/// Replica rows can precede the chat sidecar. Fill missing information only
/// for the same relationship, never undoing a hand-over or a new parent.
func workFillRosterLineage(
  _ row: inout TerminalSessionSummary, summary: AgentChatSessionSummary?, from chat: RemoteRosterChat
) {
  guard let parentId = nonEmptyTrimmed(chat.orchestrationParentSessionId), parentId != row.id else { return }
  let parent = workOrchestrationParentId(row, summary: summary)
  guard parent == nil || parent == parentId else { return }
  let kind = workSpawnKind(row, summary: summary)
  if workOrchestrationParentId(row, summary: nil) == nil { row.orchestrationParentSessionId = parentId }
  if workSpawnKind(row, summary: nil) == nil { row.spawnKind = kind ?? chat.spawnKind }
  if (kind ?? chat.spawnKind) == .peer, chat.spawnKind == .peer {
    // A handover can reach any of the three sources first. A stale false
    // must never hide a chat the person has already taken over.
    let handedOver = summary?.spawnKind == .peer && summary?.reportingTakenOver == true
      && nonEmptyTrimmed(summary?.orchestrationParentSessionId) == parentId
    if handedOver || chat.reportingTakenOver == true {
      row.reportingTakenOver = true
    } else if row.reportingTakenOver == nil {
      row.reportingTakenOver = chat.reportingTakenOver
    }
  }
}

/// Whose child a session is. The one rule for the Work list, Chat Info and the
/// marks: a parent is one chat of one project on one computer. An id says that
/// alone only while no folder was copied with its `.ade`, so where the listed
/// chat is another copy's, or its computer has two chats with the id, there is
/// no parent and the child keeps a row of its own.
final class WorkSessionParents {
  private let byId: [String: TerminalSessionSummary]
  private let copiesBySessionId: [String: [String]]
  private let chatSummaries: [String: AgentChatSessionSummary]
  private let archivedSessionIds: Set<String>
  private let workspaceMachineKey: String?
  /// Listed chats whose id a second project on the same computer has too.
  private let sharedChatIds: Set<String>
  private var crewLeads: [String: String?] = [:]
  /// A roster page can only include ancestors on its own computer.
  private(set) var missingForeignParents: [String: Set<String>] = [:]

  /// A row wins over a later one with the same id.
  init(
    sessions: [TerminalSessionSummary],
    chatSummaries: [String: AgentChatSessionSummary],
    archivedSessionIds: Set<String> = [],
    workspaceMachineKey: String?,
    sharedChatIds: Set<String> = []
  ) {
    byId = Dictionary(sessions.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    var copies: [String: [String]] = [:]
    for rowId in byId.keys {
      if let saved = cloudSessionCopyRef(rowId: rowId) {
        copies[saved.sessionId, default: []].append(rowId)
      }
    }
    copiesBySessionId = copies
    self.chatSummaries = chatSummaries
    self.archivedSessionIds = archivedSessionIds
    self.workspaceMachineKey = workspaceMachineKey
    self.sharedChatIds = sharedChatIds
  }

  func session(_ id: String) -> TerminalSessionSummary? { byId[id] }

  /// The chat `session` reports to, or reported to before it was a peer.
  func parent(of session: TerminalSessionSummary) -> TerminalSessionSummary? {
    let reference = workOrchestrationParentId(session, summary: chatSummaries[session.id])
    let parent = chat(reference, namedBy: session)
    if parent == nil, let foreign = workParseForeignCallerSessionId(reference),
       let id = foreign.chatSessionId, byId[id] == nil, !sharedChatIds.contains(id),
       staysWithSpawner(session) {
      let machine = HiddenMachineStore.fleetKey(deviceId: foreign.peerDeviceId)
      missingForeignParents[machine, default: []].insert(id)
    }
    return parent
  }

  /// The chat that owns or started `session`. Mirrors desktop `sessionParentOrLauncherId`.
  func launcher(of session: TerminalSessionSummary) -> TerminalSessionSummary? {
    chat(workLauncherReference(session, summary: chatSummaries[session.id]), namedBy: session)
  }

  /// A plain id is a chat of the row's own copy of the project;
  /// `remote:<device>:<chat>` is one on the computer it names. The device
  /// segment is the identity that computer was paired under, which for a
  /// restored or cloud computer can differ from the account roster's current
  /// device id; with no shared copy, the unique chat id names the same chat
  /// (mirroring desktop's id lookup).
  func chat(_ reference: String?, namedBy session: TerminalSessionSummary) -> TerminalSessionSummary? {
    guard let id = workParentChatRowId(reference), id != session.id else { return nil }
    if let foreign = workParseForeignCallerSessionId(reference) {
      let peerMachineKey = HiddenMachineStore.fleetKey(deviceId: foreign.peerDeviceId)
      var candidates: [TerminalSessionSummary] = []
      var seenIds: Set<String> = []
      if let live = byId[id], live.id != session.id {
        candidates.append(live)
        seenIds.insert(live.id)
      }
      for rowId in copiesBySessionId[id] ?? [] where rowId != session.id && seenIds.insert(rowId).inserted {
        if let saved = byId[rowId] { candidates.append(saved) }
      }
      let usable = candidates.filter {
        !sharedChatIds.contains(id) && !sharedChatIds.contains($0.id)
      }
      if let exact = usable.first(where: {
        workSessionCopy($0, workspaceMachineKey: workspaceMachineKey).machineKey == peerMachineKey
      }) {
        return exact
      }
      if usable.count == 1 { return usable[0] }
      return nil
    }
    let copy = workSessionCopy(session, workspaceMachineKey: workspaceMachineKey)
    func matches(_ chat: TerminalSessionSummary) -> Bool {
      guard chat.id != session.id else { return false }
      return workSessionCopy(chat, workspaceMachineKey: workspaceMachineKey).mayBe(copy)
    }
    if let live = byId[id], matches(live) { return live }
    // A sleeping CLI has a distinct, read-only row id. Its children keep
    // naming the live id. Never route a tap to that id or guess across copies.
    guard let copies = copiesBySessionId[id] else { return nil }
    var found: TerminalSessionSummary?
    for rowId in copies {
      guard let saved = byId[rowId], matches(saved) else { continue }
      if found != nil { return nil }
      found = saved
    }
    return found
  }

  /// The chat that files `session` as its subagent. An ordinary chat files the
  /// ones in its own lane; a Lead also the ones in other lanes. Only a chat
  /// lists its subagents: a child of a tracked CLI or a shell stays a top-level
  /// row, or nothing would show it.
  func filingParentId(of session: TerminalSessionSummary) -> String? {
    guard workSpawnKind(session, summary: chatSummaries[session.id]) == .subagent,
          let parent = parent(of: session),
          parent.laneId == session.laneId || parent.isLead,
          isWorkChatToolType(parent.toolType)
    else { return nil }
    return parent.id
  }

  /// Whether a session still belongs with the chat that started it, for display
  /// only: a subagent, or a peer that nobody took out by hand. A computer that
  /// does not say (an older one) leaves the peer a row of its own. Mirrors
  /// desktop `staysWithSpawner`.
  func staysWithSpawner(_ session: TerminalSessionSummary) -> Bool {
    workStaysWithSpawner(session, summary: chatSummaries[session.id])
  }

  /// The Lead whose crew `session` belongs to: the first Lead up its chain of
  /// parents, across lanes and computers, at any depth. Nil when a person took a
  /// chat on the way out, or when the chain leaves the listed sessions: the row
  /// then stands on its own, never hidden. Mirrors desktop `crewLeadIdOf`. One
  /// walk answers for every session it passes.
  func crewLeadId(of session: TerminalSessionSummary) -> String? {
    var path: [String] = []
    var seen: Set<String> = []
    var current = session
    var leadId: String?
    while true {
      if let known = crewLeads[current.id] {
        leadId = known
        break
      }
      guard seen.insert(current.id).inserted else { break }
      path.append(current.id)
      guard staysWithSpawner(current), let parent = parent(of: current),
            !workIsArchivedSession(parent, archivedSessionIds: archivedSessionIds)
      else { break }
      if parent.isLead, isWorkChatToolType(parent.toolType) {
        leadId = parent.id
        break
      }
      current = parent
    }
    // A Lead in a loop of parents is not its own crew.
    for id in path { crewLeads[id] = .some(id == leadId ? nil : leadId) }
    return crewLeads[session.id] ?? nil
  }
}

func workIndexNestedSubagents(
  sessions: [TerminalSessionSummary],
  chatSummaries: [String: AgentChatSessionSummary],
  archivedSessionIds: Set<String> = [],
  parentage: WorkSessionParents? = nil,
  now: Date,
  visibleParentIds: Set<String>,
  openedChatId: String? = nil
) -> WorkSpawnNestingIndex {
  guard !sessions.isEmpty else { return .empty }
  let parentage = parentage ?? WorkSessionParents(
    sessions: sessions,
    chatSummaries: chatSummaries,
    archivedSessionIds: archivedSessionIds,
    workspaceMachineKey: nil
  )
  // A quiet parent never holds a child that is not done.
  func pullsUp(_ childId: String, from parentId: String) -> Bool {
    guard let parent = parentage.session(parentId), let child = parentage.session(childId) else { return false }
    return workIsQuietParent(parent, summary: chatSummaries[parentId], now: now)
      && workIsNotDone(child, summary: chatSummaries[childId], now: now)
  }
  func isEffectiveLeadId(_ id: String) -> Bool {
    parentage.session(id)?.isLead == true
  }
  var nestUnderImmediate: [String: String] = [:]
  for session in sessions {
    // Chat Info must still list a helper's own subtree if Work filters out its Lead.
    guard session.id != openedChatId, parentage.staysWithSpawner(session),
          // Active Leads render on the top Leads shelf and own their own subtree,
          // so they must not tuck under their spawner.
          !workIsActiveEffectiveLead(session, archivedSessionIds: archivedSessionIds)
    else { continue }
    func holds(_ parentId: String) -> Bool {
      // A hidden Lead must not pull a visible helper's children out of its subtree.
      guard visibleParentIds.contains(parentId), let parent = parentage.session(parentId) else { return false }
      // An archived row leaves the list: what it started must not leave with it.
      if workIsArchivedSession(parent, archivedSessionIds: archivedSessionIds),
         !workIsArchivedSession(session, archivedSessionIds: archivedSessionIds) { return false }
      return !pullsUp(session.id, from: parentId)
    }
    if let spawnerId = parentage.filingParentId(of: session), holds(spawnerId) {
      nestUnderImmediate[session.id] = spawnerId
    } else if let leadId = parentage.crewLeadId(of: session), holds(leadId) {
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
  var depthCache: [String: Int] = [:]
  func depthOf(_ sessionId: String) -> Int {
    if let cached = depthCache[sessionId] { return cached }
    var path: [String] = []
    var onPath: Set<String> = []
    var current = sessionId
    while true {
      if let known = depthCache[current] {
        var depth = known
        for node in path.reversed() {
          depth += 1
          depthCache[node] = depth
        }
        return depthCache[sessionId] ?? depth
      }
      if onPath.contains(current) {
        // Corrupted parent loop: match the exact traversal without caching a
        // truncated chain.
        for node in path where depthCache[node] == nil {
          var depth = 0
          var walk = node
          var seen: Set<String> = [node]
          while let parentId = nestUnderImmediate[walk], seen.insert(parentId).inserted {
            depth += 1
            if isEffectiveLeadId(parentId) { break }
            walk = parentId
          }
          depthCache[node] = depth
        }
        return depthCache[sessionId] ?? 0
      }
      onPath.insert(current)
      path.append(current)
      guard let parentId = nestUnderImmediate[current] else {
        var depth = 0
        for node in path.reversed() {
          depthCache[node] = depth
          depth += 1
        }
        return depthCache[sessionId] ?? 0
      }
      if isEffectiveLeadId(parentId) {
        var depth = 1
        for node in path.reversed() {
          depthCache[node] = depth
          depth += 1
        }
        return depthCache[sessionId] ?? 0
      }
      current = parentId
    }
  }
  let deepChildIds = nestUnderImmediate.keys
    .map { (id: $0, depth: depthOf($0)) }
    .filter { $0.depth > 1 }
    .sorted { $0.depth < $1.depth }
    .map(\.id)
  var rootCache: [String: String] = [:]
  func rootOf(_ sessionId: String) -> String? {
    if let cached = rootCache[sessionId], !cached.isEmpty { return cached }
    if let cached = rootCache[sessionId], cached.isEmpty { return nil }
    var deferred: [String] = []
    var seen: Set<String> = []
    var current = sessionId
    var result: String?
    while true {
      if let known = rootCache[current] {
        result = known.isEmpty ? nil : known
        break
      }
      if seen.contains(current) {
        result = nil
        break
      }
      seen.insert(current)
      guard let parentId = nestUnderImmediate[current] else {
        result = nil
        break
      }
      if nestUnderImmediate[parentId] == nil || isEffectiveLeadId(parentId) {
        rootCache[current] = parentId
        result = parentId
        break
      }
      deferred.append(current)
      current = parentId
    }
    let encoded = result ?? ""
    for node in deferred { rootCache[node] = encoded }
    rootCache[sessionId] = encoded
    return result
  }
  for childId in deepChildIds {
    guard let rootParentId = rootOf(childId), pullsUp(childId, from: rootParentId) else { continue }
    nestUnderImmediate[childId] = nil
    rootCache.removeAll(keepingCapacity: true)
  }

  var childrenByRootParentId: [String: [TerminalSessionSummary]] = [:]
  var nestedChildIds: Set<String> = []
  var nestedChildToRootParentId: [String: String] = [:]
  for session in sessions {
    guard let rootParentId = rootOf(session.id) else { continue }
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
  parentage: WorkSessionParents? = nil,
  now: Date
) -> WorkAttachedShellPlacement {
  if session.chatSessionId?.hasPrefix("remote:") == true { return .listedElsewhere }
  guard let parentId = workAttachedShellNestParentId(
    session: session,
    nestedChildToRootParentId: nestedChildToRootParentId,
    rosterById: rosterById
  ) else { return .topLevel }
  // When project-copy-aware parentage is available, resolve the direct owner on
  // the shell's own project copy (matching Chat Info's `WorkSessionParents.chat`)
  // so a running shell on one computer isn't hidden under another copy's row.
  let directParent: TerminalSessionSummary?
  if let parentage {
    directParent = parentage.chat(session.chatSessionId, namedBy: session)
  } else {
    directParent = nonEmptyTrimmed(session.chatSessionId).flatMap { rosterById[$0] }
  }
  let parent: TerminalSessionSummary? = (parentage == nil || directParent != nil) ? rosterById[parentId] : nil
  if session.toolType != "shell" {
    // Attached agent CLIs keep their existing Work rows.
    guard parent != nil else { return .topLevel }
    if !workIsArchivedAttachedShell(session), workIsNotDone(session, summary: chatSummaries[session.id], now: now) {
      return .topLevel
    }
    return .filed(parentId: parentId)
  }
  if workIsArchivedAttachedShell(session) {
    // In the Archived filter an active owner is excluded (`parent == nil`), so
    // keep archived shells top-level and reopenable there; when the owner is
    // present in the same roster, file under it (and an archived owner's Chat
    // Info lists its archived shells).
    return parent != nil ? .filed(parentId: parentId) : .topLevel
  }
  // Chat Info lists the command history, including for a shelf Lead.
  // Never promote a failed run just because its chat paged out.
  let phase = workCanonicalSessionState(session: session, summary: chatSummaries[session.id], now: now).phase
  if phase == .needsYou || session.pinned { return .topLevel }
  guard let parent else {
    return phase == .running || phase == .starting ? .topLevel : .listedElsewhere
  }
  // A CLI owner has no Chat Info. Keep live shells (and shells of a top-level
  // CLI) on their own rows instead of hiding them under a root chat's roster.
  if let directParentId = nonEmptyTrimmed(session.chatSessionId),
     let directParent,
     !isWorkChatToolType(directParent.toolType),
     parentId == directParentId || phase == .running || phase == .starting {
    return .topLevel
  }
  if !isWorkChatToolType(parent.toolType) { return .topLevel }
  return .filed(parentId: parentId)
}

private func workIsArchivedAttachedShell(_ session: TerminalSessionSummary) -> Bool {
  let archivedAt = session.archivedAt?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  return !archivedAt.isEmpty
}

func workSpawnKind(
  _ session: TerminalSessionSummary,
  summary: AgentChatSessionSummary?
) -> AgentChatSpawnKind? {
  session.spawnKind ?? session.resumeMetadata?.spawnKind ?? summary?.spawnKind
}

/// See `WorkSessionParents.staysWithSpawner`.
func workStaysWithSpawner(_ session: TerminalSessionSummary, summary: AgentChatSessionSummary?) -> Bool {
  switch workSpawnKind(session, summary: summary) {
  case .subagent: return true
  case .peer:
    // Roster-only, remote and recently moved rows can also lag a handover.
    let parent = workOrchestrationParentId(session, summary: summary)
    let samePeer = summary?.spawnKind == .peer && nonEmptyTrimmed(summary?.orchestrationParentSessionId) == parent
    let taken = samePeer ? summary?.reportingTakenOver : nil
    return taken != true && (session.reportingTakenOver ?? taken) == false
  default: return false
  }
}

func workOrchestrationParentId(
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

/// Attached shells grouped for Work list counts and lane ownership.
struct WorkShellDrawer: Equatable, Identifiable {
  let children: [TerminalSessionSummary]
  let collapsedSectionId: String
  let status: WorkNestedStatus

  var id: String { collapsedSectionId }

  var label: String {
    children.count == 1 ? "1 shell" : "\(children.count) shells"
  }
}

/// The Work list groups by visible root. Chat Info uses the direct owner
/// instead, so a nested chat's commands stay with that chat.
struct WorkAttachedShellFiling {
  var groupsByParentId: [String: WorkShellDrawer]
  var filedShellIds: Set<String>
}

func workAttachedShellGroupsByParentId(
  sessions: [TerminalSessionSummary],
  nestedChildToRootParentId: [String: String],
  chatSummaries: [String: AgentChatSessionSummary],
  parentage: WorkSessionParents? = nil,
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
      parentage: parentage,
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
    var waitingCount = 0
    var needsYouCount = 0
    var latestFailedAt: Date? = nil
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
        // A child that only watches a pull request is passively waiting, not at work.
        if row.restingOnPrWatch {
          waitingCount += 1
        } else {
          runningCount += 1
        }
      } else if status == .needsYou {
        needsYouCount += 1
      } else if status == .failed {
        // With no known time, nothing can prove the Lead moved on from it.
        latestFailedAt = max(latestFailedAt ?? .distantPast, workSessionFailedAt(child) ?? .distantFuture)
      } else if workScheduledWakeIsPending(workEffectiveNextWakeAt(session: child, summary: chatSummaries[child.id]), now: now) {
        waitingCount += 1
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
      waitingCount: waitingCount,
      needsYouCount: needsYouCount,
      latestFailedAt: latestFailedAt,
      latestOwnChildStartedAt: workLatestOwnChildStart(of: parentId, in: children, summaries: chatSummaries)
    )
  }
  return marks
}

/// When a failed session's failure happened. Mirrors desktop `sessionFailureInstantMs`.
func workSessionFailedAt(_ session: TerminalSessionSummary) -> Date? {
  workParsedDate(session.lastTurnFailedAt)
    ?? workParsedDate(session.endedAt)
    ?? workParsedDate(session.lastActivityAt)
}

/// When `parentId` last started a chat of its own (not one that a child of it
/// started) that is still with it: not archived, not taken over by the person.
func workLatestOwnChildStart(
  of parentId: String,
  in children: some Sequence<TerminalSessionSummary>,
  summaries: [String: AgentChatSessionSummary],
  archivedIds: Set<String> = []
) -> Date? {
  children
    .filter { child in
      let summary = summaries[child.id]
      return child.toolType != "shell" && !workIsArchivedSession(child, archivedSessionIds: archivedIds)
        && workStaysWithSpawner(child, summary: summary)
        && workParentChatRowId(workOrchestrationParentId(child, summary: summary)) == parentId
    }
    .compactMap { workParsedDate($0.startedAt) }
    .max()
}

/// Helpers of one batch start this close together, so a sooner start says
/// nothing about a failure in the batch.
private let workHelperBatchWindow: TimeInterval = 2 * 60

/// The instant before which a helper's failure is history, because the Lead
/// has moved on: it began a later turn, finished one cleanly, or started
/// another helper of its own after the failure. Nil when nothing says so.
///
/// The idle time alone is not enough: the host clears it while a turn runs, so
/// every old failure came back red each time the Lead worked. Never use
/// `lastActivityAt`, which bookkeeping also advances. Mirrors desktop
/// `leadFailuresSettledMs`.
func workLeadFailuresSettledAt(
  session: TerminalSessionSummary,
  summary: AgentChatSessionSummary?,
  state: CanonicalSessionState,
  latestOwnChildStartedAt: Date?
) -> Date? {
  let interrupted = session.lastTurnInterrupted == true || summary?.lastTurnInterrupted == true
  let phase = state.phase
  // Background work or a pull request watch keeps the Lead `running` after its turn ended.
  let turnLive = phase == .needsYou || ((phase == .running || phase == .starting) && state.restingWork == nil)
  return [
    turnLive ? workParsedDate(summary?.currentTurnStartedAt ?? session.currentTurnStartedAt) : nil,
    phase != .failed && !interrupted ? workParsedDate(summary?.idleSinceAt ?? session.chatIdleSinceAt) : nil,
    latestOwnChildStartedAt?.addingTimeInterval(-workHelperBatchWindow),
  ].compactMap { $0 }.max()
}

/// A helper failure the Lead has moved on from (`workLeadFailuresSettledAt`).
func workSubagentFailureIsSettled(_ snapshot: WorkSubagentSnapshot, settledAt: Date?) -> Bool {
  guard let settledAt, snapshot.status == .failed, !snapshot.needsInput,
        let failedAt = workParsedDate(snapshot.childFailedAt ?? snapshot.updatedAt)
  else { return false }
  return failedAt < settledAt
}

/// The chats a Lead manages, at each depth: every subagent of the Lead, and
/// every subagent of one of those, on any machine. A chat that the person took
/// over or let go is a peer, so it is not one, and neither is what it started.
///
/// A plain parent id is a chat of the child's own copy of the project, so it
/// names a parent only in that copy: another copy can have a chat with the same
/// id. From another machine the parent id names the parent's machine
/// (`remote:<device>:<chat>`), and `remoteParentIs` says whether that is this one.
func workLeadThreads(
  leadId: String,
  leadCopy: WorkSessionCopy,
  sessions: [TerminalSessionSummary],
  chatSummaries: [String: AgentChatSessionSummary],
  copyOf: (TerminalSessionSummary) -> WorkSessionCopy,
  remoteParentIs: (_ deviceId: String, _ parentId: String, _ parentCopy: WorkSessionCopy) -> Bool
) -> [TerminalSessionSummary] {
  var children: [String: [(index: Int, device: String?)]] = [:]
  for (index, session) in sessions.enumerated() {
    let summary = chatSummaries[session.id]
    let rawParentId = workOrchestrationParentId(session, summary: summary)
    guard workSpawnKind(session, summary: summary) == .subagent, let parentId = workParentChatRowId(rawParentId) else { continue }
    children[parentId, default: []].append((index, workParseForeignCallerSessionId(rawParentId)?.peerDeviceId))
  }
  var seen: Set<String> = [leadId]
  var found = Set<Int>()
  var parents = [(id: leadId, copy: leadCopy)]
  while let parent = parents.popLast() {
    for child in children[parent.id] ?? [] {
      let session = sessions[child.index]
      let copy = copyOf(session)
      if let device = child.device {
        guard copy.machineKey != parent.copy.machineKey, remoteParentIs(device, parent.id, parent.copy) else { continue }
      } else {
        guard copy == parent.copy else { continue }
      }
      guard seen.insert(session.id).inserted else { continue }
      found.insert(child.index)
      // A saved copy's row id is not the id that its own subagents name.
      parents.append((cloudSessionCopyRef(rowId: session.id)?.sessionId ?? session.id, copy))
    }
  }
  return found.sorted().map { sessions[$0] }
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
  /// Passively waiting children (PR watch or pending scheduled wake), separated from `runningCount`.
  let waitingCount: Int
  /// Children waiting on user input, even when another child is `.failed`.
  let needsYouCount: Int
  /// Latest failure among `.failed` children, for `workLeadFailuresSettledAt`.
  let latestFailedAt: Date?
  /// When the parent last started a child of its own, for the same rule.
  let latestOwnChildStartedAt: Date?

  init(
    count: Int,
    status: WorkNestedStatus,
    statusCount: Int,
    runningCount: Int,
    waitingCount: Int = 0,
    needsYouCount: Int,
    latestFailedAt: Date? = nil,
    latestOwnChildStartedAt: Date? = nil
  ) {
    self.count = count
    self.status = status
    self.statusCount = statusCount
    self.runningCount = runningCount
    self.waitingCount = waitingCount
    self.needsYouCount = needsYouCount
    self.latestFailedAt = latestFailedAt
    self.latestOwnChildStartedAt = latestOwnChildStartedAt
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
  /// Commands owned by this chat. Kept out of the agent and crew counts.
  var shells: [TerminalSessionSummary] = []
  /// Reused when Chat Info adds lane rows. Never display these as children.
  var parentOnlySessions: [TerminalSessionSummary] = []
  var sharedChatIds: Set<String> = []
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
  /// The children in `childrenById` that are archived.
  var archivedIds: Set<String> = []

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
  parentOnlySessions: [TerminalSessionSummary] = [],
  chatSummaries: [String: AgentChatSessionSummary],
  archivedSessionIds: Set<String> = [],
  workspaceMachineKey: String?,
  sharedChatIds: Set<String> = [],
  now: Date
) -> WorkChatChildRoster {
  guard let parent = sessions.first(where: { $0.id == parentId }) else { return .empty }
  // The list's own calculation over the same rows: what the list hides under
  // this chat is here, and nothing is in neither.
  let parentage = WorkSessionParents(
    sessions: sessions + parentOnlySessions,
    chatSummaries: chatSummaries,
    archivedSessionIds: archivedSessionIds,
    workspaceMachineKey: workspaceMachineKey,
    sharedChatIds: sharedChatIds
  )
  func isArchived(_ session: TerminalSessionSummary) -> Bool {
    workIsArchivedSession(session, archivedSessionIds: archivedSessionIds)
  }
  func isSubagent(_ session: TerminalSessionSummary) -> Bool {
    workSpawnKind(session, summary: chatSummaries[session.id]) == .subagent
  }
  // A Lead lists its whole crew, at any depth and on any computer.
  func isCrew(_ session: TerminalSessionSummary) -> Bool {
    parent.isLead && parentage.crewLeadId(of: session) == parentId
  }
  let parentLaneId = parent.laneId.trimmingCharacters(in: .whitespacesAndNewlines)
  func isInOtherLane(_ session: TerminalSessionSummary) -> Bool {
    let laneId = session.laneId.trimmingCharacters(in: .whitespacesAndNewlines)
    return !parentLaneId.isEmpty && !laneId.isEmpty && laneId != parentLaneId
  }
  func reportsFromOtherLane(_ session: TerminalSessionSummary) -> Bool {
    isInOtherLane(session) && (isSubagent(session) || isCrew(session))
  }
  // Active same-lane promoted subagent Leads (including grandchildren through
  // non-Lead same-lane subagents) stay on the top Leads shelf instead of
  // nesting in the Work list, so their spawner's Chat Info lists them too, also
  // when the spawn scrolled out.
  func isShelfLeadOfThisChat(_ session: TerminalSessionSummary) -> Bool {
    guard session.isLead, !isArchived(session) else { return false }
    var seen: Set<String> = [session.id]
    var current = session
    while !isInOtherLane(current), isSubagent(current), let next = parentage.parent(of: current), seen.insert(next.id).inserted {
      if next.id == parentId { return true }
      if next.isLead { return false }
      current = next
    }
    return false
  }
  let nested = workIndexNestedSubagents(
    sessions: sessions,
    chatSummaries: chatSummaries,
    archivedSessionIds: archivedSessionIds,
    parentage: parentage,
    now: now,
    visibleParentIds: Set(sessions.map(\.id)), openedChatId: parentId
  ).childrenByRootParentId[parentId] ?? []
  var childrenById = Dictionary(nested.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
  var filed = nested.filter { !isInOtherLane($0) }
  var shells: [TerminalSessionSummary] = []
  for session in sessions where session.id != parentId && childrenById[session.id] == nil {
    if session.toolType == "shell", session.chatSessionId != nil {
      if (!isArchived(session) || isArchived(parent)), let directOwner = parentage.chat(session.chatSessionId, namedBy: session) {
        if directOwner.id == parentId
          || (childrenById[directOwner.id] != nil && !isWorkChatToolType(directOwner.toolType)) {
          shells.append(session)
        }
      }
      continue
    }
    let isShelfLead = isShelfLeadOfThisChat(session)
    guard isShelfLead || isCrew(session)
      || parentage.parent(of: session)?.id == parentId
      || parentage.chat(session.launchedBySessionId, namedBy: session)?.id == parentId
    else { continue }
    childrenById[session.id] = session
    // A crew member in this chat's own lane has no other place in Chat Info.
    if isShelfLead || (isCrew(session) && !isInOtherLane(session)) { filed.append(session) }
  }
  filed.sort(by: workNestedChildSort)
  var summaries: [String: AgentChatSessionSummary] = [:]
  for id in childrenById.keys {
    if let summary = chatSummaries[id] { summaries[id] = summary }
  }
  // A child in another lane that reports back is a managed chat, and Chat Info
  // lists every one of them, not only the ones the transcript still names.
  let managedIds = Set(childrenById.values.filter(reportsFromOtherLane).map(\.id))
  let managed = childrenById.values
    .filter { managedIds.contains($0.id) && !isArchived($0)
      && (isCrew($0) || parentage.parent(of: $0)?.id == parentId) }
    .sorted(by: workNestedChildSort)
  return WorkChatChildRoster(
    shells: shells.sorted { workNestedChildSort($1, $0) },
    parentOnlySessions: parentOnlySessions,
    sharedChatIds: sharedChatIds,
    filed: filed,
    managed: managed,
    childrenById: childrenById,
    summaries: summaries,
    managedIds: managedIds,
    archivedIds: Set(childrenById.values.filter(isArchived).map(\.id))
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

/// What a chat that needs the person asks, in its agent's own words. Mirrors
/// the desktop's `askWordsOf`.
func workChildAskWords(_ child: TerminalSessionSummary) -> String {
  let words = (child.attentionMessage ?? "").split(whereSeparator: \.isWhitespace).joined(separator: " ")
  if !words.isEmpty { return words }
  return child.signInNeeded == nil ? "Open to answer" : "Sign in needed"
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
  rosterModel: (String) -> String? = { _ in nil },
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
  func model(_ child: TerminalSessionSummary) -> String? {
    nonEmptyTrimmed(summary(child.id)?.model) ?? nonEmptyTrimmed(rosterModel(child.id))
  }
  // Empty, not nil, when the child names no time: its failure is then never
  // history, and the row's own (spawn) time must not stand in for it.
  func failedAt(_ child: TerminalSessionSummary) -> String {
    child.lastTurnFailedAt ?? child.endedAt ?? child.lastActivityAt ?? ""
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
    } else if workChatInfoChildSessionId(snapshot) == nil {
      // An older row names the chat by its bare id: it is a child chat all the same.
      next.taskId = "chat:\(child.id)"
    }
    let childPhase = phase(child)
    next.needsInput = childPhase == .needsYou
    next.childAsk = next.needsInput ? workChildAskWords(child) : nil
    next.childStatusNote = child.statusNote
    next.childWaitsLine = waitsLine(child)
    next.childFailedAt = childPhase == .failed ? failedAt(child) : nil
    // The spawn row can lack them (it is on a page not loaded, or an older
    // host left them out): the child knows what it was asked to run.
    next.model = nonEmptyTrimmed(snapshot.model) ?? model(child)
    next.provider = nonEmptyTrimmed(snapshot.provider) ?? nonEmptyTrimmed(summary(child.id)?.provider)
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
      model: model(child),
      reasoningEffort: nil,
      status: workChildChatInfoStatus(childPhase),
      lastToolName: nil,
      latestSummary: nil,
      turnId: nil,
      startedAt: child.startedAt.isEmpty ? nil : child.startedAt,
      updatedAt: child.lastActivityAt,
      spawnKind: .subagent,
      needsInput: childPhase == .needsYou,
      childAsk: childPhase == .needsYou ? workChildAskWords(child) : nil,
      childStatusNote: child.statusNote,
      childWaitsLine: waitsLine(child),
      childFailedAt: childPhase == .failed ? failedAt(child) : nil
    ))
  }
  return result
}
