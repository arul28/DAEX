import SwiftUI

/// Desktop-shaped workspace picker for the Files tab. Mirrors the Work tab lane
/// dropdown styling without the auto-create lane row.
struct FilesWorkspacePickerDropdown: View {
  let workspaces: [FilesWorkspace]
  let lanes: [LaneSummary]
  @Binding var selectedWorkspaceId: String
  /// The open computer: its other checkouts are listed with its own lanes.
  var workspaceMachineKey: String?
  /// The other computers that are off: listed, and not to pick.
  var offlineMachineKeys: Set<String> = []
  /// The DAEX Cloud lanes while none of their computers is awake. Asked only
  /// while the sheet is open.
  var cloudLanesAtRest: () -> [FilesRemoteLane] = { [] }

  @State private var menuPresented = false
  @State private var searchQuery = ""

  private var selectedWorkspace: FilesWorkspace? {
    workspaces.first(where: { $0.id == selectedWorkspaceId })
  }

  private func matching(_ workspaces: [FilesWorkspace]) -> [FilesWorkspace] {
    let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !trimmed.isEmpty else { return workspaces }
    return workspaces.filter { workspace in
      workspace.name.lowercased().contains(trimmed)
        || filesWorkspaceSubtitle(workspace).lowercased().contains(trimmed)
        || workspace.rootPath.lowercased().contains(trimmed)
    }
  }

  var body: some View {
    Button {
      menuPresented = true
    } label: {
      triggerLabel
    }
    .buttonStyle(.plain)
    .accessibilityLabel("Select workspace")
    .accessibilityValue(selectedWorkspace?.name ?? "No workspace selected")
    // A sheet, not a popover: a popover is squeezed into whatever space is
    // left and cut the list to a few tiny rows.
    .sheet(isPresented: $menuPresented) {
      let atRest = cloudLanesAtRest()
      let atRestIds = Set(atRest.map(\.lane.id))
      FilesWorkspacePickerSheet(
        workspaces: matching(workspaces.filter { !atRestIds.contains($0.id) }),
        cloudAtRest: matching(atRest.map(\.workspace)),
        allWorkspacesEmpty: workspaces.isEmpty && atRest.isEmpty,
        lanes: lanes + atRest.map(\.lane),
        workspaceMachineKey: workspaceMachineKey,
        offlineMachineKeys: offlineMachineKeys,
        selectedWorkspaceId: selectedWorkspaceId,
        searchQuery: $searchQuery,
        onSelect: { workspaceId in
          selectedWorkspaceId = workspaceId
          menuPresented = false
          searchQuery = ""
        }
      )
      .presentationDetents([.medium, .large])
      .presentationDragIndicator(.visible)
    }
    .onChange(of: menuPresented) { _, isOpen in
      if !isOpen { searchQuery = "" }
    }
  }

  /// One compact control: the lane's mark, its name, and branch · machine
  /// under it, left-aligned like a list row; the chevrons say it is a picker.
  private var triggerLabel: some View {
    let workspace = selectedWorkspace
    let lane = workspace.flatMap { filesWorkspaceLaneSummary($0, lanes: lanes) }
    var subtitle = workspace.map(filesWorkspaceSubtitle) ?? ""
    // "Primary" over "primary" says one thing twice: the branch line only
    // shows when it adds something.
    if let workspace, subtitle.caseInsensitiveCompare(workspace.name) == .orderedSame {
      subtitle = ""
    }
    // Before the first workspace: the height it will have.
    if workspace == nil { subtitle = " " }

    return HStack(spacing: 8) {
      Group {
        if let lane {
          WorkLaneLogoMark(
            color: LaneColorPalette.displayColor(forHex: lane.color, fallback: ADEColor.textSecondary),
            laneIcon: lane.icon,
            emoji: lane.emoji,
            size: 13
          )
        } else {
          Image(systemName: workspace?.kind.lowercased() == "primary" ? "house" : "folder")
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(ADEColor.textSecondary)
        }
      }
      .frame(width: 18)

      VStack(alignment: .leading, spacing: 1) {
        Text(workspace?.name ?? "Select workspace")
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(workspace == nil ? ADEColor.textSecondary : ADEColor.textPrimary)
          .lineLimit(1)
        if !subtitle.isEmpty {
          Text(subtitle)
            .font(.caption)
            .foregroundStyle(ADEColor.textMuted)
            .lineLimit(1)
            .truncationMode(.middle)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)

      Image(systemName: "chevron.up.chevron.down")
        .font(.system(size: 11, weight: .semibold))
        .foregroundStyle(ADEColor.textMuted)
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 5)
    .frame(minHeight: 44)
    .background(ADEColor.composerBackground, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .stroke(ADEColor.glassBorder, lineWidth: 0.5)
    )
    .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
  }
}

func filesWorkspaceSubtitle(_ workspace: FilesWorkspace) -> String {
  let base = filesWorkspaceBranchLabel(workspace)
  guard let machine = workspace.machineName else { return base }
  return "\(base) · \(machine)" + (workspace.copyFolder.map { " (\($0))" } ?? "")
}

private func filesWorkspaceBranchLabel(_ workspace: FilesWorkspace) -> String {
  if let branchRef = workspace.branchRef?.trimmingCharacters(in: .whitespacesAndNewlines), !branchRef.isEmpty {
    return normalizedPrBranchName(branchRef)
  }
  if workspace.kind.lowercased() == "primary" {
    return "primary"
  }
  let leaf = (workspace.rootPath as NSString).lastPathComponent
  return leaf.isEmpty ? workspace.kind : leaf
}

func filesWorkspaceLaneSummary(_ workspace: FilesWorkspace, lanes: [LaneSummary]) -> LaneSummary? {
  guard let laneId = workspace.laneId else { return nil }
  return lanes.first(where: { $0.id == laneId })
}

/// The workspace list as a sheet on the flat base: searchable, grouped by
/// machine (this machine first), rows at normal size.
private struct FilesWorkspacePickerSheet: View {
  let workspaces: [FilesWorkspace]
  var cloudAtRest: [FilesWorkspace] = []
  let allWorkspacesEmpty: Bool
  let lanes: [LaneSummary]
  var workspaceMachineKey: String?
  var offlineMachineKeys: Set<String> = []
  let selectedWorkspaceId: String
  @Binding var searchQuery: String
  let onSelect: (String) -> Void

  private struct WorkspaceGroup: Identifiable {
    let id: String
    let title: String
    let items: [FilesWorkspace]
    /// Why its rows cannot be picked. Nil while they can.
    var unavailable: String?
    /// Said under the rows: a phone has no hover.
    var note: String?
  }

  /// Workspaces grouped by machine: this machine first, then each other
  /// machine by name, then DAEX Cloud at rest. Keyed by machine key, so two
  /// machines with one name stay apart.
  private var groups: [WorkspaceGroup] {
    var local: [FilesWorkspace] = []
    var remote: [String: (name: String, items: [FilesWorkspace])] = [:]
    for workspace in workspaces {
      guard let key = workParseRemoteLaneId(workspace.id)?.machineKey, key != workspaceMachineKey else {
        local.append(workspace)
        continue
      }
      remote[key, default: (workspace.machineName ?? "Other machine", [])].items.append(workspace)
    }
    var result: [WorkspaceGroup] = []
    if !local.isEmpty {
      let isOnly = remote.isEmpty && cloudAtRest.isEmpty
      result.append(WorkspaceGroup(id: "local", title: isOnly ? "Workspaces" : "This machine", items: local))
    }
    for (key, entry) in remote.sorted(by: { $0.value.name.localizedCaseInsensitiveCompare($1.value.name) == .orderedAscending }) {
      let isOff = offlineMachineKeys.contains(key)
      result.append(WorkspaceGroup(
        id: key,
        title: isOff ? "\(entry.name) · offline" : entry.name,
        items: entry.items,
        unavailable: isOff ? "\(entry.name) is offline" : nil
      ))
    }
    if !cloudAtRest.isEmpty {
      let note = "\(ADECloudMachine.name) lanes are asleep. A message in a lane’s chat wakes it."
      result.append(WorkspaceGroup(
        id: ADECloudMachine.id,
        title: "\(ADECloudMachine.name) · offline",
        items: cloudAtRest,
        unavailable: note,
        note: note
      ))
    }
    return result
  }

  var body: some View {
    NavigationStack {
      List {
        if workspaces.isEmpty, cloudAtRest.isEmpty {
          Text(allWorkspacesEmpty ? "No workspaces available" : "No workspaces found")
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
            .adeFlatRow()
        }
        ForEach(groups) { group in
          Section {
            ForEach(group.items) { workspace in
              row(workspace, unavailable: group.unavailable)
            }
            if let note = group.note {
              Text(note)
                .font(.footnote)
                .foregroundStyle(ADEColor.textSecondary)
                .adeFlatRow(separator: .hidden)
            }
          } header: {
            ADEFlatSectionHeader(group.title, detail: "\(group.items.count)")
          }
        }
      }
      .adeFlatList()
      .searchable(text: $searchQuery, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search workspaces")
      .navigationTitle("Workspace")
      .navigationBarTitleDisplayMode(.inline)
    }
  }

  private func row(_ workspace: FilesWorkspace, unavailable: String?) -> some View {
    let isSelected = workspace.id == selectedWorkspaceId
    // The section header names the machine, not which copy there it is.
    let subtitle = filesWorkspaceBranchLabel(workspace) + (workspace.copyFolder.map { " · \($0)" } ?? "")
    let lane = filesWorkspaceLaneSummary(workspace, lanes: lanes)
    return Button {
      onSelect(workspace.id)
    } label: {
      HStack(spacing: 12) {
        if let lane {
          WorkLaneLogoMark(
            color: LaneColorPalette.displayColor(forHex: lane.color, fallback: ADEColor.textSecondary),
            laneIcon: lane.icon,
            emoji: lane.emoji,
            size: 14
          )
          .frame(width: 22)
        } else {
          Image(systemName: workspace.kind.lowercased() == "primary" ? "house.fill" : "folder")
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(ADEColor.textSecondary)
            .frame(width: 22)
        }
        VStack(alignment: .leading, spacing: 2) {
          Text(workspace.name)
            .font(.body.weight(isSelected ? .semibold : .regular))
            .foregroundStyle(unavailable == nil ? ADEColor.textPrimary : ADEColor.textSecondary)
            .lineLimit(1)
          if !subtitle.isEmpty {
            Text(subtitle)
              .font(.adeMono(11.5))
              .foregroundStyle(ADEColor.textMuted)
              .lineLimit(1)
              .truncationMode(.middle)
          }
        }
        Spacer(minLength: 8)
        if isSelected {
          Image(systemName: "checkmark")
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(ADEColor.accent)
        }
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(unavailable != nil)
    .accessibilityHint(unavailable ?? "")
    .adeFlatRow()
  }
}

#if DEBUG
/// `-adePreviewScreen files-picker`: the workspace sheet with lanes on two machines.
struct FilesWorkspacePickerPreviewHost: View {
  @State private var query = ""
  private static let workspaces: [FilesWorkspace] = [
    FilesWorkspace(id: "s-main", kind: "primary", laneId: "s-main", name: "Primary", branchRef: "main", rootPath: "/Users/a/ADE", isReadOnlyByDefault: false),
    FilesWorkspace(id: "s-sync", kind: "worktree", laneId: "s-sync", name: "fix sync loop", branchRef: "ade/fix-sync-loop-2f81", rootPath: "/Users/a/ADE/.ade/worktrees/fix", isReadOnlyByDefault: false),
    FilesWorkspace(id: workRemoteLaneId(machineKey: "mbp", laneId: "m-main"), kind: "primary", laneId: nil, name: "Primary", branchRef: "main", rootPath: "/Users/b/ADE", isReadOnlyByDefault: false, machineName: "MacBook Pro (97)"),
    FilesWorkspace(id: workRemoteLaneId(machineKey: "mbp", laneId: "m-p4"), kind: "worktree", laneId: nil, name: "phase 4 lanes", branchRef: "ade/mobile-multi-machine-phase-4", rootPath: "/Users/b/ADE/.ade/worktrees/p4", isReadOnlyByDefault: false, machineName: "MacBook Pro (97)"),
  ]

  var body: some View {
    Color.clear.sheet(isPresented: .constant(true)) {
      FilesWorkspacePickerSheet(
        workspaces: Self.workspaces,
        allWorkspacesEmpty: false,
        lanes: [],
        selectedWorkspaceId: "s-sync",
        searchQuery: $query,
        onSelect: { _ in }
      )
      .presentationDetents([.large])
    }
  }
}
#endif
