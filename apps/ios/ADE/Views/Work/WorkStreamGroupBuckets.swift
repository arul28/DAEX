import Foundation
import SwiftUI

/// One rendered Workstream Group in the Work list: the group's display fields,
/// every chat carrying it, and the roll-up the header shows.
///
/// Built only for the by-lane list, as on desktop: a group is a cross-lane
/// answer to "what is this work about", so it sits above the lane folders the
/// same way a shelf does. Members are lifted out of their lane sections, so a
/// chat never appears twice.
struct WorkStreamGroupBucket: Identifiable, Equatable {
  /// Canonical cross-machine key (`name:<lowercased name>`), which merged
  /// same-named groups on two computers share.
  let canonicalKey: String
  let group: SessionWorkGroup
  /// Every raw group id merged into this bucket (legacy cross-machine splits).
  let groupIds: [String]
  /// Every chat carrying the group, live or quiet. Edit, dissolve and the
  /// lift out of the lane folders all act on this full set.
  let members: [TerminalSessionSummary]
  /// The awake members, clustered by lane in first-seen order: a lane with one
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
  let latestActivityAt: Date?
  /// Every member is snoozed, settled or archived, so the group can start
  /// folded like a quiet lane instead of taking over the top of the list.
  let isQuiet: Bool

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

  static func == (lhs: WorkStreamGroupBucket, rhs: WorkStreamGroupBucket) -> Bool {
    lhs.canonicalKey == rhs.canonicalKey
      && lhs.group == rhs.group
      && lhs.groupIds == rhs.groupIds
      && lhs.members.map(\.id) == rhs.members.map(\.id)
      && lhs.laneClusters == rhs.laneClusters
      && lhs.snoozedMembers.map(\.id) == rhs.snoozedMembers.map(\.id)
      && lhs.settledMembers.map(\.id) == rhs.settledMembers.map(\.id)
      && lhs.needsYouCount == rhs.needsYouCount
      && lhs.workingCount == rhs.workingCount
      && lhs.failedCount == rhs.failedCount
      && lhs.latestActivityAt == rhs.latestActivityAt
      && lhs.isQuiet == rhs.isQuiet
  }
}

/// One lane's awake chats inside a Workstream Group.
struct WorkStreamLaneCluster: Identifiable, Equatable {
  let laneId: String
  let laneName: String
  let sessions: [TerminalSessionSummary]

  var id: String { laneId }
  /// A lane with one chat here renders as a plain row carrying its lane chip;
  /// only a lane with several gets its own nested header.
  var isNested: Bool { sessions.count > 1 }

  static func == (lhs: WorkStreamLaneCluster, rhs: WorkStreamLaneCluster) -> Bool {
    lhs.laneId == rhs.laneId && lhs.laneName == rhs.laneName
      && lhs.sessions.map(\.id) == rhs.sessions.map(\.id)
  }
}

/// Collect Workstream Groups out of the visible Work roster.
///
/// Mirrors `workGroupBuckets` in desktop's `SessionListPane.tsx` at the phone's
/// scale: merge same-named groups by canonical key, keep every member, roll up
/// attention / working / failed counts, and sort by newest activity with fully
/// quiet groups after the live ones.
func buildWorkStreamGroupBuckets(
  sessions: [TerminalSessionSummary],
  chatSummaries: [String: AgentChatSessionSummary],
  archivedSessionIds: Set<String>,
  now: Date = Date()
) -> [WorkStreamGroupBucket] {
  struct Builder {
    var group: SessionWorkGroup
    var groupIds: Set<String> = []
    var members: [TerminalSessionSummary] = []
    var live: [TerminalSessionSummary] = []
    var snoozed: [TerminalSessionSummary] = []
    var settled: [TerminalSessionSummary] = []
    var needsYouCount = 0
    var workingCount = 0
    var failedCount = 0
    var latest: Date?
    var sawLiveMember = false
  }

  var byKey: [String: Builder] = [:]
  for session in sessions {
    guard let group = session.workGroup else { continue }
    let key = workGroupKey(group)
    var builder = byKey[key] ?? Builder(group: group)
    if builder.groupIds.isEmpty {
      builder.group = group
    } else if builder.group.icon == nil, group.icon != nil {
      builder.group.icon = group.icon
    }
    if builder.group.color == nil, group.color != nil {
      builder.group.color = group.color
    }
    builder.groupIds.insert(group.id)
    builder.members.append(session)

    let canonical = workCanonicalSessionState(
      session: session,
      summary: chatSummaries[session.id],
      now: now
    )
    let archived = archivedSessionIds.contains(session.id)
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
    case nil:
      // Archived rows are not awake either; they ride with the settled tail.
      if archived {
        builder.settled.append(session)
      } else {
        builder.live.append(session)
      }
    }
    if quietShelf == nil {
      builder.sawLiveMember = true
    }
    if !archived, quietShelf == nil {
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

    let activity = workParsedDate(
      workSessionActivityTimestamp(session: session, summary: chatSummaries[session.id])
    )
    if let activity, builder.latest.map({ activity > $0 }) ?? true {
      builder.latest = activity
    }
    byKey[key] = builder
  }

  return byKey.values
    .map { builder in
      WorkStreamGroupBucket(
        canonicalKey: workGroupKey(builder.group),
        group: builder.group,
        groupIds: builder.groupIds.sorted(),
        members: builder.members,
        laneClusters: workStreamLaneClusters(builder.live),
        snoozedMembers: builder.snoozed,
        settledMembers: builder.settled,
        needsYouCount: builder.needsYouCount,
        workingCount: builder.workingCount,
        failedCount: builder.failedCount,
        latestActivityAt: builder.latest,
        // A group holding any awake chat stays upstairs: folding it would hide
        // work in flight. Fully quiet groups follow the live ones, folded.
        isQuiet: !builder.sawLiveMember
      )
    }
    .sorted { lhs, rhs in
      if lhs.isQuiet != rhs.isQuiet { return !lhs.isQuiet }
      let lhsTime = lhs.latestActivityAt?.timeIntervalSince1970 ?? 0
      let rhsTime = rhs.latestActivityAt?.timeIntervalSince1970 ?? 0
      if lhsTime != rhsTime { return lhsTime > rhsTime }
      return lhs.group.name.localizedCaseInsensitiveCompare(rhs.group.name) == .orderedAscending
    }
}

/// Cluster a group's live members by lane, keeping first-seen order for both
/// the lanes and the chats inside each.
func workStreamLaneClusters(_ sessions: [TerminalSessionSummary]) -> [WorkStreamLaneCluster] {
  var order: [String] = []
  var byLane: [String: (name: String, sessions: [TerminalSessionSummary])] = [:]
  for session in sessions {
    if byLane[session.laneId] == nil {
      order.append(session.laneId)
      byLane[session.laneId] = (session.laneName, [])
    }
    byLane[session.laneId]?.sessions.append(session)
  }
  return order.compactMap { laneId in
    byLane[laneId].map { WorkStreamLaneCluster(laneId: laneId, laneName: $0.name, sessions: $0.sessions) }
  }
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

  static let colorKeys = [
    "indigo", "violet", "blue", "cyan", "emerald", "amber", "orange", "rose",
  ]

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

  static func symbol(for icon: String?) -> String {
    switch normalizeWorkGroupIcon(icon) ?? "layers" {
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
