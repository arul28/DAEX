import SwiftUI

/// What the Workstream Group editor sheet is open for. Creating from a row
/// carries the chats that will join; editing carries the group as it is now.
enum WorkStreamGroupEditorTarget: Identifiable {
  case create(sessionIds: [String], suggestedName: String)
  case edit(group: SessionWorkGroup, sessionIds: [String], groupIds: [String])

  var id: String {
    switch self {
    case .create(let ids, _): return "create:\(ids.joined(separator: ","))"
    case .edit(let group, _, _): return "edit:\(group.id)"
    }
  }

  var sessionIds: [String] {
    switch self {
    case .create(let ids, _): return ids
    case .edit(_, let ids, _): return ids
    }
  }

  var groupIds: [String] {
    switch self {
    case .create: return []
    case .edit(_, _, let ids): return ids
    }
  }
}

/// A group waiting on its dissolve confirmation, with the chats to ungroup.
struct WorkStreamGroupDissolveTarget: Identifiable {
  let group: SessionWorkGroup
  let sessionIds: [String]
  let groupIds: [String]
  var id: String { group.id }
}

/// One Workstream Group's section header: its glyph and colour, the name, the
/// attention / working roll-up while folded, and the member count. Mirrors
/// desktop's group header (`renderWorkGroups`, `SessionListPane.tsx`) at phone
/// size, with the "…" menu holding Edit and Dissolve.
struct WorkStreamGroupSectionHeader: View {
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  let bucket: WorkStreamGroupBucket
  let collapsed: Bool
  let canEdit: Bool
  let canDissolve: Bool
  let onToggle: () -> Void
  let onEdit: () -> Void
  let onDissolve: () -> Void
  /// The Duo/iPad sessions column, whose row cards pad wider; the trailing
  /// cluster ends where the rows' status words end.
  var wide = false

  private var accent: Color { WorkGroupAppearance.color(for: bucket.group.color) }

  var body: some View {
    HStack(alignment: .center, spacing: 0) {
      Button(action: onToggle) {
        HStack(alignment: .center, spacing: WorkRootListScreen.workSectionHeaderTitleSpacing) {
          Image(systemName: collapsed ? "chevron.right" : "chevron.down")
            .font(.system(size: 9, weight: .bold))
            .foregroundStyle(accent.opacity(0.9))
            .frame(width: 10, alignment: .center)

          Text(bucket.group.name)
            .font(.caption.weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(dynamicTypeSize.isAccessibilitySize ? 2 : 1)
            .truncationMode(.tail)
            .layoutPriority(1)

          if collapsed, let detail = bucket.collapsedDetail {
            Text(detail)
              .font(.caption2.weight(.medium).monospacedDigit())
              .foregroundStyle(detailTint)
              .lineLimit(1)
              .layoutPriority(-1)
          }

          Spacer(minLength: 6)

          HStack(alignment: .center, spacing: 6) {
            WorkGroupGlyph(icon: bucket.group.icon, color: bucket.group.color, size: 12)
            countBadge
          }
        }
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel(accessibilityLabel)
      .accessibilityHint(collapsed ? "Double tap to expand." : "Double tap to collapse.")

      if canEdit || canDissolve {
        actionsMenu
      }
    }
    .padding(.leading, 4)
    .padding(.trailing, WorkSessionRow.cardHorizontalPadding(wide: wide))
    .padding(.top, 4)
    .padding(.bottom, collapsed ? 4 : 8)
  }

  /// Plain muted digits, the same as a lane header's count: no pill.
  private var countBadge: some View {
    Text("\(bucket.displayCount)")
      .font(.caption2.monospacedDigit().weight(.medium))
      .foregroundStyle(ADEColor.textMuted)
      .frame(minWidth: 14, alignment: .trailing)
      .fixedSize()
      .accessibilityHidden(true)
  }

  private var actionsMenu: some View {
    ADEMenu {
      if canEdit {
        Button(action: onEdit) {
          Label("Edit group", systemImage: "pencil")
        }
      }
      if canEdit && canDissolve {
        Divider()
      }
      if canDissolve {
        Button(role: .destructive, action: onDissolve) {
          Label("Dissolve group", systemImage: "rectangle.stack.badge.minus")
        }
      }
    } label: {
      // A bare glyph in a 44pt hit box, pinned to the box's trailing edge so it
      // lines up with the rows' trailing status. A bordered circle here was the
      // heaviest thing on the header and read as a second button style.
      Image(systemName: "ellipsis")
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(ADEColor.textMuted)
        .frame(width: 32, height: 44, alignment: .trailing)
        .contentShape(Rectangle())
    }
    .accessibilityLabel("Workstream group actions")
  }

  private var detailTint: Color {
    if bucket.needsYouCount > 0 { return ADEColor.warningText }
    if bucket.failedCount > 0 { return ADEColor.dangerText }
    if bucket.workingCount > 0 { return ADEColor.workingText }
    return ADEColor.textSecondary
  }

  private var accessibilityLabel: String {
    var parts = [bucket.group.name, "\(bucket.displayCount) chat\(bucket.displayCount == 1 ? "" : "s")"]
    if bucket.needsYouCount > 0 {
      parts.append("\(bucket.needsYouCount) need\(bucket.needsYouCount == 1 ? "s" : "") you")
    }
    if bucket.failedCount > 0 {
      parts.append("\(bucket.failedCount) failed")
    }
    if bucket.workingCount > 0 {
      parts.append("\(bucket.workingCount) working")
    }
    if bucket.doneCount > 0 && (bucket.shelf == .working || bucket.workingCount > 0) {
      parts.append("\(bucket.doneCount) done")
    }
    parts.append(collapsed ? "collapsed" : "expanded")
    return parts.joined(separator: ", ")
  }
}

/// Create or edit a Workstream Group: name, glyph and colour, with a live
/// preview of the section header it will produce. The same vocabulary as
/// desktop's dialog (`WorkGroupEditDialog` in `WorkGroupUi.tsx`).
struct WorkStreamGroupEditorSheet: View {
  @Environment(\.dismiss) private var dismiss

  let target: WorkStreamGroupEditorTarget
  let memberLabels: [String]
  let onSave: (SessionWorkGroup) -> Void

  @State private var name: String
  @State private var icon: String
  @State private var color: String

  init(
    target: WorkStreamGroupEditorTarget,
    memberLabels: [String],
    onSave: @escaping (SessionWorkGroup) -> Void
  ) {
    self.target = target
    self.memberLabels = memberLabels
    self.onSave = onSave
    switch target {
    case .create(_, let suggestedName):
      _name = State(initialValue: clampWorkGroupName(suggestedName))
      _icon = State(initialValue: WorkGroupAppearance.defaultIcon)
      _color = State(initialValue: WorkGroupAppearance.defaultColor)
    case .edit(let group, _, _):
      _name = State(initialValue: group.name)
      _icon = State(initialValue: normalizeWorkGroupIcon(group.icon) ?? WorkGroupAppearance.defaultIcon)
      _color = State(initialValue: normalizeWorkGroupColor(group.color) ?? WorkGroupAppearance.defaultColor)
    }
  }

  private var modeTitle: String {
    switch target {
    case .create: return "New workstream group"
    case .edit: return "Edit workstream group"
    }
  }

  private var previewGroup: SessionWorkGroup {
    SessionWorkGroup(
      id: existingGroup?.id ?? createSessionWorkGroupId(name.isEmpty ? "group" : name),
      name: normalizeWorkGroupName(name) ?? "Untitled group",
      icon: icon,
      color: color
    )
  }

  private var existingGroup: SessionWorkGroup? {
    if case .edit(let group, _, _) = target { return group }
    return nil
  }

  private var canSave: Bool {
    normalizeWorkGroupName(name) != nil
  }

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 20) {
          preview

          LaneFormSection(title: "Name") {
            LaneTextField("Group name", text: $name)
              .onChange(of: name) { _, next in
                let clamped = clampWorkGroupName(next)
                if clamped != next { name = clamped }
              }
          }

          LaneFormSection(title: "Icon") {
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 8), count: 6), spacing: 10) {
              ForEach(WorkGroupAppearance.iconKeys, id: \.self) { key in
                Button {
                  icon = key
                  ADEHaptics.light()
                } label: {
                  Image(systemName: WorkGroupAppearance.symbol(for: key))
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(icon == key ? .white : ADEColor.textSecondary)
                    .frame(maxWidth: .infinity)
                    .frame(height: 44)
                    .background(
                      icon == key ? WorkGroupAppearance.color(for: color) : ADEColor.surfaceBackground,
                      in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                    )
                    .overlay(
                      RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(icon == key ? Color.clear : ADEColor.glassBorder, lineWidth: 0.5)
                    )
                }
                .buttonStyle(.plain)
                .accessibilityLabel(key.capitalized)
                .accessibilityAddTraits(icon == key ? .isSelected : [])
              }
            }
          }

          LaneFormSection(title: "Color") {
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 6), count: 8), spacing: 8) {
              ForEach(WorkGroupAppearance.colorKeys, id: \.self) { key in
                Button {
                  color = key
                  ADEHaptics.light()
                } label: {
                  Circle()
                    .fill(WorkGroupAppearance.color(for: key))
                    .frame(width: 26, height: 26)
                    .overlay {
                      if color == key {
                        Image(systemName: "checkmark")
                          .font(.system(size: 11, weight: .bold))
                          .foregroundStyle(.white)
                      }
                    }
                    .overlay(Circle().stroke(ADEColor.glassBorder, lineWidth: 0.5))
                    .frame(maxWidth: .infinity, minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(WorkGroupAppearance.colorLabel(key))
                .accessibilityAddTraits(color == key ? .isSelected : [])
              }
            }
          }

          if !memberLabels.isEmpty {
            LaneFormSection(title: "Chats in this group") {
              ForEach(Array(memberLabels.prefix(6).enumerated()), id: \.offset) { _, label in
                HStack(spacing: 8) {
                  Image(systemName: "bubble.left")
                    .font(.system(size: 12))
                    .foregroundStyle(ADEColor.textMuted)
                    .frame(width: 16)
                  Text(label)
                    .font(.system(size: 13.5))
                    .foregroundStyle(ADEColor.textSecondary)
                    .lineLimit(1)
                  Spacer(minLength: 0)
                }
                .padding(.vertical, 2)
              }
              if memberLabels.count > 6 {
                Text("and \(memberLabels.count - 6) more")
                  .font(.caption)
                  .foregroundStyle(ADEColor.textMuted)
              }
            }
          }
        }
        .padding(16)
      }
      .adeScreenBackground()
      .adeNavigationGlass()
      .navigationTitle(modeTitle)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Cancel") { dismiss() }
        }
        ToolbarItem(placement: .confirmationAction) {
          Button("Save") {
            onSave(previewGroup)
            dismiss()
          }
          .disabled(!canSave)
          .fontWeight(.semibold)
        }
      }
    }
  }

  private var preview: some View {
    HStack(spacing: 9) {
      WorkGroupGlyph(icon: icon, color: color, size: 15)
      Text(previewGroup.name)
        .font(.headline)
        .foregroundStyle(ADEColor.textPrimary)
        .lineLimit(1)
      Spacer(minLength: 6)
      if case .edit(_, let ids, _) = target {
        // Plain muted digits, like the real header's count.
        Text("\(ids.count)")
          .font(.caption2.monospacedDigit().weight(.medium))
          .foregroundStyle(ADEColor.textMuted)
      }
    }
    .padding(14)
    .background(WorkGroupAppearance.color(for: color).opacity(0.1), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 14, style: .continuous)
        .stroke(WorkGroupAppearance.color(for: color).opacity(0.28), lineWidth: 0.75)
    )
  }
}

// MARK: - Inside a group

/// Where a cell sits inside a nested lane cluster. The lane heading is the top.
enum WorkStreamClusterPosition: Equatable {
  case top
  case middle
  case last
}

/// One cell of an expanded Workstream Group's body.
enum WorkStreamGroupItem: Identifiable {
  case row(TerminalSessionSummary, compact: Bool, showsLane: Bool, cluster: WorkStreamClusterPosition?)
  case laneHeader(laneId: String, name: String, colorHex: String?, count: Int)
  case tail(kind: WorkQuietShelf, count: Int, open: Bool)

  var id: String {
    switch self {
    case .row(let session, _, _, _): return session.id
    case .laneHeader(let laneId, _, _, _): return "lane:\(laneId)"
    case .tail(let kind, _, _): return kind == .snoozed ? "tail:snoozed" : "tail:settled"
    }
  }

  var isRow: Bool {
    if case .row = self { return true }
    return false
  }
}

/// The persisted "open" marker for a group's Snoozed or Settled tail. Tails
/// start folded, so only an explicit open is recorded.
func workStreamTailOpenMarker(_ kind: WorkQuietShelf, groupKey: String) -> String {
  let key = workCollapseMarkerKey(groupKey)
  switch kind {
  case .snoozed: return "snoozed-open:work-group:\(key)"
  case .settled: return "settled-open:work-group:\(key)"
  }
}

/// A group key made safe for the comma-joined collapse marker list
/// (`workSerializeCollapsedSectionIds`): a group named "Build, release" would
/// otherwise split into two markers and never match again.
func workCollapseMarkerKey(_ key: String) -> String {
  key
    .replacingOccurrences(of: "%", with: "%25")
    .replacingOccurrences(of: ",", with: "%2C")
}

/// A group's expanded body as one flat run of list cells, so the rail knows
/// its first and last segment across lane clusters and tails alike.
func buildWorkStreamGroupItems(
  _ bucket: WorkStreamGroupBucket,
  shownSessionIds: Set<String>,
  openMarkers: Set<String>,
  lanesById: [String: LaneSummary],
  isTailOpen: ((String) -> Bool)? = nil
) -> [WorkStreamGroupItem] {
  var items: [WorkStreamGroupItem] = []

  // Nothing awake: no tails, the quiet chats are the body (desktop's
  // `renderQuietWorkGroups`), compact like a quiet lane's rows.
  if bucket.liveMemberCount == 0 {
    for session in bucket.snoozedMembers + bucket.settledMembers where shownSessionIds.contains(session.id) {
      items.append(.row(session, compact: true, showsLane: true, cluster: nil))
    }
    return items
  }

  for cluster in bucket.laneClusters {
    let sessions = cluster.sessions.filter { shownSessionIds.contains($0.id) }
    guard !sessions.isEmpty else { continue }
    if sessions.count == 1 {
      items.append(.row(sessions[0], compact: false, showsLane: true, cluster: nil))
      continue
    }
    let lane = lanesById[cluster.laneId]
    items.append(.laneHeader(
      laneId: cluster.laneId,
      name: lane?.displayName ?? cluster.laneName,
      colorHex: lane?.color,
      count: sessions.count
    ))
    for (index, session) in sessions.enumerated() {
      items.append(.row(
        session,
        compact: false,
        showsLane: false,
        cluster: index == sessions.count - 1 ? .last : .middle
      ))
    }
  }

  for kind in [WorkQuietShelf.snoozed, .settled] {
    let members = (kind == .snoozed ? bucket.snoozedMembers : bucket.settledMembers)
      .filter { shownSessionIds.contains($0.id) }
    guard !members.isEmpty else { continue }
    let marker = workStreamTailOpenMarker(kind, groupKey: bucket.canonicalKey)
    let open = isTailOpen?(marker) ?? openMarkers.contains(marker)
    items.append(.tail(kind: kind, count: members.count, open: open))
    if open {
      for session in members {
        items.append(.row(session, compact: true, showsLane: true, cluster: nil))
      }
    }
  }
  return items
}
/// How the caller should draw one session row of a group's body.
struct WorkStreamGroupRowLayout {
  let compact: Bool
  let showsLane: Bool
  /// Hairlines only between siblings: never under a cluster's last row (the
  /// cluster's own edge ends it) or above a tail heading.
  let showsDivider: Bool
  let cluster: WorkStreamClusterPosition?
  let isFirst: Bool
  let isLast: Bool
}

/// One cell of an expanded Workstream Group, shared by the Work list and its
/// preview so the two cannot drift. The caller draws session rows (it owns
/// their actions); lane headings and the quiet tails are drawn here.
/// Goes in a `ListCell` that carries the list's row traits.
struct WorkStreamGroupItemCell<Row: View>: View {
  let item: WorkStreamGroupItem
  let groupKey: String
  let railColor: Color
  let isFirst: Bool
  let isLast: Bool
  let nextIsRow: Bool
  /// The Duo/iPad sessions column.
  let wide: Bool
  /// Flip a persisted open marker (a quiet tail's).
  let onToggleMarker: (String) -> Void
  /// How a lane's computer draws its heading: dimmed while it does not answer.
  var laneComputer: (String) -> WorkRowComputer = { _ in WorkRowComputer() }
  @ViewBuilder let row: (TerminalSessionSummary, WorkStreamGroupRowLayout) -> Row

  var body: some View {
    switch item {
    case .row(let session, let compact, let showsLane, let cluster):
      row(session, WorkStreamGroupRowLayout(
        compact: compact,
        showsLane: showsLane,
        showsDivider: nextIsRow && cluster != .last,
        cluster: cluster,
        isFirst: isFirst,
        isLast: isLast
      ))
    case .laneHeader(let laneId, let name, let colorHex, let count):
      WorkStreamLaneClusterHeader(
        name: name,
        color: LaneColorPalette.displayColor(forHex: colorHex),
        count: count,
        cardPadding: WorkSessionRow.cardHorizontalPadding(wide: wide)
      )
      .opacity(laneComputer(laneId).headerOpacity)
      .workStreamClusterSurface(.top)
      .workLaneAccentRail(
        railColor,
        gutter: WorkRootListScreen.workRailGutter(wide: wide, compact: false),
        isFirst: isFirst
      )
    case .tail(let kind, let count, let open):
      WorkStreamGroupTailHeader(kind: kind, count: count, open: open) {
        onToggleMarker(workStreamTailOpenMarker(kind, groupKey: groupKey))
      }
      // Lines up with the compact rows it opens onto.
      .workLaneAccentRail(
        railColor,
        gutter: WorkRootListScreen.workRailGutter(wide: wide, compact: true),
        isFirst: isFirst,
        isLast: isLast
      )
    }
  }
}

/// Horizontal inset of a lane cluster's contents from its recessed surface.
let workStreamClusterInset: CGFloat = 6

extension View {
  /// The recessed surface a multi-chat lane gets inside a group (desktop's
  /// `bg-fg/[0.028]` cluster): one soft rounded block across the heading and
  /// its rows, drawn a cell at a time. Nil leaves the cell untouched.
  @ViewBuilder
  func workStreamClusterSurface(_ position: WorkStreamClusterPosition?) -> some View {
    if let position {
      let radius: CGFloat = 12
      let top: CGFloat = position == .top ? radius : 0
      let bottom: CGFloat = position == .last ? radius : 0
      padding(.horizontal, workStreamClusterInset)
        .padding(.bottom, position == .last ? 4 : 0)
        .background(
          UnevenRoundedRectangle(
            topLeadingRadius: top,
            bottomLeadingRadius: bottom,
            bottomTrailingRadius: bottom,
            topTrailingRadius: top,
            style: .continuous
          )
          .fill(ADEColor.textPrimary.opacity(0.035))
        )
        .padding(.top, position == .top ? 4 : 0)
        .padding(.bottom, position == .last ? 6 : 0)
    } else {
      self
    }
  }
}

/// A multi-chat lane's heading inside a Workstream Group: the lane's branch
/// glyph in its colour, its name and how many of its chats are here. Quieter
/// than the group header above it, because it is one level down.
struct WorkStreamLaneClusterHeader: View {
  let name: String
  let color: Color
  let count: Int
  /// The row card's own horizontal padding, so the heading's glyph starts
  /// where the rows' text does.
  let cardPadding: CGFloat

  var body: some View {
    HStack(spacing: 6) {
      Image(systemName: "arrow.triangle.branch")
        .font(.system(size: 10, weight: .semibold))
        .foregroundStyle(color)
        .accessibilityHidden(true)
      Text(name)
        .font(.caption2.weight(.semibold))
        .foregroundStyle(ADEColor.textSecondary)
        .lineLimit(1)
        .truncationMode(.middle)
      Spacer(minLength: 6)
      Text("\(count)")
        .font(.caption2.monospacedDigit().weight(.medium))
        .foregroundStyle(ADEColor.textMuted)
        .accessibilityHidden(true)
    }
    .padding(.horizontal, cardPadding)
    .padding(.top, 9)
    .padding(.bottom, 1)
    .accessibilityElement(children: .combine)
    .accessibilityLabel("\(name), \(count) chats")
    .accessibilityAddTraits(.isHeader)
  }
}

/// The Snoozed or Settled fold at the bottom of a group: a muted caps label
/// and count that opens the quiet chats in place. Folded by default, like
/// desktop's quiet tails, so finished work does not push live chats apart.
struct WorkStreamGroupTailHeader: View {
  let kind: WorkQuietShelf
  let count: Int
  let open: Bool
  let onToggle: () -> Void

  private var label: String { kind == .snoozed ? "Snoozed" : "Settled" }
  private var symbol: String { kind == .snoozed ? "moon.zzz" : "checkmark.circle" }

  var body: some View {
    Button(action: onToggle) {
      HStack(spacing: 6) {
        Image(systemName: open ? "chevron.down" : "chevron.right")
          .font(.system(size: 8, weight: .bold))
          .frame(width: 10)
        Image(systemName: symbol)
          .font(.system(size: 10, weight: .medium))
        Text(label.uppercased())
          .font(.system(size: 10, weight: .semibold))
          .tracking(0.8)
        Spacer(minLength: 6)
        Text("\(count)")
          .font(.caption2.monospacedDigit().weight(.medium))
      }
      .foregroundStyle(ADEColor.textMuted.opacity(0.8))
      .padding(.horizontal, 4)
      .frame(maxWidth: .infinity, minHeight: 36, alignment: .leading)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel("\(label), \(count) chat\(count == 1 ? "" : "s")")
    .accessibilityHint(open ? "Double tap to collapse." : "Double tap to expand.")
  }
}

/// Visual boundary between shelved Workstream Groups and trailing ungrouped
/// rows inside an expanded Snoozed or Settled shelf, so ungrouped chats never
/// visually read as members of the preceding Workstream Group.
struct WorkShelfUngroupedHeader: View {
  let count: Int
  var wide = false

  var body: some View {
    HStack(spacing: 8) {
      Text("UNGROUPED")
        .font(.system(size: 10, weight: .semibold))
        .tracking(0.8)
        .foregroundStyle(ADEColor.textMuted)
      Rectangle()
        .fill(ADEColor.textMuted.opacity(0.16))
        .frame(height: 1)
        .frame(maxWidth: .infinity)
        .accessibilityHidden(true)
      if count > 0 {
        Text("\(count)")
          .font(.caption2.monospacedDigit().weight(.medium))
          .foregroundStyle(ADEColor.textMuted)
          .frame(minWidth: 14, alignment: .trailing)
          .accessibilityHidden(true)
      }
    }
    .padding(.leading, 4)
    .padding(.trailing, WorkSessionRow.cardHorizontalPadding(wide: wide))
    .padding(.top, 10)
    .padding(.bottom, 4)
    .accessibilityElement(children: .combine)
    .accessibilityLabel(count > 0 ? "Ungrouped, \(count) chat\(count == 1 ? "" : "s")" : "Ungrouped")
    .accessibilityAddTraits(.isHeader)
  }
}
