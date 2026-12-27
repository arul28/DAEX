import Foundation
import SwiftUI

/// How the Lanes list is cut. `state` mirrors desktop's "Group by State"
/// (`LaneSidebarGroupBy` in `lanes/sidebar/laneSidebarModel.ts`): what each lane
/// needs from the person, ahead of any ordering. `list` is the flat list, the
/// primary lane first.
enum LaneListGroupBy: String, CaseIterable, Identifiable {
  case state
  case list

  var id: String { rawValue }

  var title: String {
    switch self {
    case .state: return "State"
    case .list: return "List"
    }
  }
}

/// The state buckets, in desktop's order
/// (`LANE_STATE_GROUP_ORDER`): what wants a person, what is moving, what has
/// fallen behind, what finished, what went quiet, and everything else.
enum LaneStateGroupId: String, CaseIterable, Identifiable {
  case needsYou = "needs-you"
  case active
  case behind
  case done
  case stale
  case quiet

  var id: String { rawValue }

  var title: String {
    switch self {
    case .needsYou: return "Needs you"
    case .active: return "Active"
    case .behind: return "Behind"
    case .done: return "Done"
    case .stale: return "Stale"
    case .quiet: return "Quiet"
    }
  }

  var symbol: String {
    switch self {
    case .needsYou: return "hand.raised.fill"
    case .active: return "waveform.path.ecg"
    case .behind: return "arrow.down.to.line"
    case .done: return "checkmark.circle"
    case .stale: return "clock.badge.exclamationmark"
    case .quiet: return "moon"
    }
  }

  var tint: Color {
    switch self {
    case .needsYou: return ADEColor.warning
    case .active: return ADEColor.info
    case .behind: return ADEColor.purpleAccent
    case .done: return ADEColor.success
    case .stale: return ADEColor.textMuted
    case .quiet: return ADEColor.textMuted
    }
  }

  /// Whether the group starts folded. Finished and quiet lanes do; anything
  /// wanting a person or still moving stays open.
  var startsCollapsed: Bool {
    switch self {
    case .done, .stale, .quiet: return true
    case .needsYou, .active, .behind: return false
    }
  }

  /// The persisted collapse marker. A group that starts folded records an
  /// explicit open; one that starts open records an explicit close, so a
  /// group can re-quiet on its own (the Work list's quiet-shelf rule).
  var collapseMarker: String {
    startsCollapsed ? "open:\(rawValue)" : "closed:\(rawValue)"
  }

  func isCollapsed(markers: Set<String>) -> Bool {
    startsCollapsed ? !markers.contains(collapseMarker) : markers.contains(collapseMarker)
  }

  /// The group header's "…" item, which opens the batch manage sheet for the
  /// whole group. Archive and delete happen there, behind the same
  /// confirmations as a hand-picked batch (desktop's `openBatchManage`). Nil
  /// when the group offers no bulk action.
  var bulkActionTitle: String? {
    switch self {
    case .done, .stale: return "Archive or delete all…"
    case .behind: return "Manage all…"
    case .needsYou, .active, .quiet: return nil
    }
  }
}

struct LaneStateGroupBucket: Identifiable, Equatable {
  let id: LaneStateGroupId
  let snapshots: [LaneListSnapshot]

  var displayCount: Int { snapshots.count }
}

struct LaneStateGroupingResult: Equatable {
  /// The primary lane's main checkout always sits alone on top, as desktop
  /// pins it (`pinned` in `buildLaneSidebarLayout`).
  var primary: [LaneListSnapshot]
  var groups: [LaneStateGroupBucket]
  /// The next moment a lane crosses a time window (leaves Active after two
  /// hours, or turns Stale after fourteen days) with nothing else changing.
  /// The Lanes tab regroups then; nil when no lane is near one.
  var nextBoundary: Date? = nil
}

let laneStateActiveWindow: TimeInterval = 2 * 60 * 60
let laneStateStaleAfter: TimeInterval = 14 * 24 * 60 * 60

/// Which state group a lane belongs to, or `nil` for the primary lane (drawn
/// above every group). Mirrors desktop's `classifyLaneState` with the data the
/// phone actually carries: runtime buckets and chat counts, local git status,
/// and the lane's PRs.
/// `prTag` is the PR the lane's row shows (`selectLaneTabPrTag`, which also
/// reads PRs found straight on GitHub); when present it decides Done and
/// whether an open PR keeps the lane from Stale, so the group never disagrees
/// with the row.
func classifyLaneState(
  snapshot: LaneListSnapshot,
  pullRequests: [PullRequestListItem] = [],
  prTag: LanePrTag? = nil,
  now: Date = Date()
) -> LaneStateGroupId? {
  let lane = snapshot.lane
  if lane.laneType == "primary" { return nil }

  let prs = currentBranchPullRequests(lane: lane, pullRequests: pullRequests)
  // GitHub can already know a PR merged or closed while the DAEX row still
  // says open (`selectTerminalGithubUpdate`); the row shows the terminal
  // state, so that PR no longer asks for attention here either.
  let terminalTagNumber = prTag.flatMap { $0.state == "merged" || $0.state == "closed" ? $0.githubPrNumber : nil }
  let openPrs = prs.filter {
    ($0.state == "open" || $0.state == "draft") && $0.githubPrNumber != terminalTagNumber
  }
  if laneNeedsYou(snapshot: snapshot, openPrs: openPrs) {
    return .needsYou
  }

  let running = snapshot.runtime.runningCount > 0 || snapshot.runtime.bucket == "running"
  if running || laneActivityWithin(snapshot, window: laneStateActiveWindow, now: now) {
    return .active
  }

  // Desktop's `pickPrimaryPr(prs)?.state === "merged"`: an open PR outranks an
  // older merged one, so a lane with new work in review is not Done.
  let merged = (prTag?.state ?? pickPrimaryPr(prs)?.state) == "merged"
  let tagIsOpen = prTag.map { $0.state == "open" || $0.state == "draft" } ?? false
  if lane.status.behind > 0 {
    // Rebasing finished work is never the next step, as on desktop: a merged
    // lane stays Done even when it also looks behind.
    if !merged { return .behind }
  }
  if merged { return .done }

  // Stale needs the last commit time. The phone's lane cache has no column
  // for it, so a lane read back from the cache knows only when it was made,
  // and an old lane with fresh commits would read as Stale. Unknown is Quiet.
  if openPrs.isEmpty, !tagIsOpen, lane.lastCommitAt != nil,
     !laneActivityWithin(snapshot, window: laneStateStaleAfter, now: now) {
    return .stale
  }
  return .quiet
}

/// Desktop's `laneNeedsYouReason`: a chat waiting, or an open PR with merge
/// conflicts, failing checks or changes requested.
func laneNeedsYou(
  snapshot: LaneListSnapshot,
  openPrs: [PullRequestListItem]
) -> Bool {
  snapshot.runtime.awaitingInputCount > 0
    || snapshot.runtime.bucket == "awaiting-input"
    || openPrs.contains { $0.mergeConflicts == true }
    || openPrs.contains { $0.checksStatus == "failing" }
    || openPrs.contains { $0.reviewStatus == "changes_requested" }
}

func laneActivityWithin(
  _ snapshot: LaneListSnapshot,
  window: TimeInterval,
  now: Date
) -> Bool {
  guard let latest = laneLatestActivityDate(snapshot) else { return false }
  return now.timeIntervalSince(latest) <= window
}

func laneLatestActivityDate(_ snapshot: LaneListSnapshot) -> Date? {
  var latest: Date?
  // Desktop's `laneActivityMs`: the last commit or when the lane was made.
  // Not the state snapshot's `updatedAt`, which the host bumps whenever the
  // lane falls behind, so every move on main would read as lane activity.
  for raw in [snapshot.lane.lastCommitAt, snapshot.lane.createdAt] {
    guard let raw, let date = parseLaneTimestamp(raw) else { continue }
    if latest == nil || date > latest! { latest = date }
  }
  return latest
}

/// PRs on the lane's current branch. A primary lane parked on its base branch
/// owns no PR, matching `lanePrMatchesCurrentBranch`.
func currentBranchPullRequests(
  lane: LaneSummary,
  pullRequests: [PullRequestListItem]
) -> [PullRequestListItem] {
  guard !laneIsOnBaseBranch(lane: lane) else { return [] }
  let laneBranch = normalizedPrBranchName(lane.branchRef)
  guard !laneBranch.isEmpty else { return [] }
  return pullRequests.filter { pr in
    guard pr.laneId == lane.id else { return false }
    return normalizedPrBranchName(pr.headBranch) == laneBranch
  }
}

/// Lay the lanes out for the Lanes tab. `pullRequests` is the focused
/// machine's PR list; remote machines' rows have no PR tags, so they classify
/// on runtime, git and time alone — the same inputs their row already shows.
func buildLaneStateGrouping(
  snapshots: [LaneListSnapshot],
  pullRequests: [PullRequestListItem] = [],
  prTagsByLaneId: [String: LanePrTag] = [:],
  now: Date = Date()
) -> LaneStateGroupingResult {
  var primary: [LaneListSnapshot] = []
  var byGroup: [LaneStateGroupId: [LaneListSnapshot]] = [:]
  for snapshot in snapshots {
    if let state = classifyLaneState(
      snapshot: snapshot,
      pullRequests: pullRequests,
      prTag: prTagsByLaneId[snapshot.lane.id],
      now: now
    ) {
      byGroup[state, default: []].append(snapshot)
    } else {
      primary.append(snapshot)
    }
  }
  let groups = LaneStateGroupId.allCases.compactMap { id -> LaneStateGroupBucket? in
    guard let list = byGroup[id], !list.isEmpty else { return nil }
    return LaneStateGroupBucket(id: id, snapshots: list)
  }
  return LaneStateGroupingResult(
    primary: laneListDisplayOrder(primary),
    groups: groups,
    nextBoundary: laneStateNextBoundary(snapshots: snapshots, now: now)
  )
}

/// The earliest future end of a lane's Active window, or of its fourteen days
/// before Stale (only with a known commit time, as Stale needs one).
func laneStateNextBoundary(snapshots: [LaneListSnapshot], now: Date) -> Date? {
  var next: Date?
  for snapshot in snapshots where snapshot.lane.laneType != "primary" {
    guard let latest = laneLatestActivityDate(snapshot) else { continue }
    var windows = [laneStateActiveWindow]
    if snapshot.lane.lastCommitAt != nil { windows.append(laneStateStaleAfter) }
    for window in windows {
      let boundary = latest.addingTimeInterval(window)
      if boundary > now, next.map({ boundary < $0 }) ?? true { next = boundary }
    }
  }
  return next
}

/// One state group's header on the Lanes tab: glyph, name, count, and a "…"
/// menu for what can be done to the whole group. Mirrors desktop's
/// `LaneSidebarGroupHeader` without the window-only bulk selection model.
struct LaneStateGroupSectionHeader: View {
  let bucket: LaneStateGroupBucket
  let collapsed: Bool
  let canRunLiveActions: Bool
  let onToggle: () -> Void
  /// How many of the group's lanes the open computer can manage; lanes of
  /// other computers are listed but not batch-managed from here.
  let manageableCount: Int
  /// The open computer's name.
  let machineName: String
  /// Opens the batch manage sheet for the group's local lanes.
  let onManage: () -> Void

  var body: some View {
    HStack(spacing: 6) {
      Button(action: onToggle) {
        HStack(spacing: 8) {
          Image(systemName: collapsed ? "chevron.right" : "chevron.down")
            .font(.system(size: 9, weight: .bold))
            .foregroundStyle(ADEColor.textMuted)
            .frame(width: 10)
          Image(systemName: bucket.id.symbol)
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(bucket.id.tint)
            .frame(width: 14)
          Text(bucket.id.title)
            .font(.caption.weight(.semibold))
            .foregroundStyle(bucket.id == .quiet ? ADEColor.textSecondary : ADEColor.textPrimary)
            .lineLimit(1)
          Spacer(minLength: 6)
          // Plain muted digits, like the Work list's section counts.
          Text("\(bucket.displayCount)")
            .font(.caption2.monospacedDigit().weight(.medium))
            .foregroundStyle(ADEColor.textMuted)
            .accessibilityHidden(true)
        }
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .frame(maxWidth: .infinity, minHeight: 40, alignment: .leading)
      .accessibilityLabel("\(bucket.id.title), \(bucket.displayCount) lane\(bucket.displayCount == 1 ? "" : "s")")
      .accessibilityHint(collapsed ? "Double tap to expand." : "Double tap to collapse.")

      if let bulkActionTitle = bucket.id.bulkActionTitle, manageableCount > 0 {
        ADEMenu {
          Button(action: onManage) {
            Label {
              Text(bulkActionTitle)
              // Say so when some lanes live on another computer: the sheet
              // only holds this one's.
              if manageableCount < bucket.displayCount {
                Text("\(manageableCount) of \(bucket.displayCount) are on \(machineName)")
              }
            } icon: {
              Image(systemName: "slider.horizontal.3")
            }
          }
          .disabled(!canRunLiveActions)
        } label: {
          Image(systemName: "ellipsis")
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(ADEColor.textSecondary)
            .frame(width: 32, height: 40)
            .contentShape(Rectangle())
        }
        .accessibilityLabel("\(bucket.id.title) actions")
      }
    }
    .padding(.horizontal, 2)
    .padding(.vertical, 4)
  }
}
