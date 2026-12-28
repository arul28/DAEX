import Foundation
import SwiftUI

/// The display-only projection used while the active project is represented by
/// a lightweight remote roster. Local rows take precedence but can arrive
/// before their spawn metadata. Missing roster rows are appended in
/// their source order so repeated projections remain stable.
struct WorkActiveProjectRosterProjection: Equatable {
  /// CLI stubs have no PTY. Follow them to a Lead without offering a terminal to open.
  let parentOnlySessions: [TerminalSessionSummary]
  let sessions: [TerminalSessionSummary]
  let lanes: [LaneSummary]
}

func overlayActiveProjectRoster(
  localSessions: [TerminalSessionSummary],
  localLanes: [LaneSummary],
  roster: RemoteRosterProject?,
  identitySessionIds: Set<String> = [],
  chatSummaries: [String: AgentChatSessionSummary] = [:]
) -> WorkActiveProjectRosterProjection {
  // Include eligible chat rows only (without truncating at 200 so explicitly
  // paged sessions and full rosters stay reachable). Roster terminal stubs
  // deliberately lack PTY ids/offsets, so opening one as a terminal would
  // produce an unusable screen until the real local row lands.
  let rosterChats = (roster?.chats ?? []).filter {
    $0.archived != true && $0.isChatTool && !$0.isIdentityChat && !identitySessionIds.contains($0.id)
  }

  var sessionIds = Set<String>()
  var sessions: [TerminalSessionSummary] = []
  sessions.reserveCapacity(localSessions.count + rosterChats.count)
  // Index once for both turn state and lineage. Include shells and CLI sessions: the replica's
  // `runtime_state` of a terminal row changes only on a full session refresh,
  // so a quiet shell read "Working" on the focused computer for minutes while
  // its brain (and every other computer's view, which reads the roster)
  // already said it was idle.
  var rosterById: [String: RemoteRosterChat] = [:]
  for chat in (roster?.chats ?? []) where chat.archived != true && !chat.isIdentityChat && rosterById[chat.id] == nil {
    rosterById[chat.id] = chat
  }
  for session in localSessions
    where !identitySessionIds.contains(session.id) && sessionIds.insert(session.id).inserted
  {
    if let chat = rosterById[session.id] {
      var row = chat.turnStatus.applyingTurnState(to: session)
      if row.laneId == chat.laneId {
        workFillRosterLineage(&row, summary: chatSummaries[row.id], from: chat)
      }
      sessions.append(row)
    } else {
      sessions.append(session)
    }
  }

  let projectedRosterLaneIds = Set(rosterChats.map(\.laneId))

  var laneIds = Set<String>()
  var lanes: [LaneSummary] = []
  lanes.reserveCapacity(localLanes.count + projectedRosterLaneIds.count)
  for lane in localLanes where laneIds.insert(lane.id).inserted {
    lanes.append(lane)
  }
  for rosterLane in roster?.lanes ?? []
    where projectedRosterLaneIds.contains(rosterLane.id) && laneIds.insert(rosterLane.id).inserted
  {
    lanes.append(rosterLane.asLaneSummary())
  }

  let laneNamesById = Dictionary(
    lanes.map { ($0.id, $0.name) },
    uniquingKeysWith: { existing, _ in existing }
  )
  for rosterChat in rosterChats {
    guard sessionIds.insert(rosterChat.id).inserted else { continue }
    let laneName = laneNamesById[rosterChat.laneId] ?? rosterChat.laneId
    sessions.append(rosterChat.asTerminalSessionSummary(laneName: laneName))
  }

  var parentOnly: [TerminalSessionSummary] = []
  for chat in roster?.chats ?? [] where !chat.isChatTool && chat.orchestrationParentSessionId != nil {
    guard chat.archived != true, !chat.isIdentityChat, !identitySessionIds.contains(chat.id),
          sessionIds.insert(chat.id).inserted else { continue }
    parentOnly.append(chat.asTerminalSessionSummary(laneName: laneNamesById[chat.laneId] ?? chat.laneId))
  }
  return WorkActiveProjectRosterProjection(parentOnlySessions: parentOnly, sessions: sessions, lanes: lanes)
}

/// Mirrors the desktop `WorkSessionListOrganization` union (byLane / byStatus / byTime) so users
/// can reshape the Work session list the same way on mobile. Persisted via `@SavedSetting`.
enum WorkSessionOrganization: String, CaseIterable, Identifiable {
  case byLane
  case byStatus
  case byTime

  var id: String { rawValue }

  var title: String {
    switch self {
    case .byLane: return "Lane"
    case .byStatus: return "Status"
    case .byTime: return "Time"
    }
  }
}

/// A rendered section in the Work sidebar session list. Each section has a stable id (for
/// collapse persistence), a display label, a visual icon, a semantic tint, and the sessions that
/// belong in it in display order.
struct WorkSessionGroup: Identifiable, Equatable {
  let id: String
  let label: String
  let icon: Icon
  let tint: Color
  let sessions: [TerminalSessionSummary]
  let laneColor: String?
  let laneIcon: LaneIcon?
  let laneEmoji: String?
  let isOrphaned: Bool
  /// Nothing here wants attention, so the section renders as a single thin row
  /// instead of a full header over nothing, and it defaults to collapsed. True
  /// for a lane whose every session is quiet (archived, settled, or snoozed;
  /// settled and snoozed rows are lifted onto their own shelves first except a
  /// pinned lane's settled rows), and for the quiet-zone shelves themselves.
  /// Mutable so the by-lane pass can stamp it after construction — the quiet
  /// rule needs the assembled group, and value semantics make an in-place
  /// mutation identical to rebuilding the whole struct.
  var isQuiet: Bool
  /// The singleton form: one top-level row, so the group renders with no header
  /// at all and the lone row carries the lane identity instead. Orthogonal to
  /// `isQuiet` — a quiet lane still has a header to fold, and the two rules are
  /// derived independently (see `workHeaderlessLaneIds`).
  var isHeaderless: Bool
  /// A trailing quiet-zone shelf (Snoozed / Settled) rather than a lane section.
  /// Shelves are always quiet, so they reuse the quiet header form and the
  /// inverted collapse marker, but their marker is keyed by section id instead
  /// of lane id — see `quietOpenSectionId`.
  let isShelf: Bool
  /// The lane's rolled-up focus status (Needs you > Working > Waiting > Done),
  /// drawn as one dot on the lane header. Nil for shelves, status and time
  /// sections, and lanes holding only quiet rows.
  var laneStatus: WorkLaneFocusStatus? = nil
  /// A lane filed under the Working shelf. It renders only while that shelf is
  /// expanded, keeping its own header and rows.
  var inWorkingShelf = false
  /// One line of context after a shelf label, e.g. when the next snoozed row
  /// comes back. Nil when there is nothing worth saying.
  var shelfDetail: String? = nil
  /// What the header counts when it is not its own rows: the Working shelf counts its lanes' chats.
  var countOverride: Int? = nil
  /// The section's identity in the list. A lane keeps it when its computer
  /// becomes the focused one, which only drops the computer from the lane's id
  /// (`workListSectionIds`).
  var listId: String

  enum Icon: Equatable {
    case statusDot
    case laneBranch
    case warning
    /// The Snoozed shelf: a moon, never a blue dot, which is Working's colour.
    case snoozed
    /// The Settled shelf: a hollow ring, desktop's settled mark.
    case settled
    /// The Working shelf: a dashed circle in Working's colour.
    case working
    /// Unmatched offline chat creations waiting to sync.
    case pendingSync
    case none
  }

  /// The number the header shows.
  var displayCount: Int { countOverride ?? sessions.count }

  init(
    id: String,
    label: String,
    icon: Icon,
    tint: Color,
    sessions: [TerminalSessionSummary],
    laneColor: String? = nil,
    laneIcon: LaneIcon? = nil,
    laneEmoji: String? = nil,
    isOrphaned: Bool = false,
    isQuiet: Bool = false,
    isHeaderless: Bool = false,
    isShelf: Bool = false,
    shelfDetail: String? = nil,
    countOverride: Int? = nil
  ) {
    self.shelfDetail = shelfDetail
    self.countOverride = countOverride
    self.id = id
    self.listId = id
    self.label = label
    self.icon = icon
    self.tint = tint
    self.sessions = sessions
    self.laneColor = laneColor
    self.laneIcon = laneIcon
    self.laneEmoji = laneEmoji
    self.isOrphaned = isOrphaned
    self.isQuiet = isQuiet
    self.isHeaderless = isHeaderless
    self.isShelf = isShelf
  }

  /// Inverted collapse marker: a quiet lane, and every quiet-zone shelf, starts
  /// collapsed, and only an explicit expand is recorded. `collapsedSectionIds`
  /// lists the sections that ARE collapsed, so absence means expanded — a shape
  /// that cannot express "closed until you say otherwise". Recording the
  /// opposite fact keeps three states apart where the plain list had two: never
  /// touched (no marker, collapsed), explicitly opened (marker present, and it
  /// survives a relaunch), explicitly closed again (marker removed). It also
  /// means a section re-quiets on its own instead of leaving a stale "expanded"
  /// entry behind. Mirrors the desktop sidebar's `lane-open:`/`shelf-open:`
  /// markers (`SessionListPane.tsx` `quietShelfOpenMarker`).
  ///
  /// Shelves use `shelf-open:` deliberately: they are global, not per-lane, so
  /// they must stay outside the `lane-open:` namespace that
  /// `pruneStaleQuietOpenMarkers` sweeps.
  var quietOpenSectionId: String {
    isShelf ? "shelf-open:\(id)" : "lane-open:\(laneId ?? id)"
  }

  /// Lane id for by-lane sections (id is `lane:<laneId>`); nil for status/time
  /// groupings whose headers span multiple lanes and carry no single PR tag.
  var laneId: String? {
    id.hasPrefix("lane:") ? String(id.dropFirst("lane:".count)) : nil
  }

  static func == (lhs: WorkSessionGroup, rhs: WorkSessionGroup) -> Bool {
    lhs.id == rhs.id
      && lhs.listId == rhs.listId
      && lhs.label == rhs.label
      && lhs.icon == rhs.icon
      && lhs.tint == rhs.tint
      && lhs.laneColor == rhs.laneColor
      && lhs.laneIcon == rhs.laneIcon
      && lhs.laneEmoji == rhs.laneEmoji
      && lhs.isOrphaned == rhs.isOrphaned
      && lhs.isQuiet == rhs.isQuiet
      && lhs.isHeaderless == rhs.isHeaderless
      && lhs.isShelf == rhs.isShelf
      && lhs.laneStatus == rhs.laneStatus
      && lhs.inWorkingShelf == rhs.inWorkingShelf
      && lhs.shelfDetail == rhs.shelfDetail
      && lhs.countOverride == rhs.countOverride
      && lhs.sessions.map(\.id) == rhs.sessions.map(\.id)
  }
}

/// Gives every lane section the id it keeps while its computer comes and goes
/// as the focused one: the lane's own id, without the computer. Two computers'
/// lanes with one id keep their full ids.
func workListSectionIds(_ groups: [WorkSessionGroup]) -> [WorkSessionGroup] {
  func plainId(_ group: WorkSessionGroup) -> String {
    guard let laneId = group.laneId, let plain = workParseRemoteLaneId(laneId)?.laneId else { return group.id }
    return "lane:\(plain)"
  }
  let uses = Dictionary(groups.map { (plainId($0), 1) }, uniquingKeysWith: +)
  return groups.map { group in
    var group = group
    let plain = plainId(group)
    group.listId = uses[plain] == 1 ? plain : group.id
    return group
  }
}

struct WorkRootSessionPresentation: Equatable {
  /// Chat Info must be able to trace every row hidden from Work.
  let parentOnlySessions: [TerminalSessionSummary]
  let mergedSessions: [TerminalSessionSummary]
  /// The newest copy of every row. Rows draw from here, so what a row says
  /// changes at once also while its place is held (`keepingPlaces`).
  let rowById: [String: TerminalSessionSummary]
  private(set) var displaySessions: [TerminalSessionSummary]
  private(set) var displaySessionIds: Set<String>
  private(set) var topLevelDisplaySessionIds: Set<String>
  let busySubagentParentIds: Set<String>
  /// A chat's attached-shell drawer, rendered under its row.
  private(set) var shellDrawerByParentId: [String: WorkShellDrawer]
  /// A parent row's one mark for its nested subagents.
  let subagentMarkByParentId: [String: WorkNestedSubagentMark]
  /// Active Leads pinned to the top horizontal Leads shelf (excluded from regular
  /// lane/group sections below so they never duplicate).
  private(set) var leadSessions: [TerminalSessionSummary]
  private(set) var sessionGroups: [WorkSessionGroup]
  /// Every Workstream Group in the roster, for the row menu's assignment list.
  let workGroupsForAssignment: [SessionWorkGroup]
  /// Workstream Groups across the four by-lane shelves (`active`, `working`,
  /// `snoozed`, `settled`). Active groups render above the lane folders and
  /// shelved groups render inside their shelf; all members are lifted out of
  /// `sessionGroups`, so no chat renders twice.
  private(set) var workStreamGroups: [WorkStreamGroupBucket]
  let workOrderedLanes: [LaneSummary]
  let laneById: [String: LaneSummary]
  let lanePrTagsByLaneId: [String: LanePrTag]
  /// Which lanes came back out of the Working shelf as of this build. The screen
  /// keeps it in `WorkRootBookkeeping` and hands it to the next build; it is not
  /// render state, so it is outside the render signature.
  let laneReturnState: WorkLaneReturnState
  /// Which Workstream Groups came back out of the Working shelf as of this build.
  /// Stored alongside `laneReturnState` in `WorkRootBookkeeping` so returning
  /// groups float to the top of unpinned active groups.
  let workGroupReturnState: WorkLaneReturnState
  /// Unfiltered sessions excluding active Leads and Workstream Group members
  /// (and their nested subagents / attached shells). Used by lane quietness,
  /// ordering, singleton checks, and `pruneStaleQuietOpenMarkers`.
  let laneQuietReferenceSessions: [TerminalSessionSummary]
  /// Organization mode this presentation was built under, so marker pruning
  /// skips by-lane `lane-open:` pruning while viewing `.byStatus` / `.byTime`.
  let organization: WorkSessionOrganization
  /// Live-roster-reconciled chat summaries paired with this presentation so
  /// downstream consumers never let stale `listChatSessions` snapshots override
  /// fresher roster turn/wake/coordinator transitions.
  let effectiveChatSummariesById: [String: AgentChatSessionSummary]
  /// The archived ids this build used. Rows read it here: worked out per row,
  /// it rebuilt the whole set once for every row of every list pass.
  let archivedSessionIds: Set<String>
  /// The model of each chat whose summary has not been read yet, from the saved
  /// roster: a launch's first rows already say what they will say.
  var savedModelById: [String: String] = [:]
  /// `WorkRemoteMachineMerge.sharedChatIds`, for Chat Info's own calculation.
  var sharedChatIds: Set<String> = []
  var missingForeignParents: [String: Set<String>] = [:]
  private var renderSignature: Int
  /// Which rows and sections there are, and in what order; nothing about what
  /// they say.
  private var placesSignature: Int

  init(
    mergedSessions: [TerminalSessionSummary],
    parentOnlySessions: [TerminalSessionSummary] = [],
    displaySessions: [TerminalSessionSummary],
    displaySessionIds: Set<String>,
    topLevelDisplaySessionIds: Set<String>,
    busySubagentParentIds: Set<String> = [],
    shellDrawerByParentId: [String: WorkShellDrawer] = [:],
    subagentMarkByParentId: [String: WorkNestedSubagentMark] = [:],
    leadSessions: [TerminalSessionSummary] = [],
    sessionGroups: [WorkSessionGroup],
    workGroupsForAssignment: [SessionWorkGroup] = [],
    workStreamGroups: [WorkStreamGroupBucket] = [],
    workOrderedLanes: [LaneSummary],
    laneById: [String: LaneSummary],
    lanePrTagsByLaneId: [String: LanePrTag],
    laneReturnState: WorkLaneReturnState = .empty,
    workGroupReturnState: WorkLaneReturnState = .empty,
    laneQuietReferenceSessions: [TerminalSessionSummary] = [],
    organization: WorkSessionOrganization = .byLane,
    effectiveChatSummariesById: [String: AgentChatSessionSummary] = [:],
    archivedSessionIds: Set<String> = [],
    renderSignature: Int
  ) {
    self.laneReturnState = laneReturnState
    self.workGroupReturnState = workGroupReturnState
    self.laneQuietReferenceSessions = laneQuietReferenceSessions
    self.organization = organization
    self.effectiveChatSummariesById = effectiveChatSummariesById
    self.archivedSessionIds = archivedSessionIds
    self.mergedSessions = mergedSessions
    self.parentOnlySessions = parentOnlySessions
    self.rowById = Dictionary(mergedSessions.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    self.displaySessions = displaySessions
    self.displaySessionIds = displaySessionIds
    self.topLevelDisplaySessionIds = topLevelDisplaySessionIds
    self.busySubagentParentIds = busySubagentParentIds
    self.shellDrawerByParentId = shellDrawerByParentId
    self.subagentMarkByParentId = subagentMarkByParentId
    self.leadSessions = leadSessions
    self.sessionGroups = sessionGroups
    self.workGroupsForAssignment = workGroupsForAssignment
    self.workStreamGroups = workStreamGroups
    self.workOrderedLanes = workOrderedLanes
    self.laneById = laneById
    self.lanePrTagsByLaneId = lanePrTagsByLaneId
    self.renderSignature = renderSignature
    self.placesSignature = workListPlacesSignature(
      leadIds: leadSessions.map(\.id),
      groups: sessionGroups,
      buckets: workStreamGroups,
      topLevelIds: topLevelDisplaySessionIds,
      drawers: shellDrawerByParentId
    )
  }

  func hasSamePlaces(as other: WorkRootSessionPresentation) -> Bool {
    placesSignature == other.placesSignature
  }

  /// This build's rows, in the places `shown` has them: what the list draws
  /// while it moves under a finger. A row that left stays until the list rests.
  func keepingPlaces(of shown: WorkRootSessionPresentation) -> WorkRootSessionPresentation {
    guard !hasSamePlaces(as: shown) else { return self }
    var kept = self
    let headers = Dictionary(sessionGroups.map { ($0.listId, $0) }, uniquingKeysWith: { first, _ in first })
    let freshBuckets = Dictionary(workStreamGroups.map { ($0.canonicalKey, $0) }, uniquingKeysWith: { first, _ in first })
    kept.displaySessions = shown.displaySessions
    kept.displaySessionIds = shown.displaySessionIds
    kept.topLevelDisplaySessionIds = shown.topLevelDisplaySessionIds
    kept.shellDrawerByParentId = shown.shellDrawerByParentId
    kept.leadSessions = shown.leadSessions
    kept.workStreamGroups = shown.workStreamGroups.map { bucket in
      guard let fresh = freshBuckets[bucket.canonicalKey] else { return bucket }
      return bucket.updatingDisplayMetadata(from: fresh)
    }
    kept.sessionGroups = shown.sessionGroups.map { group in
      guard let fresh = headers[group.listId] else { return group }
      var group = group
      group.laneStatus = fresh.laneStatus
      return group
    }
    kept.placesSignature = shown.placesSignature
    var hasher = Hasher()
    hasher.combine(renderSignature)
    hasher.combine(shown.placesSignature)
    kept.renderSignature = hasher.finalize()
    return kept
  }

  static let empty = WorkRootSessionPresentation(
    mergedSessions: [],
    displaySessions: [],
    displaySessionIds: [],
    topLevelDisplaySessionIds: [],
    busySubagentParentIds: [],
    sessionGroups: [],
    workGroupsForAssignment: [],
    workStreamGroups: [],
    workOrderedLanes: [],
    laneById: [:],
    lanePrTagsByLaneId: [:],
    renderSignature: 0
  )

  static func == (lhs: WorkRootSessionPresentation, rhs: WorkRootSessionPresentation) -> Bool {
    lhs.renderSignature == rhs.renderSignature && lhs.archivedSessionIds == rhs.archivedSessionIds
      && lhs.parentOnlySessions == rhs.parentOnlySessions && lhs.sharedChatIds == rhs.sharedChatIds
      && lhs.missingForeignParents == rhs.missingForeignParents
  }
}

private func workListPlacesSignature(
  leadIds: [String],
  groups: [WorkSessionGroup],
  buckets: [WorkStreamGroupBucket],
  topLevelIds: Set<String>,
  drawers: [String: WorkShellDrawer]
) -> Int {
  var hasher = Hasher()
  hasher.combine(leadIds)
  for group in groups {
    hasher.combine(group.listId)
    hasher.combine(group.isHeaderless)
    hasher.combine(group.isQuiet)
    hasher.combine(group.inWorkingShelf)
    for session in group.sessions where topLevelIds.contains(session.id) {
      hasher.combine(session.id)
      hasher.combine(drawers[session.id]?.children.map(\.id))
    }
  }
  for bucket in buckets {
    hasher.combine(bucket.canonicalKey)
    hasher.combine(bucket.shelf)
    hasher.combine(bucket.isQuiet)
    for cluster in bucket.laneClusters {
      hasher.combine(cluster.laneId)
      hasher.combine(cluster.sessions.map(\.id))
    }
    hasher.combine(bucket.snoozedMembers.map(\.id))
    hasher.combine(bucket.settledMembers.map(\.id))
    for member in bucket.members {
      hasher.combine(drawers[member.id]?.children.map(\.id))
    }
  }
  return hasher.finalize()
}

/// The list's order: `compareWorkSessionSortOrder`, except that chats in a turn
/// go by when the turn started. Their last activity moves with every message,
/// which made two busy chats trade places for as long as both ran.
func workListSortedSessions(
  _ sessions: [TerminalSessionSummary],
  chatSummaries: [String: AgentChatSessionSummary]
) -> [TerminalSessionSummary] {
  var turnStarts: [String: String] = [:]
  for session in sessions {
    let summary = chatSummaries[session.id]
    guard normalizedWorkChatSessionStatus(session: session, summary: summary) == "active" else { continue }
    turnStarts[session.id] = session.currentTurnStartedAt ?? summary?.currentTurnStartedAt ?? session.startedAt
  }
  return sessions.sorted { lhs, rhs in
    if lhs.pinned == rhs.pinned, let left = turnStarts[lhs.id], let right = turnStarts[rhs.id] {
      return left == right ? lhs.id < rhs.id : left > right
    }
    return compareWorkSessionSortOrder(lhs, rhs, chatSummaries: chatSummaries)
  }
}

func buildWorkRootSessionPresentation(
  sessions: [TerminalSessionSummary],
  parentOnlySessions: [TerminalSessionSummary] = [],
  optimisticSessions: [String: TerminalSessionSummary],
  chatSummaries: [String: AgentChatSessionSummary],
  archivedSessionIds: Set<String>,
  selectedStatus: WorkSessionStatusFilter,
  selectedLaneId: String,
  machineFilter: Set<String> = [],
  searchText: String,
  outputSearchBySessionId: [String: String] = [:],
  organization: WorkSessionOrganization,
  orderedLanes: [LaneSummary],
  /// Archived lanes that still hold rows: grouped by name, never lanes to act on.
  archivedLanes: [LaneSummary] = [],
  pullRequests: [PullRequestListItem] = [],
  githubPrs: [GitHubPrListItem] = [],
  deletingLaneIds: Set<String> = [],
  pinnedLaneIds: LanePins = [],
  laneSortMode: WorkLaneSortMode = .created,
  /// By-lane only: fold lanes with nothing waiting on the user into a Working shelf.
  foldBusyLanes: Bool = false,
  seenAtBySessionId: [String: Date] = [:],
  laneReturnState: WorkLaneReturnState = .empty,
  workGroupReturnState: WorkLaneReturnState = .empty,
  focusedMachineKey: String? = nil,
  /// `WorkRemoteMachineMerge.sharedChatIds`.
  sharedChatIds: Set<String> = [],
  now: Date = Date()
) -> WorkRootSessionPresentation {
  let committedIds = Set(sessions.map(\.id))
  let draftValues = optimisticSessions.values.filter { !committedIds.contains($0.id) }
  // Archived lanes too, for a row's lane chip, color and search; lane actions
  // check `archivedAt` (`WorkRootScreen`).
  let laneById = Dictionary((orderedLanes + archivedLanes).map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
  let lanePrTagsByLaneId = lanePrTagByLaneId(
    lanes: orderedLanes,
    pullRequests: pullRequests,
    githubPrs: githubPrs
  )
  // Feeds the Waiting chip. Derived from the PRs already in hand for the lane
  // tags above — no extra read, and no network call, for a filter.
  let laneWaitingReasonByLaneId = workLaneWaitingReasonByLaneId(
    lanes: orderedLanes,
    pullRequests: pullRequests
  )
  let mergedSessions = workListSortedSessions(sessions + draftValues, chatSummaries: chatSummaries)
  let parentage = WorkSessionParents(
    sessions: mergedSessions + parentOnlySessions,
    chatSummaries: chatSummaries,
    archivedSessionIds: archivedSessionIds,
    focusedMachineKey: focusedMachineKey,
    sharedChatIds: sharedChatIds
  )
  let unfilteredNesting = workIndexNestedSubagents(
    sessions: mergedSessions,
    chatSummaries: chatSummaries,
    archivedSessionIds: archivedSessionIds,
    parentage: parentage,
    now: now,
    visibleParentIds: Set(mergedSessions.map(\.id))
  )
  // Cross-lane busy subagent parents (including Jev `awaitingOwnWorkAt`
  // coordinators backed by busy launched chats across lanes), matching desktop.
  let busySubagentParentIds = workParentsWithAnyBusySubagents(
    sessions: mergedSessions,
    chatSummaries: chatSummaries,
    archivedSessionIds: archivedSessionIds,
    parentage: parentage,
    now: now
  )

  let displaySessions = workFilteredSessions(
    mergedSessions,
    chatSummaries: chatSummaries,
    archivedSessionIds: archivedSessionIds,
    selectedStatus: selectedStatus,
    selectedLaneId: selectedLaneId,
    machineFilter: machineFilter,
    searchText: searchText,
    outputSearchBySessionId: outputSearchBySessionId,
    laneDisplayNameByLaneId: searchText.isEmpty ? [:] : laneById.mapValues(\.displayName),
    laneWaitingReasonByLaneId: laneWaitingReasonByLaneId,
    busySubagentParentIds: busySubagentParentIds,
    now: now
  )
  let displaySessionIds = Set(displaySessions.map(\.id))
  // Visual row nesting stays `.byLane`-only, using `displaySessions`. Lead crew
  // marks (avatar status, running ring, needs-you/failed badges, off-screen
  // urgent pill) always read `unfilteredNesting` + `mergedSessions` across all
  // organizations (matching desktop `SessionListPane.tsx`) so filters like
  // Waiting, Lane, Machine, or Search never drop filtered-out crew threads from
  // Lead tiles.
  let visibleLeadIds = Set(displaySessions.lazy.filter(\.isLead).map(\.id))
  let spawnIndex: WorkSpawnNestingIndex
  if organization == .byLane && searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
    spawnIndex = workIndexNestedSubagents(
      sessions: displaySessions,
      chatSummaries: chatSummaries,
      archivedSessionIds: archivedSessionIds,
      // A filter can omit a link between a visible Lead and a visible worker.
      // Search, like desktop, shows each matching chat directly.
      parentage: parentage,
      now: now,
      visibleParentIds: displaySessionIds
    )
  } else {
    spawnIndex = .empty
  }
  let shellFiling = workAttachedShellGroupsByParentId(
    sessions: displaySessions,
    nestedChildToRootParentId: spawnIndex.nestedChildToRootParentId,
    chatSummaries: chatSummaries,
    now: now
  )
  var subagentMarkByParentId: [String: WorkNestedSubagentMark]
  if organization == .byLane {
    subagentMarkByParentId = workNestedSubagentMarks(
      from: spawnIndex,
      sessions: displaySessions,
      chatSummaries: chatSummaries,
      now: now
    )
  } else {
    subagentMarkByParentId = [:]
  }
  if !visibleLeadIds.isEmpty {
    let leadMarks = workNestedSubagentMarks(
      from: unfilteredNesting,
      sessions: mergedSessions,
      chatSummaries: chatSummaries,
      onlyParentIds: visibleLeadIds,
      excludingChildIds: selectedStatus == .archived ? [] : archivedSessionIds,
      now: now
    )
    for leadId in visibleLeadIds {
      subagentMarkByParentId[leadId] = leadMarks[leadId]
    }
  }
  // Nested subagents (listed nowhere; the parent row carries their mark) and
  // every filed shell, archived ones included: those are filed under their
  // chat but not listed, so they must not surface as top-level rows either.
  let childSessionIds = spawnIndex.nestedChildIds.union(shellFiling.filedShellIds)
  let topLevelDisplaySessionIds = displaySessionIds.subtracting(childSessionIds)

  // Active Leads render in the dedicated top Leads shelf and are excluded from
  // regular lane/group rows below so they never duplicate. An archived Lead stays in
  // its archived bucket. Computed
  // from the unfiltered roster independently of `selectedStatus == .archived` so
  // switching to Archived does not pollute `laneQuietReferenceSessions`.
  let activeShelfLeadIds = Set(mergedSessions.compactMap { session -> String? in
    workIsActiveEffectiveLead(session, archivedSessionIds: archivedSessionIds) ? session.id : nil
  })
  let shelfLeadIds: Set<String> = selectedStatus == .archived ? [] : activeShelfLeadIds
  let leadSessions = workSortedLeadShelf(displaySessions.filter {
    shelfLeadIds.contains($0.id) && topLevelDisplaySessionIds.contains($0.id)
  })
  let leadSessionIds = Set(leadSessions.map(\.id))

  // Compute unfiltered attached shells whenever `.byLane` is active so focus
  // evaluation never reads filtered `childSessionIds` (which drops a matched
  // nested subagent during search and would teleport its lane out of Working).
  let unfilteredShells: WorkAttachedShellFiling? = organization == .byLane
    ? workAttachedShellGroupsByParentId(
      sessions: mergedSessions,
      nestedChildToRootParentId: unfilteredNesting.nestedChildToRootParentId,
      chatSummaries: chatSummaries,
      now: now
    )
    : nil
  let unfilteredChildIds: Set<String> = organization == .byLane
    ? unfilteredNesting.nestedChildIds.union(unfilteredShells?.filedShellIds ?? [])
    : []

  let hasByLaneWorkGroups = organization == .byLane
    && mergedSessions.contains(where: { $0.workGroup != nil })
  let workStreamGroupBuild: WorkStreamGroupBuildResult
  if hasByLaneWorkGroups, let unfilteredShells {
    workStreamGroupBuild = buildWorkStreamGroupBucketsWithFocus(
      // Only rows the list draws at the top level (excluding active Leads on
      // the top shelf): a nested subagent or an attached shell renders under
      // its parent, so a group must not count it. Focus evaluation, shelf
      // assignment, edit and dissolve read the full unfiltered roster
      // (`allSessions`).
      sessions: displaySessions.filter {
        topLevelDisplaySessionIds.contains($0.id) && !leadSessionIds.contains($0.id)
      },
      allSessions: mergedSessions,
      chatSummaries: chatSummaries,
      archivedSessionIds: archivedSessionIds,
      lanesById: laneById,
      showingArchived: selectedStatus == .archived,
      foldBusyLanes: foldBusyLanes,
      busySubagentParentIds: busySubagentParentIds,
      seenAtBySessionId: seenAtBySessionId,
      pinnedLaneIds: pinnedLaneIds,
      parentage: parentage,
      unfilteredNesting: unfilteredNesting,
      unfilteredShells: unfilteredShells,
      shelfLeadIds: shelfLeadIds,
      sortMode: laneSortMode,
      now: now
    )
  } else {
    workStreamGroupBuild = .empty
  }
  let foldActive = foldBusyLanes && organization == .byLane && selectedStatus != .archived
  let nextWorkGroupReturnState: WorkLaneReturnState
  let workStreamGroups: [WorkStreamGroupBucket]
  if foldActive && hasByLaneWorkGroups {
    nextWorkGroupReturnState = workNextLaneReturnState(
      workGroupReturnState,
      foldedNow: workStreamGroupBuild.foldedGroupKeys,
      presentLaneIds: workStreamGroupBuild.presentLiveGroupKeys,
      now: now
    )
    workStreamGroups = workFloatReturnedLanes(
      workStreamGroupBuild.buckets,
      laneId: \.canonicalKey,
      returnedAt: nextWorkGroupReturnState.returnedAt,
      canFloat: { bucket in
        bucket.shelf == .active && !bucket.hasPinnedLane
      }
    )
  } else {
    nextWorkGroupReturnState = .empty
    workStreamGroups = workStreamGroupBuild.buckets
  }
  let workGroupsForAssignment = collectWorkGroups(mergedSessions)
  let workStreamGroupedIds = Set(workStreamGroups.flatMap { $0.members.map(\.id) })
  let excludedFromRegularListIds = (organization == .byLane ? workStreamGroupedIds : Set<String>())
    .union(leadSessionIds)
  let laneDisplaySessions = !excludedFromRegularListIds.isEmpty
    ? displaySessions.filter { !excludedFromRegularListIds.contains($0.id) }
    : displaySessions
  let laneQuietReferenceSessions: [TerminalSessionSummary]
  if organization == .byLane {
    let topLevelGroupedIds: Set<String> = hasByLaneWorkGroups
      ? Set(
        mergedSessions.compactMap { session -> String? in
          guard session.workGroup != nil, !unfilteredChildIds.contains(session.id) else { return nil }
          return session.id
        }
      )
      : []
    let rootOwnedIds = topLevelGroupedIds.union(workStreamGroupedIds).union(activeShelfLeadIds)
    // A Lead owns its nested descendants and attached CLIs outside their host
    // lanes (matching desktop's lane-shape ownership intent across both
    // same-roster and cross-machine nested Leads).
    var ownedIds = rootOwnedIds
    var ownedChildParents = rootOwnedIds
    if !ownedChildParents.isEmpty {
      var changed = true
      while changed {
        changed = false
        for (childId, rootParentId) in unfilteredNesting.nestedChildToRootParentId
        where ownedChildParents.contains(rootParentId) {
          if ownedIds.insert(childId).inserted {
            changed = true
          }
          if ownedChildParents.insert(childId).inserted {
            changed = true
          }
        }
      }
      if let unfilteredShells {
        let mergedById = Dictionary(mergedSessions.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        for session in mergedSessions where unfilteredShells.filedShellIds.contains(session.id) {
          if let rootParentId = workAttachedShellNestParentId(
            session: session,
            nestedChildToRootParentId: unfilteredNesting.nestedChildToRootParentId,
            rosterById: mergedById
          ), ownedChildParents.contains(rootParentId) {
            ownedIds.insert(session.id)
          }
        }
      }
    }
    laneQuietReferenceSessions = ownedIds.isEmpty
      ? mergedSessions
      : mergedSessions.filter { !ownedIds.contains($0.id) }
  } else if !activeShelfLeadIds.isEmpty {
    laneQuietReferenceSessions = mergedSessions.filter { !activeShelfLeadIds.contains($0.id) }
  } else {
    laneQuietReferenceSessions = mergedSessions
  }

  // Lane ordering and the singleton rule read `laneQuietReferenceSessions`
  // (unfiltered, minus Workstream Group members and active Leads + their tucked
  // children), so neither search nor grouped/Lead chats distort a lane's quiet
  // shelf placement or singleton headerless treatment.
  let workOrderedLanes = orderWorkLanes(
    orderedLanes,
    inputs: workLaneOrderInputs(
      lanes: orderedLanes,
      sessions: laneQuietReferenceSessions,
      chatSummaries: chatSummaries,
      archivedSessionIds: archivedSessionIds,
      pinnedLaneIds: pinnedLaneIds,
      now: now
    ),
    mode: laneSortMode
  )
  let headerlessLaneIds = workHeaderlessLaneIds(
    workHeaderlessLaneInputs(
      lanes: orderedLanes + archivedLanes,
      sessions: laneQuietReferenceSessions,
      pinnedLaneIds: pinnedLaneIds,
      chatSummaries: chatSummaries,
      archivedSessionIds: archivedSessionIds,
      nesting: unfilteredNesting,
      now: now
    ),
    sortMode: laneSortMode
  )

  let groupedSessions = workSessionGroups(
    organization: organization,
    sessions: laneDisplaySessions,
    quietReferenceSessions: laneQuietReferenceSessions,
    chatSummaries: chatSummaries,
    archivedSessionIds: archivedSessionIds,
    orderedLanes: workOrderedLanes,
    archivedLanes: archivedLanes,
    deletingLaneIds: deletingLaneIds,
    headerlessLaneIds: headerlessLaneIds,
    laneWaitingReasonByLaneId: laneWaitingReasonByLaneId,
    busySubagentParentIds: busySubagentParentIds,
    nestedChildIds: childSessionIds,
    focusNestedChildIds: unfilteredChildIds,
    foldBusyLanes: foldActive,
    seenAtBySessionId: seenAtBySessionId,
    pinnedLaneIds: pinnedLaneIds,
    workStreamGroups: workStreamGroups,
    now: now
  )
  // Lanes that just came back out of the Working shelf lead the active lanes,
  // newest return first. Tracked only while folding is on, so turning it on
  // again takes a fresh baseline instead of floating every lane at once.
  let nextLaneReturnState = foldActive
    ? workNextLaneReturnState(
      laneReturnState,
      foldedNow: Set(groupedSessions.filter(\.inWorkingShelf).compactMap(\.laneId)),
      presentLaneIds: Set(orderedLanes.map(\.id)),
      now: now
    )
    : .empty
  let sessionGroups = workListSectionIds(foldActive
    ? workFloatReturnedLanes(
      groupedSessions,
      laneId: \.laneId,
      returnedAt: nextLaneReturnState.returnedAt,
      canFloat: { group in
        guard let laneId = group.laneId, !group.inWorkingShelf, !group.isQuiet, !group.isOrphaned else { return false }
        return !pinnedLaneIds.contains(laneId) && laneById[laneId]?.laneType != "primary"
      }
    )
    : groupedSessions)

  let shellDrawerByParentId = workRemapHiddenShellDrawers(
    shellFiling.groupsByParentId,
    nestedChildToRootParentId: spawnIndex.nestedChildToRootParentId,
    chatSummaries: chatSummaries,
    now: now
  )

  var presentation = WorkRootSessionPresentation(
    mergedSessions: mergedSessions,
    parentOnlySessions: parentOnlySessions,
    displaySessions: displaySessions,
    displaySessionIds: displaySessionIds,
    topLevelDisplaySessionIds: topLevelDisplaySessionIds,
    busySubagentParentIds: busySubagentParentIds,
    shellDrawerByParentId: shellDrawerByParentId,
    subagentMarkByParentId: subagentMarkByParentId,
    leadSessions: leadSessions,
    sessionGroups: sessionGroups,
    workGroupsForAssignment: workGroupsForAssignment,
    workStreamGroups: workStreamGroups,
    workOrderedLanes: workOrderedLanes,
    laneById: laneById,
    lanePrTagsByLaneId: lanePrTagsByLaneId,
    laneReturnState: nextLaneReturnState,
    workGroupReturnState: nextWorkGroupReturnState,
    laneQuietReferenceSessions: laneQuietReferenceSessions,
    organization: organization,
    effectiveChatSummariesById: chatSummaries,
    archivedSessionIds: archivedSessionIds,
    renderSignature: workRootSessionPresentationRenderSignature(
      mergedSessions: mergedSessions,
      displaySessions: displaySessions,
      topLevelDisplaySessionIds: topLevelDisplaySessionIds,
      shellDrawerByParentId: shellDrawerByParentId,
      subagentMarkByParentId: subagentMarkByParentId,
      leadSessions: leadSessions,
      sessionGroups: sessionGroups,
      workGroupsForAssignment: workGroupsForAssignment,
      workStreamGroups: workStreamGroups,
      workOrderedLanes: workOrderedLanes,
      lanePrTagsByLaneId: lanePrTagsByLaneId,
      laneWaitingReasonByLaneId: laneWaitingReasonByLaneId,
      busySubagentParentIds: busySubagentParentIds,
      chatSummaries: chatSummaries
    )
  )
  presentation.missingForeignParents = parentage.missingForeignParents
  presentation.sharedChatIds = sharedChatIds
  return presentation
}

private func workRootSessionPresentationRenderSignature(
  mergedSessions: [TerminalSessionSummary],
  displaySessions: [TerminalSessionSummary],
  topLevelDisplaySessionIds: Set<String>,
  shellDrawerByParentId: [String: WorkShellDrawer],
  subagentMarkByParentId: [String: WorkNestedSubagentMark],
  leadSessions: [TerminalSessionSummary],
  sessionGroups: [WorkSessionGroup],
  workGroupsForAssignment: [SessionWorkGroup],
  workStreamGroups: [WorkStreamGroupBucket],
  workOrderedLanes: [LaneSummary],
  lanePrTagsByLaneId: [String: LanePrTag],
  laneWaitingReasonByLaneId: [String: WorkBoardWaitingReason],
  busySubagentParentIds: Set<String>,
  chatSummaries: [String: AgentChatSessionSummary]
) -> Int {
  var hasher = Hasher()
  hasher.combine(mergedSessions.count)
  for session in mergedSessions {
    hasher.combine(session.id)
    hasher.combine(session.title)
    hasher.combine(session.laneId)
    hasher.combine(session.laneName)
    hasher.combine(session.toolType)
    hasher.combine(session.tracked)
    hasher.combine(session.crossMachineHandoff)
    hasher.combine(session.summary)
    hasher.combine(session.lastOutputPreview)
    hasher.combine(session.status)
    hasher.combine(session.runtimeState)
    hasher.combine(session.chatIdleSinceAt)
    hasher.combine(session.pendingInputItemId)
    hasher.combine(session.steeringInput)
    hasher.combine(session.chatSessionId)
    hasher.combine(session.orchestrationParentSessionId)
    hasher.combine(session.settledSubagentCount)
    hasher.combine(session.launchedBySessionId)
    hasher.combine(session.spawnKind)
    hasher.combine(session.reportingTakenOver)
    hasher.combine(session.archivedAt)
    hasher.combine(session.settledAt)
    hasher.combine(session.statusNote)
    hasher.combine(session.savedLeadLine)
    hasher.combine(session.launchRail)
    hasher.combine(session.attentionRequestedAt)
    hasher.combine(session.attentionMessage)
    hasher.combine(session.lastTurnFailedAt)
    hasher.combine(session.settleOverride)
    hasher.combine(session.snoozedUntil)
    hasher.combine(session.snoozedAt)
    hasher.combine(session.wokeAt)
    hasher.combine(session.wokeReason)
    hasher.combine(session.endedAt)
    hasher.combine(session.startedAt)
    hasher.combine(session.currentTurnStartedAt)
    hasher.combine(session.nextWakeAt)
    hasher.combine(session.nextWakePurpose)
    hasher.combine(session.awaitingOwnWorkAt)
    hasher.combine(session.turnOpenWorkCount)
    hasher.combine(session.pinned)
    hasher.combine(session.lead)
    if let summary = chatSummaries[session.id] {
      hasher.combine(summary.title)
      hasher.combine(summary.provider)
      hasher.combine(summary.model)
      hasher.combine(summary.modelId)
      hasher.combine(summary.goal)
      hasher.combine(summary.summary)
      hasher.combine(summary.lastOutputPreview)
      hasher.combine(summary.status)
      hasher.combine(summary.idleSinceAt)
      hasher.combine(summary.startedAt)
      hasher.combine(summary.endedAt)
      hasher.combine(summary.archivedAt)
      hasher.combine(summary.lastActivityAt)
      hasher.combine(summary.currentTurnStartedAt)
      hasher.combine(summary.nextWakeAt)
      hasher.combine(summary.nextWakePurpose)
      hasher.combine(summary.awaitingOwnWorkAt)
      hasher.combine(summary.turnOpenWorkCount)
      hasher.combine(summary.launchedBySessionId)
      hasher.combine(summary.awaitingInput)
      hasher.combine(summary.pendingInputItemId)
      hasher.combine(summary.lastTurnInterrupted)
      hasher.combine(summary.rosterDerived)
      hasher.combine(summary.completion != nil)
      hasher.combine(summary.activeBackgroundTaskCount)
      hasher.combine(summary.backgroundWork?.workingCount)
      hasher.combine(summary.backgroundWorkSince)
      hasher.combine(summary.activePrWatch)
      hasher.combine(summary.steeringInput)
      hasher.combine(summary.sideChatSessionId)
      hasher.combine(summary.sideChatTurnsBehind)
      hasher.combine(summary.sideChatAnswering)
      hasher.combine(summary.chatGoal?.objective)
      hasher.combine(summary.chatGoal?.status)
      hasher.combine(summary.codexGoal?.objective)
      hasher.combine(summary.codexGoal?.status)
      hasher.combine(summary.claudeGoal?.condition)
      hasher.combine(summary.cursorCloudAgentId)
      hasher.combine(summary.crossMachineHandoff)
      hasher.combine(summary.usageLimitResume?.state.rawValue)
      hasher.combine(summary.usageLimitResume?.fireAt)
      hasher.combine(summary.usageLimitResume?.attempts)
      hasher.combine(summary.usageLimitResumeWasCleared)
      // Same filing inputs `workSpawnKind` / `workOrchestrationParentId` read
      // when the session row has not hydrated them yet. Without these, a
      // summary-only spawn-kind write could keep the previous nested shape
      // behind the equatable short-circuit.
      hasher.combine(summary.spawnKind)
      hasher.combine(summary.orchestrationParentSessionId)
      hasher.combine(summary.reportingTakenOver)
      hasher.combine(summary.subagentTakeoverPromptShownAt)
    }
  }
  hasher.combine(displaySessions.map(\.id))
  hasher.combine(topLevelDisplaySessionIds.sorted())
  hasher.combine(leadSessions.map(\.id))
  for group in sessionGroups {
    hasher.combine(group.id)
    hasher.combine(group.listId)
    hasher.combine(group.label)
    hasher.combine(group.isQuiet)
    // Gaining or losing a header reshapes the whole section; without this the
    // equatable short-circuit freezes the old shape on screen.
    hasher.combine(group.isHeaderless)
    hasher.combine(group.laneStatus)
    hasher.combine(group.inWorkingShelf)
    hasher.combine(group.shelfDetail)
    hasher.combine(group.countOverride)
    hasher.combine(group.sessions.map(\.id))
  }
  for bucket in workStreamGroups {
    hasher.combine(bucket.canonicalKey)
    hasher.combine(bucket.shelf)
    hasher.combine(bucket.group.name)
    hasher.combine(bucket.group.icon)
    hasher.combine(bucket.group.color)
    hasher.combine(bucket.members.map(\.id))
    for cluster in bucket.laneClusters {
      hasher.combine(cluster.laneId)
      hasher.combine(cluster.laneName)
      hasher.combine(cluster.sessions.map(\.id))
    }
    // Edit and dissolve act on these, and a chat a filter hides can change
    // group without changing anything on screen.
    hasher.combine(bucket.allMemberIds)
    hasher.combine(bucket.groupIds)
    // A chat settling moves it from its lane cluster to the settled tail
    // without changing membership, so the split is part of the signature.
    hasher.combine(bucket.snoozedMembers.map(\.id))
    hasher.combine(bucket.settledMembers.map(\.id))
    hasher.combine(bucket.needsYouCount)
    hasher.combine(bucket.workingCount)
    hasher.combine(bucket.failedCount)
    hasher.combine(bucket.doneCount)
    hasher.combine(bucket.hasPinnedLane)
    hasher.combine(bucket.isQuiet)
  }
  for group in workGroupsForAssignment {
    hasher.combine(group.id)
    hasher.combine(group.name)
    hasher.combine(group.icon)
    hasher.combine(group.color)
  }
  for parentId in shellDrawerByParentId.keys.sorted() {
    guard let group = shellDrawerByParentId[parentId] else { continue }
    hasher.combine(parentId)
    hasher.combine(group.collapsedSectionId)
    hasher.combine(group.children.map(\.id))
    hasher.combine(group.status)
  }
  for parentId in subagentMarkByParentId.keys.sorted() {
    hasher.combine(parentId)
    hasher.combine(subagentMarkByParentId[parentId])
  }
  for lane in workOrderedLanes {
    hasher.combine(lane.id)
    hasher.combine(lane.name)
    hasher.combine(lane.color)
    hasher.combine(lane.icon?.rawValue)
    hasher.combine(lane.emoji)
    hasher.combine(lane.status.dirty)
    hasher.combine(lane.status.ahead)
    hasher.combine(lane.status.behind)
  }
  for key in lanePrTagsByLaneId.keys.sorted() {
    guard let tag = lanePrTagsByLaneId[key] else { continue }
    hasher.combine(key)
    hasher.combine(tag.githubPrNumber)
    hasher.combine(lanePrStateLabel(tag.state))
  }
  // A CI or review flip changes nothing else in this signature — the PR tag
  // hashes only number and state — so without this a lane whose checks went
  // pending would keep rendering its rows under Working until some unrelated
  // change rebuilt the presentation.
  for key in laneWaitingReasonByLaneId.keys.sorted() {
    hasher.combine(key)
    hasher.combine(laneWaitingReasonByLaneId[key])
  }
  // The busy-parent set moves with time (a subagent's wake turning overdue)
  // without any row changing, and it decides the parent's Waiting label.
  for parentId in busySubagentParentIds.sorted() {
    hasher.combine(parentId)
  }
  return hasher.finalize()
}

/// Derive the per-lane ordering facts a `LaneSummary` does not carry: the most
/// recent session activity, whether the lane is quiet, and whether it is pinned.
func workLaneOrderInputs(
  lanes: [LaneSummary],
  sessions: [TerminalSessionSummary],
  chatSummaries: [String: AgentChatSessionSummary],
  archivedSessionIds: Set<String>,
  pinnedLaneIds: LanePins,
  now: Date = Date()
) -> [String: WorkLaneOrderInput] {
  var latestByLaneId: [String: Date] = [:]
  for session in sessions {
    guard let activity = workParsedDate(
      workSessionActivityTimestamp(session: session, summary: chatSummaries[session.id])
    ) else { continue }
    if let current = latestByLaneId[session.laneId], current >= activity { continue }
    latestByLaneId[session.laneId] = activity
  }

  var inputs: [String: WorkLaneOrderInput] = [:]
  inputs.reserveCapacity(lanes.count)
  for lane in lanes {
    inputs[lane.id] = WorkLaneOrderInput(
      lane: lane,
      lastActivityAt: latestByLaneId[lane.id],
      quiet: workLaneSessionsAreQuiet(
        laneId: lane.id,
        sessions: sessions,
        chatSummaries: chatSummaries,
        archivedSessionIds: archivedSessionIds,
        now: now
      ),
      pinned: pinnedLaneIds.contains(lane.id)
    )
  }
  return inputs
}

/// Per-lane inputs to the singleton rule. Counts TOP-LEVEL rows that stay in
/// the lane only, over the unfiltered roster: a chat with terminal children or
/// nested subagents is one unit, and a row the by-lane list lifts onto the
/// Snoozed or Settled shelf (`workQuietShelf`) is not in the lane at all. So a
/// lane with one live row and three settled ones is a singleton.
func workHeaderlessLaneInputs(
  lanes: [LaneSummary],
  sessions: [TerminalSessionSummary],
  pinnedLaneIds: LanePins,
  chatSummaries: [String: AgentChatSessionSummary],
  archivedSessionIds: Set<String> = [],
  nesting: WorkSpawnNestingIndex? = nil,
  now: Date
) -> [WorkHeaderlessLaneInput] {
  let rosterById = Dictionary(sessions.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
  let resolvedNesting = nesting ?? workIndexNestedSubagents(
    sessions: sessions,
    chatSummaries: chatSummaries,
    archivedSessionIds: archivedSessionIds,
    now: now,
    visibleParentIds: Set(rosterById.keys)
  )
  var topLevelByLaneId: [String: Int] = [:]
  for session in sessions {
    if !workIsTopLevelWorkSession(
      session: session,
      rosterById: rosterById,
      nesting: resolvedNesting,
      chatSummaries: chatSummaries,
      now: now
    ) {
      continue
    }
    if workQuietShelf(
      for: session,
      summary: chatSummaries[session.id],
      archived: archivedSessionIds.contains(session.id),
      keepsSettledInLane: pinnedLaneIds.contains(session.laneId),
      now: now
    ) != nil {
      continue
    }
    topLevelByLaneId[session.laneId, default: 0] += 1
  }
  return lanes.map { lane in
    WorkHeaderlessLaneInput(
      laneId: lane.id,
      topLevelSessionCount: topLevelByLaneId[lane.id] ?? 0,
      pinned: pinnedLaneIds.contains(lane.id)
    )
  }
}

/// Group session list by the user's chosen organization. Empty groups are filtered out.
///
/// Every list closes with the same quiet zone: a **Snoozed** shelf above a
/// **Settled** shelf, both collapsed until explicitly opened. By-lane included:
/// a settled row is finished work, so on a phone it belongs in one shelf the
/// user opens deliberately, not inline under whichever lane happened to hold it,
/// and a headerless lane would have no header to fold it behind. The shelf row
/// carries the lane chip, so nothing is lost. A pinned lane keeps its settled
/// rows: the pin says "keep this where I can see it", and a pinned lane always
/// has a header, whose quiet fold collapses an all-settled lane to one line.
///
/// Snooze is applied here as a visibility overlay on top of whichever
/// organization is active: snoozed rows are lifted out of every other section
/// into a single quiet "Snoozed" tail. Their canonical phase is untouched —
/// this only decides where the list files them. Expiry is derived from the
/// clock (`isSessionSnoozed`), so there is no timer or scheduler on iOS either.
///
/// The one exception is the shared FILING rule (`isFiledAsSnoozed`): a row whose
/// canonical phase is `needsYou` stays in its normal section even while snoozed.
/// Snooze must yield to a session actually blocked on the user, otherwise an
/// "Until I'm asked" snooze (~100 years) hides a tracked CLI row that hit a
/// permission prompt forever — nothing wakes it, because its needs-input state
/// is derived and no early-wake event exists for it.
func workSessionGroups(
  organization: WorkSessionOrganization,
  sessions: [TerminalSessionSummary],
  quietReferenceSessions: [TerminalSessionSummary]? = nil,
  chatSummaries: [String: AgentChatSessionSummary],
  archivedSessionIds: Set<String>,
  orderedLanes: [LaneSummary],
  archivedLanes: [LaneSummary] = [],
  deletingLaneIds: Set<String> = [],
  headerlessLaneIds: Set<String> = [],
  /// Lane → PR-derived wait, from `workLaneWaitingReasonByLaneId`. Only
  /// by-status reads it — it is what its Waiting section is, and it is the same
  /// map the Waiting chip filters with.
  laneWaitingReasonByLaneId: [String: WorkBoardWaitingReason] = [:],
  busySubagentParentIds: Set<String> = [],
  nestedChildIds: Set<String> = [],
  /// Unfiltered nested child ids (subagents + filed shells) for `focusRoster`
  /// so searching for a nested subagent inside a folded lane never flips
  /// `holdsOut` and teleports the lane out of Working mid-search.
  focusNestedChildIds: Set<String>? = nil,
  /// By-lane only: lanes whose live rows are all busy (or done and left since
  /// they finished) move under a collapsed Working shelf. See `workLaneFoldsIntoWorking`.
  foldBusyLanes: Bool = false,
  seenAtBySessionId: [String: Date] = [:],
  pinnedLaneIds: LanePins = [],
  workStreamGroups: [WorkStreamGroupBucket] = [],
  now: Date = Date()
) -> [WorkSessionGroup] {
  // The quiet zone is a shelf pair built for every organization; see
  // `workQuietShelf` for which rows it takes.
  var snoozed: [TerminalSessionSummary] = []
  var settled: [TerminalSessionSummary] = []
  var awake: [TerminalSessionSummary] = []
  for session in sessions {
    if nestedChildIds.contains(session.id) { continue }
    switch workQuietShelf(
      for: session,
      summary: chatSummaries[session.id],
      archived: archivedSessionIds.contains(session.id),
      keepsSettledInLane: organization == .byLane && pinnedLaneIds.contains(session.laneId),
      now: now
    ) {
    case .snoozed: snoozed.append(session)
    case .settled: settled.append(session)
    case nil: awake.append(session)
    }
  }

  var groups: [WorkSessionGroup]
  switch organization {
  case .byStatus:
    groups = workSessionGroupsByStatus(
      sessions: awake,
      chatSummaries: chatSummaries,
      archivedSessionIds: archivedSessionIds,
      laneWaitingReasonByLaneId: laneWaitingReasonByLaneId,
      busySubagentParentIds: busySubagentParentIds,
      now: now
    )
  case .byLane:
    // Focus is read from the UNFILTERED roster, like quietness: a lane must not
    // change shelves while the user types in search. A finished nested row
    // (attached shell, subagent) cannot hold its lane out — nobody opens a
    // helper to mark it seen — but a nested row asking for input still can.
    // Neither can a finished helper while the agent that launched it is busy
    // in the same lane, so rows are counted per lane (`workLaneCountedFocus`).
    let focusRoster = quietReferenceSessions ?? sessions
    let resolvedFocusNestedChildIds = focusNestedChildIds ?? nestedChildIds
    var rosterByLaneId: [String: [WorkLaneRosterRow]] = [:]
    for session in focusRoster {
      rosterByLaneId[session.laneId, default: []].append(WorkLaneRosterRow(
        session: session,
        summary: chatSummaries[session.id],
        archived: archivedSessionIds.contains(session.id),
        seen: workIsRowSeen(session: session, seenAt: seenAtBySessionId[session.id]),
        busySubagentParent: busySubagentParentIds.contains(session.id),
        nestedChild: resolvedFocusNestedChildIds.contains(session.id)
      ))
    }
    var focusRowsByLaneId: [String: [WorkRowFocus?]] = [:]
    for (laneId, roster) in rosterByLaneId {
      focusRowsByLaneId[laneId] = workLaneCountedFocus(roster, now: now)
    }
    let laneGroups = workSessionGroupsByLane(
      sessions: awake,
      orderedLanes: orderedLanes,
      deletingLaneIds: deletingLaneIds,
      headerlessLaneIds: headerlessLaneIds,
      archivedLanes: archivedLanes
    ).map { group in
      var group = group
      // A pinned lane opts out of the quiet treatment, as on desktop.
      let pinned = group.laneId.map { pinnedLaneIds.contains($0) } ?? false
      group.isQuiet = !pinned && workLaneGroupIsQuiet(
        group,
        referenceSessions: quietReferenceSessions,
        chatSummaries: chatSummaries,
        archivedSessionIds: archivedSessionIds,
        now: now
      )
      // A quiet lane folds behind its thin collapsed header rather than
      // rendering expanded as a headerless singleton card.
      if group.isQuiet {
        group.isHeaderless = false
      }
      if let laneId = group.laneId, !group.isOrphaned {
        let rows = focusRowsByLaneId[laneId] ?? []
        group.laneStatus = workRollUpLaneFocus(rows)
        group.inWorkingShelf = foldBusyLanes
          && !group.isQuiet
          && !pinnedLaneIds.contains(laneId)
          && workLaneFoldsIntoWorking(rows)
      }
      return group
    }
    // The Working shelf sits after every lane still in the inbox and above the
    // quiet zone: this work is live, just not waiting on you.
    let folded = laneGroups.filter(\.inWorkingShelf)
    let workingWorkGroups = workStreamGroups.filter { $0.shelf == .working }
    let workingWorkGroupCount = workingWorkGroups.reduce(0) { $0 + $1.displayCount }
    let foldedTopLevelCount = folded.reduce(0) { total, group in
      total + group.sessions.filter { !nestedChildIds.contains($0.id) }.count
    }
    let workingDoneCount = folded.reduce(0) { total, group in
      guard let laneId = group.laneId else { return total }
      return total + workCountDoneAgentSessions(
        visibleSessions: group.sessions,
        roster: rosterByLaneId[laneId] ?? [],
        focusRows: focusRowsByLaneId[laneId] ?? [],
        nestedChildIds: nestedChildIds
      )
    } + workingWorkGroups.reduce(0) { $0 + $1.doneCount }
    groups = laneGroups.filter { !$0.inWorkingShelf }
    if !folded.isEmpty || !workingWorkGroups.isEmpty {
      groups.append(WorkSessionGroup(
        id: workWorkingSectionId,
        label: "Working",
        icon: .working,
        tint: ADEColor.info,
        // No rows of its own: its Workstream Groups and lanes follow it as
        // their own sections, so each keeps its header and nothing renders twice.
        sessions: [],
        isQuiet: true,
        isShelf: true,
        shelfDetail: workingDoneCount > 0 ? "\(workingDoneCount) done" : nil,
        countOverride: foldedTopLevelCount + workingWorkGroupCount
      ))
      groups.append(contentsOf: folded)
    }
  case .byTime:
    groups = workSessionGroupsByTime(sessions: awake)
  }

  // The quiet zone closes every list: Snoozed above Settled, both collapsed
  // until explicitly opened. Ordering matters — snoozed work is dated (it comes
  // back), settled work is finished, so the shelf nearer the live rows is the
  // one that will re-enter them.
  let snoozedWorkGroups = organization == .byLane
    ? workStreamGroups.filter { $0.shelf == .snoozed }
    : []
  let snoozedWorkGroupCount = snoozedWorkGroups.reduce(0) { $0 + $1.displayCount }
  if !snoozed.isEmpty || !snoozedWorkGroups.isEmpty {
    // Neutral, with a moon: blue is Working's colour, and a blue dot here read
    // as "running". The detail says when the first of these comes back.
    groups.append(WorkSessionGroup(
      id: workSnoozedSectionId,
      label: "Snoozed",
      icon: .snoozed,
      tint: ADEColor.textSecondary,
      sessions: snoozed,
      isQuiet: true,
      isShelf: true,
      shelfDetail: workSnoozedShelfDetail(
        snoozed + snoozedWorkGroups.flatMap(\.snoozedMembers),
        now: now
      ),
      countOverride: snoozedWorkGroups.isEmpty ? nil : snoozed.count + snoozedWorkGroupCount
    ))
  }
  let settledWorkGroups = organization == .byLane
    ? workStreamGroups.filter { $0.shelf == .settled }
    : []
  let settledWorkGroupCount = settledWorkGroups.reduce(0) { $0 + $1.displayCount }
  if !settled.isEmpty || !settledWorkGroups.isEmpty {
    groups.append(WorkSessionGroup(
      id: workSettledSectionId,
      label: "Settled",
      icon: .settled,
      tint: ADEColor.textMuted,
      sessions: settled,
      isQuiet: true,
      isShelf: true,
      countOverride: settledWorkGroups.isEmpty ? nil : settled.count + settledWorkGroupCount
    ))
  }
  return groups
}

/// The quiet-zone shelf `workSessionGroups` lifts a row onto before the
/// organization runs, or nil when the row stays in its own section.
enum WorkQuietShelf {
  case snoozed
  case settled
}

/// Snoozed first (`isFiledAsSnoozed`, which already yields to needs you).
/// Archived is checked before settled so an archived-and-settled row keeps
/// landing in "Archived" rather than being re-filed under the settled shelf.
/// `keepsSettledInLane` is a pinned lane in by-lane: its settled rows stay.
func workQuietShelf(
  for session: TerminalSessionSummary,
  summary: AgentChatSessionSummary?,
  archived: Bool,
  keepsSettledInLane: Bool,
  now: Date
) -> WorkQuietShelf? {
  guard !archived else { return nil }
  if session.isFiledAsSnoozed(summary: summary, now: now) { return .snoozed }
  guard !keepsSettledInLane else { return nil }
  let canonical = workCanonicalSessionState(session: session, summary: summary, now: now)
  return canonical.phase == .settled ? .settled : nil
}

/// Stable id for the unmatched pending-sync chat creations section.
let workPendingSyncSectionId = "status:pending-sync"

/// Stable id for the snoozed tail so its collapse state persists like any other
/// section, independent of the active organization.
let workSnoozedSectionId = "status:snoozed"

/// Stable id for the settled shelf. Deliberately the same id the old by-status
/// "Settled" section used, so a persisted collapse entry from before the shelf
/// existed stays coherent: it said "collapsed", which is now the default anyway,
/// making it inert rather than wrong.
let workSettledSectionId = "status:settled"

private func workSessionIsQuiet(
  _ session: TerminalSessionSummary,
  summary: AgentChatSessionSummary?,
  archivedSessionIds: Set<String>,
  now: Date
) -> Bool {
  if archivedSessionIds.contains(session.id) { return true }
  if session.isFiledAsSnoozed(summary: summary, now: now) {
    return true
  }
  let canonical = workCanonicalSessionState(
    session: session,
    summary: summary,
    now: now
  )
  return canonical.phase == .settled
}

/// A lane section holding nothing but quiet work.
///
/// Archived rows count as quiet too — they are equally "not what you're working
/// on". A lane with anything running, ended-but-unsettled, or waiting on the
/// user is never quiet, which is what keeps an attention row from being folded
/// away behind a thin header. Settled and snoozed rows normally leave the lane
/// for their own shelves before grouping, so this fold catches an
/// archived-only lane. A pinned lane keeps its settled rows and is never
/// folded quiet (the caller exempts it).
func workLaneGroupIsQuiet(
  _ group: WorkSessionGroup,
  referenceSessions: [TerminalSessionSummary]? = nil,
  chatSummaries: [String: AgentChatSessionSummary],
  archivedSessionIds: Set<String>,
  now: Date
) -> Bool {
  guard let laneId = group.laneId else { return false }
  // Mirrors desktop `SessionListPane.tsx` (`hasVisibleActive`): if a filter
  // untucked a live Lead or Workstream Group child into this lane's visible
  // rows, keep the lane bright instead of dimming/compacting it as settled.
  let hasVisibleActive = group.sessions.contains { session in
    !workSessionIsQuiet(
      session,
      summary: chatSummaries[session.id],
      archivedSessionIds: archivedSessionIds,
      now: now
    )
  }
  if hasVisibleActive { return false }
  return workLaneSessionsAreQuiet(
    laneId: laneId,
    sessions: referenceSessions ?? group.sessions,
    chatSummaries: chatSummaries,
    archivedSessionIds: archivedSessionIds,
    now: now
  )
}

func workLaneSessionsAreQuiet(
  laneId: String,
  sessions: [TerminalSessionSummary],
  chatSummaries: [String: AgentChatSessionSummary],
  archivedSessionIds: Set<String>,
  now: Date
) -> Bool {
  let laneSessions = sessions.filter { $0.laneId == laneId }
  guard !laneSessions.isEmpty else { return false }
  return laneSessions.allSatisfy { session in
    workSessionIsQuiet(
      session,
      summary: chatSummaries[session.id],
      archivedSessionIds: archivedSessionIds,
      now: now
    )
  }
}

/// Pure helper backing `WorkRootListScreen.pruneStaleQuietOpenMarkers`:
/// removes stale `lane-open:` markers once a lane's ungrouped/non-Lead
/// sessions are no longer quiet, and removes `work-group-open:` markers once
/// a Workstream Group has awake work again (skipping `work-group-open:` while
/// viewing Archived, where `showingArchived` forces every bucket's `isQuiet`
/// to `false`, and skipping all by-lane marker pruning while organized
/// `.byStatus` or `.byTime`, where Workstream Group and Lead children stay in
/// `laneQuietReferenceSessions`).
func workPruneStaleQuietOpenMarkers(
  collapsedSectionIds: Set<String>,
  laneQuietReferenceSessions: [TerminalSessionSummary],
  workStreamGroups: [WorkStreamGroupBucket],
  chatSummaries: [String: AgentChatSessionSummary],
  archivedSessionIds: Set<String>,
  showingArchived: Bool,
  organization: WorkSessionOrganization = .byLane,
  now: Date = Date()
) -> (updatedIds: Set<String>, removedMarkers: Set<String>) {
  guard organization == .byLane else {
    return (collapsedSectionIds, [])
  }
  var ids = collapsedSectionIds
  var removedMarkers = Set<String>()
  for marker in ids where marker.hasPrefix("lane-open:") {
    let laneId = String(marker.dropFirst("lane-open:".count))
    guard laneQuietReferenceSessions.contains(where: { $0.laneId == laneId }) else { continue }
    if !workLaneSessionsAreQuiet(
      laneId: laneId,
      sessions: laneQuietReferenceSessions,
      chatSummaries: chatSummaries,
      archivedSessionIds: archivedSessionIds,
      now: now
    ) {
      ids.remove(marker)
      removedMarkers.insert(marker)
    }
  }
  if !showingArchived {
    let awakeGroupMarkerKeys = Set(
      workStreamGroups
        .filter { !$0.isQuiet }
        .map { workCollapseMarkerKey($0.canonicalKey) }
    )
    if !awakeGroupMarkerKeys.isEmpty {
      for marker in ids where marker.hasPrefix("work-group-open:") {
        let key = String(marker.dropFirst("work-group-open:".count))
        if awakeGroupMarkerKeys.contains(key) {
          ids.remove(marker)
          removedMarkers.insert(marker)
        }
      }
    }
  }
  return (ids, removedMarkers)
}

/// Session-only auto-expansion overlay for active search/filters.
/// Matching collapsed shelves, lanes, Workstream Groups, and in-group quiet
/// tails open transiently without mutating persisted `collapsedSectionIds`.
/// Toggling a section during an active filter records a local override for
/// that filter key only; clearing or changing the filter resets overrides
/// cleanly so re-applying the same filter expands matches fresh again.
struct WorkTransientAutoExpandState: Equatable {
  var activeFilterKey: String = ""
  var collapsedKeys: Set<String> = []

  mutating func sync(filterKey: String) {
    guard filterKey != activeFilterKey else { return }
    activeFilterKey = filterKey
    collapsedKeys.removeAll()
  }

  /// Returns `nil` when no filter is active (caller reads persisted state),
  /// `false` when auto-expanded, or `true` when explicitly collapsed by the
  /// user during the current active filter.
  func isCollapsed(_ key: String, filterKey: String) -> Bool? {
    guard !filterKey.isEmpty else { return nil }
    guard filterKey == activeFilterKey else { return false }
    return collapsedKeys.contains(key)
  }

  mutating func toggle(_ key: String, filterKey: String) {
    guard !filterKey.isEmpty else { return }
    sync(filterKey: filterKey)
    if collapsedKeys.contains(key) {
      collapsedKeys.remove(key)
    } else {
      collapsedKeys.insert(key)
    }
  }
}

/// Stable id for the Waiting section, in the `status:` family the other
/// by-status sections use so its collapse state persists the same way.
let workWaitingSectionId = "status:waiting"

/// Whether a pinned row in the Done section is lifted onto the Pinned section.
///
/// It is for the phases that always were — the run actually finished or broke —
/// and is not for the resting ones. `.ready`/`.idle`/`.settled` have never had a
/// Pinned lift, and granting them one now would move rows around for a reason
/// that has nothing to do with merging the Done and Ended headers.
private func workStatusSectionLiftsPinned(phase: CanonicalSessionPhase) -> Bool {
  switch phase {
  case .failed, .stopped, .ended: return true
  case .ready, .idle, .settled, .needsYou, .starting, .running, .stale: return false
  }
}

/// The by-status sections, which are the status CHIPS — same four buckets, same
/// four words, one derivation (`workStatusFilterPartition`) shared with
/// `workFilteredSessions`.
///
/// Every label is read from `WorkSessionStatusFilter.title`, which in turn reads
/// `ActivityBand.title`, so nothing here spells a column name of its own. The
/// header a row lands under is therefore always the chip that selected it: a
/// "Done" chip can no longer scatter its rows across headers called "Done" and
/// "Ended".
///
/// Two lifts cut across the four and are NOT chips — they are the same kind of
/// overlay as the Snoozed/Settled shelves `workSessionGroups` adds:
///
/// - **Pinned**, which pulls a pinned row out of Working or Done. Deliberately
///   the same phases it always pulled, so a pinned row does not change section
///   because of this reshuffle: resting `.ready`/`.idle`/`.settled` rows and a
///   raised hand have never been lifted, and still are not.
/// - **Archived**, checked before anything else so an archived row keeps its own
///   shelf whatever phase it preserved.
func workSessionGroupsByStatus(
  sessions: [TerminalSessionSummary],
  chatSummaries: [String: AgentChatSessionSummary],
  archivedSessionIds: Set<String>,
  /// Lane → PR-derived wait, from `workLaneWaitingReasonByLaneId`. Empty is a
  /// valid input (no PRs loaded yet): scheduled wakes and busy subagent parents
  /// can still reach Waiting. `workSessionGroups` lifts snoozed rows onto their
  /// own shelf before this section is assembled.
  laneWaitingReasonByLaneId: [String: WorkBoardWaitingReason] = [:],
  busySubagentParentIds: Set<String> = [],
  now: Date = Date()
) -> [WorkSessionGroup] {
  var needsYou: [TerminalSessionSummary] = []
  var pendingSync: [TerminalSessionSummary] = []
  var working: [TerminalSessionSummary] = []
  var waiting: [TerminalSessionSummary] = []
  var done: [TerminalSessionSummary] = []
  var pinned: [TerminalSessionSummary] = []
  var archived: [TerminalSessionSummary] = []

  for session in sessions {
    if workIsPendingChatCreationSession(session) {
      pendingSync.append(session)
      continue
    }
    if archivedSessionIds.contains(session.id) {
      archived.append(session)
      continue
    }
    // Same clock as every sibling filing path (`workSessionGroups`' shelf lift,
    // `workLaneGroupIsQuiet`, `isFiledAsSnoozed`). Reading the wall clock here
    // instead would let by-status and by-lane file the same row differently.
    let canonical = workCanonicalSessionState(
      session: session,
      summary: chatSummaries[session.id],
      now: now
    )
    // Waiting is resolved FIRST and the other three sections then exclude it —
    // the same assembly order, for the same reason, as `workFilteredSessions`.
    // A pinned row waiting on CI therefore files under Waiting rather than
    // Pinned, because the alternative is a Waiting header that does not hold
    // what the Waiting chip selects.
    //
    // In practice only `.ci` and `.review` reach here: `workSessionGroups` has
    // already lifted `.snoozed` rows onto the quiet shelf, ahead of every
    // organization.
    if workSessionWaitingReason(
      session: session,
      phase: canonical.phase,
      laneWaitingReasonByLaneId: laneWaitingReasonByLaneId,
      nextWakeAt: workEffectiveNextWakeAt(session: session, summary: chatSummaries[session.id]),
      busySubagentParentIds: busySubagentParentIds,
      now: now
    ) != nil {
      waiting.append(session)
      continue
    }
    // Switch on the CANONICAL phase, never on `workActivityPhase`: the activity
    // vocabulary folds `.ready`/`.idle` into `.completed` for badge purposes,
    // and filing rows by that collapsed view would lose the distinction between
    // "finished, unseen" and "the runtime stopped" that `.settled` needs.
    //
    // `.settled` only reaches here on a direct call: `workSessionGroups` lifts
    // settled rows onto the trailing quiet shelf first.
    switch workStatusFilterPartition(phase: canonical.phase) {
    case .needsYou:
      needsYou.append(session)
    case .working:
      if session.pinned {
        pinned.append(session)
      } else {
        working.append(session)
      }
    case .done:
      if session.pinned, workStatusSectionLiftsPinned(phase: canonical.phase) {
        pinned.append(session)
      } else {
        done.append(session)
      }
    // `workStatusFilterPartition` only ever answers with the three phase-derived
    // chips; Waiting was handled above and the other two are not phases at all.
    // Loud in debug, and quietly filed with the outcomes in release rather than
    // dropped, because a row missing from every section is invisible.
    case .all, .waiting, .archived:
      assertionFailure("workStatusFilterPartition returned a non-phase chip")
      done.append(session)
    }
  }

  var groups: [WorkSessionGroup] = []
  // Section ids are persisted collapse keys, so the three that survive keep the
  // ids they had. `status:ended` is retired into `status:done` — a saved entry
  // for it simply stops matching anything, which is inert rather than wrong,
  // the same trade `workSettledSectionId` documents.
  if !needsYou.isEmpty {
    groups.append(WorkSessionGroup(id: "status:awaiting", label: WorkSessionStatusFilter.needsYou.title, icon: .statusDot, tint: ADEColor.warning, sessions: needsYou))
  }
  if !pendingSync.isEmpty {
    groups.append(WorkSessionGroup(id: workPendingSyncSectionId, label: "Pending sync", icon: .pendingSync, tint: ADEColor.textMuted, sessions: pendingSync))
  }
  if !pinned.isEmpty {
    groups.append(WorkSessionGroup(id: "status:pinned", label: "Pinned", icon: .statusDot, tint: ADEColor.accent, sessions: pinned))
  }
  if !working.isEmpty {
    groups.append(WorkSessionGroup(id: "status:running", label: WorkSessionStatusFilter.working.title, icon: .statusDot, tint: ADEColor.info, sessions: working))
  }
  if !waiting.isEmpty {
    groups.append(WorkSessionGroup(id: workWaitingSectionId, label: WorkSessionStatusFilter.waiting.title, icon: .statusDot, tint: ADEColor.textMuted, sessions: waiting))
  }
  if !done.isEmpty {
    groups.append(WorkSessionGroup(id: "status:done", label: WorkSessionStatusFilter.done.title, icon: .statusDot, tint: ADEColor.success, sessions: done))
  }
  if !archived.isEmpty {
    groups.append(WorkSessionGroup(id: "status:archived", label: WorkSessionStatusFilter.archived.title, icon: .statusDot, tint: ADEColor.warning, sessions: archived))
  }
  return groups
}

/// Where Work files a row whose lane is not in the lane list.
///
/// The phone keeps chat rows in its own copy of the project, and a lane can
/// go while its rows stay: archived (its chats are kept on purpose), deleted
/// on a computer, or listed only by a computer this phone no longer focuses.
/// Such rows stood at the top of Work as "Orphaned sessions: <lane id>" with a
/// warning that no refresh could clear.
///
/// - A row in a lane the focused computer's roster lists (a lane no roster
///   chat uses yet, such as one holding only a shell) is filed under that
///   lane: it joins the returned lanes.
/// - A row in an archived lane is filed under that lane by name, as a
///   history-only group: the lane is returned apart, so it never becomes a
///   lane to start a chat in or act on.
/// - A row in a lane being deleted keeps its place ("Updating lane…").
/// - Any other row with no lane is left out once the focused computer's
///   roster is live (received on this connection, not the copy saved from an
///   earlier one): no computer lists its lane, so there is nothing to file it
///   under and nowhere to open it. Until then it stays, so a slow first load
///   never hides real work. Nothing is deleted, and a row whose lane comes
///   back shows again.
func workFileSessionsWithoutLane(
  sessions: [TerminalSessionSummary],
  lanes: [LaneSummary],
  rosterLanes: [LaneSummary],
  archivedLanes: [LaneSummary],
  deletingLaneIds: Set<String>,
  focusedRosterLive: Bool
) -> (sessions: [TerminalSessionSummary], lanes: [LaneSummary], archivedLanes: [LaneSummary]) {
  let knownLaneIds = Set(lanes.map(\.id))
  let rosterById = Dictionary(rosterLanes.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
  let archivedById = Dictionary(archivedLanes.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
  var addedLanes: [LaneSummary] = []
  var filedArchivedLanes: [LaneSummary] = []
  var filedLaneIds = Set<String>()
  var kept: [TerminalSessionSummary] = []
  kept.reserveCapacity(sessions.count)
  for session in sessions {
    let laneId = session.laneId
    if knownLaneIds.contains(laneId) || deletingLaneIds.contains(laneId) {
      kept.append(session)
    } else if let lane = rosterById[laneId] {
      if filedLaneIds.insert(laneId).inserted { addedLanes.append(lane) }
      kept.append(session)
    } else if let archived = archivedById[laneId] {
      if filedLaneIds.insert(laneId).inserted { filedArchivedLanes.append(archived) }
      kept.append(session)
    } else if !focusedRosterLive {
      kept.append(session)
    }
  }
  return (kept, addedLanes.isEmpty ? lanes : lanes + addedLanes, filedArchivedLanes)
}

func workSessionGroupsByLane(
  sessions: [TerminalSessionSummary],
  orderedLanes: [LaneSummary],
  deletingLaneIds: Set<String> = [],
  headerlessLaneIds: Set<String> = [],
  /// Archived lanes that still hold rows: each is a history-only group after
  /// the live lanes (`workFileSessionsWithoutLane`).
  archivedLanes: [LaneSummary] = []
) -> [WorkSessionGroup] {
  var byLaneId: [String: [TerminalSessionSummary]] = [:]
  var knownLaneIdByPlain: [String: String] = [:]
  for lane in orderedLanes + archivedLanes {
    let plain = workParseRemoteLaneId(lane.id)?.laneId ?? lane.id
    if knownLaneIdByPlain[plain] == nil {
      knownLaneIdByPlain[plain] = lane.id
    }
  }
  let knownLaneIds = Set(orderedLanes.map(\.id)).union(archivedLanes.map(\.id))
  var unmatchedPendingSessions: [TerminalSessionSummary] = []
  for session in sessions {
    if knownLaneIds.contains(session.laneId) {
      byLaneId[session.laneId, default: []].append(session)
    } else if workIsPendingChatCreationSession(session) {
      let plain = workParseRemoteLaneId(session.laneId)?.laneId ?? session.laneId
      if let matchedLaneId = knownLaneIdByPlain[plain] {
        byLaneId[matchedLaneId, default: []].append(session)
      } else {
        unmatchedPendingSessions.append(session)
      }
    } else {
      byLaneId[session.laneId, default: []].append(session)
    }
  }

  var groups: [WorkSessionGroup] = []
  for lane in orderedLanes {
    guard let list = byLaneId[lane.id], !list.isEmpty else { continue }
    groups.append(WorkSessionGroup(
      id: "lane:\(lane.id)",
      label: lane.displayName,
      icon: .laneBranch,
      tint: LaneColorPalette.displayColor(forHex: lane.color),
      sessions: list,
      laneColor: lane.color,
      laneIcon: lane.icon,
      laneEmoji: lane.emoji,
      // Derived from the unfiltered roster, so a search that narrows a busy
      // lane to one hit never collapses its header mid-keystroke. `list` may
      // still hold that row's terminal children — they render nested under it.
      isHeaderless: headerlessLaneIds.contains(lane.id)
    ))
  }
  for lane in archivedLanes {
    guard let list = byLaneId[lane.id], !list.isEmpty else { continue }
    groups.append(WorkSessionGroup(
      id: "lane:\(lane.id)",
      label: "\(lane.displayName) · Archived",
      icon: .laneBranch,
      tint: ADEColor.textMuted,
      sessions: list,
      laneColor: lane.color,
      laneIcon: lane.icon,
      laneEmoji: lane.emoji,
      isHeaderless: headerlessLaneIds.contains(lane.id)
    ))
  }
  if !unmatchedPendingSessions.isEmpty {
    groups.append(WorkSessionGroup(
      id: workPendingSyncSectionId,
      label: "Pending sync",
      icon: .pendingSync,
      tint: ADEColor.textMuted,
      sessions: unmatchedPendingSessions,
      isOrphaned: false
    ))
  }
  // Surface any sessions whose lane isn't in the ordered list (e.g., soft-deleted lanes)
  // as their own per-lane groups so users still recognize which branch each belongs to.
  func latestStartedAt(_ list: [TerminalSessionSummary]) -> Date {
    list.reduce(.distantPast) { acc, session in
      let parsed = workParsedDate(session.startedAt) ?? .distantPast
      return parsed > acc ? parsed : acc
    }
  }
  let orphanEntries = byLaneId
    .filter { laneId, list in !knownLaneIds.contains(laneId) && !list.isEmpty }
    .sorted { left, right in
      let leftLatest = latestStartedAt(left.value)
      let rightLatest = latestStartedAt(right.value)
      if leftLatest != rightLatest { return leftLatest > rightLatest }
      let leftName = workSanitizedOrphanLaneLabel(left.value.first?.laneName, fallback: left.key)
      let rightName = workSanitizedOrphanLaneLabel(right.value.first?.laneName, fallback: right.key)
      return leftName.localizedCaseInsensitiveCompare(rightName) == .orderedAscending
    }
  for (laneId, list) in orphanEntries {
    let label = deletingLaneIds.contains(laneId)
      ? "Updating lane…"
      : workSanitizedOrphanLaneLabel(list.first?.laneName, fallback: laneId)
    groups.append(WorkSessionGroup(
      id: "lane:\(laneId)",
      label: label,
      icon: .warning,
      tint: ADEColor.warning,
      sessions: list,
      isOrphaned: true
    ))
  }
  return groups
}

func workSessionGroupsByTime(sessions: [TerminalSessionSummary]) -> [WorkSessionGroup] {
  let calendar = Calendar.current
  let now = Date()
  let todayStart = calendar.startOfDay(for: now)
  let yesterdayStart = calendar.date(byAdding: .day, value: -1, to: todayStart) ?? todayStart

  var today: [TerminalSessionSummary] = []
  var yesterday: [TerminalSessionSummary] = []
  var older: [TerminalSessionSummary] = []

  for session in sessions {
    let parsed = workParsedDate(session.startedAt)
    guard let started = parsed else {
      older.append(session)
      continue
    }
    if started >= todayStart {
      today.append(session)
    } else if started >= yesterdayStart {
      yesterday.append(session)
    } else {
      older.append(session)
    }
  }

  var groups: [WorkSessionGroup] = []
  if !today.isEmpty {
    groups.append(WorkSessionGroup(id: "time:today", label: "Today", icon: .none, tint: ADEColor.textSecondary, sessions: today))
  }
  if !yesterday.isEmpty {
    groups.append(WorkSessionGroup(id: "time:yesterday", label: "Yesterday", icon: .none, tint: ADEColor.textSecondary, sessions: yesterday))
  }
  if !older.isEmpty {
    groups.append(WorkSessionGroup(id: "time:older", label: "Older", icon: .none, tint: ADEColor.textMuted, sessions: older))
  }
  return groups
}

/// Persistence helper for the comma-separated collapsed-section-ids string in `UserDefaults`.
func workParseCollapsedSectionIds(_ raw: String) -> Set<String> {
  Set(raw.split(separator: ",").map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty })
}

func workSerializeCollapsedSectionIds(_ ids: Set<String>) -> String {
  ids.sorted().joined(separator: ",")
}

/// Frames a lane deeplink for both collapse conventions: ordinary lane groups
/// open when their `lane:` marker is absent, while quiet lane groups open only
/// when their inverted `lane-open:` marker is present.
func workCollapsedSectionIdsFramingLane(_ ids: Set<String>, laneId: String) -> Set<String> {
  var framed = ids
  framed.remove("lane:\(laneId)")
  framed.insert("lane-open:\(laneId)")
  // A busy lane may be filed under the Working shelf, which renders its lanes
  // only while open. Open it too, or the scroll target is not in the list.
  framed.insert("shelf-open:\(workWorkingSectionId)")
  return framed
}

/// The quiet-zone shelf (Snoozed, then Settled) holding a row of this lane.
/// A lane whose every row was lifted onto the shelves has no section of its
/// own, so a lane deeplink lands here instead.
func workQuietShelfHoldingLane(_ groups: [WorkSessionGroup], laneId: String) -> WorkSessionGroup? {
  groups.first { group in
    (group.id == workSnoozedSectionId || group.id == workSettledSectionId)
      && group.sessions.contains { $0.laneId == laneId }
  }
}

/// Opens the Snoozed and Settled shelves for one lane deeplink, the same way
/// `workCollapsedSectionIdsFramingLane` opens the lane itself.
func workCollapsedSectionIdsOpeningQuietShelves(_ ids: Set<String>) -> Set<String> {
  ids.union(["shelf-open:\(workSnoozedSectionId)", "shelf-open:\(workSettledSectionId)"])
}

// MARK: - Scoped Work view state

/// The Work tab's per-project view state.
///
/// These used to be flat global `@AppStorage` keys, which meant one shared set
/// of filters and collapsed sections across every project *and* every host:
/// switching projects carried the previous project's filters over, and because
/// section ids are `lane:<laneId>`, one project's collapse state could silently
/// apply to another's lanes. Scoping fixes both, and makes the state survive a
/// project or machine switch instead of reading as "reset".
struct WorkProjectViewState: Codable, Equatable {
  var searchText: String = ""
  var laneFilter: String = "all"
  var statusFilter: String = WorkSessionStatusFilter.all.rawValue
  var organization: String = WorkSessionOrganization.byLane.rawValue
  var collapsedSectionIds: String = ""
  /// Machine filter ids (`workSerializeMachineFilter`). Empty means all machines.
  var machineFilter: String = ""
  /// By-lane "Fold busy lanes" (Focus). On by default, like the desktop sidebar.
  var foldBusyLanes: Bool = true
  /// Whether this record has been through the Focus-on upgrade. Records saved
  /// before it stored Focus off by default, so they turn it on once; turning
  /// Focus off after that sticks.
  var focusDefaultApplied: Bool = true

  static let empty = WorkProjectViewState()
}

extension WorkProjectViewState {
  /// Every key is optional so a record saved before a field existed still
  /// loads instead of resetting the whole view state.
  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    let focusDefaultApplied = try container.decodeIfPresent(Bool.self, forKey: .focusDefaultApplied) ?? false
    let storedFocus = try container.decodeIfPresent(Bool.self, forKey: .foldBusyLanes)
    self.init(
      searchText: try container.decodeIfPresent(String.self, forKey: .searchText) ?? "",
      laneFilter: try container.decodeIfPresent(String.self, forKey: .laneFilter) ?? "all",
      statusFilter: try container.decodeIfPresent(String.self, forKey: .statusFilter) ?? WorkSessionStatusFilter.all.rawValue,
      organization: try container.decodeIfPresent(String.self, forKey: .organization) ?? WorkSessionOrganization.byLane.rawValue,
      collapsedSectionIds: try container.decodeIfPresent(String.self, forKey: .collapsedSectionIds) ?? "",
      machineFilter: try container.decodeIfPresent(String.self, forKey: .machineFilter) ?? "",
      foldBusyLanes: focusDefaultApplied ? storedFocus ?? true : true,
      focusDefaultApplied: true
    )
  }
}

extension WorkProjectViewState {
  /// The same view after `machineKey` became the focused computer: the open
  /// project's lanes lose the computer from their ids, and in the Machine
  /// filter it is the primary one. The lanes of its other checkouts
  /// (`isLaneOfOtherCheckout`) keep naming it, as their rows do.
  func rekeyed(
    forFocusedMachine machineKey: String,
    isLaneOfOtherCheckout: (String) -> Bool
  ) -> WorkProjectViewState {
    func plain(_ laneId: String) -> String {
      guard let lane = workParseRemoteLaneId(laneId), lane.machineKey == machineKey,
            !isLaneOfOtherCheckout(laneId) else { return laneId }
      return lane.laneId
    }
    var next = self
    next.laneFilter = plain(laneFilter)
    next.collapsedSectionIds = workSerializeCollapsedSectionIds(Set(
      workParseCollapsedSectionIds(collapsedSectionIds).map { marker in
        for prefix in ["lane:", "lane-open:"] where marker.hasPrefix(prefix) {
          return prefix + plain(String(marker.dropFirst(prefix.count)))
        }
        return marker
      }
    ))
    next.machineFilter = workSerializeMachineFilter(Set(
      workParseMachineFilter(machineFilter).map { $0 == machineKey ? workPrimaryMachineFilterId : $0 }
    ))
    return next
  }
}

/// Returns the persisted base when a user takes control back from transient
/// deeplink framing. Falling back to the current state keeps ordinary,
/// non-deeplink edits unchanged.
func workViewStateRestoringUserControl(
  savedBase: WorkProjectViewState?,
  current: WorkProjectViewState
) -> WorkProjectViewState {
  savedBase ?? current
}

/// Versioned `scopeKey → WorkProjectViewState` store in the shared app group.
///
/// Scoped by host identity as well as project id: the same project id can exist
/// on two paired machines, and the user's view of each is their own. Mirrors the
/// host-scoping already used for hidden projects in `SyncService`.
enum WorkViewStateStore {
  private static let storageKey = "ade.work.viewStateByScope.v1"
  private static var defaults: UserDefaults { ADESharedContainer.defaults }

  /// `nil` when the project is unknown — callers then keep the in-memory state
  /// rather than writing it somewhere it could clobber a real project's record.
  /// `openScope`: `SyncService.openProjectScope`, for a project no computer's
  /// copy shows.
  static func scopeKey(projectId: String?, hostIdentity: String?, openScope: String? = nil) -> String? {
    let project = (projectId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    guard !project.isEmpty else { return openScope }
    let host = (hostIdentity ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    return host.isEmpty ? project : "\(host)::\(project)"
  }

  static func load(scope: String?) -> WorkProjectViewState {
    guard let scope else { return .empty }
    guard
      let map = defaults.dictionary(forKey: storageKey) as? [String: Data],
      let raw = map[scope],
      let decoded = try? JSONDecoder().decode(WorkProjectViewState.self, from: raw)
    else { return .empty }
    return decoded
  }

  static func save(_ state: WorkProjectViewState, scope: String?) {
    guard let scope, let encoded = try? JSONEncoder().encode(state) else { return }
    var map = (defaults.dictionary(forKey: storageKey) as? [String: Data]) ?? [:]
    map[scope] = encoded
    defaults.set(map, forKey: storageKey)
  }
}

/// "back 6:00 PM" / "back Tue" for the first snoozed row to wake, or nil when
/// every row waits on something other than a clock (an "Until I'm asked"
/// snooze runs ~100 years, which no time label describes honestly).
func workSnoozedShelfDetail(_ sessions: [TerminalSessionSummary], now: Date) -> String? {
  let horizon = now.addingTimeInterval(60 * 60 * 24 * 365)
  let next = sessions
    .compactMap { $0.snoozedUntil.flatMap(workParsedDate) }
    .filter { $0 > now && $0 < horizon }
    .min()
  guard let next else { return nil }
  let calendar = Calendar.current
  if calendar.isDate(next, inSameDayAs: now) {
    return "back \(next.formatted(date: .omitted, time: .shortened))"
  }
  if let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: now), to: calendar.startOfDay(for: next)).day, days < 7 {
    return days == 1 ? "back tomorrow" : "back \(next.formatted(.dateTime.weekday(.abbreviated)))"
  }
  return "back \(next.formatted(.dateTime.month(.abbreviated).day()))"
}

/// Stable id for the Working shelf. Uses the `status:` family so its collapse
/// marker (`shelf-open:status:working`) persists like the other shelves.
let workWorkingSectionId = "status:working"

/// The Leads shelf's order, as on desktop: pinned, then newest start (`startedAt`),
/// then id to break ties, so background activity never shuffles tiles around.
func workSortedLeadShelf(
  _ leads: [TerminalSessionSummary]
) -> [TerminalSessionSummary] {
  leads
    .map { lead in
      (
        lead: lead,
        startedAt: workParsedDate(lead.startedAt) ?? .distantPast
      )
    }
    .sorted { lhs, rhs in
      if lhs.lead.pinned != rhs.lead.pinned { return lhs.lead.pinned }
      if lhs.startedAt != rhs.startedAt { return lhs.startedAt > rhs.startedAt }
      return lhs.lead.id < rhs.lead.id
    }
    .map(\.lead)
}
