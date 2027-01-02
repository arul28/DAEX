import SwiftUI

// How Manage lane opens from any screen, its row of tabs, the DAEX Cloud
// computer tab, and the redesigned Delete targets card for cloud lanes.

/// One Manage lane sheet to open, from any screen (`CloudLaneActions.manageLane`).
struct LaneManageRequest: Identifiable {
  let id = UUID()
  let snapshot: LaneListSnapshot
  var siblings: [LaneListSnapshot] = []
  var tab: ManageLaneTab = .delete
  /// Its computer's tab opens the lane's work too. Off on the lane's own page.
  var showsOpenWork = true
  /// The snapshot has only what the account keeps of the lane (its name and
  /// branch): what needs more waits for the lane's own computer.
  var isPartial = false
  /// The lane's own cloud computer, as the screen that asks knows it.
  var cloudTarget: CloudLaneDeleteTarget?
  /// The lane is gone.
  var onDeleted: (@MainActor () async -> Void)?
  var onRenamed: (@MainActor () async -> Void)?
  var onChange: (@MainActor (LaneChange) -> Void)?
  var onComplete: @MainActor () async -> Void = {}
}

extension LaneManageRequest {
  /// A lane as the account's list of computers knows it.
  @MainActor
  init(cloud target: CloudLaneDeleteTarget, tab: ManageLaneTab = .delete, showsOpenWork: Bool = true, sync: SyncService) {
    let instance = sync.cloudServerInstances.first { $0.id == target.instanceId }
    let fleetKey = sync.cloudFleetKey(accountMachineKey: target.accountMachineKey ?? target.instanceId)
    var lane = RemoteRosterLane(
      id: workRemoteLaneId(machineKey: fleetKey, laneId: target.laneId),
      name: target.laneName,
      color: CloudAtRestStore.shared.lane(machineKey: target.accountMachineKey, laneId: target.laneId)?.laneColor,
      icon: nil,
      laneType: "worktree",
      branchRef: instance?.laneBranch
    ).asLaneSummary()
    lane.archivedAt = sync.accountArchivedLanes[target.laneId].map(laneArchiveStamp)
    self.init(
      snapshot: LaneListSnapshot(lane: lane, runtime: syncRemoteLaneEmptyRuntime),
      tab: tab,
      showsOpenWork: showsOpenWork,
      isPartial: true,
      cloudTarget: target,
      onDeleted: target.onDeleted
    )
  }

  /// A lane that a list shows from its saved copies.
  @MainActor
  init(savedLane lane: LaneSummary, sync: SyncService, onDeleted: (@MainActor () async -> Void)? = nil) {
    self.init(
      snapshot: LaneListSnapshot(lane: lane, runtime: syncRemoteLaneEmptyRuntime),
      isPartial: true,
      cloudTarget: cloudLaneDeleteTarget(laneId: lane.id, laneName: lane.name, sync: sync),
      onDeleted: onDeleted
    )
  }
}

extension SyncService {
  /// Manage lane for a screen that knows only the lane's id. A DAEX Cloud lane
  /// opens from the account, with no wake; any other lane's own computer is
  /// read first. Nil: that computer doesn't have it any more.
  func laneManageRequest(laneId: String, laneName: String) async throws -> LaneManageRequest? {
    if let target = cloudLaneDeleteTarget(laneId: laneId, laneName: laneName, sync: self) {
      return LaneManageRequest(cloud: target, sync: self)
    }
    if let kept = keptCloudLane(laneId) {
      return KeptCloudLane.manageRequest(kept, sync: self)
    }
    return try await manageLaneSnapshots(of: laneId).map {
      LaneManageRequest(snapshot: $0.target, siblings: $0.snapshots)
    }
  }
}

/// An account time (ms) as a lane's `archivedAt`.
func laneArchiveStamp(_ milliseconds: Double) -> String {
  ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: milliseconds / 1000))
}

// MARK: - The tabs' row

/// Tabs side by side, each as wide as its own words plus an equal share of
/// what is left: one long name stays on its line and the short ones give way.
struct ManageTabRow: Layout {
  var spacing: CGFloat = 2

  private func widths(_ subviews: Subviews) -> [CGFloat] { subviews.map { $0.sizeThatFits(.unspecified).width } }
  private func total(_ widths: [CGFloat]) -> CGFloat { widths.reduce(0, +) + spacing * CGFloat(max(0, widths.count - 1)) }

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    let least = total(widths(subviews))
    let height = subviews.map { $0.sizeThatFits(.unspecified).height }.max() ?? 0
    let offered = proposal.width.flatMap { $0.isFinite ? $0 : nil } ?? least
    return CGSize(width: max(least, offered), height: height)
  }

  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    let own = widths(subviews)
    let extra = max(0, bounds.width - total(own)) / CGFloat(max(1, own.count))
    var x = bounds.minX
    for (index, subview) in subviews.enumerated() {
      let width = own[index] + extra
      subview.place(at: CGPoint(x: x, y: bounds.minY), proposal: ProposedViewSize(width: width, height: bounds.height))
      x += width + spacing
    }
  }
}

/// The tabs of Manage lane and of Manage lanes. One that can't work now stays
/// in the row, dimmed, with the reason below.
struct LaneManageTabBar: View {
  let tabs: [ManageLaneTab]
  @Binding var active: ManageLaneTab
  var blocked: (ManageLaneTab) -> String? = { _ in nil }

  var body: some View {
    VStack(alignment: .leading, spacing: 7) {
      // The names never wrap or shrink: with less room the icon goes above its
      // name, then the tabs take two rows, then one each.
      ViewThatFits(in: .horizontal) {
        ManageTabRow { tabButtons { icon, name in HStack(spacing: 4) { icon; name } } }
        ManageTabRow { tabButtons { icon, name in VStack(spacing: 3) { icon; name } } }
        Grid(horizontalSpacing: 2, verticalSpacing: 2) {
          ForEach(Array(stride(from: 0, to: tabs.count, by: 2)), id: \.self) { row in
            GridRow {
              ForEach(tabs[row..<min(row + 2, tabs.count)]) { tab in
                tabButton(tab) { icon, name in HStack(spacing: 5) { icon; name } }
              }
            }
          }
        }
        VStack(spacing: 2) { tabButtons { icon, name in HStack(spacing: 8) { icon; name } } }
      }
      .adeKitSegmentTrack()
      ForEach(tabs.filter { blocked($0) != nil }) { tab in
        Text("\(tab.title): \(blocked(tab) ?? "").")
          .font(.caption)
          .foregroundStyle(ADEColor.textMuted)
          .fixedSize(horizontal: false, vertical: true)
          .padding(.horizontal, 4)
          .accessibilityHidden(true)
      }
    }
  }

  private func tabButtons<Label: View>(@ViewBuilder label: @escaping (AnyView, AnyView) -> Label) -> some View {
    ForEach(tabs) { tab in tabButton(tab, label: label) }
  }

  private func tabButton<Label: View>(_ tab: ManageLaneTab, @ViewBuilder label: (AnyView, AnyView) -> Label) -> some View {
    let selected = active == tab
    let reason = blocked(tab)
    return Button {
      withAnimation(.smooth(duration: 0.2)) { active = tab }
    } label: {
      label(
        AnyView(Image(systemName: tab.symbol).font(.caption2.weight(.medium)).accessibilityHidden(true)),
        AnyView(Text(tab.title).font(.caption.weight(selected ? .semibold : .medium)).lineLimit(1).fixedSize())
      )
      // The kit segmented track; Delete is an action, not a warning state.
      .foregroundStyle(selected ? ADEColor.textPrimary : ADEColor.textSecondary)
      .opacity(reason == nil ? 1 : 0.45)
      .padding(.horizontal, 5)
      .padding(.vertical, 6)
      .frame(maxWidth: .infinity, minHeight: 34, maxHeight: .infinity)
      .background {
        if selected { ADEKitSegmentThumb() }
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(reason != nil)
    .accessibilityAddTraits(selected ? .isSelected : [])
    .accessibilityHint(reason ?? "")
  }
}

// MARK: - The lane's computer

/// The lane's DAEX Cloud computer: its state, size, disk and power, the same
/// cards as on the DAEX Cloud page.
struct CloudLaneComputerTab: View {
  @StateObject private var store: CloudPaneStore
  let instanceId: String
  let showsOpenWork: Bool
  let onDeleteLane: () -> Void

  init(syncService: SyncService, instanceId: String, showsOpenWork: Bool, onDeleteLane: @escaping () -> Void) {
    _store = StateObject(wrappedValue: CloudPaneStore(syncService: syncService))
    self.instanceId = instanceId
    self.showsOpenWork = showsOpenWork
    self.onDeleteLane = onDeleteLane
  }

  #if DEBUG
  init(store: CloudPaneStore, instanceId: String, onDeleteLane: @escaping () -> Void) {
    _store = StateObject(wrappedValue: store)
    self.instanceId = instanceId
    showsOpenWork = true
    self.onDeleteLane = onDeleteLane
  }
  #endif

  var body: some View {
    CloudMachineCards(store: store, instanceId: instanceId, showsOpenWork: showsOpenWork, pops: false, onDeleteLane: onDeleteLane)
      .task { await store.load() }
  }
}

// MARK: - Cloud Delete targets (matches approved flat single-lane Delete design)

/// One non-waking snapshot read of a cloud lane's computer on sheet open.
/// The warning shown to the user and the `onlyIfRestedAt` stamp sent on both
/// tries (`saveFirst` and `"Delete without a copy"`) come from this same read.
struct CloudLaneDeleteOpenedRead: Equatable {
  let unpushed: Bool?
  let restedAt: Double?
  let asleep: Bool
  let keepsCopy: Bool
}

/// Checklist for a DAEX Cloud lane (awake, asleep, or computer-gone). Same
/// clear checkbox language as `LaneDeleteSingleTargetsView`.
struct CloudLaneDeleteTargetsView: View {
  let hasComputer: Bool
  let branchName: String
  let disabled: Bool
  @Binding var keepChats: Bool
  var offersKeepChats: Bool
  var onSwitchToArchive: (() -> Void)?

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      Text("What gets deleted")
        .font(.footnote.weight(.semibold))
        .foregroundStyle(ADEColor.textSecondary)
        .padding(.horizontal, 4)

      Text(offersKeepChats
        ? "This part always goes. Chats stay only if you tick Keep saved chats."
        : "This part always goes with the saved lane.")
        .font(.caption2)
        .foregroundStyle(ADEColor.textMuted)
        .padding(.horizontal, 4)

      VStack(spacing: 0) {
        VStack(alignment: .leading, spacing: 8) {
          HStack(alignment: .top, spacing: 11) {
            Image(systemName: hasComputer ? ADECloudMachine.symbol : "tray.full")
              .font(.system(size: 15, weight: .semibold))
              .foregroundStyle(ADEColor.textSecondary)
              .frame(width: 22, height: 22)
              .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 3) {
              Text(hasComputer ? "\(Brand.cloudName) computer & lane" : "Saved lane record & chats")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(ADEColor.textPrimary)
              Text(hasComputer
                ? "Removes the cloud computer, workspace, and saved work. Its branch stays on GitHub."
                : "Removes this lane's saved chats and saved work. Its branch stays on GitHub.")
                .font(.caption)
                .foregroundStyle(ADEColor.textMuted)
                .fixedSize(horizontal: false, vertical: true)
              if !branchName.isEmpty {
                Text(branchName)
                  .font(.caption2.monospaced())
                  .foregroundStyle(ADEColor.textSecondary)
                  .lineLimit(1)
                  .truncationMode(.middle)
              }
            }
            Spacer(minLength: 0)
          }
          HStack(spacing: 8) {
            Text("Always removed")
              .font(.caption2.weight(.medium))
              .foregroundStyle(ADEColor.textMuted)
            Spacer(minLength: 8)
            if let onSwitchToArchive {
              Button("Archive instead", action: onSwitchToArchive)
                .font(.caption.weight(.semibold))
                .foregroundStyle(ADEColor.accentText)
                .buttonStyle(.plain)
                .disabled(disabled)
            }
          }
          .padding(.leading, 33)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)

        if offersKeepChats {
          Rectangle().fill(ADEKit.rule).frame(height: 0.75)
          Button {
            guard !disabled else { return }
            keepChats.toggle()
          } label: {
            HStack(alignment: .center, spacing: 11) {
              LaneDeleteTick(on: keepChats)
                .opacity(disabled ? 0.45 : 1)
              VStack(alignment: .leading, spacing: 2) {
                Text("Keep saved chats in Work")
                  .font(.footnote.weight(.semibold))
                  .foregroundStyle(disabled ? ADEColor.textMuted : ADEColor.textPrimary)
                Text("Unticked, they are deleted with this lane.")
                  .font(.caption2)
                  .foregroundStyle(ADEColor.textMuted)
              }
              Spacer(minLength: 0)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .disabled(disabled)
          .accessibilityLabel("Keep saved chats in Work")
          .accessibilityValue(keepChats ? "On" : "Off")
        }
      }
      .adeKitCard(padding: nil)
    }
  }
}
