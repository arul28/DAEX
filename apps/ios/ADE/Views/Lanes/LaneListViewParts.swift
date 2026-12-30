import SwiftUI
import UIKit

private extension View {
  func laneStateRow(fillsList: Bool = true) -> some View {
    ZStack {
      // Give short states space to center without capping long errors.
      if fillsList {
        Color.clear
          .containerRelativeFrame(.vertical) { height, _ in max(0, height - 40) }
          .allowsHitTesting(false)
      }
      self.frame(maxWidth: 520)
        .padding(16)
    }
    .adeFlatRow(insets: EdgeInsets(), separator: .hidden)
  }
}

/// Which machines' lanes the Lanes tab shows.
enum LaneMachineFilter: Equatable {
  case all
  case projectLink
  case machine(String)
}

struct LaneListPresentation: Equatable {
  var filteredSnapshots: [LaneListSnapshot]
  var orderedSnapshots: [LaneListSnapshot]
  var lanePrTagsByLaneId: [String: LanePrTag]
  /// Rows each quick filter would show (before search), for its chip.
  var quickFilterCounts: [LaneQuickFilter: Int] = [:]
  /// State grouping over the workspace owner's rows and every listed machine's,
  /// built once here so the list body does no classification.
  var stateGrouping = LaneStateGroupingResult(primary: [], groups: [])

  static let empty = LaneListPresentation(
    filteredSnapshots: [],
    orderedSnapshots: [],
    lanePrTagsByLaneId: [:]
  )
}

extension LanesTabView {
  var filteredSnapshots: [LaneListSnapshot] {
    laneListPresentation.filteredSnapshots
  }

  var primaryLane: LaneSummary? {
    visibleLaneSnapshots.first(where: { $0.lane.laneType == "primary" })?.lane
  }

  var visibleLaneSnapshots: [LaneListSnapshot] { model.visibleLaneSnapshots }

  var manageableVisibleLaneIds: [String] {
    filteredSnapshots
      .map(\.lane)
      .filter { $0.laneType != "primary" && $0.archivedAt == nil }
      .map(\.id)
  }

  var openLaneSnapshots: [LaneListSnapshot] {
    openLaneIds.compactMap { laneId in
      visibleLaneSnapshots.first(where: { $0.lane.id == laneId })
    }
  }

  @ViewBuilder
  var openLanesTray: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack {
        ADEEyebrow("Open lanes")
        Spacer()
        Button {
          withAnimation(ADEMotion.emphasis(reduceMotion: reduceMotion)) {
            openLaneIds = openLaneIds.filter { pinnedLaneIds.contains($0) }
          }
        } label: {
          Text("Clear")
        }
        .buttonStyle(ADEKitButtonStyle())
        .disabled(openLaneIds.allSatisfy { pinnedLaneIds.contains($0) })
        .accessibilityLabel("Clear unpinned lanes")
      }
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 8) {
          ForEach(openLaneSnapshots) { snapshot in
            let pinned = pinnedLaneIds.contains(snapshot.lane.id)
            let tint = openLaneChipTint(snapshot)
            ADEMenu {
              manageLaneButton(snapshot)
              Button {
                togglePin(snapshot.lane.id)
              } label: {
                LanePinLabel(pinned: pinnedLaneIds.contains(snapshot.lane.id))
              }
              Button {
                closeLaneChip(snapshot.lane.id)
              } label: {
                Label("Remove from open lanes", systemImage: "xmark.rectangle")
              }
              Button {
                openLaneIds = [snapshot.lane.id]
              } label: {
                Label("Close others", systemImage: "rectangle.on.rectangle.slash")
              }
            } label: {
              LaneOpenChip(snapshot: snapshot, isPinned: pinned)
                .overlay(Capsule().strokeBorder(tint.opacity(pinned ? 0.52 : 0.22), lineWidth: 1))
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            } primaryAction: {
              openLane(snapshot.lane.id)
            }
            .menuStyle(.button)
            .buttonStyle(ADEPressableCardStyle())
          }
        }
      }
    }
    .padding(.horizontal, 2)
  }

  private func openLaneChipTint(_ snapshot: LaneListSnapshot) -> Color {
    if snapshot.runtime.awaitingInputCount > 0 || snapshot.lane.status.dirty {
      return ADEColor.warning
    }
    if let tag = lanePrTagsByLaneId[snapshot.id] {
      return lanePullRequestTint(tag.state)
    }
    return laneSurfaceTint(forHex: snapshot.lane.color, strength: .soft).accentBar
  }

  var orderedSnapshots: [LaneListSnapshot] {
    laneListPresentation.orderedSnapshots
  }

  var lanePrTagsByLaneId: [String: LanePrTag] {
    laneListPresentation.lanePrTagsByLaneId
  }

  @MainActor
  func refreshLaneListPresentation() {
    model.rebuildPresentation(searchText: searchText, pinnedLaneIds: pinnedLaneIds)
  }

  func machineFilterKeeps(_ machineKey: String) -> Bool { model.machineFilterKeeps(machineKey) }

  /// The workspace owner's name for its chip and filter.
  var workspaceMachineName: String {
    syncService.workspaceMachineDisplayName
  }

  var laneMachineChips: LaneMachineChips {
    guard !remoteLanes.machines.isEmpty else { return .none }
    return LaneMachineChips(
      // The workspace owner's rows keep their saved data and stay open while
      // its link reconnects.
      projectLink: LaneMachineChip(name: workspaceMachineName, isLive: true),
      workspaceMachineKey: syncService.workspaceMachineKey,
      byMachineKey: Dictionary(
        remoteLanes.otherMachines.map { machine in
          (machine.machineKey, LaneMachineChip(
            name: machine.name, isLive: machine.isLive, isCloud: machine.isCloud, rowState: machine.rowState
          ))
        },
        uniquingKeysWith: { first, _ in first }
      )
    )
  }

  /// Each computer that is dialed again says so once, on its first shown row.
  private var laneReconnectNotes: [String: LaneReconnectNote] {
    var waiting: [String: LaneReconnectNote] = [:]
    for machine in remoteLanes.otherMachines where machine.rowState != .connected {
      waiting[machine.machineKey] = LaneReconnectNote(updatedAt: machine.lastUpdateAt, offline: machine.rowState == .cached)
    }
    guard !waiting.isEmpty else { return [:] }
    var notes: [String: LaneReconnectNote] = [:]
    for laneId in listedLaneIds {
      guard let machineKey = workParseRemoteLaneId(laneId)?.machineKey,
            let note = waiting.removeValue(forKey: machineKey) else { continue }
      notes[laneId] = note
      if waiting.isEmpty { break }
    }
    return notes
  }

  /// What a lane's row says about its computer.
  private func laneRowComputer(_ snapshot: LaneListSnapshot, chips: LaneMachineChips) -> LaneRowComputer {
    let laneId = snapshot.lane.id
    var computer = LaneRowComputer(deletingSoon: laneDeletingSoon(laneId), copyFolder: snapshot.copyFolder)
    guard let machine = chips.chip(forLaneId: laneId) else { return computer }
    computer.name = machine.isCloud ? ADECloudMachine.name : machine.name
    computer.isCloud = machine.isCloud
    computer.rowState = machine.rowState
    computer.reconnectNote = chips.reconnectNotes[laneId]
    return computer
  }

  /// Why DAEX Cloud deletes the lane's computer soon; nil when it does not.
  private func laneDeletingSoon(_ laneId: String) -> String? {
    guard !inputs.cloudDeletions.isEmpty,
          let instanceId = cloudLaneComputer(laneId, sync: syncService)?.id,
          let deletesAt = inputs.cloudDeletions[instanceId] else { return nil }
    let day = deletesAt > 0 ? "on \(cloudDate(deletesAt))" : "soon"
    return "\(Brand.cloudName) deletes this lane's computer \(day) because it is unused."
  }

  /// The chips with what only the list draws.
  private var laneListChips: LaneMachineChips {
    var chips = laneMachineChips
    chips.reconnectNotes = laneReconnectNotes
    return chips
  }

  var showsWorkspaceMachineLanes: Bool { model.showsWorkspaceMachineLanes }

  /// The other machines the filter shows, each with its rows filtered and
  /// ordered the same way as the workspace list. DAEX Cloud computers at rest
  /// come last. A link that drops moves no rows.
  var visibleRemoteMachineLanes: [(machine: LaneRemoteMachinesModel.MachineLanes, snapshots: [LaneListSnapshot])] {
    let machines = remoteLanes.machines.filter { !$0.isAtRest } + remoteLanes.machines.filter(\.isAtRest)
    return machines.compactMap { machine in
      guard machineFilterKeeps(machine.machineKey) else { return nil }
      let filtered = laneListFilteredSnapshots(
        machine.snapshots.filter(quickFilter.matches),
        scope: quickFilter.scope,
        searchText: searchText,
        pinnedLaneIds: pinnedLaneIds
      )
      guard !filtered.isEmpty else { return nil }
      return (machine, laneListDisplayOrder(filtered))
    }
  }

  @ViewBuilder
  var laneMachineFilterChips: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 7) {
        LaneMachineFilterChip(
          title: "All",
          symbol: "square.stack.3d.up",
          liveDot: nil,
          selected: machineFilter == .all
        ) {
          machineFilter = .all
        }
        // A project with no computer's copy (account scope) has no workspace owner.
        if !syncService.isAccountProjectScope, !syncService.isCloudFleetKey(syncService.workspaceMachineKey) {
          LaneMachineFilterChip(
            title: workspaceMachineName,
            symbol: machineSymbol(machineKey: syncService.workspaceMachineKey, name: workspaceMachineName),
            liveDot: syncService.presentedConnectionState == .connected,
            selected: machineFilter == .projectLink
          ) {
            machineFilter = machineFilter == .projectLink ? .all : .projectLink
          }
        }
        ForEach(remoteLanes.otherMachines.filter { !syncService.isCloudFleetKey($0.machineKey) }) { machine in
          LaneMachineFilterChip(
            title: machine.name,
            symbol: machineSymbol(machineKey: machine.machineKey, name: machine.name),
            liveDot: machine.countsOnline,
            selected: machineFilter == .machine(machine.machineKey)
          ) {
            machineFilter = machineFilter == .machine(machine.machineKey) ? .all : .machine(machine.machineKey)
          }
        }
        // Every cloud lane's computer under one chip.
        let cloudMachines = remoteLanes.machines.filter { syncService.isCloudFleetKey($0.machineKey) }
        let workspaceLinkIsCloud = syncService.isCloudFleetKey(syncService.workspaceMachineKey)
        if !cloudMachines.isEmpty || syncService.isAccountProjectScope || workspaceLinkIsCloud {
          let cloudFilter = LaneMachineFilter.machine(ADECloudMachine.id)
          LaneMachineFilterChip(
            title: ADECloudMachine.name,
            symbol: ADECloudMachine.symbol,
            liveDot: (workspaceLinkIsCloud && syncService.presentedConnectionState == .connected) || cloudMachines.contains(where: \.countsOnline),
            selected: machineFilter == cloudFilter
          ) {
            machineFilter = machineFilter == cloudFilter ? .all : cloudFilter
          }
        }
      }
      .padding(.horizontal, 2)
      .padding(.vertical, 1)
    }
    .scrollClipDisabled()
    .accessibilityElement(children: .contain)
    .accessibilityLabel("Machines")
  }

  /// "Show only <machine>" for a lane's machine, from its long-press menu.
  func showOnlyMachine(ofLaneId laneId: String) {
    if let remote = workParseRemoteLaneId(laneId), remote.machineKey != syncService.workspaceMachineKey {
      machineFilter = .machine(syncService.isCloudFleetKey(remote.machineKey) ? ADECloudMachine.id : remote.machineKey)
    } else if syncService.isCloudFleetKey(syncService.workspaceMachineKey) {
      machineFilter = .machine(ADECloudMachine.id)
    } else {
      machineFilter = .projectLink
    }
  }

  /// Opens a lane: pushed on a phone, in the detail column beside the list.
  func openLane(_ laneId: String) {
    model.openLane(laneId)
  }

  /// The detail screen for an open lane: this machine's row, or the row
  /// another machine holds for a namespaced id.
  @ViewBuilder
  func laneDestination(_ laneId: String, showsBackButton: Bool = true) -> some View {
    if let snapshot = laneSnapshots.first(where: { $0.lane.id == laneId }) {
      if let fleetKey = syncService.workspaceMachineKey,
         cloudLaneShowsAtRest(fleetKey: fleetKey, sync: syncService),
         let subject = cloudLaneAtRestSubject(fleetKey: fleetKey, lane: snapshot.lane, sync: syncService) {
        // The workspace owner is an ADE Cloud computer that is not up: what
        // the account keeps for the lane, with no wake.
        CloudLaneAtRestScreen(subject: subject, onAwake: { await reload(refreshRemote: true) }, onAwakeToMove: {
          moveAfterWakeLaneId = laneId
          await reload(refreshRemote: true)
        })
          .showsCloudLaneState(fleetKey: fleetKey, context: .lane, onAwake: { await reload(refreshRemote: true) })
      } else {
        laneDetail(
          snapshot, siblings: laneSnapshots, machineName: workspaceMachineName, showsBackButton: showsBackButton
        ) {
          await reload(refreshRemote: true)
        }
        // The workspace owner can be an ADE Cloud computer that is asleep.
        .showsCloudLaneState(
          fleetKey: syncService.workspaceMachineKey,
          context: .lane,
          onAwake: { await reload(refreshRemote: true) }
        )
      }
    } else if let (machine, snapshot) = remoteLanes.lane(laneId) {
      if cloudLaneShowsAtRest(fleetKey: machine.machineKey, sync: syncService),
         let subject = cloudLaneAtRestSubject(fleetKey: machine.machineKey, lane: snapshot.lane, sync: syncService) {
        // A lane on an ADE Cloud computer that is not up: its saved Git state
        // and its branch on GitHub. Opening it never wakes the computer.
        CloudLaneAtRestScreen(subject: subject, onAwake: { await remoteLanes.refresh(sync: syncService, fleet: machineFleet) }, onAwakeToMove: {
          moveAfterWakeLaneId = laneId
          await remoteLanes.refresh(sync: syncService, fleet: machineFleet)
        })
          .showsCloudLaneState(
            fleetKey: machine.machineKey,
            context: .lane,
            onAwake: { await remoteLanes.refresh(sync: syncService, fleet: machineFleet) }
          )
      } else {
        laneDetail(
          snapshot, siblings: machine.snapshots, machineName: snapshot.placeName(machine.name) ?? machine.name, showsBackButton: showsBackButton
        ) {
          // A read that was already running may have been asked before the change.
          await remoteLanes.refresh(sync: syncService, fleet: machineFleet, asksAgain: true)
        }
        // A lane on an ADE Cloud computer: its state and the "deleting soon"
        // notice show; opening it never wakes the computer.
        .showsCloudLaneState(
          fleetKey: machine.machineKey,
          context: .lane,
          onAwake: { await remoteLanes.refresh(sync: syncService, fleet: machineFleet) }
        )
        .machineVersionGate(laneId: laneId)
      }
    } else if model.isWaiting(forLane: laneId) {
      ADEColor.pageBackground.ignoresSafeArea()
    } else {
      UnavailableLaneDestination(laneId: laneId)
    }
  }

  private func laneDetail(
    _ snapshot: LaneListSnapshot,
    siblings: [LaneListSnapshot],
    machineName: String,
    showsBackButton: Bool,
    onRefreshRoot: @escaping @MainActor () async -> Void
  ) -> some View {
    LaneDetailScreen(
      laneId: snapshot.lane.id,
      initialSnapshot: snapshot,
      allLaneSnapshots: siblings,
      transitionNamespace: transitionNamespace,
      showsBackButton: showsBackButton,
      machineName: machineName,
      moveAfterWake: moveAfterWake(snapshot.lane.id),
      page: $model.lanePage,
      openDiff: Binding(
        get: { model.route.diff },
        set: { request in
          if let request { model.openDiff(request) } else { model.closeDiff() }
        }
      ),
      pushesDiff: !duoLayout.isWide,
      onRefreshRoot: onRefreshRoot
    )
  }

  /// Whether a lane's live detail opens its move: set by "Wake and move" on
  /// the lane at rest, cleared once the detail takes it.
  func moveAfterWake(_ laneId: String) -> Binding<Bool> {
    Binding(
      get: { moveAfterWakeLaneId == laneId },
      set: { open in
        if !open, moveAfterWakeLaneId == laneId { moveAfterWakeLaneId = nil }
      }
    )
  }

  var laneRowInsets: EdgeInsets {
    EdgeInsets(top: 2, leading: 2, bottom: 2, trailing: 6)
  }

  /// One lane as a list row: the tree row, plus pin (leading) and archive or
  /// restore (trailing) on swipe.
  @ViewBuilder
  func laneListRow(
    _ snapshot: LaneListSnapshot,
    pullRequest: LanePrTag?,
    chips: LaneMachineChips
  ) -> some View {
    let laneId = snapshot.lane.id
    let pinned = pinnedLaneIds.contains(laneId)
    let machine = chips.chip(forLaneId: laneId)
    // Pin and archive need a live link: a lane of a machine that is waking or
    // reconnecting has no swipe actions until it is back.
    let actionable = machine?.isLive != false
    let isDuoSelected = duoLayout.isWide && openLaneId == laneId
    let computerDeleted = laneComputerDeleted(laneId)
    LaneTreeRow(
      snapshot: snapshot,
      pullRequest: pullRequest,
      machineName: snapshot.placeName(machine?.name),
      isPinned: pinned,
      isOpen: openLaneIds.contains(laneId),
      transitionNamespace: transitionNamespace,
      computerDeleted: computerDeleted,
      computer: laneRowComputer(snapshot, chips: chips),
      onContextMenu: { snapshot in AnyView(laneContextMenu(snapshot: snapshot)) },
      onOpen: { computerDeleted ? openDeletedComputerLane(laneId) : openLane(laneId) }
    )
    // Give the footnote facts a little more weight without changing the
    // card's explicit title, runtime badge or render signature.
    .fontWeight(.medium)
    .monospacedDigit()
    // The Duo's list column marks its selected row the way a desktop sidebar
    // does (a tinted rounded rectangle inset from the column's edges); the
    // phone has no selection to show.
    .background {
      // No wash behind the leading lane: the list and its pinned state
      // headers are flat `pageBackground`, and a tinted first row read as a
      // different color sliding under them.
      if isDuoSelected {
        RoundedRectangle(cornerRadius: 12, style: .continuous)
          .fill(ADEColor.accent.opacity(0.12))
          .padding(.horizontal, 6)
      }
    }
    .adeFlatRow(insets: laneRowInsets)
    .swipeActions(edge: .leading, allowsFullSwipe: true) {
      if actionable {
        Button {
          togglePin(laneId)
        } label: {
          LanePinLabel(pinned: pinned)
        }
        .tint(ADEColor.accent)
      }
    }
    .swipeActions(edge: .trailing, allowsFullSwipe: false) {
      if canChangeArchive(of: laneId) {
        archiveOrRestoreButton(snapshot)
          .tint(snapshot.lane.archivedAt == nil ? ADEColor.warning : ADEColor.success)
      }
    }
  }

  /// The account archives a cloud lane that nothing runs for now; any other
  /// lane's computer has to answer.
  func canChangeArchive(of laneId: String) -> Bool {
    syncService.accountArchives(laneId) || canRunLiveActions(for: laneId)
  }

  /// Archive for an active lane, Restore for an archived one; nothing for the
  /// primary lane.
  /// `archiveRole` is `.destructive` in menus (red); a swipe action takes
  /// its tint instead.
  @ViewBuilder
  func archiveOrRestoreButton(_ snapshot: LaneListSnapshot, archiveRole: ButtonRole? = nil) -> some View {
    let laneLive = canChangeArchive(of: snapshot.lane.id)
    let place = Result { try syncService.place(ofLane: snapshot.lane.id) }
    if snapshot.lane.laneType != "primary" {
      if snapshot.lane.archivedAt == nil {
        Button(role: archiveRole) {
          setLane(snapshot, archived: true, at: place)
        } label: {
          Label("Archive", systemImage: "archivebox")
        }
        .disabled(!laneLive)
      } else {
        Button {
          setLane(snapshot, archived: false, at: place)
        } label: {
          Label("Restore", systemImage: "tray.and.arrow.up")
        }
        .disabled(!laneLive)
      }
    }
  }

  /// "Manage lane", for every lane. One whose DAEX Cloud computer sleeps can
  /// be woken from here too.
  @ViewBuilder
  func manageLaneButton(_ snapshot: LaneListSnapshot) -> some View {
    let laneId = snapshot.lane.id
    if laneRestsOnCloud(laneId, sync: syncService),
       cloudLaneComputer(laneId, sync: syncService) != nil,
       let fleetKey = cloudLaneFleetKey(laneId, sync: syncService) {
      Button {
        wakeCloudLaneComputer(fleetKey: fleetKey, sync: syncService)
      } label: {
        Label("Wake computer", systemImage: "sun.max")
      }
    }
    Button {
      manageLane(snapshot)
    } label: {
      Label("Manage lane", systemImage: "slider.horizontal.3")
    }
  }

  /// Opens the one Manage lane sheet for a row of this list.
  func manageLane(_ snapshot: LaneListSnapshot, tab: ManageLaneTab = .delete, fromMenu: Bool = true) {
    let laneId = snapshot.lane.id
    var request: LaneManageRequest
    if syncService.accountArchives(laneId) {
      request = LaneManageRequest(savedLane: snapshot.lane, sync: syncService)
    } else {
      // A lane of another copy: its siblings are that copy's.
      let own = remoteLanes.lane(laneId)
      request = LaneManageRequest(snapshot: own?.1 ?? snapshot, siblings: own?.0.snapshots ?? laneSnapshots)
    }
    request.tab = tab
    request.onDeleted = {
      if openLaneId == laneId { model.closeLane() }
      openLaneIds.removeAll { $0 == laneId }
      await reloadAfterLaneAction(laneId, refreshRemote: true)
    }
    request.onRenamed = { await reloadAfterLaneAction(laneId, refreshRemote: true) }
    request.onChange = changeLane
    request.onComplete = { await reloadAfterLaneAction(laneId, refreshRemote: true) }
    CloudLaneActions.shared.manageLane(request, fromMenu: fromMenu)
  }

  /// "Share lane…" (or "Manage sharing…" once it is shared): the lane's
  /// share sheet, sent to the lane's own computer. The main checkout can be
  /// shared too (its sheet says agents run in the repo root). None for an
  /// archived lane, or a computer that is not live or can't take shares
  /// from the phone. Another computer's lane needs that computer's link,
  /// not the workspace owner.
  @ViewBuilder
  func shareLaneButton(_ snapshot: LaneListSnapshot) -> some View {
    if syncService.canShareLane(snapshot.lane, workspaceLinkLive: canRunLiveActions),
       let target = syncService.laneShareTarget(for: snapshot.lane) {
      let shared = LaneShareStatusStore.shared.shares(laneId: target.laneId, on: target.machine, sync: syncService).contains(where: \.isLive)
      Button {
        LaneSharePresenter.shared.present(target, fromMenu: true)
      } label: {
        Label(shared ? "Manage sharing…" : "Share lane…", systemImage: "person.2")
      }
    }
  }

  /// The lane rows of every listed machine with a copy, in one list: the
  /// workspace owner's lanes (primary first, then the rest oldest first),
  /// then each other machine's lanes. A row never names its machine. Which
  /// computers' lanes are listed, and which are dimmed, is
  /// `MachineFleet.Machine.rowState`'s to say.
  @ViewBuilder
  func laneListSections(onScreen: ListRowsOnScreen) -> some View {
    // Built once per pass, not once per row.
    let chips = laneListChips
    let remoteSections = visibleRemoteMachineLanes
    let accountHasNoLanes = syncService.isAccountProjectScope
      // A failed read did not show there are none: its machine row says so.
      && remoteLanes.machines.allSatisfy { $0.snapshots.isEmpty && $0.error == nil }
    // Lanes ADE Cloud kept without a computer are rows too: with any, no
    // "no lanes" state shows, only the filter's.
    let hasKept = !inputs.keptCloudLanes.isEmpty || !inputs.archivedCloudLanes.isEmpty
    let archivedCloudRows = archivedCloudLaneRows
    let keptRows = keptCloudLaneRows
    // The open computer's own lanes are still to come; other computers' may
    // be listed already.
    let firstLanesAreLoading = showsWorkspaceMachineLanes && showsLaneLoadingSkeletons
    if !model.hasRead {
      // Nothing has been read yet, so there is nothing true to say.
      EmptyView()
    } else if accountHasNoLanes, !hasKept, !remoteLanes.hasRead {
      laneSkeletonRows
    } else if accountHasNoLanes, !hasKept {
      // No computer's copy, and no cloud lane yet.
      ADEEmptyStateView(
        symbol: ADECloudMachine.symbol,
        title: "No lanes on \(Brand.cloudName) yet",
        message: "A chat you start on \(Brand.cloudName) in Work makes its own lane."
      )
      .laneStateRow()
    } else if showsNoComputerOnline {
      // Nothing to list until a computer is back: say so, not "No lanes".
      emptyStateCard(noComputerOnlinePresentation)
        .laneStateRow()
    } else if !hasKept, showsWorkspaceMachineLanes, laneSnapshots.isEmpty, remoteLanes.machines.isEmpty {
      if let emptyStatePresentation {
        emptyStateCard(emptyStatePresentation)
          .laneStateRow()
      } else if showsLaneLoadingSkeletons {
        laneSkeletonRows
      } else {
        ADEEmptyStateView(
          symbol: "plus.circle.dashed",
          title: "No lanes yet",
          message: "Tap + to create your first lane."
        )
        .laneStateRow()
      }
    } else if firstLanesAreLoading, remoteSections.isEmpty, keptRows.isEmpty, archivedCloudRows.isEmpty {
      laneSkeletonRows
    } else if (!showsWorkspaceMachineLanes || filteredSnapshots.isEmpty) && remoteSections.isEmpty && keptRows.isEmpty && archivedCloudRows.isEmpty {
      ADEEmptyStateView(
        symbol: "square.stack.3d.up.slash",
        title: quickFilter.emptyTitle,
        message: laneQuickFilterEmptyMessage
      ) {
        if !searchText.isEmpty {
          Button("Clear search") { searchText = "" }
            .buttonStyle(ADEKitButtonStyle())
        }
      }
      // Recently deleted lanes follow the archived filter, even when
      // there are no archived matches.
      .laneStateRow(fillsList: quickFilter != .archived)
    } else {
      if firstLanesAreLoading { laneSkeletonRows }
      // Archived lanes are a flat list: state groups would fold them out of
      // sight and offer to archive what already is.
      if laneGroupBy == .state, quickFilter != .archived,
         !laneListPresentation.stateGrouping.groups.isEmpty {
        stateGroupedLaneSections(chips: chips, onScreen: onScreen)
      } else {
        if showsWorkspaceMachineLanes, !orderedSnapshots.isEmpty {
          ForEach(orderedSnapshots) { snapshot in
            laneListRow(
              snapshot,
              pullRequest: lanePrTagsByLaneId[snapshot.lane.id],
              chips: chips
            )
            .listPlaceRow(snapshot.id, in: onScreen)
          }
        }
        ForEach(remoteSections, id: \.machine.machineKey) { entry in
          ForEach(entry.snapshots) { snapshot in
            laneListRow(
              snapshot,
              pullRequest: nil,
              chips: chips
            )
            .listPlaceRow(snapshot.id, in: onScreen)
          }
        }
      }
      ForEach(keptRows) { lane in
        keptCloudLaneRow(lane)
      }
      ForEach(archivedCloudRows) { lane in
        archivedCloudLaneRow(lane)
      }
    }
  }

  private var laneSkeletonRows: some View {
    ForEach(0..<5, id: \.self) { _ in
      LaneRowSkeleton()
        .adeFlatRow(insets: laneRowInsets)
    }
  }

  /// Every lane row's id, in the order the list shows them.
  var listedLaneIds: [String] {
    if laneGroupBy == .state, quickFilter != .archived, !laneListPresentation.stateGrouping.groups.isEmpty {
      let grouping = laneListPresentation.stateGrouping
      return grouping.primary.map(\.id)
        + grouping.groups.filter { !laneStateGroupIsCollapsed($0.id) }.flatMap { $0.snapshots.map(\.id) }
    }
    return (showsWorkspaceMachineLanes ? orderedSnapshots.map(\.id) : [])
      + visibleRemoteMachineLanes.flatMap { $0.snapshots.map(\.id) }
  }

  private var laneQuickFilterEmptyMessage: String {
    let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
    if !query.isEmpty { return "No lanes match “\(query)”." }
    switch quickFilter {
    case .active: return "Tap + to create a lane."
    case .running: return "No lane has a chat running right now."
    case .attention: return "Nothing is waiting on you."
    case .dirty: return "Every lane's working tree is clean."
    case .archived: return "Archived lanes show here."
    }
  }

  func laneStateGroupIsCollapsed(_ id: LaneStateGroupId) -> Bool {
    id.isCollapsed(markers: laneStateGroupMarkers)
  }

  func toggleLaneStateGroup(_ id: LaneStateGroupId) {
    var markers = laneStateGroupMarkers
    let marker = id.collapseMarker
    if markers.contains(marker) {
      markers.remove(marker)
    } else {
      markers.insert(marker)
    }
    laneStateGroupMarkers = markers
  }

  /// The group's lanes on this computer: the batch sheet manages only these.
  func laneStateGroupLocalIds(_ bucket: LaneStateGroupBucket) -> [String] {
    let local = Set(laneSnapshots.map(\.lane.id))
    return bucket.snapshots.map(\.lane.id).filter(local.contains)
  }

  /// Open the batch manage sheet for a whole state group. Archive and delete
  /// run there, behind its confirmations, as desktop's `openBatchManage` does.
  @MainActor
  func manageLaneStateGroup(_ bucket: LaneStateGroupBucket) {
    let localIds = laneStateGroupLocalIds(bucket)
    guard !localIds.isEmpty else { return }
    batchManageLaneIds = localIds
    batchManagePresented = true
  }

  @ViewBuilder
  func stateGroupedLaneSections(chips: LaneMachineChips, onScreen: ListRowsOnScreen) -> some View {
    let grouping = laneListPresentation.stateGrouping
    if !grouping.primary.isEmpty {
      Section {
        ForEach(grouping.primary) { snapshot in
          laneListRow(
            snapshot,
            pullRequest: lanePrTagsByLaneId[snapshot.lane.id],
            chips: chips
          )
          .listPlaceRow(snapshot.id, in: onScreen)
        }
      }
    }
    ForEach(grouping.groups) { bucket in
      let collapsed = laneStateGroupIsCollapsed(bucket.id)
      Section {
        if !collapsed {
          ForEach(bucket.snapshots) { snapshot in
            laneListRow(
              snapshot,
              pullRequest: workParseRemoteLaneId(snapshot.lane.id) == nil
                ? lanePrTagsByLaneId[snapshot.lane.id]
                : nil,
              chips: chips
            )
            .listPlaceRow(snapshot.id, in: onScreen)
          }
        }
      } header: {
        LaneStateGroupSectionHeader(
          bucket: bucket,
          collapsed: collapsed,
          canRunLiveActions: canRunLiveActions,
          onToggle: {
            withAnimation(ADEMotion.quick(reduceMotion: reduceMotion)) {
              toggleLaneStateGroup(bucket.id)
            }
          },
          manageableCount: laneStateGroupLocalIds(bucket).count,
          machineName: workspaceMachineName,
          onManage: { manageLaneStateGroup(bucket) }
        )
        .textCase(nil)
        .listRowBackground(ADEColor.pageBackground)
        .listRowSeparator(.hidden)
        .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 0, trailing: 16))
      }
    }
  }


  /// Search, always on screen (the old `.searchable` drawer never rendered:
  /// this screen hides its navigation bar).
  var laneSearchField: some View {
    HStack(spacing: 8) {
      Image(systemName: "magnifyingglass")
        .font(.system(size: 14, weight: .medium))
        .foregroundStyle(ADEColor.textMuted)
      TextField("Search lanes, branches, is:dirty", text: $searchText)
        .font(.system(size: 15))
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        .submitLabel(.search)
      if !searchText.isEmpty {
        Button {
          searchText = ""
        } label: {
          Image(systemName: "xmark.circle.fill")
            .font(.system(size: 15))
            .foregroundStyle(ADEColor.textMuted)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Clear search")
      }
    }
    .padding(.horizontal, 12)
    .frame(height: 38)
    .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
  }

  /// Active / Running / Needs you / Changes / Archived, each with its count.
  /// A filter with no lanes stays tappable so its empty state can say so, but
  /// reads muted.
  var laneQuickFilterChips: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 7) {
        ForEach(LaneQuickFilter.allCases) { filter in
          let count = laneQuickFilterCount(filter)
          LaneQuickFilterChip(
            title: filter.title,
            count: count,
            tone: filter == .attention && count > 0 ? ADEColor.warning : nil,
            selected: quickFilter == filter
          ) {
            withAnimation(ADEMotion.quick(reduceMotion: reduceMotion)) {
              quickFilter = quickFilter == filter && filter != .active ? .active : filter
            }
          }
        }
      }
      .padding(.horizontal, 16)
      .padding(.vertical, 1)
    }
    .scrollClipDisabled()
    .accessibilityElement(children: .contain)
    .accessibilityLabel("Lane filters")
  }

  @ViewBuilder
  var laneNoticeRows: some View {
    let hostReachable = !syncService.presentedConnectionState.isHostUnreachable
    if hostReachable,
      !syncService.shouldSuppressDomainHydrationNotices,
      let hydrationNotice = adeVisibleHydrationNotice(
        laneStatus.inlineHydrationFailureNotice(for: .lanes),
        statusError: laneStatus.lastError,
        connecting: syncService.presentedConnectionState == .connecting,
        hasVisibleRows: !laneSnapshots.isEmpty
      )
    {
      ADEFlatInlineNotice(message: hydrationNotice.title, retry: { Task { await reload(refreshRemote: true) } })
        .adeFlatRow(separator: .hidden)
    }
    if let workspaceOfflineLine {
      ADEFlatInlineNotice(message: workspaceOfflineLine, tint: ADEColor.textMuted)
        .adeFlatRow(separator: .hidden)
    }
    // With no computer connected too: this read goes to the account server.
    if cloudReadFailed {
      ADEFlatInlineNotice(message: "\(Brand.name) couldn't read your machines and \(Brand.cloudName) computers, so a new one may be missing.", tint: ADEColor.danger, retry: { Task { await refreshFromPullGesture() } })
        .adeFlatRow(separator: .hidden)
    }
    if let errorMessage, laneStatus.phase == .ready, hostReachable {
      ADEFlatInlineNotice(message: errorMessage, tint: ADEColor.danger, retry: { Task { await reload(refreshRemote: true) } })
        .adeFlatRow(separator: .hidden)
    }
    ForEach(syncService.activeLaneDeletionsKept) { kept in
      LaneDeletionKeptNotice(
        kept: kept,
        canRunLiveActions: canRunLiveActions,
        onRestore: { await restoreKeptLane(kept) },
        onDismiss: { syncService.dismissLaneDeletionKept(kept.id) }
      )
      .adeFlatRow(insets: EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16), separator: .hidden)
    }
    if let laneDeletionError = syncService.activeLaneDeletionError {
      ADENoticeCard(
        title: "Lane deletion failed",
        message: laneDeletionError,
        icon: "exclamationmark.triangle.fill",
        tint: ADEColor.danger,
        actionTitle: "Dismiss",
        action: { syncService.clearLaneDeletionFailure() }
      )
      .adeFlatRow(separator: .hidden)
    }
    if let primaryBranchError, laneStatus.phase == .ready, hostReachable {
      ADEFlatInlineNotice(message: primaryBranchError, tint: ADEColor.danger, retry: { Task { await refreshPrimaryBranches(force: true) } })
        .adeFlatRow(separator: .hidden)
    }
    // It speaks of the open computer's lanes, so not once they are gone.
    if hostReachable, syncService.workspaceMachineListsWork, let liveActionNoticePresentation {
      ADENoticeCard(
        title: liveActionNoticePresentation.title,
        message: liveActionNoticePresentation.message,
        icon: liveActionNoticePresentation.symbol,
        tint: ADEColor.warning,
        actionTitle: liveActionNoticePresentation.actionTitle,
        action: liveActionNoticePresentation.action.map { action in
          { handleNoticeAction(action) }
        }
      )
      .adeFlatRow(separator: .hidden)
    }
  }

  func setLane(_ snapshot: LaneListSnapshot, archived: Bool, at place: Result<SyncPlace, Error>) {
    changeLane(laneArchiveChange(snapshot.lane.id, archived: archived, at: place, sync: syncService))
  }

  /// The row changes with the tap; a refusal puts it back and says why.
  func changeLane(_ change: LaneChange) {
    ADEHaptics.light()
    withAnimation(ADEMotion.quick(reduceMotion: reduceMotion)) {
      LaneEdits.shared.perform(change) {
        await reloadAfterLaneAction(change.laneId, refreshRemote: true)
      } failed: { toast in
        model.toast = toast
      }
    }
  }

  @ViewBuilder
  func laneContextMenu(snapshot: LaneListSnapshot) -> some View {
    let laneId = snapshot.lane.id
    let pullRequest = model.pullRequests.first { $0.laneId == laneId }
    let resting = laneRestsOnCloud(laneId, sync: syncService)
    let laneLive = canRunLiveActions(for: laneId)
    Section {
      // A tap opens the lane's newest saved chat: the lane page is here.
      if laneComputerDeleted(laneId) {
        Button {
          openLane(laneId)
        } label: {
          Label("Open lane", systemImage: "square.stack.3d.up")
        }
      }
      if laneLive, !resting {
        Button {
          syncService.requestedWorkLaneNavigation = WorkLaneNavigationRequest(laneId: laneId, startsChat: true)
        } label: {
          Label("Start chat in lane", systemImage: "plus.bubble")
        }
      }
      Button {
        toggleOpenLane(laneId)
      } label: {
        let isOpen = openLaneIds.contains(laneId)
        Label(
          isOpen ? "Remove from open lanes" : "Add to open lanes",
          systemImage: isOpen ? "xmark.rectangle" : "rectangle.badge.plus"
        )
      }
      Button {
        togglePin(laneId)
      } label: {
        LanePinLabel(pinned: pinnedLaneIds.contains(laneId))
      }
      if let chip = laneMachineChips.chip(forLaneId: laneId) {
        Button {
          showOnlyMachine(ofLaneId: laneId)
        } label: {
          Label("Show only \(chip.name)", systemImage: "desktopcomputer")
        }
      }
    }

    Section {
      manageLaneButton(snapshot)
      shareLaneButton(snapshot)
      // The branch list belongs to the workspace owner's primary lane.
      if snapshot.lane.laneType == "primary", !isWorkRemoteLaneId(laneId), !primaryBranches.isEmpty {
        ADEMenu {
          ForEach(primaryBranches) { branch in
            Button(branch.name) {
              Task {
                do {
                  try await syncService.checkoutPrimaryBranch(
                    laneId: laneId,
                    branchName: branch.name,
                    mode: "existing",
                    startPoint: nil,
                    baseRef: nil,
                    acknowledgeActiveWork: false
                  )
                  await reload(refreshRemote: true)
                  await refreshPrimaryBranches(force: true)
                } catch {
                  ADEHaptics.error()
                  primaryBranchError = error.localizedDescription
                }
              }
            }
            .disabled(!laneLive)
          }
        } label: {
          Label("Switch primary branch", systemImage: "arrow.triangle.branch")
        }
      }
    }

    // Appearance runs on the lane's computer.
    if !resting {
      Section {
        ADEMenu {
          let used = LaneColorPalette.colorsInUse(amongLanes: laneSnapshots.map(\.lane), excluding: laneId)
          ForEach(LaneColorPalette.entries) { entry in
            let isTaken = used.contains(entry.hex.lowercased()) && snapshot.lane.color?.lowercased() != entry.hex.lowercased()
            Button {
              applyLaneColor(entry.hex, to: laneId)
            } label: {
              Label(entry.name, systemImage: snapshot.lane.color?.lowercased() == entry.hex.lowercased() ? "checkmark.circle.fill" : "circle.fill")
            }
            .disabled(isTaken || !laneLive)
          }
        } label: {
          Label("Color", systemImage: "paintpalette")
        }
        if laneLive {
          LaneEmojiMenu(
            lane: snapshot.lane,
            onSet: { applyLaneEmoji($0, to: laneId) },
            onAsk: { menuQuestion = .emoji(snapshot.lane) }
          )
          if syncService.canRenameBranch(of: snapshot.lane) {
            Button {
              Task { menuQuestion = await LaneBranchRenaming.ask(snapshot.lane, sync: syncService) }
            } label: {
              Label("Rename branch…", systemImage: "arrow.triangle.branch")
            }
          }
        }
      }
    }

    Section {
      LaneOpenInWebMenuItem(lane: snapshot.lane, pullRequest: pullRequest)
      LaneCopyMenu(lane: snapshot.lane, pullRequest: pullRequest)
    }

    Section {
      Button {
        openLaneIds = [laneId]
      } label: {
        Label("Close others", systemImage: "rectangle.on.rectangle.slash")
      }
      if !manageableVisibleLaneIds.isEmpty {
        Button {
          batchManageLaneIds = manageableVisibleLaneIds
          batchManagePresented = true
        } label: {
          Label("Select all active visible lanes", systemImage: "checkmark.rectangle.stack")
        }
        .disabled(!canRunLiveActions)
      }
      if manageableVisibleLaneIds.count > 1 {
        Button {
          batchManageLaneIds = manageableVisibleLaneIds
          batchManagePresented = true
        } label: {
          Label("Manage \(manageableVisibleLaneIds.count) visible lanes", systemImage: "square.grid.2x2")
        }
        .disabled(!canRunLiveActions)
      }
    }

    if snapshot.lane.laneType != "primary" {
      Section {
        archiveOrRestoreButton(snapshot, archiveRole: .destructive)
      }
    }
  }

  func applyLaneEmoji(_ emoji: String?, to laneId: String) {
    changeLane(LaneChange(
      laneId: laneId,
      failure: "Couldn’t change the emoji",
      draw: { $0.emoji = emoji },
      send: { try await syncService.updateLaneAppearance(laneId, emoji: .some(emoji)) }
    ))
  }

  func applyLaneColor(_ hex: String, to laneId: String) {
    changeLane(LaneChange(
      laneId: laneId,
      failure: "Couldn’t change the color",
      draw: { $0.color = hex },
      send: { try await syncService.updateLaneAppearance(laneId, color: hex) }
    ))
  }

  /// After a lane action, read the lane's own machine again: another
  /// machine's lane otherwise stays stale until its 30-second poll. False when
  /// that machine's rows could not be read.
  @MainActor
  @discardableResult
  func reloadAfterLaneAction(_ laneId: String, refreshRemote: Bool) async -> Bool {
    guard let remote = workParseRemoteLaneId(laneId) else {
      return await reload(refreshRemote: refreshRemote) && errorMessage == nil
    }
    // A read that was already running may have been asked before the action.
    await remoteLanes.refresh(sync: syncService, fleet: machineFleet, asksAgain: true)
    let machine = remoteLanes.machines.first { $0.machineKey == remote.machineKey }
    return machine?.isLive == true && machine?.error == nil
  }

  @MainActor
  @discardableResult
  func reload(refreshRemote: Bool = false, includeDecorations: Bool = true) async -> Bool {
    let diagnosticsStart = CACurrentMediaTime()
    defer { ScrollDiagnostics.shared.record(.lanesReload, since: diagnosticsStart) }
    do {
      if refreshRemote {
        try await syncService.refreshLaneSnapshots(includeDecorations: includeDecorations)
      }
      let areAllSent = model.lanesAreSent
      let loadedSnapshots = try await syncService.fetchLaneListSnapshots(includeArchived: true)
      let loadedPullRequests = try await syncService.fetchPullRequestListItems()
      model.show(lanes: loadedSnapshots, pullRequests: loadedPullRequests, areAllSent: areAllSent)
      // Layer in GitHub PRs opened outside ADE (matched to lanes by branch).
      // Best-effort and non-blocking: the ADE-mapped chip is already rendered;
      // `laneGithubPrItems` publishes when the snapshot lands and recomputes the
      // tag map. Pull-to-refresh forces a fresh fetch; routine reloads throttle.
      Task { await syncService.refreshLaneGithubPrItems(force: refreshRemote) }
      // This reads only this machine's lanes, so it prunes only those ids;
      // another machine's lanes keep their pin and open state.
      let visibleIds = Set(loadedSnapshots.map(\.lane.id))
      // A remote id is dropped only once its machine's lanes are loaded and
      // no longer hold it; a machine not read yet keeps its ids.
      // By the plain ids: a lane's own id changes when a second copy of the
      // project comes or goes, and a pin does not name the copy.
      let remoteIdsByMachine = Dictionary(
        remoteLanes.machines.map { ($0.machineKey, Set($0.snapshots.compactMap { workParseRemoteLaneId($0.lane.id)?.laneId })) },
        uniquingKeysWith: { first, _ in first }
      )
      let isStillHere = { (id: String) -> Bool in
        guard let remote = workParseRemoteLaneId(id) else { return visibleIds.contains(id) }
        return remoteIdsByMachine[remote.machineKey]?.contains(remote.laneId) ?? true
      }
      let nextOpenLaneIds = openLaneIds.filter(isStillHere).map { remoteLanes.listedId($0) ?? $0 }
      if nextOpenLaneIds != openLaneIds {
        openLaneIds = nextOpenLaneIds
      }
      var nextPinnedLaneIds = pinnedLaneIds
      nextPinnedLaneIds.keep(where: isStillHere)
      if nextPinnedLaneIds != pinnedLaneIds {
        pinnedLaneIds = nextPinnedLaneIds
      }
      if errorMessage != nil {
        errorMessage = nil
      }
      return true
    } catch is CancellationError {
      // A newer reload or a view restart took over; it reports its own result.
      return false
    } catch {
      ADEHaptics.error()
      let message = error.localizedDescription
      if errorMessage != message {
        errorMessage = message
      }
      return true
    }
  }

  func toggleOpenLane(_ laneId: String) {
    withAnimation(ADEMotion.emphasis(reduceMotion: reduceMotion)) {
      if openLaneIds.contains(laneId) {
        closeLaneChip(laneId)
      } else {
        openLaneIds.insert(laneId, at: 0)
      }
    }
  }

  /// Pinned lanes cannot be closed; they stay in the open-lanes tray until explicitly unpinned.
  func closeLaneChip(_ laneId: String) {
    if pinnedLaneIds.contains(laneId) {
      return
    }
    openLaneIds.removeAll { $0 == laneId }
  }

  func togglePin(_ laneId: String) {
    var next = pinnedLaneIds
    next.toggle(laneId)
    if next.contains(laneId), !openLaneIds.contains(laneId) {
      openLaneIds.insert(laneId, at: 0)
    }
    pinnedLaneIds = next
    ADEHaptics.light()
  }

  /// "Go to lane" for a lane this phone already lists: its page is what the
  /// tab opens on, with nothing sliding in after it.
  func openRequestedLaneIfKnown() {
    guard let request = syncService.requestedLaneNavigation,
          let laneId = knownLaneId(for: request.laneId) else { return }
    adeWithoutAnimation { openRequestedLane(laneId) }
  }

  private func openRequestedLane(_ laneId: String) {
    errorMessage = nil
    if !openLaneIds.contains(laneId) {
      openLaneIds.insert(laneId, at: 0)
    }
    model.openLane(laneId, onGit: true)
    syncService.requestedLaneNavigation = nil
  }

  /// The id this tab lists a requested lane under. Nil also when two copies on
  /// a computer have it and the request names neither: the page's actions
  /// would change the wrong one. Until the open project's lanes were read
  /// (`readsOwnLanes`), a lane that can be one of them has no answer yet.
  private func knownLaneId(for requestedId: String, readsOwnLanes: Bool = false) -> String? {
    if !readsOwnLanes, requestCanMeanUnreadLane(requestedId) { return nil }
    let ids = laneIds(forRequest: requestedId)
    return ids.count == 1 ? ids[0] : nil
  }

  /// The request names the workspace owner but no copy, and that computer has
  /// not sent the open project's lanes yet.
  private func requestCanMeanUnreadLane(_ requestedId: String) -> Bool {
    guard let request = workParseRemoteLaneId(requestedId), request.checkoutProjectId == nil,
          request.machineKey == syncService.workspaceMachineKey else { return false }
    return !model.lanesAreSent && !laneSnapshots.contains { $0.lane.id == request.laneId }
  }

  /// The ids this tab lists that a request can mean.
  private func laneIds(forRequest requestedId: String) -> [String] {
    // The lane's own row first: its id carries the computer, so another
    // computer's copy of the same lane never takes its place.
    if laneSnapshots.contains(where: { $0.lane.id == requestedId }) { return [requestedId] }
    // Any computer's copy only when the request names none.
    guard let request = workParseRemoteLaneId(requestedId) else {
      return remoteLanes.rows(ofLane: requestedId).map(\.lane.id)
    }
    if request.checkoutProjectId != nil, let listed = remoteLanes.listedId(requestedId) { return [listed] }
    // Where a short id was listed before does not count: a request is new.
    let others = remoteLanes.rows(ofLane: requestedId).map(\.lane.id)
    // The open project's row, when the id means this computer. Beside another
    // copy's, its lane counts before this tab lists it.
    let isListed = laneSnapshots.contains { $0.lane.id == request.laneId }
    let isOwn = request.machineKey == syncService.workspaceMachineKey
      && (others.isEmpty
        ? isListed && !syncService.isLaneOfOtherCheckout(requestedId)
        : isListed || syncService.openProjectLaneIds().contains(request.laneId))
    return others + (isOwn ? [request.laneId] : [])
  }

  /// A requested lane this phone does not list yet: its machine is asked.
  @MainActor
  func handleRequestedLaneNavigation() async {
    guard let request = syncService.requestedLaneNavigation else { return }

    let parsedRemoteRequest = workParseRemoteLaneId(request.laneId)
    let rawRequestedLaneId = parsedRemoteRequest?.laneId ?? request.laneId
    var laneId = knownLaneId(for: request.laneId)
    var lastRefreshError: String?

    if isWorkRemoteLaneId(request.laneId) {
      // A lane of another machine (from Work, PRs, or a link): read from that
      // machine once when missing, and wait briefly if its fleet link is still
      // coming up.
      let remoteMachineKey = workParseRemoteLaneId(request.laneId)?.machineKey
      if laneId == nil, remoteMachineKey == syncService.workspaceMachineKey {
        // It can be the open project's own lane, which only this read lists.
        await reload(refreshRemote: syncService.presentedConnectionState == .connected)
        guard !Task.isCancelled, syncService.requestedLaneNavigation?.id == request.id else { return }
        lastRefreshError = errorMessage
        laneId = knownLaneId(for: request.laneId, readsOwnLanes: true)
      }
      let captureRemoteError: () -> Void = {
        if let remoteMachineKey,
           let machineError = remoteLanes.machines.first(where: { $0.machineKey == remoteMachineKey })?.error {
          lastRefreshError = machineError
        }
      }
      if laneId == nil {
        _ = await syncService.readCloudForPull()
        await remoteLanes.refresh(sync: syncService, fleet: machineFleet)
        guard !Task.isCancelled, syncService.requestedLaneNavigation?.id == request.id else { return }
        captureRemoteError()
        laneId = knownLaneId(for: request.laneId, readsOwnLanes: true)
      }
      if laneId == nil,
         let remoteMachineKey,
         machineFleet.machines.contains(where: { $0.machineKey == remoteMachineKey && $0.state == .connecting }) {
        try? await Task.sleep(for: .milliseconds(900))
        guard !Task.isCancelled, syncService.requestedLaneNavigation?.id == request.id else { return }
        await remoteLanes.refresh(sync: syncService, fleet: machineFleet)
        guard !Task.isCancelled, syncService.requestedLaneNavigation?.id == request.id else { return }
        captureRemoteError()
        laneId = knownLaneId(for: request.laneId, readsOwnLanes: true)
      }
    } else {
      if laneId == nil {
        // Hydrate from the live host whenever connected — do NOT gate on
        // `canRunLiveActions` (`laneStatus.phase == .ready`), because tapping
        // "Go to lane" from Work before visiting Lanes arrives while Lanes is
        // still unhydrated and previously skipped the remote fetch altogether.
        let completed = await reload(refreshRemote: syncService.presentedConnectionState == .connected)
        guard !Task.isCancelled, syncService.requestedLaneNavigation?.id == request.id else { return }
        lastRefreshError = errorMessage
        laneId = knownLaneId(for: request.laneId)
        if laneId == nil, !completed {
          // A concurrent reload superseded ours and threw `CancellationError`
          // inside `reload`; wait briefly and re-run once so we don't clear
          // `requestedLaneNavigation` on stale pre-hydration data.
          try? await Task.sleep(for: .milliseconds(250))
          guard !Task.isCancelled, syncService.requestedLaneNavigation?.id == request.id else { return }
          laneId = knownLaneId(for: request.laneId)
          if laneId == nil {
            await reload(refreshRemote: syncService.presentedConnectionState == .connected)
            guard !Task.isCancelled, syncService.requestedLaneNavigation?.id == request.id else { return }
            lastRefreshError = errorMessage
            laneId = knownLaneId(for: request.laneId)
          }
        }
      }
      if laneId == nil {
        // Fallback: the chat's lane may live on another machine in the fleet or
        // on a recently-started cloud computer not yet read by the Lanes tab.
        _ = await syncService.readCloudForPull()
        await remoteLanes.refresh(sync: syncService, fleet: machineFleet)
        guard !Task.isCancelled, syncService.requestedLaneNavigation?.id == request.id else { return }
        if lastRefreshError == nil {
          lastRefreshError = remoteLanes.machines.compactMap(\.error).first
        }
        laneId = knownLaneId(for: request.laneId)
      }
    }

    guard let laneId else {
      if laneIds(forRequest: request.laneId).count > 1 {
        errorMessage = "Two copies of this project have that lane. Open it from the list."
        syncService.requestedLaneNavigation = nil
        return
      }
      // An ADE Cloud lane whose computer is gone (a PR's or a chat's "Go to
      // lane"): its kept page, with New computer and Delete.
      let accountLaneId = rawRequestedLaneId
      let keptStore = AccountCloudStore.shared
      if !keptStore.lanesWithoutComputer.contains(where: { $0.laneId == accountLaneId }),
         AccountService.shared.phase == .signedIn {
        // Its computer may have gone on another device since the last read.
        await keptStore.refreshLanesWithoutComputer(using: syncService, force: true)
        guard !Task.isCancelled, syncService.requestedLaneNavigation?.id == request.id else { return }
      }
      if keptStore.lanesWithoutComputer.contains(where: { $0.laneId == accountLaneId }) {
        errorMessage = nil
        syncService.requestedLaneNavigation = nil
        openLane(request.laneId)
        return
      }
      errorMessage = lastRefreshError
        ?? request.projectName.map { "That lane isn't in \($0) any more." }
        ?? "Couldn't load that lane yet. Pull down to refresh Lanes and try again."
      syncService.requestedLaneNavigation = nil
      return
    }

    openRequestedLane(laneId)
  }

  @MainActor
  func refreshFromPullGesture() async {
    async let projectLink: Bool = reload(refreshRemote: true)
    // The ADE Cloud lanes kept without a computer, from the account.
    async let kept: Void = AccountCloudStore.shared.refreshLanesWithoutComputer(using: syncService, force: true)
    async let launches: Void = AccountCloudLaunchStore.shared.refreshActive(using: syncService, force: true)
    // A computer made since the last look lists once the account's machines
    // and ADE Cloud computers are read again; then the other machines are
    // read now, not on their 30-second beat.
    let cloudRead = await syncService.readCloudForPull()
    await remoteLanes.refresh(sync: syncService, fleet: machineFleet)
    _ = await projectLink
    await kept
    await launches
    if cloudReadFailed == cloudRead { cloudReadFailed = !cloudRead }
    if errorMessage == nil {
      withAnimation(ADEMotion.emphasis(reduceMotion: reduceMotion)) {
        refreshFeedbackToken += 1
      }
    }
  }
}

/// One machine filter on the Lanes tab: the machine's symbol, its name, and a
/// dot that says whether the phone has a live link to it.
struct LaneMachineFilterChip: View {
  let title: String
  let symbol: String
  /// Nil for "All"; true while the machine counts as online.
  let liveDot: Bool?
  let selected: Bool
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      HStack(spacing: 6) {
        Image(systemName: symbol)
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(selected ? ADEColor.textPrimary : ADEColor.textSecondary)
        Text(title)
          .font(.system(size: 12.5, weight: selected ? .semibold : .medium))
          .foregroundStyle(selected ? ADEColor.textPrimary : ADEColor.textSecondary)
          .lineLimit(1)
        if let liveDot {
          Circle()
            .fill(liveDot ? ADEColor.success : ADEColor.textMuted.opacity(0.6))
            .frame(width: 6, height: 6)
        }
      }
      .padding(.horizontal, 11)
      .frame(height: 30)
      // Kit segmented look: neutral track, the selected machine raised.
      .background(selected ? ADEKit.surface : ADEKit.track, in: Capsule(style: .continuous))
      .overlay {
        if selected {
          Capsule(style: .continuous).strokeBorder(ADEKit.edge, lineWidth: 0.75)
        }
      }
    }
    .buttonStyle(.plain)
    .accessibilityLabel(liveDot == false ? "\(title), not live" : title)
    .accessibilityAddTraits(selected ? .isSelected : [])
  }
}

/// One quick filter on the Lanes tab: its name and how many lanes it holds.
struct LaneQuickFilterChip: View {
  let title: String
  let count: Int
  /// A colour for the count when the filter needs attention (Needs you).
  var tone: Color? = nil
  let selected: Bool
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      HStack(spacing: 5) {
        Text(title)
          .font(.system(size: 13, weight: selected ? .semibold : .medium))
        Text("\(count)")
          .font(.system(size: 12, weight: .semibold).monospacedDigit())
          .foregroundStyle(selected ? ADEColor.textSecondary : (tone ?? ADEColor.textMuted))
      }
      .foregroundStyle(selected ? ADEColor.textPrimary : (count == 0 ? ADEColor.textMuted : ADEColor.textSecondary))
      .padding(.horizontal, 12)
      .frame(height: 30)
      .background(selected ? ADEKit.surface : ADEKit.track, in: Capsule(style: .continuous))
      .overlay {
        if selected {
          Capsule(style: .continuous).strokeBorder(ADEKit.edge, lineWidth: 0.75)
        }
      }
      .contentShape(Capsule(style: .continuous))
    }
    .buttonStyle(.plain)
    .accessibilityLabel("\(title), \(count)")
    .accessibilityAddTraits(selected ? .isSelected : [])
  }
}

/// A lane row's shape while the first lanes load.
struct LaneRowSkeleton: View {
  var body: some View {
    HStack(spacing: 11) {
      RoundedRectangle(cornerRadius: 5).fill(ADEKit.track).frame(width: 18, height: 18)
      VStack(alignment: .leading, spacing: 7) {
        RoundedRectangle(cornerRadius: 4).fill(ADEKit.track).frame(width: 170, height: 12)
        RoundedRectangle(cornerRadius: 4).fill(ADEKit.track.opacity(0.7)).frame(width: 230, height: 9)
      }
      Spacer(minLength: 0)
    }
    .padding(.leading, ADEKit.inset)
    .padding(.vertical, 14)
    .accessibilityHidden(true)
  }
}

/// Pin / Unpin for a lane's menus and swipe action.
struct LanePinLabel: View {
  let pinned: Bool

  var body: some View {
    Label(pinned ? "Unpin" : "Pin", systemImage: pinned ? "pin.slash.fill" : "pin.fill")
  }
}


/// A lane page whose lane is on no machine's list. A cloud lane whose
/// computer was deleted (freed, or removed by the idle cleanup) is still the
/// account's: the page is its kept-lane page, the chat's "computer deleted"
/// line on top, then New computer on the same branch, its saved chats and
/// Delete, instead of a dead end.
struct UnavailableLaneDestination: View {
  let laneId: String
  @ObservedObject private var cloudStore = AccountCloudStore.shared
  @ObservedObject private var launches = AccountCloudLaunchStore.shared
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared

  /// A lane opened from another machine's row keeps that machine in its id
  /// (`fleet|machine|lane`); the account keeps the lane under its own id.
  private var accountLaneId: String { workParseRemoteLaneId(laneId)?.laneId ?? laneId }

  /// This lane's New computer launch, as `launchId:state`: once its computer is up, the kept lane leaves the list.
  private var launchState: String {
    guard let lane = cloudStore.lanesWithoutComputer.first(where: { $0.laneId == accountLaneId }),
          let launch = launches.laneLaunch(for: lane) else { return "" }
    return "\(launch.launchId):\(launch.record?.state ?? "")"
  }

  var body: some View {
    Group {
      if let lane = cloudStore.lanesWithoutComputer.first(where: { $0.laneId == accountLaneId }) {
        // A lane with a saved chat gets its new computer from a message
        // there; one with none from New computer.
        let facts = cloudDeletedComputerFacts(
          kept: lane,
          computer: nil,
          viaQueue: !KeptCloudLane.savedChats(lane, sync: syncPublishes.service).isEmpty,
          store: cloudStore
        )
        ScrollView {
          CloudKeptLaneActionsCard(lane: lane, lineReason: facts.blocked)
            .padding(16)
            .frame(maxWidth: 760, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        // What happened and what makes the new computer (or why ADE
        // can't), in the top inset as on every cloud lane page.
        .safeAreaInset(edge: .top, spacing: 0) {
          CloudLaneStateLinesContent(state: .deleted, deleted: facts, context: .lane)
        }
        .refreshable { await cloudStore.refreshLanesWithoutComputer(using: syncPublishes.service, force: true) }
        .background(ADEColor.pageBackground.ignoresSafeArea())
        .navigationTitle(lane.laneName)
        .navigationBarTitleDisplayMode(.inline)
      } else {
        ADEEmptyStateView(
          symbol: "square.stack.3d.up.slash",
          title: "Lane unavailable",
          message: "This lane is no longer on this phone. Refresh Lanes and try again.",
          centered: true
        )
        .frame(maxWidth: 520)
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .adeAtmosphericBackground(.subtle)
      }
    }
    // The page can open as the computer goes, before the server has kept the
    // lane: read again a few times (about half a minute), and stop once it's
    // there or the page closes.
    .task(id: laneId) {
      for attempt in 0..<6 {
        await cloudStore.refreshLanesWithoutComputer(using: syncPublishes.service, force: true)
        if Task.isCancelled || cloudStore.lanesWithoutComputer.contains(where: { $0.laneId == accountLaneId }) { return }
        try? await Task.sleep(for: .seconds(attempt == 0 ? 2 : 5))
      }
    }
    // As in the kept-lanes block: the new computer is up, so the account lists
    // it and the kept lane (with its held Delete) leaves this page.
    .onChange(of: launchState) { _, state in
      guard state.hasSuffix(":running") || state.hasSuffix(":done") else { return }
      Task { @MainActor in
        await syncPublishes.service.readCloudForLaunchedChat()
        await cloudStore.refreshLanesWithoutComputer(using: syncPublishes.service, force: true)
      }
    }
  }
}
