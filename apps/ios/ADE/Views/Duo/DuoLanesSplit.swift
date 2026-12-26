import SwiftUI
import UIKit

// MARK: - Lanes

extension LanesTabView {
  /// The Lanes tab on the Duo's inner display (and an iPad): the lane list
  /// beside ONE detail column for the selected lane (a header over Overview |
  /// Git). Book-folded the list is the left page and the detail the right;
  /// held portrait the list folds behind the detail's sidebar toggle.
  @ViewBuilder
  var duoLanesSplitBody: some View {
    DuoSplitScaffold(
      preferredListWidth: 344,
      minimumDetailWidth: 420,
      adaptive: true,
      selection: openLaneId
    ) { _ in
      duoLanesListColumn
    } detail: {
      duoLaneDetailColumn
        .duoReplacesStack(openLaneId)
    }
    .adeScreenBackground()
  }

  /// The lane list in its own stack, the split's left column.
  var duoLanesListColumn: some View {
    NavigationStack {
      lanesListContent
        // The column ends at the seam: the trailing inset iOS reports here is
        // the edge bar's, not this column's.
        .duoLeadingColumnContent()
    }
  }

  /// The lane list on every display (the split's left column, the phone's
  /// root): notices, the open-lanes tray and the rows, under Work's two-row
  /// header: ‹ project logo and "Lanes", then search (with the filter inside
  /// it), Add lane and ⋯ (Activity, Settings).
  var lanesListContent: some View {
    ListPlaceKeeper(place: model.place, rows: { listedLaneIds }) { _, onScreen in
      lanesList(onScreen: onScreen)
    }
    // Another project's list starts over, at its own place.
    .id(model.scope)
  }

  private func lanesList(onScreen: ListRowsOnScreen) -> some View {
    List {
      Section {
        laneNoticeRows
        if !openLaneSnapshots.isEmpty {
          openLanesTray
            .padding(.vertical, duoLayout.isWide ? 12 : 0)
            .padding(.horizontal, duoLayout.isWide ? 10 : 0)
            .background {
              if duoLayout.isWide {
                RoundedRectangle(cornerRadius: ADEKit.radius, style: .continuous)
                  .fill(ADEColor.surfaceBackground)
                  .strokeBorder(ADEKit.rule, lineWidth: 0.75)
              }
            }
            .adeFlatRow(
              insets: duoLayout.isWide
                ? EdgeInsets(top: 8, leading: 12, bottom: 12, trailing: 12)
                : EdgeInsets(top: 4, leading: 16, bottom: 10, trailing: 16),
              separator: .hidden
            )
        }
        // A New computer for one of this project's kept ADE Cloud lanes while
        // it comes up (the kept lanes are rows below), and the reads that
        // follow them. Not mounted when there are none: a List gives even an
        // empty row its height.
        if let origin = inputs.cloudProjectOrigin, inputs.keptCloudLanes.count + inputs.keptCloudLaneLaunchCount > 0 {
          CloudKeptLaneLaunchCards(origin: origin, refreshToken: refreshFeedbackToken)
            .adeFlatRow(insets: EdgeInsets(), separator: .hidden)
        }
      }
      laneListSections(onScreen: onScreen)
      if quickFilter == .archived {
        // The same list as Settings › Deleted & Archived, lanes only (with
        // the chats that went with each), from every live machine.
        RecentlyDeletedSections(
          store: recentlyDeletedStore,
          syncService: syncService,
          machines: ProjectCopyMachine.everyLiveCopy(sync: syncService),
          style: .flat,
          query: searchText,
          canRunLiveActions: canRunLiveActions || hasLiveFleetLaneMachines,
          reloadToken: "\(refreshFeedbackToken)|\(inputs.laneDeletionsKeptIds.joined(separator: ","))",
          onRestored: { await reload(refreshRemote: true) }
        )
      }
    }
    .recentlyDeletedPresentations(recentlyDeletedStore, syncService: syncService)
    .adeFlatList()
    .listSectionSpacing(.compact)
    .contentMargins(.bottom, 24, for: .scrollContent)
    .environment(\.defaultMinListRowHeight, 0)
    .adeScrollDiagnosticsSurface(.lanes, key: duoLayout.isWide ? "lanes-split" : "lanes")
    .refreshable { await refreshFromPullGesture() }
    .safeAreaInset(edge: .top, spacing: 0) { duoLanesSearchRow }
    .adeScreenBackground()
    .navigationTitle("")
    .navigationBarTitleDisplayMode(.inline)
    .toolbar {
      ToolbarItem(placement: .topBarLeading) {
        HStack(spacing: 6) {
          WorkHeaderProjectButton(iconDataUrl: inputs.projectIconDataUrl) { syncService.showProjectHub() }
          Text("Lanes")
            .font(.system(size: 22, weight: .heavy, design: .rounded))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
            .fixedSize()
            .accessibilityAddTraits(.isHeader)
        }
        .padding(.horizontal, 4)
      }
      .sharedBackgroundVisibility(.hidden)
    }
  }

  /// The column's second header row, Work's: search with the filter inside
  /// it, then Add lane and ⋯.
  private var duoLanesSearchRow: some View {
    HStack(spacing: 8) {
      LaneHeaderSearchField(searchText: $searchText) {
        duoLaneFilterMenuContent
      } filterActive: {
        quickFilter != .active || machineFilter != .all
      }
      Button {
        if canCreateLane {
          addLaneSheetPresented = true
        } else {
          handleBlockedLiveAction()
        }
      } label: {
        Image(systemName: "plus")
          .font(.system(size: 18, weight: .medium))
          .foregroundStyle(canCreateLane ? ADEColor.textPrimary : ADEColor.textMuted)
          .frame(width: 32, height: 44)
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Add lane")
      WorkHeaderOverflowMenu(
        showsLinear: false,
        showsCursorCloud: false,
        actions: WorkRootHeaderActions(
          onOpenActivity: { syncService.attentionDrawerPresented = true },
          onOpenSettings: { syncService.settingsPresented = true }
        )
      )
    }
    .padding(.horizontal, 16)
    .padding(.bottom, 6)
    .background(ADEColor.pageBackground.opacity(0.94))
  }

  /// What the search field's filter chip offers: the lane filter with counts,
  /// and which machines' lanes show.
  @ViewBuilder
  private var duoLaneFilterMenuContent: some View {
    Section("View") {
      Picker("Group by", selection: $laneGroupByRaw) {
        ForEach(LaneListGroupBy.allCases) { option in
          Text(option.title).tag(option.rawValue)
        }
      }
      .pickerStyle(.inline)
    }
    Picker("Show", selection: $model.quickFilter) {
      ForEach(LaneQuickFilter.allCases) { filter in
        let count = laneQuickFilterCount(filter)
        Text("\(filter.title) (\(count))").tag(filter)
      }
    }
    .pickerStyle(.inline)
    // Always shown: "All machines" must stay reachable when no other
    // machine is listed.
    Section("Machines") {
      duoLaneMachineButtons
    }
  }

  /// Which machines' lanes the list shows.
  @ViewBuilder
  private var duoLaneMachineButtons: some View {
      Button {
        machineFilter = .all
      } label: {
        if machineFilter == .all {
          Label("All computers", systemImage: "checkmark")
        } else {
          Text("All computers")
        }
      }
      if !syncService.isAccountProjectScope, !syncService.isCloudFleetKey(syncService.focusedMachineKey) {
        Button {
          machineFilter = .focused
        } label: {
          if machineFilter == .focused {
            Label(focusedMachineName, systemImage: "checkmark")
          } else {
            Text(focusedMachineName)
          }
        }
      }
      ForEach(remoteLanes.otherMachines.filter { !syncService.isCloudFleetKey($0.machineKey) }) { machine in
        Button {
          machineFilter = .machine(machine.machineKey)
        } label: {
          if machineFilter == .machine(machine.machineKey) {
            Label(machine.name, systemImage: "checkmark")
          } else {
            Text(machine.name)
          }
        }
      }
      // ADE Cloud is one machine: every cloud lane's computer is one item, as the chips show it.
      if syncService.isAccountProjectScope
        || syncService.isCloudFleetKey(syncService.focusedMachineKey)
        || remoteLanes.machines.contains(where: { syncService.isCloudFleetKey($0.machineKey) }) {
        let cloudFilter = LaneMachineFilter.machine(ADECloudMachine.id)
        Button {
          machineFilter = cloudFilter
        } label: {
          if machineFilter == cloudFilter {
            Label(ADECloudMachine.name, systemImage: "checkmark")
          } else {
            Text(ADECloudMachine.name)
          }
        }
      }
  }

  @ViewBuilder
  var duoLaneDetailColumn: some View {
    if let laneId = openLaneId, duoLaneIsAvailable(laneId) || model.isWaiting(forLane: laneId) {
      // A fresh screen per lane: the detail's own state (diffs, commit field,
      // disclosures) belongs to one lane, never the previous one. Its own
      // stack, so held landscape its toolbar is the edge bar.
      NavigationStack {
        laneDestination(laneId, showsBackButton: false)
          // Activity and Settings live in the list column's ⋯ inside a
          // project, never on the rail: the rail's bottom is the five tabs.
          .toolbar { DuoAppTabsToolbar(includesUtilities: !duoLayout.hasEdgeBar) }
      }
      .id(laneId)
    } else {
      DuoSplitPlaceholder(
        symbol: "square.stack.3d.up",
        title: "Select a lane",
        message: "Choose a lane to review changes, browse commits, and run Git actions.",
        includesUtilities: !duoLayout.hasEdgeBar
      )
    }
  }

  /// A selected lane can be this machine's or another machine's row, or a
  /// lane ADE Cloud kept without a computer (its kept-lane page).
  func duoLaneIsAvailable(_ laneId: String) -> Bool {
    model.knowsLane(laneId)
      || remoteLanes.lane(laneId) != nil
      // A kept lane opens under its namespaced id (`fleet|<machine>|<lane>`); its record has the plain one.
      || inputs.keptCloudLanes.contains { $0.laneId == (workParseRemoteLaneId(laneId)?.laneId ?? laneId) }
  }
}

/// Listen for a real paste without inferring one from typing, dictation
/// or deleting part of a filter. All other edits use the native field.
private struct PasteAwareSearchField: UIViewRepresentable {
  @Binding var text: String
  let prompt: String
  let onPaste: (String) -> Bool

  final class Field: UITextField {
    var onChange: ((String) -> Void)?
    var onPaste: ((String) -> Bool)?

    override func paste(_ sender: Any?) {
      if let range = selectedTextRange,
         compare(range.start, to: beginningOfDocument) == .orderedSame,
         compare(range.end, to: endOfDocument) == .orderedSame,
         UIPasteboard.general.numberOfItems == 1,
         let link = UIPasteboard.general.string ?? UIPasteboard.general.url?.absoluteString,
         onPaste?(link) == true {
        resignFirstResponder()
        return
      }
      super.paste(sender)
    }

    @objc func edited() { onChange?(text ?? "") }
    @objc func submitted() { resignFirstResponder() }
  }

  func makeUIView(context: Context) -> Field {
    let field = Field()
    field.autocapitalizationType = .none
    field.autocorrectionType = .no
    field.returnKeyType = .search
    field.font = .preferredFont(forTextStyle: .subheadline)
    field.adjustsFontForContentSizeCategory = true
    field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    field.setContentHuggingPriority(.defaultLow, for: .horizontal)
    field.setContentHuggingPriority(.required, for: .vertical)
    field.setContentCompressionResistancePriority(.required, for: .vertical)
    field.addTarget(field, action: #selector(Field.edited), for: .editingChanged)
    field.addTarget(field, action: #selector(Field.submitted), for: .editingDidEndOnExit)
    return field
  }

  func sizeThatFits(_ proposal: ProposedViewSize, uiView field: Field, context: Context) -> CGSize? {
    let proposedWidth = proposal.width.flatMap { $0.isFinite ? max($0, 0) : nil }
    let natural = field.sizeThatFits(CGSize(width: proposedWidth ?? .greatestFiniteMagnitude, height: .greatestFiniteMagnitude))
    return CGSize(width: proposedWidth ?? natural.width, height: natural.height)
  }

  func updateUIView(_ field: Field, context: Context) {
    field.onChange = { text = $0 }
    field.onPaste = onPaste
    field.textColor = UIColor(ADEColor.textPrimary)
    field.attributedPlaceholder = NSAttributedString(
      string: prompt, attributes: [.foregroundColor: UIColor(ADEColor.textSecondary)]
    )
    if field.text != text { field.text = text }
  }
}

/// Lanes' search field, Work's shape: the field takes the row's width and the
/// filter is a chip inside its trailing edge (a menu), accent while a filter
/// other than the default is on.
struct LaneHeaderSearchField<MenuContent: View>: View {
  @Binding var searchText: String
  /// The field's placeholder and the filter chip's name (the PRs tab reuses it).
  var prompt = "Search lanes"
  var filterLabel = "Lane filters"
  var onPaste: ((String) -> Bool)?
  @ViewBuilder var menuContent: () -> MenuContent
  var filterActive: () -> Bool

  var body: some View {
    let active = filterActive()
    HStack(spacing: 6) {
      Image(systemName: "magnifyingglass")
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(ADEColor.textMuted)
        .accessibilityHidden(true)
      if let onPaste {
        PasteAwareSearchField(text: $searchText, prompt: prompt, onPaste: onPaste)
          .fixedSize(horizontal: false, vertical: true)
          .frame(maxWidth: .infinity)
      } else {
        TextField(prompt, text: $searchText, prompt: Text(prompt).foregroundStyle(ADEColor.textSecondary))
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled()
          .font(.subheadline)
          .submitLabel(.search)
      }
      if !searchText.isEmpty {
        Button {
          searchText = ""
        } label: {
          Image(systemName: "xmark.circle.fill")
            .font(.system(size: 14, weight: .semibold))
            .foregroundStyle(ADEColor.textMuted)
            .frame(width: 24, height: 36)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Clear search")
      }
      ADEMenu {
        menuContent()
      } label: {
        Image(systemName: "line.3.horizontal.decrease")
          .font(.system(size: 11, weight: .bold))
          .foregroundStyle(active ? ADEColor.accent : ADEColor.textSecondary)
          .padding(.horizontal, 8)
          .frame(height: 24)
          .background(
            active ? ADEColor.accent.opacity(0.14) : ADEColor.recessedBackground,
            in: Capsule(style: .continuous)
          )
          .frame(minWidth: 36, minHeight: 40)
          .contentShape(Rectangle())
      }
      .accessibilityLabel(filterLabel)
      .accessibilityValue(active ? "On" : "None")
    }
    .padding(.leading, 10)
    .padding(.trailing, 4)
    .frame(minHeight: 40)
    .frame(maxWidth: .infinity)
    .background(ADEColor.composerBackground, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .stroke(ADEColor.glassBorder, lineWidth: 0.5)
    )
  }
}
