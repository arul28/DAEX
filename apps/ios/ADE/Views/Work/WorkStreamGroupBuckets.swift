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
  var group: SessionWorkGroup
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
  var needsYouCount: Int
  var workingCount: Int
  var failedCount: Int
  var doneCount: Int = 0
  var hasPinnedLane: Bool = false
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
  /// person, or how many finished chats sit alongside running work.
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
    if doneCount > 0 && (shelf == .working || workingCount > 0) {
      parts.append("\(doneCount) done")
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
    var copy = self
    copy.group = fresh.group
    copy.needsYouCount = fresh.needsYouCount
    copy.workingCount = fresh.workingCount
    copy.failedCount = fresh.failedCount
    copy.doneCount = fresh.doneCount
    copy.hasPinnedLane = fresh.hasPinnedLane
    return copy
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
      && lhs.doneCount == rhs.doneCount
      && lhs.hasPinnedLane == rhs.hasPinnedLane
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

/// What a lane cluster sorts by, read from the full roster so a search that
/// hides a lane's newest chat does not move the lane.
private struct WorkStreamLaneTimes {
  var createdAt: Date?
  var latestActivityAt: Date?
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

/// Workstream Group build output plus the unfiltered live/folded group keys
/// needed to track return-float when a group leaves the Working shelf.
struct WorkStreamGroupBuildResult {
  let buckets: [WorkStreamGroupBucket]
  let foldedGroupKeys: Set<String>
  let presentLiveGroupKeys: Set<String>

  static let empty = WorkStreamGroupBuildResult(
    buckets: [],
    foldedGroupKeys: [],
    presentLiveGroupKeys: []
  )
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
  lanesById: [String: LaneSummary] = [:],
  showingArchived: Bool = false,
  foldBusyLanes: Bool = false,
  busySubagentParentIds: Set<String>? = nil,
  seenAtBySessionId: [String: Date] = [:],
  pinnedLaneIds: Set<String> = [],
  unfilteredNesting: WorkSpawnNestingIndex? = nil,
  unfilteredShells: WorkAttachedShellFiling? = nil,
  /// Leads on the top Leads shelf: still edited and dissolved with their group,
  /// but never deciding its shelf or its place.
  shelfLeadIds: Set<String> = [],
  sortMode: WorkLaneSortMode = .created,
  now: Date = Date()
) -> [WorkStreamGroupBucket] {
  buildWorkStreamGroupBucketsWithFocus(
    sessions: sessions,
    allSessions: allSessions,
    chatSummaries: chatSummaries,
    archivedSessionIds: archivedSessionIds,
    lanesById: lanesById,
    showingArchived: showingArchived,
    foldBusyLanes: foldBusyLanes,
    busySubagentParentIds: busySubagentParentIds,
    seenAtBySessionId: seenAtBySessionId,
    pinnedLaneIds: pinnedLaneIds,
    unfilteredNesting: unfilteredNesting,
    unfilteredShells: unfilteredShells,
    shelfLeadIds: shelfLeadIds,
    sortMode: sortMode,
    now: now
  ).buckets
}

func buildWorkStreamGroupBucketsWithFocus(
  sessions: [TerminalSessionSummary],
  allSessions: [TerminalSessionSummary]? = nil,
  chatSummaries: [String: AgentChatSessionSummary],
  archivedSessionIds: Set<String>,
  lanesById: [String: LaneSummary] = [:],
  showingArchived: Bool = false,
  foldBusyLanes: Bool = false,
  busySubagentParentIds: Set<String>? = nil,
  seenAtBySessionId: [String: Date] = [:],
  pinnedLaneIds: Set<String> = [],
  unfilteredNesting: WorkSpawnNestingIndex? = nil,
  unfilteredShells: WorkAttachedShellFiling? = nil,
  /// Leads on the top Leads shelf: still edited and dissolved with their group,
  /// but never deciding its shelf or its place.
  shelfLeadIds: Set<String> = [],
  sortMode: WorkLaneSortMode = .created,
  now: Date = Date()
) -> WorkStreamGroupBuildResult {
  let unfiltered = allSessions ?? sessions
  guard unfiltered.contains(where: { $0.workGroup != nil }) else { return .empty }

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
    var unfilteredSnoozedCount = 0
    var unfilteredSettledCount = 0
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
    var doneCount = 0
    var createdAt: Date?
    var latestActivityAt: Date?
  }

  struct BucketSortEntry {
    let bucket: WorkStreamGroupBucket
    let hasPinnedLane: Bool
    let createdAt: Date?
    let latestActivityAt: Date?
  }

  func isArchived(_ session: TerminalSessionSummary) -> Bool {
    if archivedSessionIds.contains(session.id) { return true }
    let archivedAt = session.archivedAt?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return !archivedAt.isEmpty
  }

  let resolvedNesting = unfilteredNesting ?? workIndexNestedSubagents(
    sessions: unfiltered,
    chatSummaries: chatSummaries,
    now: now,
    visibleParentIds: Set(unfiltered.map(\.id))
  )
  let resolvedShells = unfilteredShells ?? workAttachedShellGroupsByParentId(
    sessions: unfiltered,
    nestedChildToRootParentId: resolvedNesting.nestedChildToRootParentId,
    chatSummaries: chatSummaries,
    now: now
  )
  let unfilteredNestedChildIds = resolvedNesting.nestedChildIds.union(resolvedShells.filedShellIds)
  let effectiveBusySubagentParentIds = busySubagentParentIds ?? workParentsWithAnyBusySubagents(
    sessions: unfiltered,
    chatSummaries: chatSummaries,
    archivedSessionIds: archivedSessionIds,
    now: now
  )

  // Map every nested child (subagents and attached shells) to its root parent
  // so a nested child holding out keeps its group upstairs.
  var nestedChildrenByParentId = resolvedNesting.childrenByRootParentId
  var nestedChildSeenByParentId: [String: Set<String>] = nestedChildrenByParentId.mapValues { Set($0.map(\.id)) }
  for (parentId, drawer) in resolvedShells.groupsByParentId {
    for child in drawer.children where nestedChildSeenByParentId[parentId, default: []].insert(child.id).inserted {
      nestedChildrenByParentId[parentId, default: []].append(child)
    }
  }

  // Matches `WorkLaneFocus.swift` / `workLaneFocus.ts`: nested rows can hold a
  // group out for needs-you, stale/stalled runs, or overdue wakes, while
  // finished nested rows (including `.failed`) do not pin the group open.
  func nestedChildHoldsOut(_ child: TerminalSessionSummary) -> Bool {
    workRowFocus(
      session: child,
      summary: chatSummaries[child.id],
      archived: isArchived(child),
      laneWaiting: false,
      seen: true,
      now: now
    )?.holdsOut == true
  }

  // Pass 1: evaluate live Focus state for every active session in `unfiltered`
  // so launched-child waiting (`awaitingOwnWorkAt`) sees busy children anywhere
  // in the workspace.
  var evalBySessionId: [String: SessionFocusEval] = [:]
  evalBySessionId.reserveCapacity(unfiltered.count)
  var quietShelfBySessionId: [String: WorkQuietShelf] = [:]
  var busySessionIds: Set<String> = []
  for session in unfiltered {
    if isArchived(session) { continue }
    let summary = chatSummaries[session.id]
    if let quietShelf = workQuietShelf(
      for: session,
      summary: summary,
      archived: false,
      keepsSettledInLane: session.pinned,
      now: now
    ) {
      if session.workGroup != nil {
        quietShelfBySessionId[session.id] = quietShelf
      }
      continue
    }
    let anyNestedHoldsOut = (nestedChildrenByParentId[session.id] ?? []).contains(where: nestedChildHoldsOut)
    let isAgent = isWorkAgentToolType(session.toolType)
    let eval: SessionFocusEval
    if let focus = workRowFocus(
      session: session,
      summary: summary,
      archived: false,
      laneWaiting: false,
      seen: workIsRowSeen(session: session, seenAt: seenAtBySessionId[session.id]),
      now: now
    ) {
      // Uses the one shared `workRowFocus` rule ("Done is not a request"):
      // unseen failures hold out, while clean finishes/stopped/ended rows do not.
      let rowHoldsOut = focus.holdsOut || anyNestedHoldsOut
      let isRunning = !rowHoldsOut
        && isAgent
        && focus.status == .working
      let isWaiting = !rowHoldsOut
        && !isRunning
        && isAgent
        && (focus.status == .waiting
          || (focus.resting && effectiveBusySubagentParentIds.contains(session.id)))
      eval = SessionFocusEval(
        rowHoldsOut: rowHoldsOut,
        isRunning: isRunning,
        isWaiting: isWaiting,
        isAgent: isAgent,
        isResting: focus.resting
      )
    } else {
      // A pinned `.settled` chat stays live (`keepsSettledInLane: session.pinned`),
      // keeping its group out of the Settled shelf without counting as busy.
      eval = SessionFocusEval(
        rowHoldsOut: anyNestedHoldsOut,
        isRunning: false,
        isWaiting: false,
        isAgent: isAgent,
        isResting: false
      )
    }
    evalBySessionId[session.id] = eval
    if !eval.rowHoldsOut && (eval.isRunning || eval.isWaiting) {
      busySessionIds.insert(session.id)
    }
  }

  // Pass 2: lift resting agents marked `awaitingOwnWorkAt` to Waiting while
  // any chat they launched across `unfiltered` is busy (propagating across
  // chained coordinators without cycles, matching desktop).
  var busyLauncherIds: Set<String> = []
  for session in unfiltered where busySessionIds.contains(session.id) {
    if let launcher = workUnwrappedLauncherSessionId(session, summary: chatSummaries[session.id]),
       launcher != session.id {
      busyLauncherIds.insert(launcher)
    }
  }
  if !busyLauncherIds.isEmpty {
    var liftedAny = true
    while liftedAny {
      liftedAny = false
      for session in unfiltered {
        let awaitingOwnWork = chatSummaries[session.id]?.awaitingOwnWorkAt ?? session.awaitingOwnWorkAt
        guard var eval = evalBySessionId[session.id],
              !eval.rowHoldsOut, !eval.isRunning, !eval.isWaiting,
              eval.isAgent, eval.isResting,
              !(awaitingOwnWork?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true),
              busyLauncherIds.contains(session.id)
        else { continue }
        eval.isWaiting = true
        evalBySessionId[session.id] = eval
        busySessionIds.insert(session.id)
        if let launcher = workUnwrappedLauncherSessionId(session, summary: chatSummaries[session.id]),
           launcher != session.id {
          busyLauncherIds.insert(launcher)
        }
        liftedAny = true
      }
    }
  }

  // Pass 3: collect unfiltered edit/dissolve reach, Focus roll-ups, dominant
  // quiet shelf counts, creation/activity anchors, and live-first pinned-lane membership.
  var allIdsByKey: [String: (sessionIds: Set<String>, groupIds: Set<String>)] = [:]
  var focusByKey: [String: GroupFocusRollup] = [:]
  var unfilteredCreatedAtByKey: [String: Date] = [:]
  var unfilteredLatestActivityByKey: [String: Date] = [:]
  var pinnedLiveGroupKeys: Set<String> = []
  var pinnedAnyGroupKeys: Set<String> = []
  var liveLaneTimesByKey: [String: [String: WorkStreamLaneTimes]] = [:]
  for session in unfiltered {
    guard let group = session.workGroup else { continue }
    let key = workGroupKey(group)
    allIdsByKey[key, default: ([], [])].sessionIds.insert(session.id)
    allIdsByKey[key, default: ([], [])].groupIds.insert(group.id)
    if unfilteredNestedChildIds.contains(session.id) || shelfLeadIds.contains(session.id) { continue }

    let archived = isArchived(session)
    let isPinnedLane = pinnedLaneIds.contains(session.laneId)
    if showingArchived ? archived : evalBySessionId[session.id] != nil {
      var times = liveLaneTimesByKey[key]?[session.laneId] ?? WorkStreamLaneTimes()
      times.createdAt = maxWorkStreamDate(times.createdAt, workParsedDate(session.startedAt))
      times.latestActivityAt = maxWorkStreamDate(times.latestActivityAt, workParsedDate(
        workSessionActivityTimestamp(session: session, summary: chatSummaries[session.id])
      ))
      liveLaneTimesByKey[key, default: [:]][session.laneId] = times
    }
    if showingArchived ? archived : !archived {
      if let started = workParsedDate(session.startedAt),
         unfilteredCreatedAtByKey[key].map({ started > $0 }) ?? true {
        unfilteredCreatedAtByKey[key] = started
      }
      if let activity = workParsedDate(
        workSessionActivityTimestamp(session: session, summary: chatSummaries[session.id])
      ), unfilteredLatestActivityByKey[key].map({ activity > $0 }) ?? true {
        unfilteredLatestActivityByKey[key] = activity
      }
      if isPinnedLane {
        pinnedAnyGroupKeys.insert(key)
      }
    }
    if let eval = evalBySessionId[session.id] {
      var rollup = focusByKey[key] ?? GroupFocusRollup()
      rollup.hasUnfilteredLive = true
      if isPinnedLane {
        pinnedLiveGroupKeys.insert(key)
      }
      if eval.rowHoldsOut || isPinnedLane {
        rollup.anyHoldsOut = true
      } else if eval.isRunning || eval.isWaiting {
        rollup.busyCount += 1
      }
      focusByKey[key] = rollup
    } else if let quietShelf = quietShelfBySessionId[session.id] {
      var rollup = focusByKey[key] ?? GroupFocusRollup()
      switch quietShelf {
      case .snoozed:
        rollup.unfilteredSnoozedCount += 1
      case .settled:
        rollup.unfilteredSettledCount += 1
      }
      focusByKey[key] = rollup
    }
  }

  // Pass 4: collect the visible top-level members per group.
  var byKey: [String: Builder] = [:]
  for session in sessions {
    guard let group = session.workGroup else { continue }
    let key = workGroupKey(group)
    var builder = byKey[key] ?? Builder(group: group)
    builder.group = mergeWorkGroup(builder.group, group)
    builder.groupIds.insert(group.id)

    let archived = isArchived(session)
    if showingArchived && archived {
      // Archived filter shows grouped archived chats directly in Active so
      // they are never trapped inside a collapsed quiet shelf or closed tail.
      builder.live.append(session)
    } else {
      let summary = chatSummaries[session.id]
      let quietShelf = workQuietShelf(
        for: session,
        summary: summary,
        archived: archived,
        keepsSettledInLane: session.pinned,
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
        let canonical = workCanonicalSessionState(
          session: session,
          summary: summary,
          now: now
        )
        let isWorkingByPrWatch = summary?.activePrWatch != nil
          && (canonical.phase == .ready || canonical.phase == .idle)
        switch canonical.phase {
        case .needsYou:
          builder.needsYouCount += 1
        case .failed:
          builder.failedCount += 1
        case .running, .starting:
          builder.workingCount += 1
        default:
          if isWorkingByPrWatch {
            builder.workingCount += 1
          } else if isWorkAgentToolType(session.toolType),
                    evalBySessionId[session.id]?.isWaiting != true,
                    !(workUnwrappedLauncherSessionId(session, summary: summary)
                      .map { $0 != session.id && busySessionIds.contains($0) } ?? false),
                    let focus = workRowFocus(
                      session: session,
                      summary: summary,
                      archived: false,
                      laneWaiting: false,
                      seen: true,
                      now: now
                    ),
                    focus.status == .done,
                    !focus.failed,
                    !focus.missedWake,
                    !(focus.resting && effectiveBusySubagentParentIds.contains(session.id)) {
            builder.doneCount += 1
          }
        }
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

  var foldedGroupKeys: Set<String> = []
  var presentLiveGroupKeys: Set<String> = []
  if !showingArchived {
    for (key, rollup) in focusByKey where rollup.hasUnfilteredLive {
      presentLiveGroupKeys.insert(key)
      if foldBusyLanes && rollup.busyCount > 0 && !rollup.anyHoldsOut {
        foldedGroupKeys.insert(key)
      }
    }
  }

  let buckets = byKey.values
    .map { builder -> BucketSortEntry in
      let key = workGroupKey(builder.group)
      let everyone = allIdsByKey[key]
      let laneClusters = workStreamLaneClusters(
        builder.live,
        chatSummaries: chatSummaries,
        lanesById: lanesById,
        pinnedLaneIds: pinnedLaneIds,
        unfilteredTimesByLaneId: liveLaneTimesByKey[key] ?? [:],
        sortMode: sortMode
      )
      let sortedSnoozed = builder.snoozed.sorted(by: compareWorkStreamClusterSession)
      let sortedSettled = builder.settled.sorted(by: compareWorkStreamClusterSession)
      let orderedMembers = laneClusters.flatMap(\.sessions) + sortedSnoozed + sortedSettled
      let createdAt = maxWorkStreamDate(unfilteredCreatedAtByKey[key], builder.createdAt)
      let latestActivityAt = maxWorkStreamDate(unfilteredLatestActivityByKey[key], builder.latestActivityAt)
      let focus = focusByKey[key] ?? GroupFocusRollup()
      let shelf: WorkStreamGroupShelf
      if showingArchived {
        shelf = .active
      } else if !builder.live.isEmpty {
        shelf = (foldBusyLanes && focus.busyCount > 0 && !focus.anyHoldsOut) ? .working : .active
      } else if !sortedSettled.isEmpty || !sortedSnoozed.isEmpty {
        // When a filter (such as Status = Done/Waiting or a search) matches
        // only quiet members of a group that also has filtered-out live chats,
        // file the match under Settled/Snoozed — never under collapsed Working.
        // Mirrors desktop `SessionListPane.tsx` (PR #3898).
        let settledDominates: Bool
        if !sortedSettled.isEmpty && sortedSnoozed.isEmpty {
          settledDominates = true
        } else if !sortedSnoozed.isEmpty && sortedSettled.isEmpty {
          settledDominates = false
        } else if focus.unfilteredSnoozedCount + focus.unfilteredSettledCount > 0 {
          settledDominates = focus.unfilteredSettledCount > focus.unfilteredSnoozedCount
        } else {
          settledDominates = sortedSettled.count > sortedSnoozed.count
        }
        shelf = settledDominates ? .settled : .snoozed
      } else {
        shelf = .active
      }
      let allMemberIds = everyone.map { $0.sessionIds.sorted() }
        ?? orderedMembers.map(\.id).sorted()
      let hasPinnedLane = showingArchived
        ? pinnedAnyGroupKeys.contains(key)
        : (focus.hasUnfilteredLive ? pinnedLiveGroupKeys.contains(key) : pinnedAnyGroupKeys.contains(key))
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
        doneCount: builder.doneCount,
        hasPinnedLane: hasPinnedLane,
        shelf: shelf
      )
      return BucketSortEntry(
        bucket: bucket,
        hasPinnedLane: hasPinnedLane,
        createdAt: createdAt,
        latestActivityAt: latestActivityAt
      )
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
        modeResult = compareWorkStreamDatesDescNilsLast(lhs.createdAt, rhs.createdAt)
      case .name:
        modeResult = compareWorkStreamNaturalName(lhs.bucket.group.name, rhs.bucket.group.name)
      case .activity:
        modeResult = compareWorkStreamDatesDescNilsLast(lhs.latestActivityAt, rhs.latestActivityAt)
      }
      if modeResult != .orderedSame {
        return modeResult == .orderedAscending
      }
      let createdResult = compareWorkStreamDatesDescNilsLast(lhs.createdAt, rhs.createdAt)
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
  return WorkStreamGroupBuildResult(
    buckets: buckets,
    foldedGroupKeys: foldedGroupKeys,
    presentLiveGroupKeys: presentLiveGroupKeys
  )
}

/// Cluster a group's live members by lane in stable, deterministic order:
/// sessions inside each cluster sort by pinned chat first → `startedAt` desc →
/// `id` asc; clusters sort by pinned lane first → `sortMode` → newest cluster
/// `startedAt` desc → `laneId` asc.
private func workStreamLaneClusters(
  _ sessions: [TerminalSessionSummary],
  chatSummaries: [String: AgentChatSessionSummary],
  lanesById: [String: LaneSummary],
  pinnedLaneIds: Set<String>,
  unfilteredTimesByLaneId: [String: WorkStreamLaneTimes],
  sortMode: WorkLaneSortMode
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
    let times = unfilteredTimesByLaneId[laneId] ?? sortedSessions.reduce(into: WorkStreamLaneTimes()) { times, session in
      times.createdAt = maxWorkStreamDate(times.createdAt, workParsedDate(session.startedAt))
      times.latestActivityAt = maxWorkStreamDate(times.latestActivityAt, workParsedDate(
        workSessionActivityTimestamp(session: session, summary: chatSummaries[session.id])
      ))
    }
    return ClusterSortEntry(
      cluster: WorkStreamLaneCluster(
        laneId: laneId,
        laneName: lanesById[laneId]?.displayName ?? sortedSessions.first?.laneName ?? "",
        sessions: sortedSessions
      ),
      isPinnedLane: pinnedLaneIds.contains(laneId),
      createdAt: times.createdAt,
      latestActivityAt: times.latestActivityAt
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
