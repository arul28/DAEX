import Foundation
import SwiftUI

/// Which shelf a Workstream Group belongs to, matching desktop's 4-shelf
/// Workstream Group split (`active`, `working`, `snoozed`, `settled`).
enum WorkStreamGroupShelf: Int, Equatable, Hashable, Comparable {
  case active = 0
  case working = 1
  case snoozed = 2
  case settled = 3

  static func < (lhs: WorkStreamGroupShelf, rhs: WorkStreamGroupShelf) -> Bool {
    lhs.rawValue < rhs.rawValue
  }
}

/// One rendered Workstream Group in the Work list: the group's display fields,
/// every chat carrying it, its shelf, and the roll-up the header shows.
///
/// Built only for the by-lane list, as on desktop: a group is a cross-lane
/// answer to "what is this work about", so members are lifted out of their lane
/// sections and never appear twice.
struct WorkStreamGroupBucket: Identifiable, Equatable {
  /// Canonical cross-machine key (`name:<lowercased name>`), which merged
  /// same-named groups on two computers share.
  let canonicalKey: String
  let group: SessionWorkGroup
  /// Every raw group id merged into this bucket (legacy cross-machine splits),
  /// including ids only chats hidden by a filter carry.
  let groupIds: [String]
  /// Every shown chat carrying the group, live or quiet: what the list lifts
  /// out of the lane folders.
  let members: [TerminalSessionSummary]
  /// Every chat carrying the group, shown or hidden by a filter. Edit and
  /// dissolve act on this set, so a filter never leaves a member behind.
  let allMemberIds: [String]
  /// The awake members, clustered by lane in stable sort order: a lane with one
  /// chat in the group is a plain row, a lane with several shares a recessed
  /// lane cluster (desktop's `laneClusters` in `renderWorkGroups`).
  let laneClusters: [WorkStreamLaneCluster]
  /// Quiet members, folded into the group's own Snoozed / Settled tails instead
  /// of sitting between its live chats.
  let snoozedMembers: [TerminalSessionSummary]
  let settledMembers: [TerminalSessionSummary]
  let needsYouCount: Int
  let workingCount: Int
  let failedCount: Int
  /// Newest creation anchor (`max(startedAt)`) across the group's members,
  /// immune to live `lastActivityAt` streaming ticks.
  let createdAt: Date?
  let latestActivityAt: Date?
  let shelf: WorkStreamGroupShelf

  /// Every member is snoozed, settled or archived, so the group sits inside the
  /// Snoozed or Settled shelf and starts collapsed until explicitly opened.
  var isQuiet: Bool { shelf == .snoozed || shelf == .settled }

  var id: String { canonicalKey }
  var liveMemberCount: Int { laneClusters.reduce(0) { $0 + $1.sessions.count } }
  /// Desktop's header count: the live chats, or the quiet ones once nothing
  /// in the group is awake.
  var displayCount: Int { liveMemberCount > 0 ? liveMemberCount : members.count }

  /// One line of context for a collapsed header: what is in there that wants a
  /// person, without opening the group.
  var collapsedDetail: String? {
    var parts: [String] = []
    if needsYouCount > 0 {
      parts.append("\(needsYouCount) need\(needsYouCount == 1 ? "s" : "") you")
    }
    if failedCount > 0 {
      parts.append("\(failedCount) failed")
    }
    if workingCount > 0 {
      parts.append("\(workingCount) working")
    }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
  }

  /// The persisted collapse marker. A fully quiet group starts folded and
  /// records only an explicit open; an active or working group records only an
  /// explicit close (the lane folders' inverted-marker rule).
  var collapseMarker: String {
    let key = workCollapseMarkerKey(canonicalKey)
    return isQuiet ? "work-group-open:\(key)" : "work-group:\(key)"
  }

  func isCollapsed(markers: Set<String>) -> Bool {
    isQuiet ? !markers.contains(collapseMarker) : markers.contains(collapseMarker)
  }

  /// Keep this bucket's shelf and row placement while refreshing header display
  /// metadata from a newer build (used by `keepingPlaces` while scrolling).
  func updatingDisplayMetadata(from fresh: WorkStreamGroupBucket) -> WorkStreamGroupBucket {
    WorkStreamGroupBucket(
      canonicalKey: canonicalKey,
      group: fresh.group,
      groupIds: groupIds,
      members: members,
      allMemberIds: allMemberIds,
      laneClusters: laneClusters,
      snoozedMembers: snoozedMembers,
      settledMembers: settledMembers,
      needsYouCount: fresh.needsYouCount,
      workingCount: fresh.workingCount,
      failedCount: fresh.failedCount,
      createdAt: createdAt,
      latestActivityAt: latestActivityAt,
      shelf: shelf
    )
  }

  /// The editor and dissolve sheets act on every member and every merged raw
  /// id, so a rename reaches each machine's copy of the group.
  var editorTarget: WorkStreamGroupEditorTarget {
    .edit(group: group, sessionIds: allMemberIds, groupIds: groupIds)
  }

  var dissolveTarget: WorkStreamGroupDissolveTarget {
    WorkStreamGroupDissolveTarget(group: group, sessionIds: allMemberIds, groupIds: groupIds)
  }

  static func == (lhs: WorkStreamGroupBucket, rhs: WorkStreamGroupBucket) -> Bool {
    lhs.canonicalKey == rhs.canonicalKey
      && lhs.shelf == rhs.shelf
      && lhs.group == rhs.group
      && lhs.groupIds == rhs.groupIds
      && lhs.members.map(\.id) == rhs.members.map(\.id)
      && lhs.allMemberIds == rhs.allMemberIds
      && lhs.laneClusters == rhs.laneClusters
      && lhs.snoozedMembers.map(\.id) == rhs.snoozedMembers.map(\.id)
      && lhs.settledMembers.map(\.id) == rhs.settledMembers.map(\.id)
      && lhs.needsYouCount == rhs.needsYouCount
      && lhs.workingCount == rhs.workingCount
      && lhs.failedCount == rhs.failedCount
      && lhs.createdAt == rhs.createdAt
      && lhs.latestActivityAt == rhs.latestActivityAt
  }
}

/// The collapse markers with this group open — including its parent shelf
/// (`Working`, `Snoozed`, or `Settled`) and its Snoozed and Settled tails — so
/// a lane or session reveal can land on rows the group holds.
func workCollapsedSectionIdsOpeningGroup(_ ids: Set<String>, bucket: WorkStreamGroupBucket) -> Set<String> {
  var framed = ids
  switch bucket.shelf {
  case .active:
    break
  case .working:
    framed.insert("shelf-open:\(workWorkingSectionId)")
  case .snoozed:
    framed.insert("shelf-open:\(workSnoozedSectionId)")
  case .settled:
    framed.insert("shelf-open:\(workSettledSectionId)")
  }
  if bucket.isQuiet {
    framed.insert(bucket.collapseMarker)
  } else {
    framed.remove(bucket.collapseMarker)
  }
  framed.insert(workStreamTailOpenMarker(.snoozed, groupKey: bucket.canonicalKey))
  framed.insert(workStreamTailOpenMarker(.settled, groupKey: bucket.canonicalKey))
  return framed
}

/// One lane's awake chats inside a Workstream Group.
struct WorkStreamLaneCluster: Identifiable, Equatable {
  let laneId: String
  let laneName: String
  let sessions: [TerminalSessionSummary]

  var id: String { laneId }

  static func == (lhs: WorkStreamLaneCluster, rhs: WorkStreamLaneCluster) -> Bool {
    lhs.laneId == rhs.laneId && lhs.laneName == rhs.laneName
      && lhs.sessions.map(\.id) == rhs.sessions.map(\.id)
  }
}

private func compareWorkStreamDatesDescNilsLast(_ lhs: Date?, _ rhs: Date?) -> ComparisonResult {
  switch (lhs, rhs) {
  case (nil, nil): return .orderedSame
  case (nil, _): return .orderedDescending
  case (_, nil): return .orderedAscending
  case (let a?, let b?):
    if a == b { return .orderedSame }
    return a > b ? .orderedAscending : .orderedDescending
  }
}

private func compareWorkStreamNaturalName(_ lhs: String, _ rhs: String) -> ComparisonResult {
  lhs.compare(rhs, options: [.caseInsensitive, .numeric, .diacriticInsensitive])
}

private func maxWorkStreamDate(_ lhs: Date?, _ rhs: Date?) -> Date? {
  switch (lhs, rhs) {
  case (let a?, let b?): return a >= b ? a : b
  case (let a?, nil): return a
  case (nil, let b?): return b
  case (nil, nil): return nil
  }
}

private func compareWorkStreamClusterSession(_ lhs: TerminalSessionSummary, _ rhs: TerminalSessionSummary) -> Bool {
  if lhs.pinned != rhs.pinned { return lhs.pinned }
  let started = compareWorkStreamDatesDescNilsLast(
    workParsedDate(lhs.startedAt),
    workParsedDate(rhs.startedAt)
  )
  if started != .orderedSame { return started == .orderedAscending }
  return lhs.id < rhs.id
}

private func compareWorkStreamQuietMember(_ lhs: TerminalSessionSummary, _ rhs: TerminalSessionSummary) -> Bool {
  let started = compareWorkStreamDatesDescNilsLast(
    workParsedDate(lhs.startedAt),
    workParsedDate(rhs.startedAt)
  )
  if started != .orderedSame { return started == .orderedAscending }
  return lhs.id < rhs.id
}

/// Collect Workstream Groups out of the visible Work roster.
///
/// Mirrors desktop's `workGroupBuckets` across all four shelves (`active`,
/// `working`, `snoozed`, `settled`): merges same-named groups by canonical key,
/// evaluates Focus folding and live/quiet status against the full unfiltered
/// roster (`allSessions`) so search/chip filters never teleport a group across
/// shelves, and orders groups, lane clusters, and members deterministically
/// according to `sortMode`.
func buildWorkStreamGroupBuckets(
  sessions: [TerminalSessionSummary],
  allSessions: [TerminalSessionSummary]? = nil,
  chatSummaries: [String: AgentChatSessionSummary],
  archivedSessionIds: Set<String>,
  foldBusyLanes: Bool = false,
  laneWaitingReasonByLaneId: [String: WorkBoardWaitingReason] = [:],
  busySubagentParentIds: Set<String> = [],
  seenAtBySessionId: [String: Date] = [:],
  pinnedLaneIds: Set<String> = [],
  nestedChildIds: Set<String> = [],
  sortMode: WorkLaneSortMode = .created,
  now: Date = Date()
) -> [WorkStreamGroupBucket] {
  struct SessionFocusEval {
    let rowHoldsOut: Bool
    let isRunning: Bool
    var isWaiting: Bool
    let isAgent: Bool
    let isResting: Bool
  }

  struct GroupFocusRollup {
    var hasUnfilteredLive = false
    var busyCount = 0
    var anyHoldsOut = false
  }

  struct Builder {
    var group: SessionWorkGroup
    var groupIds: Set<String> = []
    var live: [TerminalSessionSummary] = []
    var snoozed: [TerminalSessionSummary] = []
    var settled: [TerminalSessionSummary] = []
    var needsYouCount = 0
    var workingCount = 0
    var failedCount = 0
    var createdAt: Date?
    var latestActivityAt: Date?
    var hasPinnedLane = false
  }

  func isArchived(_ session: TerminalSessionSummary) -> Bool {
    if archivedSessionIds.contains(session.id) { return true }
    let archivedAt = session.archivedAt?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return !archivedAt.isEmpty
  }

  let unfiltered = allSessions ?? sessions
  let unfilteredIds = Set(unfiltered.map(\.id))
  let unfilteredNesting = workIndexNestedSubagents(
    sessions: unfiltered,
    chatSummaries: chatSummaries,
    now: now,
    visibleParentIds: unfilteredIds
  )
  let unfilteredShells = workAttachedShellGroupsByParentId(
    sessions: unfiltered,
    nestedChildToRootParentId: unfilteredNesting.nestedChildToRootParentId,
    chatSummaries: chatSummaries,
    now: now
  )
  let unfilteredNestedChildIds = nestedChildIds
    .union(unfilteredNesting.nestedChildIds)
    .union(unfilteredShells.filedShellIds)

  // Map every nested child (subagents, attached shells, and any caller-supplied
  // nested child ids) to its root parent so a nested child holding out keeps
  // its group upstairs.
  var nestedChildrenByParentId = unfilteredNesting.childrenByRootParentId
  var nestedChildSeenByParentId: [String: Set<String>] = nestedChildrenByParentId.mapValues { Set($0.map(\.id)) }
  for (parentId, drawer) in unfilteredShells.groupsByParentId {
    for child in drawer.children where nestedChildSeenByParentId[parentId, default: []].insert(child.id).inserted {
      nestedChildrenByParentId[parentId, default: []].append(child)
    }
  }
  if !nestedChildIds.isEmpty {
    for session in unfiltered where nestedChildIds.contains(session.id) {
      let rawParent = workLauncherSessionId(session, summary: chatSummaries[session.id]) ?? session.chatSessionId
      guard let directParent = workParentChatRowId(rawParent), directParent != session.id else { continue }
      let rootParent = unfilteredNesting.nestedChildToRootParentId[directParent] ?? directParent
      if nestedChildSeenByParentId[rootParent, default: []].insert(session.id).inserted {
        nestedChildrenByParentId[rootParent, default: []].append(session)
      }
    }
  }

  func nestedChildHoldsOut(_ child: TerminalSessionSummary) -> Bool {
    if isArchived(child) { return false }
    let summary = chatSummaries[child.id]
    if child.isFiledAsSnoozed(summary: summary, now: now) { return false }
    let state = workCanonicalSessionState(session: child, summary: summary, now: now)
    switch state.phase {
    case .needsYou, .stale:
      return true
    case .starting, .running:
      if state.restingOnPrWatch,
         workParsedDate(summary?.nextWakeAt) != nil,
         !workScheduledWakeIsPending(summary?.nextWakeAt, now: now) {
        return true
      }
      return workTurnIsStalled(
        currentTurnStartedAt: summary?.currentTurnStartedAt ?? child.currentTurnStartedAt,
        lastActivityAt: summary?.lastActivityAt ?? child.lastActivityAt,
        turnOpenWorkCount: summary?.turnOpenWorkCount,
        now: now
      )
    case .ready, .idle:
      return workParsedDate(summary?.nextWakeAt) != nil
        && !workScheduledWakeIsPending(summary?.nextWakeAt, now: now)
    case .failed, .stopped, .ended, .settled:
      return false
    }
  }

  // Pass 1: evaluate live Focus state for every active session in `unfiltered`
  // so launched-child waiting (`awaitingOwnWorkAt`) sees busy children anywhere
  // in the workspace.
  var evalBySessionId: [String: SessionFocusEval] = [:]
  evalBySessionId.reserveCapacity(unfiltered.count)
  var busySessionIds: Set<String> = []
  for session in unfiltered {
    if isArchived(session) { continue }
    let summary = chatSummaries[session.id]
    if workQuietShelf(
      for: session,
      summary: summary,
      archived: false,
      keepsSettledInLane: false,
      now: now
    ) != nil {
      continue
    }
    let state = workCanonicalSessionState(session: session, summary: summary, now: now)
    let phase = state.phase
    let isNeedsYou = phase == .needsYou
    let unseenFailed = phase == .failed
      && !workIsRowSeen(session: session, seenAt: seenAtBySessionId[session.id])
    let isStale = phase == .stale
    let isStalledRunning = (phase == .starting || phase == .running)
      && workTurnIsStalled(
        currentTurnStartedAt: summary?.currentTurnStartedAt ?? session.currentTurnStartedAt,
        lastActivityAt: summary?.lastActivityAt ?? session.lastActivityAt,
        turnOpenWorkCount: summary?.turnOpenWorkCount,
        now: now
      )
    let isOverdueWake = workParsedDate(summary?.nextWakeAt) != nil
      && !workScheduledWakeIsPending(summary?.nextWakeAt, now: now)
      && (phase == .ready || phase == .idle || state.restingOnPrWatch)
    let anyNestedHoldsOut = (nestedChildrenByParentId[session.id] ?? []).contains(where: nestedChildHoldsOut)
    let rowHoldsOut = isNeedsYou
      || unseenFailed
      || isStale
      || isStalledRunning
      || isOverdueWake
      || anyNestedHoldsOut
    let isAgent = isWorkAgentToolType(session.toolType)
    let isRunning = !rowHoldsOut
      && isAgent
      && (phase == .starting || phase == .running || summary?.activePrWatch != nil)
    let isResting = phase == .ready || phase == .idle
    let isWaiting = !rowHoldsOut
      && !isRunning
      && isAgent
      && isResting
      && (busySubagentParentIds.contains(session.id)
        || workScheduledWakeIsPending(summary?.nextWakeAt, now: now)
        || laneWaitingReasonByLaneId[session.laneId] != nil)
    evalBySessionId[session.id] = SessionFocusEval(
      rowHoldsOut: rowHoldsOut,
      isRunning: isRunning,
      isWaiting: isWaiting,
      isAgent: isAgent,
      isResting: isResting
    )
    if !rowHoldsOut && (isRunning || isWaiting) {
      busySessionIds.insert(session.id)
    }
  }

  // Pass 2: lift resting agents marked `awaitingOwnWorkAt` to Waiting while
  // any chat they launched across `unfiltered` is busy (propagating across
  // chained coordinators without cycles, matching desktop).
  var busyLauncherIds: Set<String> = []
  for session in unfiltered where busySessionIds.contains(session.id) {
    if let rawLauncher = workLauncherSessionId(session, summary: chatSummaries[session.id]),
       let launcher = workParentChatRowId(rawLauncher),
       launcher != session.id {
      busyLauncherIds.insert(launcher)
    }
  }
  if !busyLauncherIds.isEmpty {
    var liftedAny = true
    while liftedAny {
      liftedAny = false
      for session in unfiltered {
        guard var eval = evalBySessionId[session.id],
              !eval.rowHoldsOut, !eval.isRunning, !eval.isWaiting,
              eval.isAgent, eval.isResting,
              !(chatSummaries[session.id]?.awaitingOwnWorkAt?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true),
              busyLauncherIds.contains(session.id)
        else { continue }
        eval.isWaiting = true
        evalBySessionId[session.id] = eval
        busySessionIds.insert(session.id)
        if let rawLauncher = workLauncherSessionId(session, summary: chatSummaries[session.id]),
           let launcher = workParentChatRowId(rawLauncher),
           launcher != session.id {
          busyLauncherIds.insert(launcher)
        }
        liftedAny = true
      }
    }
  }

  // Pass 3: collect unfiltered edit/dissolve reach, Focus roll-ups, creation
  // anchors, and pinned-lane membership per canonical key.
  var allIdsByKey: [String: (sessionIds: Set<String>, groupIds: Set<String>)] = [:]
  var focusByKey: [String: GroupFocusRollup] = [:]
  var unfilteredCreatedAtByKey: [String: Date] = [:]
  var pinnedGroupKeys: Set<String> = []
  for session in unfiltered {
    guard let group = session.workGroup else { continue }
    let key = workGroupKey(group)
    allIdsByKey[key, default: ([], [])].sessionIds.insert(session.id)
    allIdsByKey[key, default: ([], [])].groupIds.insert(group.id)
    if unfilteredNestedChildIds.contains(session.id) { continue }

    if let started = workParsedDate(session.startedAt),
       unfilteredCreatedAtByKey[key].map({ started > $0 }) ?? true {
      unfilteredCreatedAtByKey[key] = started
    }
    if pinnedLaneIds.contains(session.laneId) {
      pinnedGroupKeys.insert(key)
    }
    if let eval = evalBySessionId[session.id] {
      var rollup = focusByKey[key] ?? GroupFocusRollup()
      rollup.hasUnfilteredLive = true
      if eval.rowHoldsOut || pinnedLaneIds.contains(session.laneId) {
        rollup.anyHoldsOut = true
      } else if eval.isRunning || eval.isWaiting {
        rollup.busyCount += 1
      }
      focusByKey[key] = rollup
    }
  }

  // Pass 4: collect the visible top-level members per group.
  var byKey: [String: Builder] = [:]
  for session in sessions {
    guard let group = session.workGroup else { continue }
    if nestedChildIds.contains(session.id) { continue }
    let key = workGroupKey(group)
    var builder = byKey[key] ?? Builder(group: group)
    builder.group = mergeWorkGroup(builder.group, group)
    builder.groupIds.insert(group.id)
    if pinnedLaneIds.contains(session.laneId) {
      builder.hasPinnedLane = true
    }

    let canonical = workCanonicalSessionState(
      session: session,
      summary: chatSummaries[session.id],
      now: now
    )
    let archived = isArchived(session)
    let quietShelf = workQuietShelf(
      for: session,
      summary: chatSummaries[session.id],
      archived: archived,
      keepsSettledInLane: false,
      now: now
    )
    switch quietShelf {
    case .snoozed:
      builder.snoozed.append(session)
    case .settled:
      builder.settled.append(session)
    case nil where archived:
      // Archived rows are not awake either; they ride with the settled tail.
      builder.settled.append(session)
    case nil:
      builder.live.append(session)
      switch canonical.phase {
      case .needsYou:
        builder.needsYouCount += 1
      case .failed:
        builder.failedCount += 1
      case .running, .starting:
        builder.workingCount += 1
      default:
        break
      }
      if chatSummaries[session.id]?.activePrWatch != nil,
         canonical.phase == .ready || canonical.phase == .idle {
        builder.workingCount += 1
      }
    }

    if let started = workParsedDate(session.startedAt),
       builder.createdAt.map({ started > $0 }) ?? true {
      builder.createdAt = started
    }
    let activity = workParsedDate(
      workSessionActivityTimestamp(session: session, summary: chatSummaries[session.id])
    )
    if let activity, builder.latestActivityAt.map({ activity > $0 }) ?? true {
      builder.latestActivityAt = activity
    }
    byKey[key] = builder
  }

  return byKey.values
    .map { builder -> (bucket: WorkStreamGroupBucket, hasPinnedLane: Bool) in
      let key = workGroupKey(builder.group)
      let everyone = allIdsByKey[key]
      let laneClusters = workStreamLaneClusters(
        builder.live,
        chatSummaries: chatSummaries,
        pinnedLaneIds: pinnedLaneIds,
        sortMode: sortMode
      )
      let sortedSnoozed = builder.snoozed.sorted(by: compareWorkStreamQuietMember)
      let sortedSettled = builder.settled.sorted(by: compareWorkStreamQuietMember)
      let orderedMembers = laneClusters.flatMap(\.sessions) + sortedSnoozed + sortedSettled
      let createdAt = maxWorkStreamDate(unfilteredCreatedAtByKey[key], builder.createdAt)
      let focus = focusByKey[key] ?? GroupFocusRollup()
      let hasLive = !builder.live.isEmpty || focus.hasUnfilteredLive
      let shelf: WorkStreamGroupShelf
      if hasLive {
        shelf = (foldBusyLanes && focus.busyCount > 0 && !focus.anyHoldsOut) ? .working : .active
      } else if sortedSettled.count > sortedSnoozed.count {
        shelf = .settled
      } else if sortedSnoozed.count + sortedSettled.count > 0 {
        shelf = .snoozed
      } else {
        shelf = .active
      }
      let allMemberIds = everyone.map { $0.sessionIds.sorted() }
        ?? orderedMembers.map(\.id).sorted()
      let bucket = WorkStreamGroupBucket(
        canonicalKey: key,
        group: builder.group,
        groupIds: builder.groupIds.union(everyone?.groupIds ?? []).sorted(),
        members: orderedMembers,
        allMemberIds: allMemberIds,
        laneClusters: laneClusters,
        snoozedMembers: sortedSnoozed,
        settledMembers: sortedSettled,
        needsYouCount: builder.needsYouCount,
        workingCount: builder.workingCount,
        failedCount: builder.failedCount,
        createdAt: createdAt,
        latestActivityAt: builder.latestActivityAt,
        shelf: shelf
      )
      return (bucket, pinnedGroupKeys.contains(key) || builder.hasPinnedLane)
    }
    .sorted { lhs, rhs in
      if lhs.bucket.shelf != rhs.bucket.shelf {
        return lhs.bucket.shelf < rhs.bucket.shelf
      }
      if lhs.hasPinnedLane != rhs.hasPinnedLane {
        return lhs.hasPinnedLane
      }
      let modeResult: ComparisonResult
      switch sortMode {
      case .created, .manual:
        modeResult = compareWorkStreamDatesDescNilsLast(lhs.bucket.createdAt, rhs.bucket.createdAt)
      case .name:
        modeResult = compareWorkStreamNaturalName(lhs.bucket.group.name, rhs.bucket.group.name)
      case .activity:
        modeResult = compareWorkStreamDatesDescNilsLast(lhs.bucket.latestActivityAt, rhs.bucket.latestActivityAt)
      }
      if modeResult != .orderedSame {
        return modeResult == .orderedAscending
      }
      let createdResult = compareWorkStreamDatesDescNilsLast(lhs.bucket.createdAt, rhs.bucket.createdAt)
      if createdResult != .orderedSame {
        return createdResult == .orderedAscending
      }
      let nameResult = compareWorkStreamNaturalName(lhs.bucket.group.name, rhs.bucket.group.name)
      if nameResult != .orderedSame {
        return nameResult == .orderedAscending
      }
      return lhs.bucket.canonicalKey < rhs.bucket.canonicalKey
    }
    .map(\.bucket)
}

/// Cluster a group's live members by lane in stable, deterministic order:
/// sessions inside each cluster sort by pinned chat first → `startedAt` desc →
/// `id` asc; clusters sort by pinned lane first → `sortMode` → newest cluster
/// `startedAt` desc → `laneId` asc.
func workStreamLaneClusters(
  _ sessions: [TerminalSessionSummary],
  chatSummaries: [String: AgentChatSessionSummary] = [:],
  pinnedLaneIds: Set<String> = [],
  sortMode: WorkLaneSortMode = .created
) -> [WorkStreamLaneCluster] {
  var byLane: [String: [TerminalSessionSummary]] = [:]
  for session in sessions {
    byLane[session.laneId, default: []].append(session)
  }
  struct ClusterSortEntry {
    let cluster: WorkStreamLaneCluster
    let isPinnedLane: Bool
    let createdAt: Date?
    let latestActivityAt: Date?
  }
  let entries = byLane.map { laneId, rawSessions -> ClusterSortEntry in
    let sortedSessions = rawSessions.sorted(by: compareWorkStreamClusterSession)
    var createdAt: Date?
    var latestActivityAt: Date?
    for session in sortedSessions {
      if let started = workParsedDate(session.startedAt),
         createdAt.map({ started > $0 }) ?? true {
        createdAt = started
      }
      let activity = workParsedDate(
        workSessionActivityTimestamp(session: session, summary: chatSummaries[session.id])
      )
      if let activity, latestActivityAt.map({ activity > $0 }) ?? true {
        latestActivityAt = activity
      }
    }
    return ClusterSortEntry(
      cluster: WorkStreamLaneCluster(
        laneId: laneId,
        laneName: sortedSessions.first?.laneName ?? "",
        sessions: sortedSessions
      ),
      isPinnedLane: pinnedLaneIds.contains(laneId),
      createdAt: createdAt,
      latestActivityAt: latestActivityAt
    )
  }
  return entries
    .sorted { lhs, rhs in
      if lhs.isPinnedLane != rhs.isPinnedLane { return lhs.isPinnedLane }
      let modeResult: ComparisonResult
      switch sortMode {
      case .created, .manual:
        modeResult = compareWorkStreamDatesDescNilsLast(lhs.createdAt, rhs.createdAt)
      case .name:
        modeResult = compareWorkStreamNaturalName(lhs.cluster.laneName, rhs.cluster.laneName)
      case .activity:
        modeResult = compareWorkStreamDatesDescNilsLast(lhs.latestActivityAt, rhs.latestActivityAt)
      }
      if modeResult != .orderedSame { return modeResult == .orderedAscending }
      let createdResult = compareWorkStreamDatesDescNilsLast(lhs.createdAt, rhs.createdAt)
      if createdResult != .orderedSame { return createdResult == .orderedAscending }
      return lhs.cluster.laneId < rhs.cluster.laneId
    }
    .map(\.cluster)
}

// MARK: - Display

/// Desktop's glyph / colour vocabulary (`WORK_GROUP_ICON_KEYS`,
/// `WORK_GROUP_COLOR_KEYS` in `shared/workGroups.ts`) as SF Symbols and app
/// colours. Unknown keys fall back to the default layers glyph and accent, so a
/// group made by a newer desktop still renders.
enum WorkGroupAppearance {
  static let iconKeys = [
    "layers", "shield", "flame", "palette", "rocket", "bug",
    "cloud", "wrench", "sparkle", "compass", "bolt", "folder",
  ]

  static let colorKeys = workGroupColorKeys

  static let colorHex: [String: String] = [
    "indigo": "#6366f1",
    "violet": "#8b5cf6",
    "blue": "#3b82f6",
    "cyan": "#06b6d4",
    "emerald": "#10b981",
    "amber": "#f59e0b",
    "orange": "#f97316",
    "rose": "#f43f5e",
  ]

  /// What a new group starts with, as on desktop.
  static let defaultIcon = "layers"
  static let defaultColor = "indigo"

  static func symbol(for icon: String?) -> String {
    switch normalizeWorkGroupIcon(icon) ?? defaultIcon {
    case "shield": return "shield.fill"
    case "flame": return "flame.fill"
    case "palette": return "paintpalette.fill"
    case "rocket": return "paperplane.fill"
    case "bug": return "ladybug.fill"
    case "cloud": return "cloud.fill"
    case "wrench": return "wrench.and.screwdriver.fill"
    case "sparkle": return "sparkles"
    case "compass": return "safari.fill"
    case "bolt": return "bolt.fill"
    case "folder": return "folder.fill"
    default: return "square.stack.3d.up.fill"
    }
  }

  static func color(for color: String?) -> Color {
    guard let key = normalizeWorkGroupColor(color) else { return ADEColor.accent }
    if let hex = colorHex[key] {
      return LaneColorPalette.displayColor(forHex: hex, fallback: ADEColor.accent)
    }
    return LaneColorPalette.displayColor(forHex: key, fallback: ADEColor.accent)
  }

  static func colorLabel(_ key: String) -> String {
    key.prefix(1).uppercased() + key.dropFirst()
  }
}

/// The group's one leading mark: its chosen glyph tinted its chosen colour.
struct WorkGroupGlyph: View {
  let icon: String?
  let color: String?
  var size: CGFloat = 13

  var body: some View {
    Image(systemName: WorkGroupAppearance.symbol(for: icon))
      .font(.system(size: size, weight: .semibold))
      .foregroundStyle(WorkGroupAppearance.color(for: color))
      .frame(width: size + 4, height: size + 4)
      .accessibilityHidden(true)
  }
}
