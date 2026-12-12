import SwiftUI

/// What the Workstream Group editor sheet is open for. Creating from a row
/// carries the chats that will join; editing carries the group as it is now.
enum WorkStreamGroupEditorTarget: Identifiable {
  case create(sessionIds: [String], suggestedName: String)
  case edit(group: SessionWorkGroup, memberCount: Int, sessionIds: [String], groupIds: [String])

  var id: String {
    switch self {
    case .create(let ids, _): return "create:\(ids.joined(separator: ","))"
    case .edit(let group, _, _, _): return "edit:\(group.id)"
    }
  }

  var sessionIds: [String] {
    switch self {
    case .create(let ids, _): return ids
    case .edit(_, _, let ids, _): return ids
    }
  }

  var groupIds: [String] {
    switch self {
    case .create: return []
    case .edit(_, _, _, let ids): return ids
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
  /// The Duo/iPad sessions column, whose row cards pad 10pt instead of 4pt;
  /// the trailing cluster ends where the rows' status words end.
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
    .padding(.trailing, wide ? 10 : 4)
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
    if bucket.needsYouCount > 0 { return ADEColor.warning }
    if bucket.failedCount > 0 { return ADEColor.danger }
    return ADEColor.info
  }

  private var accessibilityLabel: String {
    var parts = [bucket.group.name, "\(bucket.displayCount) chat\(bucket.displayCount == 1 ? "" : "s")"]
    if bucket.needsYouCount > 0 {
      parts.append("\(bucket.needsYouCount) need\(bucket.needsYouCount == 1 ? "s" : "") you")
    } else if bucket.failedCount > 0 {
      parts.append("\(bucket.failedCount) failed")
    } else if bucket.workingCount > 0 {
      parts.append("\(bucket.workingCount) working")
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
      _name = State(initialValue: String(suggestedName.prefix(80)))
      _icon = State(initialValue: "layers")
      _color = State(initialValue: "indigo")
    case .edit(let group, _, _, _):
      _name = State(initialValue: group.name)
      _icon = State(initialValue: normalizeWorkGroupIcon(group.icon) ?? "layers")
      _color = State(initialValue: normalizeWorkGroupColor(group.color) ?? "indigo")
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
    if case .edit(let group, _, _, _) = target { return group }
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
                if next.count > 80 { name = String(next.prefix(80)) }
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
      if case .edit(_, let count, _, _) = target {
        Text("\(count)")
          .font(.caption2.monospacedDigit().weight(.semibold))
          .foregroundStyle(ADEColor.textSecondary)
          .padding(.horizontal, 7)
          .padding(.vertical, 2.5)
          .background(ADEColor.surfaceBackground.opacity(0.75), in: Capsule())
          .overlay(
            Capsule()
              .strokeBorder(ADEColor.glassBorder, lineWidth: 0.5)
          )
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
