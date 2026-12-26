import SwiftUI

/// Synthetic lane id for the draft-composer "New lane" row. Matches desktop
/// `AUTO_CREATE_LANE_OPTION_ID`; the id keeps its old name on purpose.
let workAutoCreateLaneSentinelId = "__ade_auto_create_lane__"

/// What the "New lane" row means, under its section. Matches the desktop lane
/// menu's definition line (`describeDraftLaneRow`).
let workNewLaneDefinition = "A new branch and folder, so agents never collide."

/// Where a new lane's branch starts: "from origin/main", "from main", "from
/// main + changes". Mirrors desktop `describeAutoCreateStart`. Nil while the
/// branch is not known.
func workNewLaneStartDetail(_ snapshot: NewLaneDefaultsSnapshot) -> String? {
  let start = snapshot.defaults.start
  let source: String
  switch start.from {
  case .default: source = plainLaneStartBranch(snapshot.defaultBranch)
  case .primary: source = plainLaneStartBranch(snapshot.primaryBranch)
  case .branch: source = plainLaneStartBranch(start.branch)
  }
  guard !source.isEmpty else { return nil }
  let ref = start.on == .remote ? "origin/\(source)" : source
  return start.on == .uncommitted ? "from \(ref) + changes" : "from \(ref)"
}

/// Desktop-shaped lane picker of the pull-request wizard. Mirrors
/// `apps/desktop/src/renderer/components/terminals/LaneCombobox.tsx`: a pill
/// trigger showing lane name + branch, and a searchable dropdown with an
/// auto-create row plus color-coded lane rows.
struct WorkLanePickerDropdown: View {
  let lanes: [LaneSummary]
  @Binding var selectedLaneId: String
  var showsAutoCreateOption: Bool = true
  var emptySelectionTitle: String = "Select lane..."
  var laneSubtitle: ((LaneSummary) -> String?)? = nil
  var isLaneDisabled: ((LaneSummary) -> Bool)? = nil
  var onRefresh: (@MainActor () async -> Void)? = nil

  @State private var menuPresented = false
  @State private var searchQuery = ""
  /// The trigger's text and icons follow the text size, up to about 1.6x.
  @ScaledMetric(relativeTo: .subheadline) private var scaledText: CGFloat = 13
  private var scale: CGFloat { min(scaledText, workPillMaxTextSize) / 13 }
  private func scaled(_ size: CGFloat) -> CGFloat { (size * scale).rounded() }

  private var isAutoCreateSelected: Bool {
    selectedLaneId == workAutoCreateLaneSentinelId
  }

  private var selectedLane: LaneSummary? {
    lanes.first(where: { $0.id == selectedLaneId })
  }

  private var triggerTitle: String {
    if isAutoCreateSelected { return "New lane" }
    return selectedLane?.displayName ?? emptySelectionTitle
  }

  private var triggerBranchLabel: String? {
    guard !isAutoCreateSelected, let lane = selectedLane else { return nil }
    let label = normalizedPrBranchName(lane.branchRef)
    return label.isEmpty ? nil : label
  }

  private var triggerLaneColor: Color? {
    guard !isAutoCreateSelected, let lane = selectedLane else { return nil }
    return LaneColorPalette.displayColor(forHex: lane.color, fallback: ADEColor.textSecondary)
  }

  private var filteredLanes: [LaneSummary] {
    let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !trimmed.isEmpty else { return lanes }
    return lanes.filter { lane in
      lane.name.lowercased().contains(trimmed)
        || normalizedPrBranchName(lane.branchRef).lowercased().contains(trimmed)
    }
  }

  var body: some View {
    HStack(spacing: 8) {
      Button {
        menuPresented = true
      } label: {
        triggerLabel
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Select lane")
      .accessibilityValue(triggerTitle)
      // A sheet, not a popover: UIKit compresses a popover into whatever space
      // the keyboard and a grown composer leave behind, which clipped the lane
      // list to a few rows. A sheet owns its own space and resizes for the
      // keyboard instead.
      .sheet(isPresented: $menuPresented, onDismiss: {
        searchQuery = ""
      }) {
        WorkLanePickerMenu(
          lanes: filteredLanes,
          allLanesEmpty: lanes.isEmpty,
          selectedLaneId: selectedLaneId,
          showsAutoCreateOption: showsAutoCreateOption,
          laneSubtitle: laneSubtitle,
          isLaneDisabled: isLaneDisabled,
          searchQuery: $searchQuery,
          onSelect: { laneId in
            selectedLaneId = laneId
            menuPresented = false
            searchQuery = ""
          }
        )
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
      }

      if let onRefresh {
        Button {
          Task { await onRefresh() }
        } label: {
          Image(systemName: "arrow.clockwise")
            .font(.caption.weight(.semibold))
            .foregroundStyle(ADEColor.textSecondary)
            .frame(width: 34, height: 34)
            .background(ADEKit.surface, in: Circle())
            .overlay(Circle().strokeBorder(ADEKit.edge, lineWidth: 0.75))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Refresh lanes")
        .accessibilityHint("Reloads the lane list from your paired desktop.")
      }
    }
  }

  private var triggerLabel: some View {
    ZStack {
      centeredTriggerContent
        .padding(.horizontal, 26)
      HStack(spacing: 0) {
        Spacer(minLength: 0)
        Image(systemName: "chevron.up.chevron.down")
          .font(.system(size: scaled(10), weight: .bold))
          .foregroundStyle(ADEColor.textMuted.opacity(0.6))
          .padding(.trailing, 10)
      }
    }
    .padding(.leading, 14)
    .padding(.trailing, 4)
    .padding(.vertical, triggerBranchLabel == nil ? 10 : 9)
    .adeKitPill()
    .frame(minWidth: 180, maxWidth: 320)
  }

  @ViewBuilder
  private var centeredTriggerContent: some View {
    if let branch = triggerBranchLabel {
      VStack(spacing: 2) {
        triggerTitleRow
        HStack(spacing: 4) {
          Image(systemName: "arrow.branch")
            .font(.system(size: scaled(10), weight: .regular))
            .foregroundStyle(ADEColor.textMuted.opacity(0.55))
          Text(branch)
            .font(.system(size: scaled(11)))
            .foregroundStyle(ADEColor.textMuted.opacity(0.92))
            .lineLimit(1)
        }
      }
      .multilineTextAlignment(.center)
      .frame(maxWidth: .infinity, alignment: .center)
    } else {
      triggerTitleRow
        .frame(maxWidth: .infinity, alignment: .center)
    }
  }

  @ViewBuilder
  private var triggerTitleRow: some View {
    HStack(spacing: 6) {
      if let triggerLaneColor, !isAutoCreateSelected {
        WorkLaneLogoMark(color: triggerLaneColor, laneIcon: selectedLane?.icon, emoji: selectedLane?.emoji, size: scaled(13))
      } else if isAutoCreateSelected {
        Image(systemName: "sparkles")
          .font(.system(size: scaled(13), weight: .semibold))
          .foregroundStyle(ADEColor.textSecondary)
      }
      Text(triggerTitle)
        .font(.system(size: scaled(14), weight: .semibold))
        .foregroundStyle(ADEColor.textPrimary)
        .lineLimit(1)
    }
  }

}

/// Sheet body for the lane picker. Sized to fill its presentation container —
/// no fixed width or list height — so the keyboard can only shrink the scroll
/// area, never clip it away.
struct WorkLanePickerMenu: View {
  let lanes: [LaneSummary]
  let allLanesEmpty: Bool
  let selectedLaneId: String
  var showsAutoCreateOption: Bool = true
  var laneSubtitle: ((LaneSummary) -> String?)? = nil
  var isLaneDisabled: ((LaneSummary) -> Bool)? = nil
  @Binding var searchQuery: String
  let onSelect: (String) -> Void

  @FocusState private var searchFocused: Bool

  var body: some View {
    VStack(spacing: 12) {
      HStack(spacing: 8) {
        Image(systemName: "magnifyingglass")
          .font(.system(size: 14, weight: .regular))
          .foregroundStyle(ADEColor.textMuted)
        TextField("Search lanes", text: $searchQuery)
          .textFieldStyle(.plain)
          .font(.system(size: 15))
          .foregroundStyle(ADEColor.textPrimary)
          .focused($searchFocused)
          .submitLabel(.done)
          .autocorrectionDisabled()
          .textInputAutocapitalization(.never)
      }
      .padding(.horizontal, 12)
      .frame(height: 38)
      .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 10, style: .continuous))

      ScrollView {
        VStack(alignment: .leading, spacing: 0) {
          if showsAutoCreateOption {
            // Its own card with a footer that says what it is: there is no
            // hover on a phone to explain it.
            ADESettingsRows {
              autoCreateRow
            }
            Text(workNewLaneDefinition)
              .font(.footnote)
              .foregroundStyle(ADEColor.textSecondary)
              .padding(.horizontal, ADEKit.inset)
              .padding(.top, 6)
              .padding(.bottom, 16)
              .frame(maxWidth: .infinity, alignment: .leading)
              .accessibilityIdentifier("Work.LanePicker.NewLaneFooter")
          }
          ADESettingsRows {
            if lanes.isEmpty {
              Text(allLanesEmpty ? "No lanes available" : "No lanes found")
                .font(.system(size: 14))
                .foregroundStyle(ADEColor.textMuted)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 18)
            } else {
              ForEach(lanes) { lane in
                laneRow(lane)
              }
            }
          }
        }
        .padding(.bottom, 12)
      }
      .scrollIndicators(.hidden)
      .scrollDismissesKeyboard(.interactively)
      .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
    .padding(.horizontal, 16)
    .padding(.top, 18)
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
    .background(ADEColor.pageBackground.ignoresSafeArea())
    .onAppear {
      searchFocused = true
    }
  }

  private var autoCreateRow: some View {
    let isSelected = selectedLaneId == workAutoCreateLaneSentinelId
    return Button {
      onSelect(workAutoCreateLaneSentinelId)
    } label: {
      HStack(spacing: 10) {
        Image(systemName: "sparkles")
          .font(.system(size: 13, weight: .medium))
          .foregroundStyle(ADEColor.textSecondary)
          .frame(width: 18)
        Text("New lane")
          .font(.system(size: 15, weight: isSelected ? .semibold : .regular))
          .foregroundStyle(ADEColor.textPrimary)
        Spacer(minLength: 8)
        if isSelected {
          Image(systemName: "checkmark")
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(ADEColor.accent)
        }
      }
      .padding(.horizontal, ADEKit.inset)
      .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
    }
    .buttonStyle(ADEKitRowButtonStyle())
  }

  private func laneRow(_ lane: LaneSummary) -> some View {
    let isSelected = lane.id == selectedLaneId
    let branch = normalizedPrBranchName(lane.branchRef)
    let laneColor = LaneColorPalette.displayColor(forHex: lane.color, fallback: ADEColor.textSecondary)
    let disabled = isLaneDisabled?(lane) ?? false
    let eligibilitySubtitle = laneSubtitle?(lane)

    return Button {
      guard !disabled else { return }
      onSelect(lane.id)
    } label: {
      HStack(alignment: .top, spacing: 10) {
        WorkLaneLogoMark(color: laneColor, laneIcon: lane.icon, emoji: lane.emoji, size: 14)
          .frame(width: 18)
          .padding(.top, 2)
          .opacity(disabled ? 0.45 : 1)
        VStack(alignment: .leading, spacing: 2) {
          Text(lane.displayName)
            .font(.system(size: 15, weight: isSelected ? .semibold : .regular))
            .foregroundStyle(disabled ? ADEColor.textMuted : ADEColor.textPrimary)
            .lineLimit(1)
          if !branch.isEmpty {
            Text(branch)
              .font(.adeMono(11.5))
              .foregroundStyle(ADEColor.textMuted)
              .lineLimit(1)
              .truncationMode(.middle)
          }
          if let eligibilitySubtitle, !eligibilitySubtitle.isEmpty {
            Text(eligibilitySubtitle)
              .font(.system(size: 12.5))
              .foregroundStyle(disabled ? ADEColor.warning : ADEColor.textSecondary)
              .lineLimit(2)
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        if disabled {
          Image(systemName: "lock.fill")
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(ADEColor.warning)
            .padding(.top, 3)
        } else if isSelected {
          Image(systemName: "checkmark")
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(ADEColor.accent)
            .padding(.top, 3)
        }
      }
      .padding(.horizontal, ADEKit.inset)
      .padding(.vertical, 11)
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .buttonStyle(ADEKitRowButtonStyle(dimsWhenDisabled: false))
    .disabled(disabled)
  }
}

// MARK: - Project and lane (the left start pill's sheet)

/// One project of the sheet.
struct WorkStartPlaceProject: Identifiable, Equatable {
  let id: String
  let name: String
  var iconDataUrl: String?
  var isSelected = false
}

/// One lane of the picked project, or "New lane".
struct WorkStartPlaceLane: Identifiable {
  let id: String
  let name: String
  /// Its branch, or where a new lane starts ("from origin/main").
  var detail: String?
  var color: Color = ADEColor.textSecondary
  var icon: LaneIcon?
  var emoji: String?
  var isNew = false
  var isSelected = false

  /// `startDetail`: nil until the project's new-lane defaults are read.
  static func new(startDetail: String? = nil, isSelected: Bool) -> Self {
    Self(id: workAutoCreateLaneSentinelId, name: "New lane", detail: startDetail, isNew: true, isSelected: isSelected)
  }

  static func existing(_ lane: LaneSummary, id: String? = nil, isSelected: Bool) -> Self {
    let branch = normalizedPrBranchName(lane.branchRef)
    return Self(
      id: id ?? lane.id,
      name: lane.displayName,
      detail: branch.isEmpty ? nil : branch,
      color: LaneColorPalette.displayColor(forHex: lane.color, fallback: ADEColor.textSecondary),
      icon: lane.icon,
      emoji: lane.emoji,
      isSelected: isSelected
    )
  }
}

/// Which project, and which lane of it: one list with one search. The picked
/// project's lanes come first; a project pick stays here to show its lanes,
/// a lane pick closes the sheet.
struct WorkStartPlaceSheet: View {
  let projects: [WorkStartPlaceProject]
  let lanes: [WorkStartPlaceLane]
  var lanesLoading = false
  /// An account with no projects: the first message makes one.
  var startsNewProject = false
  let onPickProject: (String) -> Void
  let onPickLane: (String) -> Void
  /// Opens the sheet that adds a project; nil where the screen has none.
  var onOpenProject: (() -> Void)?

  @Environment(\.dismiss) private var dismiss
  @State private var query = ""
  @State private var showsAllLanes = false
  @FocusState private var searchFocused: Bool

  /// Lanes shown before "Show all", with the picked one always among them.
  private static let shortLaneCount = 3
  private static let topId = "place-top"

  private var trimmedQuery: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

  private var shownLanes: [WorkStartPlaceLane] {
    guard trimmedQuery.isEmpty else {
      return lanes.filter {
        $0.name.localizedStandardContains(trimmedQuery) || ($0.detail?.localizedStandardContains(trimmedQuery) ?? false)
      }
    }
    // One lane over the short list reads better than a row that says so.
    guard !showsAllLanes, lanes.count > Self.shortLaneCount + 1 else { return lanes }
    var short = Array(lanes.prefix(Self.shortLaneCount))
    if let picked = lanes.first(where: \.isSelected), !short.contains(where: { $0.id == picked.id }) {
      short[short.count - 1] = picked
    }
    return short
  }

  private var shownProjects: [WorkStartPlaceProject] {
    // The picked one leads: in a long list its check would be out of sight.
    guard !trimmedQuery.isEmpty else { return projects.filter(\.isSelected) + projects.filter { !$0.isSelected } }
    return projects.filter { $0.name.localizedStandardContains(trimmedQuery) }
  }

  var body: some View {
    NavigationStack {
      ScrollViewReader { scroll in
        ScrollView {
          VStack(alignment: .leading, spacing: 0) {
            if startsNewProject {
              newProjectCard
            } else {
              searchField.id(Self.topId)
              laneSection
              projectSection(scroll)
            }
          }
          .padding(.horizontal, 16)
          .padding(.top, 8)
          .padding(.bottom, 24)
          .frame(maxWidth: 560)
          .frame(maxWidth: .infinity)
        }
        .scrollIndicators(.hidden)
        .scrollDismissesKeyboard(.interactively)
      }
      .background(ADEColor.pageBackground.ignoresSafeArea())
      .navigationTitle(startsNewProject ? "Project" : "Project and lane")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .confirmationAction) {
          Button("Done") { dismiss() }
        }
      }
    }
    .presentationDetents(startsNewProject ? [.height(220)] : [.large])
    .presentationDragIndicator(.visible)
    .adeInspectable("Work.StartPlace")
  }

  private var searchField: some View {
    HStack(spacing: 8) {
      Image(systemName: "magnifyingglass")
        .font(.subheadline)
        .foregroundStyle(ADEColor.textMuted)
        .accessibilityHidden(true)
      TextField("Search projects and lanes", text: $query)
        .textFieldStyle(.plain)
        .font(.subheadline)
        .foregroundStyle(ADEColor.textPrimary)
        .submitLabel(.done)
        .focused($searchFocused)
        .autocorrectionDisabled()
        .textInputAutocapitalization(.never)
        .accessibilityIdentifier("place-search")
      if !query.isEmpty {
        Button("Clear search", systemImage: "xmark.circle.fill") { query = "" }
          .labelStyle(.iconOnly)
          .font(.subheadline)
          .foregroundStyle(ADEColor.textMuted)
          .buttonStyle(.plain)
      }
    }
    .padding(.horizontal, 12)
    .frame(minHeight: 40)
    .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
  }

  @ViewBuilder
  private var laneSection: some View {
    let shown = shownLanes
    // A search with no lane in it leaves the page to the projects.
    if lanesLoading || !shown.isEmpty {
      header("Lane")
      ADESettingsRows {
        ForEach(shown) { lane in
          Button {
            onPickLane(lane.id)
            dismiss()
          } label: {
            row(lane.name, detail: lane.detail, monoDetail: true, isSelected: lane.isSelected) {
              if lane.isNew {
                Image(systemName: "sparkles")
                  .font(.system(size: 15, weight: .medium))
                  .foregroundStyle(ADEColor.textSecondary)
              } else {
                WorkLaneLogoMark(color: lane.color, laneIcon: lane.icon, emoji: lane.emoji, size: 14)
              }
            }
          }
          .buttonStyle(ADEKitRowButtonStyle())
          // While another computer's lanes load, a listed lane can be the
          // last computer's: only a new lane is a sure pick.
          .disabled(lanesLoading && !lane.isNew)
          .accessibilityAddTraits(lane.isSelected ? .isSelected : [])
        }
        if lanesLoading {
          ProgressView()
            .controlSize(.small)
            .frame(maxWidth: .infinity, minHeight: 48)
        } else if trimmedQuery.isEmpty, shown.count < lanes.count {
          Button { showsAllLanes = true } label: {
            Text("Show all \(lanes.count - lanes.filter(\.isNew).count) lanes")
              .font(.subheadline)
              .foregroundStyle(ADEColor.accentText)
              .padding(.horizontal, ADEKit.inset)
              .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
          }
          .buttonStyle(ADEKitRowButtonStyle())
        }
      }
    }
  }

  @ViewBuilder
  private func projectSection(_ scroll: ScrollViewProxy) -> some View {
    let shown = shownProjects
    header("Project")
    if projects.isEmpty {
      VStack(spacing: 10) {
        Text("No projects yet")
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
        if let onOpenProject {
          Button("New or open project", systemImage: "plus", action: onOpenProject)
            .font(.footnote.weight(.semibold))
            .buttonStyle(.borderedProminent)
            .tint(ADEColor.accent)
            .accessibilityIdentifier("hub-composer-add-project")
        }
      }
      .frame(maxWidth: .infinity)
      .padding(12)
    } else if shown.isEmpty {
      Text("No project matches \u{201C}\(trimmedQuery)\u{201D}")
        .font(.footnote)
        .foregroundStyle(ADEColor.textSecondary)
        .padding(.horizontal, ADEKit.inset)
    } else {
      ADESettingsRows {
        ForEach(shown) { project in
          Button {
            guard !project.isSelected else { return }
            query = ""
            searchFocused = false
            showsAllLanes = false
            onPickProject(project.id)
            // Its lanes are at the top.
            withAnimation(.snappy(duration: 0.25)) { scroll.scrollTo(Self.topId, anchor: .top) }
          } label: {
            row(project.name, detail: nil, isSelected: project.isSelected) {
              HubProjectIcon(iconDataUrl: project.iconDataUrl, isActive: project.isSelected, name: project.name)
            }
          }
          .buttonStyle(ADEKitRowButtonStyle())
          .accessibilityAddTraits(project.isSelected ? .isSelected : [])
        }
      }
    }
  }

  /// The first message makes a project; the one other way in opens a project
  /// the person has.
  private var newProjectCard: some View {
    ADESettingsRows {
      Button { dismiss() } label: {
        row(hubNewProjectTitle, detail: nil, isSelected: true) {
          Image(systemName: "plus")
            .font(.system(size: 15, weight: .medium))
            .foregroundStyle(ADEColor.accentText)
        }
      }
      .buttonStyle(ADEKitRowButtonStyle())
      .accessibilityAddTraits(.isSelected)
      if let onOpenProject {
        Button(action: onOpenProject) {
          row("Open an existing project", detail: nil, isSelected: false) {
            Image(systemName: "folder")
              .font(.system(size: 15, weight: .medium))
              .foregroundStyle(ADEColor.textSecondary)
          }
        }
        .buttonStyle(ADEKitRowButtonStyle())
        .accessibilityIdentifier("hub-composer-add-project")
      }
    }
  }

  private func header(_ title: String) -> some View {
    Text(title)
      .font(.footnote.weight(.semibold))
      .foregroundStyle(ADEColor.textSecondary)
      .accessibilityAddTraits(.isHeader)
      .padding(.horizontal, ADEKit.inset)
      .padding(.top, 18)
      .padding(.bottom, 6)
  }

  private func row<Icon: View>(
    _ title: String,
    detail: String?,
    monoDetail: Bool = false,
    isSelected: Bool,
    @ViewBuilder icon: () -> Icon
  ) -> some View {
    HStack(spacing: 12) {
      icon().frame(width: 24, height: 24)
      VStack(alignment: .leading, spacing: 2) {
        Text(title)
          .font(.body.weight(isSelected ? .semibold : .regular))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
        if let detail, !detail.isEmpty {
          Text(detail)
            .font(monoDetail ? .adeMono(11.5) : .footnote)
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(1)
            .truncationMode(.middle)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      Image(systemName: "checkmark")
        .font(.system(size: 15, weight: .semibold))
        .foregroundStyle(ADEColor.accentText)
        .opacity(isSelected ? 1 : 0)
        .accessibilityHidden(true)
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 8)
    .frame(minHeight: 48)
  }
}
