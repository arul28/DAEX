import SwiftUI

/// The one Manage lane sheet, for every lane (local or DAEX Cloud, awake, asleep,
/// or computer-deleted) and from every screen. A DAEX Cloud lane adds its
/// computer tab right after Delete. Tabs that can't work now stay in the row,
/// dimmed, with a short reason below.
struct LaneManageSheet: View {
  @Environment(\.dismiss) private var dismiss
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var cloudLaunches = AccountCloudLaunchStore.shared
  private var syncService: SyncService { syncPublishes.service }

  /// The lane as the screen that asked knows it.
  private let given: LaneManageRequest
  /// The lane as its own computer sent it, once a partial one was read.
  @State private var read: (target: LaneListSnapshot, siblings: [LaneListSnapshot])?
  /// The lane's own facts are still to come: the account's are all there is.
  @State private var needsFacts: Bool
  let onDeleted: (@MainActor () async -> Void)?
  let onRenamed: (@MainActor () async -> Void)?
  /// Takes a change of the lane that shows at once: the sheet closes with the
  /// tap and the presenter says if the computer refuses. Nil: the sheet waits
  /// for the computer itself.
  let onChange: (@MainActor (LaneChange) -> Void)?
  let onComplete: @MainActor () async -> Void

  @State private var activeTab: ManageLaneTab
  @State private var displayedName: String
  @State private var renameText: String
  @State private var renamePresented = false
  @State private var colorText: String
  @State private var iconText: String
  @State private var tagsText: String
  @State private var deleteSelection = LaneDeleteSelection(worktree: true, localBranch: true, remoteBranch: false)
  @State private var extraBranches = LaneDeleteExtraBranches()
  @State private var seededBranchIdentity: String?
  @State private var deleteRisk: LaneDeleteRisk?
  @State private var deleteRiskLoading = false
  @State private var deleteRiskFailed = false
  @State private var showAllChats = false
  @State private var confirmBorrowedDelete = false
  @State private var busyAction: String?
  @State private var deletingCloudLane = false
  @State private var cloudOpenedRead: CloudLaneDeleteOpenedRead?
  @State private var cloudReadGeneration = 0
  @State private var cloudKeepChats = false
  @State private var cloudDeleteFailure: (message: String, tone: ADEKitTone)?
  @State private var errorMessage: String?
  /// Where the lane was as the sheet opened: the copy its archive and delete are about.
  @State private var place: Result<SyncPlace, Error>
  #if DEBUG
  private let previewChatsOverride: [TerminalSessionSummary]?
  private let previewComputerOverride: String?
  private let previewCloudComputerIdOverride: String?
  private let previewCloudOpenedOverride: CloudLaneDeleteOpenedRead?
  private let previewKeptLaneOverride: CloudLaneWithoutComputer?
  private let isPreviewFixture: Bool
  #endif

  init(
    snapshot: LaneListSnapshot,
    allLaneSnapshots: [LaneListSnapshot],
    onDeleted: (@MainActor () async -> Void)? = nil,
    onRenamed: (@MainActor () async -> Void)? = nil,
    onChange: (@MainActor (LaneChange) -> Void)? = nil,
    onComplete: @escaping @MainActor () async -> Void
  ) {
    self.init(LaneManageRequest(
      snapshot: snapshot,
      siblings: allLaneSnapshots,
      onDeleted: onDeleted,
      onRenamed: onRenamed,
      onChange: onChange,
      onComplete: onComplete
    ))
  }

  init(_ request: LaneManageRequest) {
    let snapshot = request.snapshot
    let sync = SyncMenuSafePublisher.shared.service
    given = request
    onDeleted = request.onDeleted
    onRenamed = request.onRenamed
    onChange = request.onChange
    onComplete = request.onComplete
    _activeTab = State(initialValue: request.tab)
    _needsFacts = State(initialValue: request.isPartial || laneRestsOnCloud(snapshot.lane.id, sync: sync))
    _place = State(initialValue: Result { try sync.place(ofLane: snapshot.lane.id) })
    _displayedName = State(initialValue: snapshot.lane.name)
    _renameText = State(initialValue: snapshot.lane.name)
    _colorText = State(initialValue: snapshot.lane.color ?? "")
    _iconText = State(initialValue: snapshot.lane.icon?.rawValue ?? "")
    _tagsText = State(initialValue: snapshot.lane.tags.joined(separator: ", "))
    #if DEBUG
    self.previewChatsOverride = nil
    self.previewComputerOverride = nil
    self.previewCloudComputerIdOverride = nil
    self.previewCloudOpenedOverride = nil
    self.previewKeptLaneOverride = nil
    self.isPreviewFixture = false
    #endif
  }

  #if DEBUG
  init(
    previewSnapshot snapshot: LaneListSnapshot,
    allLaneSnapshots: [LaneListSnapshot],
    previewRisk: LaneDeleteRisk,
    previewChats: [TerminalSessionSummary] = [],
    previewComputerName: String = "MacBook Pro"
  ) {
    given = LaneManageRequest(snapshot: snapshot, siblings: allLaneSnapshots)
    onDeleted = nil
    onRenamed = nil
    onChange = nil
    onComplete = {}
    _activeTab = State(initialValue: .delete)
    _needsFacts = State(initialValue: false)
    _place = State(initialValue: .success(SyncPlace(machineKey: nil, projectId: "preview", rootPath: nil)))
    _displayedName = State(initialValue: snapshot.lane.name)
    _renameText = State(initialValue: snapshot.lane.name)
    _colorText = State(initialValue: snapshot.lane.color ?? "")
    _iconText = State(initialValue: snapshot.lane.icon?.rawValue ?? "")
    _tagsText = State(initialValue: snapshot.lane.tags.joined(separator: ", "))
    _deleteRisk = State(initialValue: previewRisk)
    _deleteSelection = State(initialValue: LaneDeleteSelection(
      worktree: true,
      localBranch: previewRisk.branchMismatch != true,
      remoteBranch: false
    ))
    let branchName = normalizedPrBranchName(previewRisk.branchRef ?? snapshot.lane.branchRef)
    _extraBranches = State(initialValue: LaneDeleteExtraBranches.initial(
      for: previewRisk.effectiveBranches(fallbackBranch: branchName),
      branchMismatch: previewRisk.branchMismatch == true
    ))
    _seededBranchIdentity = State(initialValue: "\(previewRisk.branchMismatch == true)|\(previewRisk.branchRef ?? "")|\(previewRisk.checkedOutBranchRef ?? "")")
    self.previewChatsOverride = previewChats
    self.previewComputerOverride = previewComputerName
    self.previewCloudComputerIdOverride = nil
    self.previewCloudOpenedOverride = nil
    self.previewKeptLaneOverride = nil
    self.isPreviewFixture = true
  }

  init(
    previewCloudSnapshot snapshot: LaneListSnapshot,
    previewCloudOpened opened: CloudLaneDeleteOpenedRead?,
    previewCloudComputerId: String? = "cloud-inst-1",
    previewKeptLane: CloudLaneWithoutComputer? = nil,
    previewChats: [TerminalSessionSummary] = [],
    previewTab: ManageLaneTab = .delete
  ) {
    let target = previewCloudComputerId.map {
      CloudLaneDeleteTarget(
        instanceId: $0,
        accountMachineKey: "cloud-mk-1",
        laneId: snapshot.lane.id,
        laneName: snapshot.lane.name,
        unpushed: opened?.unpushed
      )
    }
    given = LaneManageRequest(
      snapshot: snapshot,
      siblings: [snapshot],
      tab: previewTab,
      isPartial: opened?.asleep == true || previewKeptLane != nil,
      cloudTarget: target
    )
    onDeleted = nil
    onRenamed = nil
    onChange = nil
    onComplete = {}
    _activeTab = State(initialValue: previewTab)
    _needsFacts = State(initialValue: opened?.asleep == true || previewKeptLane != nil)
    _place = State(initialValue: .success(SyncPlace(machineKey: nil, projectId: "preview", rootPath: nil)))
    _displayedName = State(initialValue: snapshot.lane.name)
    _renameText = State(initialValue: snapshot.lane.name)
    _colorText = State(initialValue: snapshot.lane.color ?? "")
    _iconText = State(initialValue: snapshot.lane.icon?.rawValue ?? "")
    _tagsText = State(initialValue: snapshot.lane.tags.joined(separator: ", "))
    _cloudOpenedRead = State(initialValue: opened)
    self.previewChatsOverride = previewChats
    self.previewComputerOverride = Brand.cloudName
    self.previewCloudComputerIdOverride = previewCloudComputerId
    self.previewCloudOpenedOverride = opened
    self.previewKeptLaneOverride = previewKeptLane
    self.isPreviewFixture = true
  }
  #endif

  private var snapshot: LaneListSnapshot { read?.target ?? given.snapshot }
  private var allLaneSnapshots: [LaneListSnapshot] { read?.siblings ?? given.siblings }

  private var isPrimary: Bool { snapshot.lane.laneType == "primary" }

  // MARK: Where the lane is

  /// The DAEX Cloud computer the lane lives on, awake or asleep.
  private var cloudComputer: CloudServerInstance? {
    cloudLaneComputer(snapshot.lane.id, sync: syncService)
      ?? given.cloudTarget.flatMap { target in syncService.cloudServerInstances.first { $0.id == target.instanceId && !$0.isGone } }
  }

  private var cloudComputerId: String? {
    #if DEBUG
    if let previewCloudComputerIdOverride { return previewCloudComputerIdOverride }
    #endif
    return cloudComputer?.id ?? given.cloudTarget?.instanceId
  }

  /// The lane is on DAEX Cloud and has no computer now.
  private var keptLane: CloudLaneWithoutComputer? {
    #if DEBUG
    if let previewKeptLaneOverride { return previewKeptLaneOverride }
    #endif
    return cloudComputerId == nil ? syncService.keptCloudLane(snapshot.lane.id) : nil
  }

  private var isCloudLane: Bool { cloudComputerId != nil || keptLane != nil || restsOnCloud }

  /// A cloud lane that nothing runs for now: its delete, its computer and its
  /// archive go through the account, with no wake.
  private var restsOnCloud: Bool {
    #if DEBUG
    if let previewCloudOpenedOverride { return previewCloudOpenedOverride.asleep }
    if previewKeptLaneOverride != nil { return true }
    #endif
    return cloudComputer.map { !$0.isAwake } ?? (keptLane != nil || laneRestsOnCloud(snapshot.lane.id, sync: syncService))
  }

  /// The lane lives on its own DAEX Cloud computer: its delete is the
  /// account's (the computer goes with it), never the host's.
  private var cloudDelete: CloudLaneDeleteTarget? {
    cloudLaneDeleteTarget(laneId: snapshot.lane.id, laneName: snapshot.lane.name, sync: syncService) ?? given.cloudTarget
  }

  /// Live borrowed DAEX Cloud computers owned by chats in this lane.
  private var borrowedComputers: [CloudServerInstance] {
    if let keptLane {
      return syncService.cloudBorrowedInstances(ofKeptLane: keptLane.laneId, chats: KeptCloudLane.savedChats(keptLane, sync: syncService))
    }
    return cloudDelete.map { syncService.cloudBorrowedInstances(onComputer: $0.instanceId, laneId: $0.laneId) }
      ?? syncService.cloudBorrowedInstances(forLaneId: snapshot.lane.id)
  }

  // MARK: What works now

  private var availableTabs: [ManageLaneTab] {
    cloudComputerId == nil ? [.delete, .appearance, .archive] : [.delete, .computer, .appearance, .archive]
  }

  /// Why a tab can't be opened now. Appearance is on the lane's own computer,
  /// and saving it needs the tags and the icon that computer has.
  private func blocked(_ tab: ManageLaneTab) -> String? {
    guard tab == .appearance, isCloudLane else { return nil }
    if keptLane != nil { return "Send the lane a message to change this" }
    if restsOnCloud { return "\(cloudComputer?.isMac == true ? "Start" : "Wake") the lane to change this" }
    return needsFacts ? "Open the lane to change this" : nil
  }

  private var isBusy: Bool { busyAction != nil || deletingCloudLane }

  private var canArchive: Bool { !isPrimary }

  /// The account archives a cloud lane at rest; any other lane's computer has to answer.
  private var canChangeArchive: Bool { restsOnCloud || canRunLiveActions }

  private var isLiveRemoteFleetLane: Bool {
    guard let remote = workParseRemoteLaneId(snapshot.lane.id),
          remote.machineKey != syncService.workspaceMachineKey
    else { return false }
    return syncService.machineFleet?.isLive(remote.machineKey) == true
  }

  private var canRunLiveActions: Bool {
    #if DEBUG
    if isPreviewFixture { return true }
    #endif
    return laneAllowsLiveActions(
      laneId: snapshot.lane.id,
      workspaceConnectionState: syncService.presentedConnectionState,
      workspaceLaneStatus: syncService.status(for: .lanes),
      workspaceMachineKey: syncService.workspaceMachineKey,
      isFleetMachineLive: { syncService.machineFleet?.isLive($0) == true }
    )
  }

  private var showsRenameControl: Bool {
    !restsOnCloud && !needsFacts && LaneManageRename.showsRenameControl(
      laneType: snapshot.lane.laneType,
      hostSupportsRename: isLiveRemoteFleetLane
        ? (workParseRemoteLaneId(snapshot.lane.id)
          .flatMap { syncService.machineFleet?.connection(for: $0.machineKey)?.supportsAction("lanes.rename") } ?? false)
        : syncService.canInvokeRemoteAction("lanes.rename")
    )
  }

  private var liveActionNoticePresentation: LaneEmptyStatePresentation? {
    #if DEBUG
    if isPreviewFixture { return nil }
    #endif
    return laneLiveActionNotice(
      connectionState: syncService.presentedConnectionState,
      laneStatus: syncService.status(for: .lanes),
      hasHostProfile: syncService.activeHostProfile != nil,
      hasLiveFleetMachines: isLiveRemoteFleetLane
    )
  }

  private var branchLabel: String {
    normalizedPrBranchName(deleteRisk?.branchRef ?? snapshot.lane.branchRef)
  }

  private var computerName: String {
    #if DEBUG
    if let previewComputerOverride { return previewComputerOverride }
    #endif
    if isCloudLane { return Brand.cloudName }
    if let resolved = try? place.get() {
      let name = syncService.machineName(of: resolved).trimmingCharacters(in: .whitespacesAndNewlines)
      if !name.isEmpty { return name }
    }
    return syncService.activeHostProfile?.hostName ?? "This computer"
  }

  private var visibleChats: [TerminalSessionSummary] {
    #if DEBUG
    if let previewChatsOverride { return previewChatsOverride }
    #endif
    if let keptLane {
      return KeptCloudLane.savedChats(keptLane, sync: syncService).map { row in
        TerminalSessionSummary(
          id: row.chatId,
          laneId: keptLane.laneId,
          laneName: keptLane.laneName,
          ptyId: nil,
          tracked: false,
          pinned: false,
          manuallyNamed: false,
          goal: nil,
          toolType: row.toolType,
          title: row.title ?? "Untitled chat",
          status: "idle",
          startedAt: row.lastActivityAt ?? "",
          endedAt: nil,
          lastActivityAt: row.lastActivityAt ?? "",
          archivedAt: nil,
          settledAt: nil,
          exitCode: nil,
          transcriptPath: "",
          headShaStart: nil,
          headShaEnd: nil,
          lastOutputPreview: nil,
          summary: nil,
          runtimeState: "idle",
          resumeCommand: nil,
          resumeMetadata: nil,
          chatIdleSinceAt: nil,
          chatSessionId: nil,
          pendingInputItemId: nil,
          orchestrationParentSessionId: row.parentChatId,
          spawnKind: nil,
          lead: nil
        )
      }
    }
    return syncService.laneDeleteVisibleChats(for: snapshot.lane.id, at: try? place.get())
  }

  private var effectiveDeleteRisk: LaneDeleteRisk {
    deleteRisk ?? LaneDeleteRisk(
      branchRef: snapshot.lane.branchRef,
      dirty: snapshot.lane.status.dirty,
      remoteBranchExists: true
    )
  }

  private var remoteBranchBlocked: String? {
    deleteRisk?.remoteBranchBlocked
  }

  private var selectedExtraLocalBranches: [String] {
    effectiveDeleteRisk.effectiveBranches(fallbackBranch: branchLabel)
      .filter { $0.isLaneBranch != true && $0.isProtected != true && $0.existsLocal != false && extraBranches.local.contains($0.name) }
      .map(\.name)
  }

  private var selectedExtraRemoteBranches: [String] {
    guard !effectiveDeleteRisk.resolvedRemoteHostKind.isLocalOnly else { return [] }
    return effectiveDeleteRisk.effectiveBranches(fallbackBranch: branchLabel)
      .filter { $0.isLaneBranch != true && $0.isProtected != true && $0.existsRemote == true && extraBranches.remote.contains($0.name) }
      .map(\.name)
  }

  private var deleteAssessment: LaneDeleteRowAssessment {
    if keptLane != nil {
      return LaneDeleteRowAssessment.goneChats(count: max(1, visibleChats.count))
    }
    if let cloudDelete {
      return LaneDeleteRowAssessment.cloud(
        laneName: displayedName,
        unpushed: cloudOpenedRead?.unpushed ?? cloudDelete.unpushed,
        asleep: cloudOpenedRead?.asleep ?? restsOnCloud,
        copyKept: cloudOpenedRead?.keepsCopy ?? false
      )
    }
    let protected = effectiveDeleteRisk.isPrimaryBranchProtected
    let extraLocal = selectedExtraLocalBranches
    return LaneDeleteRowAssessment.local(
      laneName: displayedName,
      branchName: branchLabel,
      risk: deleteRiskFailed ? nil : effectiveDeleteRisk,
      checkFailed: deleteRiskFailed,
      deleteLocalBranch: (deleteSelection.localBranch || !extraLocal.isEmpty) && !protected,
      deleteRemoteBranch: deleteSelection.remoteBranch && !protected && remoteBranchBlocked == nil,
      extraRemoteBranches: selectedExtraRemoteBranches,
      deleteOriginalLocalBranch: deleteSelection.localBranch && !protected,
      extraLocalBranches: extraLocal
    )
  }

  private var deleteSummaryLine: String {
    let chatCount = visibleChats.count
    if keptLane != nil {
      if chatCount > 0 {
        return "Deletes saved lane record and \(chatCount) chat\(chatCount == 1 ? "" : "s")"
      }
      return "Deletes saved lane record and saved work"
    }
    if cloudDelete != nil {
      var parts = ["\(Brand.cloudName) computer", "lane"]
      if !cloudKeepChats, chatCount > 0 {
        parts.append("\(chatCount) chat\(chatCount == 1 ? "" : "s")")
      }
      let base = "Deletes " + parts.formatted(.list(type: .and))
      return cloudKeepChats ? "\(base) · keeps saved chats in Work" : base
    }
    let protected = effectiveDeleteRisk.isPrimaryBranchProtected
    let localCount = ((deleteSelection.localBranch && !protected) ? 1 : 0) + selectedExtraLocalBranches.count
    let remoteCount = ((deleteSelection.remoteBranch && !protected && remoteBranchBlocked == nil && !effectiveDeleteRisk.resolvedRemoteHostKind.isLocalOnly) ? 1 : 0) + selectedExtraRemoteBranches.count
    var parts = ["folder"]
    if localCount > 0 {
      parts.append(localCount == 1 ? "local branch" : "\(localCount) local branches")
    }
    if remoteCount > 0 {
      let host = effectiveDeleteRisk.resolvedRemoteHostKind.displayName ?? "remote"
      parts.append(remoteCount == 1 ? "\(host) branch" : "\(remoteCount) \(host) branches")
    }
    if chatCount > 0 {
      parts.append("\(chatCount) chat\(chatCount == 1 ? "" : "s")")
    }
    return "Deletes " + parts.formatted(.list(type: .and))
  }

  private var showsDeleteFooterBar: Bool {
    !isPrimary && activeTab == .delete && (keptLane != nil || cloudDelete != nil || !restsOnCloud)
  }

  private var isDeleteChecking: Bool {
    if keptLane != nil { return false }
    if cloudDelete != nil { return cloudOpenedRead == nil }
    return deleteRiskLoading
  }

  private var canConfirmDelete: Bool {
    if let keptLane {
      return !isBusy && !KeptCloudLane.launchHolds(cloudLaunches.laneLaunch(for: keptLane))
    }
    if cloudDelete != nil {
      return !isBusy && cloudOpenedRead != nil
    }
    return canRunLiveActions && !isBusy && !deleteRiskLoading && !deleteAssessment.isHardBlocked
  }

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 16) {
          if !syncService.presentedConnectionState.isHostUnreachable,
            !isCloudLane,
            let liveActionNoticePresentation
          {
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
          }

          if let errorMessage {
            manageErrorBanner(errorMessage)
          }

          laneInfoHeader

          if isPrimary {
            Text("The main checkout can't be archived or deleted.")
              .font(.system(size: 12.5))
              .foregroundStyle(ADEColor.textMuted)
              .padding(.horizontal, 4)
            appearanceTab
          } else {
            manageTabBar
            tabContent
          }
        }
        .padding(16)
        .allowsHitTesting(!isBusy)
      }
      .adeScreenBackground()
      .safeAreaInset(edge: .bottom, spacing: 0) {
        if showsDeleteFooterBar {
          deleteFooterBar
        }
      }
      .overlay { busyOverlay }
      .adeNavigationGlass()
      .navigationTitle(displayedName)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        if isCloudLane {
          ToolbarItem(placement: .principal) { cloudLaneName }
        }
        ToolbarItem(placement: .cancellationAction) {
          Button("Close") { dismiss() }
            .disabled(isBusy)
        }
        if showsRenameControl {
          ToolbarItem(placement: .confirmationAction) {
            Button {
              renameText = displayedName
              renamePresented = true
            } label: {
              Image(systemName: "pencil")
            }
            .accessibilityLabel("Rename lane")
            .disabled(isBusy || !canRunLiveActions)
          }
        }
      }
      .alert("Rename lane", isPresented: $renamePresented) {
        TextField("Lane name", text: $renameText)
          .textInputAutocapitalization(.words)
        Button("Cancel", role: .cancel) {}
        Button("Save") {
          let draft = renameText
          Task { await performRename(draft: draft) }
        }
      } message: {
        Text("Changes the display name. The git branch stays the same.")
      }
      .alert("Delete \(displayedName)?", isPresented: $confirmBorrowedDelete) {
        Button("Delete lane", role: .destructive) {
          Task { await executeConfirmedDelete() }
        }
        Button("Cancel", role: .cancel) {}
      } message: {
        Text(cloudBorrowedDeleteSentence(borrowedComputers, subject: .lane) ?? "")
      }
      .onChange(of: availableTabs.contains(activeTab) && blocked(activeTab) == nil, initial: true) { _, opens in
        if !opens { activeTab = .delete }
      }
      .task(id: snapshot.lane.id) {
        await loadDeleteRisk()
      }
    }
    .interactiveDismissDisabled(deletingCloudLane)
    // Awake now: its own computer has the facts the account doesn't keep.
    .task(id: needsFacts && !restsOnCloud) { await readFacts() }
    // A cloud lane's results show over this sheet.
    .cloudLaneActionsHost()
  }

  /// The lane's name with the cloud beside it, as in every list.
  private var cloudLaneName: some View {
    HStack(spacing: 5) {
      Text(displayedName)
        .font(.headline)
        .lineLimit(1)
      Image(systemName: ADECloudMachine.symbol)
        .font(.footnote.weight(.semibold))
        .foregroundStyle(ADEColor.textMuted)
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("\(displayedName), on \(Brand.cloudName)")
    .accessibilityAddTraits(.isHeader)
  }

  private func readFacts() async {
    #if DEBUG
    if isPreviewFixture { return }
    #endif
    guard needsFacts, !restsOnCloud, canRunLiveActions,
          let found = try? await syncService.manageLaneSnapshots(of: snapshot.lane.id), !Task.isCancelled
    else { return }
    let lane = found.target.lane
    read = (found.target, found.snapshots)
    displayedName = lane.name
    renameText = lane.name
    colorText = lane.color ?? ""
    iconText = lane.icon?.rawValue ?? ""
    tagsText = lane.tags.joined(separator: ", ")
    needsFacts = false
  }

  @ViewBuilder
  private var tabContent: some View {
    switch activeTab {
    case .delete:
      deleteTab
    case .computer:
      if let cloudComputerId {
        CloudLaneComputerTab(syncService: syncService, instanceId: cloudComputerId, showsOpenWork: given.showsOpenWork) {
          withAnimation(.smooth(duration: 0.2)) { activeTab = .delete }
        }
      }
    case .appearance:
      appearanceTab
    case .archive:
      archiveTab
    }
  }

  @ViewBuilder
  private var laneInfoHeader: some View {
    let path = snapshot.lane.worktreePath
    let showComputer = !computerName.isEmpty
    if showComputer || !branchLabel.isEmpty || !path.isEmpty {
      VStack(alignment: .leading, spacing: 10) {
        if showComputer {
          metadataRow(
            symbol: isCloudLane ? ADECloudMachine.symbol : "desktopcomputer",
            value: computerName,
            monospaced: false,
            accessibilityNoun: "Computer",
            lineLimit: 1
          ) {
            if isCloudLane {
              if keptLane != nil {
                ADEKitTag(text: "Computer deleted", tone: .neutral)
              } else if restsOnCloud {
                ADEKitTag(text: "Asleep", tone: .neutral)
              }
            }
          }
        }
        if !branchLabel.isEmpty {
          metadataRow(
            symbol: "arrow.triangle.branch",
            value: branchLabel,
            monospaced: true,
            accessibilityNoun: "Branch",
            lineLimit: 1,
            dirty: snapshot.lane.status.dirty
          )
        }
        if !path.isEmpty {
          metadataRow(
            symbol: "folder",
            value: path,
            monospaced: false,
            accessibilityNoun: "Path",
            lineLimit: 2
          )
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .adeKitCard(padding: 12)
    }
  }

  private func metadataRow(
    symbol: String,
    value: String,
    monospaced: Bool,
    accessibilityNoun: String,
    lineLimit: Int,
    dirty: Bool = false
  ) -> some View {
    metadataRow(
      symbol: symbol,
      value: value,
      monospaced: monospaced,
      accessibilityNoun: accessibilityNoun,
      lineLimit: lineLimit,
      dirty: dirty
    ) {
      EmptyView()
    }
  }

  private func metadataRow<Trailing: View>(
    symbol: String,
    value: String,
    monospaced: Bool,
    accessibilityNoun: String,
    lineLimit: Int,
    dirty: Bool = false,
    @ViewBuilder trailing: () -> Trailing
  ) -> some View {
    HStack(alignment: .top, spacing: 10) {
      Image(systemName: symbol)
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(ADEColor.textMuted)
        .frame(width: 18)
        .padding(.top, 1)
        .accessibilityHidden(true)
      Text(value)
        .font(monospaced ? .adeMono(12) : .system(size: 12.5))
        .foregroundStyle(ADEColor.textSecondary)
        .lineLimit(lineLimit)
        .truncationMode(.middle)
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
      trailing()
    }
    .accessibilityElement(children: .combine)
    .accessibilityLabel(
      LaneManageRename.metadataAccessibilityLabel(
        noun: accessibilityNoun,
        value: value,
        dirty: dirty
      )
    )
  }

  private var manageTabBar: some View {
    LaneManageTabBar(tabs: availableTabs, active: $activeTab, blocked: blocked)
  }

  @ViewBuilder
  private var deleteTab: some View {
    if let keptLane {
      keptCloudDeleteTab(keptLane)
    } else if let cloudDelete {
      cloudDeleteTab(cloudDelete)
        .id(cloudDelete.instanceId)
    } else if restsOnCloud {
      ADESettingsNotice(
        message: "\(Brand.name) can't find this lane's computer on your account right now. Pull down on Lanes to refresh, then try again.",
        tone: .warn
      )
    } else {
      hostDeleteTab
    }
  }

  /// Cloud lane (awake or asleep) Delete tab using the unified flat Delete design.
  private func cloudDeleteTab(_ target: CloudLaneDeleteTarget) -> some View {
    let assessed = deleteAssessment
    let unpushed = cloudOpenedRead?.unpushed ?? target.unpushed
    return VStack(alignment: .leading, spacing: 14) {
      if let failure = cloudDeleteFailure {
        ADESettingsNotice(message: failure.message, tone: failure.tone, dismiss: { cloudDeleteFailure = nil })
      }
      if let borrowedWarning = cloudBorrowedDeleteSentence(borrowedComputers, subject: .lane) {
        ADESettingsNotice(message: borrowedWarning, tone: .warn)
      }

      if cloudOpenedRead == nil {
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          Text("Checking this lane’s saved work…")
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
        }
      } else if !assessed.reasons.isEmpty {
        LaneDeleteRiskCallout(
          laneName: displayedName,
          assessment: assessed,
          style: .standalone,
          disabled: isBusy,
          onCheckAgain: {
            cloudOpenedRead = nil
            cloudReadGeneration += 1
          }
        )
        if unpushed != false {
          CloudSavedWorkRow(syncService: syncService, laneId: target.laneId, machineKey: target.accountMachineKey)
        }
      }

      CloudLaneDeleteTargetsView(
        hasComputer: true,
        branchName: branchLabel,
        disabled: isBusy,
        keepChats: $cloudKeepChats,
        offersKeepChats: true,
        onSwitchToArchive: canArchive ? {
          withAnimation(.smooth(duration: 0.2)) { activeTab = .archive }
        } : nil
      )

      if !visibleChats.isEmpty {
        singleLaneChatsSection
      }
    }
    .task(id: cloudReadGeneration) {
      guard cloudOpenedRead == nil else { return }
      cloudOpenedRead = await readCloudOpened(target)
    }
  }

  /// Kept cloud lane (computer already gone) Delete tab using the unified flat Delete design.
  private func keptCloudDeleteTab(_ lane: CloudLaneWithoutComputer) -> some View {
    let assessed = deleteAssessment
    return VStack(alignment: .leading, spacing: 14) {
      if let borrowedWarning = cloudBorrowedDeleteSentence(borrowedComputers, subject: .lane) {
        ADESettingsNotice(message: borrowedWarning, tone: .warn)
      }

      if !assessed.reasons.isEmpty {
        LaneDeleteRiskCallout(
          laneName: displayedName,
          assessment: assessed,
          style: .standalone,
          disabled: isBusy
        )
      }

      CloudSavedWorkRow(syncService: syncService, laneId: lane.laneId)

      CloudLaneDeleteTargetsView(
        hasComputer: false,
        branchName: branchLabel,
        disabled: isBusy,
        keepChats: .constant(false),
        offersKeepChats: false,
        onSwitchToArchive: canArchive ? {
          withAnimation(.smooth(duration: 0.2)) { activeTab = .archive }
        } : nil
      )

      if !visibleChats.isEmpty {
        singleLaneChatsSection
      }
    }
  }

  private var hostDeleteTab: some View {
    VStack(alignment: .leading, spacing: 14) {
      if let borrowedWarning = cloudBorrowedDeleteSentence(borrowedComputers, subject: .lane) {
        ADESettingsNotice(message: borrowedWarning, tone: .warn)
      }

      if deleteRiskLoading {
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          Text("Checking this lane for unsaved work…")
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
        }
      } else if deleteAssessment.isHardBlocked || !deleteAssessment.reasons.isEmpty {
        LaneDeleteRiskCallout(
          laneName: displayedName,
          assessment: deleteAssessment,
          style: .standalone,
          disabled: isBusy,
          onCheckAgain: { Task { await loadDeleteRisk() } },
          onOpenDeletedSettings: {
            dismiss()
            syncService.presentDeletedArchived(.recentlyDeleted)
          }
        )
      }

      LaneDeleteSingleTargetsView(
        worktreePath: snapshot.lane.worktreePath,
        risk: effectiveDeleteRisk,
        fallbackBranch: branchLabel,
        deleteLocalBranch: deleteSelection.localBranch,
        deleteRemoteBranch: deleteSelection.remoteBranch,
        extraBranches: extraBranches,
        disabled: !canRunLiveActions || isBusy,
        onSetLocalBranch: { deleteSelection.localBranch = $0 },
        onSetRemoteBranch: { deleteSelection.remoteBranch = $0 },
        onSetExtraBranch: { name, scope, on in
          extraBranches.set(name, scope: scope, on: on)
        },
        onSwitchToArchive: canArchive ? {
          withAnimation(.smooth(duration: 0.2)) { activeTab = .archive }
        } : nil
      )

      if !visibleChats.isEmpty {
        singleLaneChatsSection
      }
    }
  }

  private var singleLaneChatsSection: some View {
    let shown = showAllChats || visibleChats.count <= 6 ? visibleChats : Array(visibleChats.prefix(5))
    let foldedCount = max(0, visibleChats.count - shown.count)
    let trailingNote: String = {
      if keptLane != nil { return "Deleted with lane" }
      if cloudDelete != nil { return cloudKeepChats ? "Kept in Work to read" : "Deleted with computer" }
      return "Recoverable in Deleted & Archived"
    }()
    return VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .firstTextBaseline, spacing: 6) {
        Label("Chats in this lane (\(visibleChats.count))", systemImage: "bubble.left")
          .font(.footnote.weight(.semibold))
          .foregroundStyle(ADEColor.textSecondary)
        Spacer(minLength: 4)
        Text(trailingNote)
          .font(.caption2)
          .foregroundStyle(ADEColor.textMuted)
          .lineLimit(1)
      }
      .padding(.horizontal, 4)

      VStack(spacing: 0) {
        ForEach(Array(shown.enumerated()), id: \.element.id) { index, chat in
          if index > 0 { Rectangle().fill(ADEKit.rule).frame(height: 0.75) }
          let isTerminal = ["", "shell"].contains(chat.toolType?.trimmingCharacters(in: .whitespaces).lowercased() ?? "")
          let provider = isTerminal ? nil : workChatProviderFamilyFromToolType(chat.toolType)
          let phase = workSessionRowPresentation(session: chat, summary: nil).phase
          let statusWord: (String, Color)? = (phase == .running || phase == .starting)
            ? ("Running", ADEColor.workingText)
            : phase == .settled ? ("Settled", ADEColor.textMuted)
            : isTerminal ? ("Terminal", ADEColor.textMuted)
            : nil
          HStack(spacing: 9) {
            WorkProviderBareLogo(
              provider: provider,
              fallbackSymbol: sessionSymbol(chat, provider: provider),
              tint: providerTint(provider),
              size: 14
            )
            .frame(width: 18)
            .accessibilityHidden(true)
            Text(nonEmptyTrimmed(chat.title) ?? "Untitled chat")
              .font(.footnote)
              .foregroundStyle(ADEColor.textPrimary)
              .lineLimit(1)
            Spacer(minLength: 4)
            if let statusWord {
              Text(statusWord.0)
                .font(.caption2.weight(.medium))
                .foregroundStyle(statusWord.1)
            }
          }
          .padding(.horizontal, 12)
          .padding(.vertical, 9)
        }
        if foldedCount > 0 {
          Rectangle().fill(ADEKit.rule).frame(height: 0.75)
          Button("Show \(foldedCount) more") {
            withAnimation(.smooth(duration: 0.2)) { showAllChats = true }
          }
          .font(.footnote.weight(.medium))
          .foregroundStyle(ADEColor.accentText)
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(.horizontal, 12)
          .padding(.vertical, 9)
          .buttonStyle(.plain)
        }
      }
      .adeKitCard(padding: nil)
    }
  }

  private var deleteFooterBar: some View {
    VStack(alignment: .leading, spacing: 8) {
      if deleteAssessment.isHardBlocked, let hard = deleteAssessment.hardBlockers.first {
        Text(hard.title)
          .font(.caption.weight(.medium))
          .foregroundStyle(ADEColor.danger)
          .lineLimit(2)
      } else {
        Text(isDeleteChecking ? "Checking this lane…" : deleteSummaryLine)
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(2)
      }
      Button(role: .destructive) {
        if !borrowedComputers.isEmpty {
          confirmBorrowedDelete = true
        } else {
          Task { await executeConfirmedDelete() }
        }
      } label: {
        if deletingCloudLane {
          HStack(spacing: 8) {
            ProgressView().controlSize(.small)
            Text("Deleting…")
          }
        } else {
          Label(isDeleteChecking ? "Checking…" : "Delete lane", systemImage: "trash")
        }
      }
      .buttonStyle(ADEKitButtonStyle(tone: .crit, wide: true))
      .disabled(!canConfirmDelete)
      .adeInspectable("CloudLane.Delete.Confirm")
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 10)
    .frame(maxWidth: .infinity)
    .background(.bar)
    .overlay(alignment: .top) {
      Rectangle().fill(ADEKit.rule).frame(height: 0.75)
    }
  }

  @MainActor
  private func executeConfirmedDelete() async {
    if let keptLane {
      await performKeptCloudDelete(keptLane)
    } else if let cloudDelete {
      await performCloudDelete(cloudDelete)
    } else {
      await performDelete()
    }
  }

  /// Non-waking read of a cloud lane's computer state and 30-day copy support.
  private func readCloudOpened(_ target: CloudLaneDeleteTarget) async -> CloudLaneDeleteOpenedRead {
    #if DEBUG
    if let previewCloudOpenedOverride { return previewCloudOpenedOverride }
    #endif
    guard let client = await syncService.cloudServerClient() else {
      return CloudLaneDeleteOpenedRead(unpushed: target.unpushed, restedAt: nil, asleep: restsOnCloud, keepsCopy: false)
    }
    async let instanceTask = try? client.instance(target.instanceId)
    async let copyTask = client.keepsDeletedLanes()
    let (instance, keepsCopy) = await (instanceTask, copyTask)
    return CloudLaneDeleteOpenedRead(
      unpushed: instance?.laneWork?.unpushed ?? target.unpushed,
      restedAt: instance?.savedRestStamp,
      asleep: instance?.isResting ?? restsOnCloud,
      keepsCopy: keepsCopy
    )
  }

  @MainActor
  private func performCloudDelete(_ target: CloudLaneDeleteTarget) async {
    guard !deletingCloudLane else { return }
    deletingCloudLane = true
    let actions = CloudLaneActions.shared
    let sync = syncService
    let keepChats = cloudKeepChats
    let openedRead = cloudOpenedRead
    let complete = onDeleted ?? onComplete
    // Dismiss immediately so the person can walk away while the cloud lane deletes in the background.
    dismiss()
    Task { @MainActor in
      @MainActor func fail(_ why: String) {
        ADEHaptics.error()
        actions.toast = ADEToastMessage(text: "Couldn't delete \(target.laneName)", kind: .failure, detail: why)
      }
      guard let client = await sync.cloudServerClient() else {
        fail("Sign in to \(Brand.name), then try again.")
        return
      }
      if let why = await CloudLaneComputerDelete.notOnThisAccount(target.instanceId, client: client) {
        fail(why)
        return
      }
      let outcome = await CloudLaneComputerDelete.run(
        client: client,
        instanceId: target.instanceId,
        accountMachineKey: target.accountMachineKey,
        laneId: target.laneId,
        name: target.laneName,
        keepChats: keepChats,
        onlyIfRestedAt: openedRead?.restedAt,
        sync: sync
      )
      if outcome.keptByPerson {
        return
      }
      if outcome.checkAgain {
        ADEHaptics.warning()
        actions.toast = ADEToastMessage(
          text: "Couldn't delete \(target.laneName)",
          kind: .failure,
          detail: outcome.failure ?? "This computer was used after \(Brand.name) checked its work. Check again, then delete."
        )
        await sync.refreshCloudServerInstances()
        return
      }
      if let why = outcome.failure {
        fail(why)
        return
      }
      ADEHaptics.success()
      actions.deleted(instanceId: target.instanceId)
      let copyNote = (!outcome.withoutCopy && openedRead?.keepsCopy == true && (openedRead?.unpushed ?? target.unpushed) != false)
        ? " A copy is kept for 30 days on your computer."
        : ""
      let detail: String
      if keepChats {
        detail = outcome.withoutCopy
          ? "The lane and its computer are gone. Unsaved chats and recent messages may have been lost; check Work for saved chats."
          : "The lane and its computer are gone. Saved chats stay in Work to read.\(copyNote)"
      } else if outcome.chatsLeft {
        detail = "The lane and its computer are gone. \(Brand.name) couldn't delete all its chats; remove the rest in Work.\(copyNote)"
      } else {
        detail = "The lane, its computer and its chats are gone.\(copyNote)"
      }
      actions.toast = ADEToastMessage(
        text: "Deleted \(target.laneName)",
        kind: (outcome.chatsLeft || (keepChats && outcome.withoutCopy)) ? .info : .success,
        detail: detail
      )
      await sync.refreshCloudServerInstances()
      await complete()
    }
  }

  @MainActor
  private func performKeptCloudDelete(_ lane: CloudLaneWithoutComputer) async {
    guard !deletingCloudLane else { return }
    deletingCloudLane = true
    let sync = syncService
    let complete = onDeleted ?? onComplete
    dismiss()
    Task { @MainActor in
      if await KeptCloudLane.delete(lane, sync: sync) {
        await complete()
      }
    }
  }

  @MainActor
  private func closeDeleted() async {
    dismiss()
    if let onDeleted { await onDeleted() } else { await onComplete() }
  }

  @MainActor
  private func loadDeleteRisk() async {
    #if DEBUG
    if isPreviewFixture { return }
    #endif
    guard !isPrimary, keptLane == nil, cloudDelete == nil, !restsOnCloud, canRunLiveActions else { return }
    guard let resolvedPlace = try? place.get() else { return }
    deleteRiskLoading = true
    deleteRiskFailed = false
    defer { deleteRiskLoading = false }
    if let fetched = await syncService.laneDeleteRisk(for: snapshot.lane.id, at: resolvedPlace) {
      deleteRisk = fetched
      deleteRiskFailed = false
      if fetched.remoteBranchBlocked != nil {
        deleteSelection.remoteBranch = false
      }
      let branchIdentity = "\(fetched.branchMismatch == true)|\(fetched.branchRef ?? "")|\(fetched.checkedOutBranchRef ?? "")"
      if seededBranchIdentity != branchIdentity {
        if fetched.branchMismatch == true {
          // Delete the branch the worktree is on now; the lane's recorded branch is opt-in.
          deleteSelection.localBranch = false
          deleteSelection.remoteBranch = false
        } else if seededBranchIdentity != nil {
          deleteSelection.localBranch = true
        }
        extraBranches = LaneDeleteExtraBranches.initial(
          for: fetched.effectiveBranches(fallbackBranch: normalizedPrBranchName(fetched.branchRef ?? snapshot.lane.branchRef)),
          branchMismatch: fetched.branchMismatch == true
        )
        seededBranchIdentity = branchIdentity
      }
    } else {
      deleteRiskFailed = true
      deleteSelection.remoteBranch = false
    }
  }

  private var appearanceTab: some View {
    VStack(alignment: .leading, spacing: 12) {
      VStack(alignment: .leading, spacing: 8) {
        HStack(spacing: 6) {
          ADEEyebrow("Color")
          if let name = LaneColorPalette.name(forHex: colorText) {
            Text(name)
              .font(.system(size: 12.5))
              .foregroundStyle(ADEColor.textSecondary)
          }
        }
        LaneColorSwatchPicker(
          selectedHex: colorText.isEmpty ? nil : colorText,
          usedColors: LaneColorPalette.colorsInUse(
            amongLanes: allLaneSnapshots.map(\.lane),
            excluding: snapshot.lane.id
          )
        ) { next in
          colorText = next ?? ""
        }
      }

      LaneTextField("Icon (star, flag, bolt, shield, tag)", text: $iconText).textInputAutocapitalization(.never)
      LaneTextField("Tags (comma separated)", text: $tagsText)

      ADEKitActionButton(title: "Save appearance", symbol: "paintpalette") {
        let (sync, laneId, color, icon) = (syncService, snapshot.lane.id, colorText, iconText)
        let tags = tagsText.split(separator: ",").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        perform("save appearance", LaneChange(
          laneId: laneId,
          failure: "Couldn’t save the appearance",
          draw: { lane in
            lane.color = color.isEmpty ? nil : color
            lane.icon = LaneIcon(rawValue: icon)
            lane.tags = tags
          },
          send: { try await sync.updateLaneAppearance(laneId, color: color, icon: icon, tags: tags) }
        ))
      }
      .disabled(!canRunLiveActions)
    }
    .adeKitCard(padding: 14)
  }

  private var archiveTab: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 10) {
        Image(systemName: "archivebox")
          .font(.system(size: 16, weight: .medium))
          .foregroundStyle(ADEColor.textSecondary)
        VStack(alignment: .leading, spacing: 3) {
          Text("Hide this lane from \(Brand.name)")
            .font(.system(size: 14.5, weight: .semibold))
            .foregroundStyle(ADEColor.textPrimary)
          Text(isCloudLane
            ? "Its work and chats stay. Bring it back from Lanes › Archived. Its next message picks up where it left off."
            : "Files stay on disk until you delete them.")
            .font(.system(size: 12.5))
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
      }

      if snapshot.lane.archivedAt == nil {
        ADEKitActionButton(title: "Archive lane", symbol: "archivebox", tint: ADEColor.warning) {
          perform("archive lane", onAccount: restsOnCloud, laneArchiveChange(snapshot.lane.id, archived: true, at: place, sync: syncService))
        }
        .disabled(!canChangeArchive || !canArchive)
      } else {
        ADEKitActionButton(title: "Restore lane", symbol: "tray.and.arrow.up") {
          perform("restore lane", onAccount: restsOnCloud, laneArchiveChange(snapshot.lane.id, archived: false, at: place, sync: syncService))
        }
        .disabled(!canChangeArchive)
      }
    }
    .adeKitCard(padding: 14)
  }

  @ViewBuilder
  private var busyOverlay: some View {
    if busyAction != nil {
      ZStack {
        ADEColor.pageBackground.opacity(0.55).ignoresSafeArea()
        VStack(spacing: 10) {
          ProgressView().tint(ADEColor.accent)
          Text(busyAction?.capitalized ?? "Working...")
            .font(.subheadline)
            .foregroundStyle(ADEColor.textSecondary)
        }
        .adeKitCard(padding: 18)
        .fixedSize()
      }
    }
  }

  private func manageErrorBanner(_ message: String) -> some View {
    ADESettingsNotice(message: message, tone: .crit)
  }

  @MainActor
  private func performDelete() async {
    guard canConfirmDelete else { return }
    errorMessage = nil
    let resolvedPlace: SyncPlace
    do {
      resolvedPlace = try self.place.get()
    } catch {
      ADEHaptics.error()
      errorMessage = error.localizedDescription
      return
    }
    let risk = effectiveDeleteRisk
    let protected = risk.isPrimaryBranchProtected
    let takesLocal = deleteSelection.localBranch && !protected
    let takesRemote = deleteSelection.remoteBranch && !protected
      && risk.remoteBranchBlocked == nil && !risk.resolvedRemoteHostKind.isLocalOnly
    let extraLocal = selectedExtraLocalBranches
    let extraRemote = risk.resolvedRemoteHostKind.isLocalOnly ? [] : selectedExtraRemoteBranches
    let priorAssessment = deleteAssessment
    let priorRisk = risk
    let priorRiskFailed = deleteRiskFailed
    let laneId = snapshot.lane.id
    let laneName = displayedName
    let fallbackBranch = snapshot.lane.branchRef
    let sync = syncService
    guard syncService.beginLaneDeletion(
      laneId,
      at: resolvedPlace,
      deleteBranch: takesLocal,
      deleteRemoteBranch: takesRemote,
      force: priorAssessment.hasUnsavedOrUnknown,
      allowBranchMismatch: priorAssessment.hasBranchMismatch,
      extraLocalBranches: extraLocal,
      extraRemoteBranches: extraRemote,
      expectedBranch: nonEmptyTrimmed(risk.branchRef) ?? normalizedPrBranchName(fallbackBranch),
      expectedRemoteCommit: takesRemote ? risk.remoteBranchCommit : nil,
      preflightCheck: {
        // Run preflight in the background after dismissing the sheet so newly
        // switched checkouts (in either direction, including detached<->branch) or newly dirty files abort before deleting.
        guard let fresh = await sync.laneDeleteRisk(for: laneId, at: resolvedPlace) else {
          // If the person already saw and confirmed the "couldn't check" warning,
          // don't strand them when the pre-delete re-check also fails.
          if priorRiskFailed { return nil }
          return "Couldn’t re-check \(laneName) before deleting. Check your connection and try again."
        }
        if !priorRiskFailed, WorkLeadDeleteModel.checkoutIdentityChanged(prior: priorRisk, fresh: fresh) {
          return "\(laneName) switched branches since it was checked. Open Delete again to review its branches."
        }
        let freshProtected = fresh.isPrimaryBranchProtected
        let freshRemoteAllowed = !freshProtected && fresh.remoteBranchBlocked == nil && !fresh.resolvedRemoteHostKind.isLocalOnly
        let freshExtraRemoteAllowed = fresh.resolvedRemoteHostKind.isLocalOnly ? [] : extraRemote
        let freshAssessment = LaneDeleteRowAssessment.local(
          laneName: laneName,
          branchName: normalizedPrBranchName(fresh.branchRef ?? fallbackBranch),
          risk: fresh,
          checkFailed: false,
          deleteLocalBranch: (takesLocal || !extraLocal.isEmpty) && !freshProtected,
          deleteRemoteBranch: takesRemote && freshRemoteAllowed,
          extraRemoteBranches: freshExtraRemoteAllowed,
          deleteOriginalLocalBranch: takesLocal && !freshProtected,
          extraLocalBranches: extraLocal
        )
        if freshAssessment.hasUnseenRiskCompared(to: priorAssessment) {
          return freshAssessment.hardBlockers.first?.title
            ?? "\(laneName) changed since it was checked. Open Delete again to review its warnings."
        }
        return nil
      }
    ) else {
      return
    }

    // Host cleanup stops sessions and removes the worktree, so it can be much
    // slower than a UI transition. Leave this sheet and the lane detail now;
    // SyncService owns the request until the host finishes.
    await closeDeleted()
  }

  @MainActor
  private func performRename(draft: String) async {
    let trimmed = LaneManageRename.trimmedName(draft)
    if trimmed.isEmpty {
      ADEHaptics.warning()
      errorMessage = "Lane name cannot be empty."
      return
    }
    if let duplicate = LaneManageRename.duplicateName(
      draft: trimmed,
      laneId: snapshot.lane.id,
      among: allLaneSnapshots.map(\.lane)
    ) {
      ADEHaptics.warning()
      errorMessage = "A lane named \"\(duplicate)\" already exists."
      return
    }
    guard LaneManageRename.canSave(draft: trimmed, currentName: displayedName) else { return }
    let renamed = await runLiveAction("rename lane") {
      try await syncService.renameLane(snapshot.lane.id, name: trimmed)
    }
    guard renamed else { return }
    displayedName = trimmed
    renameText = trimmed
    ADEHaptics.success()
    if let onRenamed {
      await onRenamed()
    }
  }

  /// `onAccount`: the account makes the change, so no computer has to be connected.
  private func perform(_ label: String, onAccount: Bool = false, _ change: LaneChange) {
    if let onChange {
      dismiss()
      onChange(change)
      return
    }
    Task {
      guard await runLiveAction(label, onAccount: onAccount, operation: change.send) else { return }
      dismiss()
      await onComplete()
    }
  }

  @MainActor
  private func runLiveAction(_ label: String, onAccount: Bool = false, operation: () async throws -> Void) async -> Bool {
    guard onAccount || canRunLiveActions else {
      ADEHaptics.warning()
      errorMessage = "Reconnect to machine before you \(label)."
      return false
    }
    do {
      busyAction = label
      errorMessage = nil
      try await operation()
      busyAction = nil
      return true
    } catch {
      ADEHaptics.error()
      busyAction = nil
      errorMessage = error.localizedDescription
      return false
    }
  }

  @MainActor
  private func handleNoticeAction(_ action: LaneConnectionNoticeAction) {
    switch action {
    case .openSettings:
      syncService.settingsPresented = true
    case .reconnect, .retry:
      Task { await syncService.reconnectIfPossible(userInitiated: true) }
    }
  }
}

enum LaneManageRename {
  static func trimmedName(_ raw: String) -> String {
    raw.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  static func canRename(laneType: String) -> Bool {
    laneType != "primary"
  }

  static func showsRenameControl(laneType: String, hostSupportsRename: Bool) -> Bool {
    canRename(laneType: laneType) && hostSupportsRename
  }

  static func duplicateName(draft: String, laneId: String, among: [LaneSummary]) -> String? {
    let trimmed = trimmedName(draft)
    guard !trimmed.isEmpty else { return nil }
    return among.first { candidate in
      candidate.id != laneId
        && candidate.archivedAt == nil
        && candidate.name.trimmingCharacters(in: .whitespacesAndNewlines)
          .localizedCaseInsensitiveCompare(trimmed) == .orderedSame
    }?.name
  }

  static func canSave(draft: String, currentName: String) -> Bool {
    let trimmed = trimmedName(draft)
    guard !trimmed.isEmpty else { return false }
    return trimmed != currentName.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  static func metadataAccessibilityLabel(noun: String, value: String, dirty: Bool) -> String {
    dirty ? "\(noun), \(value), dirty" : "\(noun), \(value)"
  }
}
