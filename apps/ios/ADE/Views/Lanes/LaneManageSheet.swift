import SwiftUI

struct LaneManageSheet: View {
  @Environment(\.dismiss) private var dismiss
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }

  let snapshot: LaneListSnapshot
  let allLaneSnapshots: [LaneListSnapshot]
  let onDeleted: (@MainActor () async -> Void)?
  let onRenamed: (@MainActor () async -> Void)?
  /// Takes a change of the lane that shows at once: the sheet closes with the
  /// tap and the presenter says if the computer refuses. Nil: the sheet waits
  /// for the computer itself.
  let onChange: (@MainActor (LaneChange) -> Void)?
  let onComplete: @MainActor () async -> Void

  @State private var activeTab: ManageLaneTab = .delete
  @State private var displayedName: String
  @State private var renameText: String
  @State private var renamePresented = false
  @State private var colorText: String
  @State private var iconText: String
  @State private var tagsText: String
  @State private var deleteSelection = LaneDeleteSelection(worktree: true, localBranch: true, remoteBranch: false)
  @State private var extraBranches = LaneDeleteExtraBranches()
  @State private var extraBranchesSeeded = false
  @State private var deleteRisk: LaneDeleteRisk?
  @State private var deleteRiskLoading = false
  @State private var deleteRiskFailed = false
  @State private var showAllChats = false
  @State private var confirmBorrowedDelete = false
  @State private var busyAction: String?
  @State private var errorMessage: String?
  /// Where the lane was as the sheet opened: the copy its archive and delete are about.
  @State private var place: Result<SyncPlace, Error>
  #if DEBUG
  private let previewChatsOverride: [TerminalSessionSummary]?
  private let previewComputerOverride: String?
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
    self.snapshot = snapshot
    self.allLaneSnapshots = allLaneSnapshots
    self.onDeleted = onDeleted
    self.onRenamed = onRenamed
    self.onChange = onChange
    self.onComplete = onComplete
    _place = State(initialValue: Result { try SyncMenuSafePublisher.shared.service.place(ofLane: snapshot.lane.id) })
    _displayedName = State(initialValue: snapshot.lane.name)
    _renameText = State(initialValue: snapshot.lane.name)
    _colorText = State(initialValue: snapshot.lane.color ?? "")
    _iconText = State(initialValue: snapshot.lane.icon?.rawValue ?? "")
    _tagsText = State(initialValue: snapshot.lane.tags.joined(separator: ", "))
    #if DEBUG
    self.previewChatsOverride = nil
    self.previewComputerOverride = nil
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
    self.snapshot = snapshot
    self.allLaneSnapshots = allLaneSnapshots
    self.onDeleted = nil
    self.onRenamed = nil
    self.onChange = nil
    self.onComplete = {}
    _place = State(initialValue: .success(SyncPlace(machineKey: nil, projectId: "preview", rootPath: nil)))
    _displayedName = State(initialValue: snapshot.lane.name)
    _renameText = State(initialValue: snapshot.lane.name)
    _colorText = State(initialValue: snapshot.lane.color ?? "")
    _iconText = State(initialValue: snapshot.lane.icon?.rawValue ?? "")
    _tagsText = State(initialValue: snapshot.lane.tags.joined(separator: ", "))
    _deleteRisk = State(initialValue: previewRisk)
    let branchName = normalizedPrBranchName(previewRisk.branchRef ?? snapshot.lane.branchRef)
    _extraBranches = State(initialValue: LaneDeleteExtraBranches.initial(
      for: previewRisk.effectiveBranches(fallbackBranch: branchName),
      branchMismatch: previewRisk.branchMismatch == true
    ))
    _extraBranchesSeeded = State(initialValue: true)
    self.previewChatsOverride = previewChats
    self.previewComputerOverride = previewComputerName
    self.isPreviewFixture = true
  }
  #endif

  private var isPrimary: Bool { snapshot.lane.laneType == "primary" }

  /// The lane lives on an ADE Cloud computer that is not up: only its
  /// computer and its delete work without a wake.
  private var restsOnCloud: Bool { laneRestsOnCloud(snapshot.lane.id, sync: syncService) }

  /// The lane lives on its own ADE Cloud computer: its delete is the
  /// account's (the computer goes with it), never the host's.
  private var cloudDelete: CloudLaneDeleteTarget? {
    cloudLaneDeleteTarget(laneId: snapshot.lane.id, laneName: snapshot.lane.name, sync: syncService) { [dismiss, onDeleted, onComplete] in
      dismiss()
      if let onDeleted { await onDeleted() } else { await onComplete() }
    }
  }

  /// The ADE Cloud computer the lane lives on, awake or asleep.
  private var cloudComputerId: String? { cloudLaneComputer(snapshot.lane.id, sync: syncService)?.id }

  /// Live borrowed DAEX Cloud computers owned by chats in this lane.
  private var borrowedComputers: [CloudServerInstance] {
    cloudDelete.map { syncService.cloudBorrowedInstances(onComputer: $0.instanceId, laneId: $0.laneId) }
      ?? syncService.cloudBorrowedInstances(forLaneId: snapshot.lane.id)
  }

  private var availableTabs: [ManageLaneTab] {
    // Appearance and archive run on the lane's computer.
    if restsOnCloud { return [.delete] }
    return [.delete, .appearance, .archive]
  }

  private var canArchive: Bool { !isPrimary }

  private var isLiveRemoteFleetLane: Bool {
    guard let remote = workParseRemoteLaneId(snapshot.lane.id),
          remote.machineKey != syncService.focusedMachineKey
    else { return false }
    return syncService.machineFleet?.isLive(remote.machineKey) == true
  }

  private var canRunLiveActions: Bool {
    #if DEBUG
    if isPreviewFixture { return true }
    #endif
    return laneAllowsLiveActions(
      laneId: snapshot.lane.id,
      focusedConnectionState: syncService.presentedConnectionState,
      focusedLaneStatus: syncService.status(for: .lanes),
      focusedMachineKey: syncService.focusedMachineKey,
      isFleetMachineLive: { syncService.machineFleet?.isLive($0) == true }
    )
  }

  private var showsRenameControl: Bool {
    !restsOnCloud && LaneManageRename.showsRenameControl(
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
    LaneDeleteRowAssessment.local(
      laneName: displayedName,
      branchName: branchLabel,
      risk: deleteRiskFailed ? nil : effectiveDeleteRisk,
      checkFailed: deleteRiskFailed,
      deleteLocalBranch: deleteSelection.localBranch,
      deleteRemoteBranch: deleteSelection.remoteBranch && remoteBranchBlocked == nil,
      extraRemoteBranches: selectedExtraRemoteBranches
    )
  }

  private var deleteSummaryLine: String {
    let localCount = (deleteSelection.localBranch ? 1 : 0) + selectedExtraLocalBranches.count
    let remoteCount = ((deleteSelection.remoteBranch && remoteBranchBlocked == nil && !effectiveDeleteRisk.resolvedRemoteHostKind.isLocalOnly) ? 1 : 0) + selectedExtraRemoteBranches.count
    let chatCount = visibleChats.count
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
    !isPrimary && activeTab == .delete && cloudDelete == nil && !restsOnCloud
  }

  private var canConfirmDelete: Bool {
    canRunLiveActions && busyAction == nil && !deleteRiskLoading && !deleteAssessment.isHardBlocked
  }

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 16) {
          if !syncService.presentedConnectionState.isHostUnreachable,
            !restsOnCloud,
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
          } else if restsOnCloud {
            // Asleep: the lane's computer and its delete, no tabs.
            deleteTab
          } else {
            manageTabBar
            tabContent
          }
        }
        .padding(16)
        .allowsHitTesting(busyAction == nil)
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
        ToolbarItem(placement: .cancellationAction) {
          Button("Close") { dismiss() }
            .disabled(busyAction != nil)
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
            .disabled(busyAction != nil || !canRunLiveActions)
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
          Task { await performDelete() }
        }
        Button("Cancel", role: .cancel) {}
      } message: {
        Text(cloudBorrowedDeleteSentence(borrowedComputers, subject: .lane) ?? "")
      }
      .onAppear {
        if !availableTabs.contains(activeTab) {
          activeTab = availableTabs.first ?? .appearance
        }
      }
      .task(id: snapshot.lane.id) {
        await loadDeleteRisk()
      }
    }
    // A cloud lane's delete and its computer's page open over this sheet.
    .cloudLaneActionsHost()
  }

  @ViewBuilder
  private var tabContent: some View {
    switch activeTab {
    case .delete:
      deleteTab
    case .appearance:
      appearanceTab
    case .archive:
      archiveTab
    }
  }

  private var laneInfoHeader: some View {
    VStack(alignment: .leading, spacing: 10) {
      metadataRow(
        symbol: "desktopcomputer",
        value: computerName,
        monospaced: false,
        accessibilityNoun: "Computer",
        lineLimit: 1
      )
      metadataRow(
        symbol: "arrow.triangle.branch",
        value: branchLabel,
        monospaced: true,
        accessibilityNoun: "Branch",
        lineLimit: 1,
        dirty: snapshot.lane.status.dirty
      )
      metadataRow(
        symbol: "folder",
        value: snapshot.lane.worktreePath,
        monospaced: false,
        accessibilityNoun: "Path",
        lineLimit: 2
      )
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .adeKitCard(padding: 12)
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
    HStack(spacing: 2) {
      ForEach(availableTabs) { tab in
        Button {
          withAnimation(.smooth(duration: 0.2)) { activeTab = tab }
        } label: {
          let selected = activeTab == tab
          HStack(spacing: 4) {
            Image(systemName: tab.symbol)
              .font(.system(size: 11, weight: .medium))
            Text(tab.title)
              .font(.system(size: 12.5, weight: selected ? .semibold : .medium))
              .lineLimit(1)
          }
          // The kit segmented track; red marks only the selected Delete tab.
          .foregroundStyle(selected ? (tab == .delete ? ADEColor.danger : ADEColor.textPrimary) : ADEColor.textSecondary)
          .frame(maxWidth: .infinity, minHeight: 30)
          .background {
            if selected {
              ADEKitSegmentThumb()
            }
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(activeTab == tab ? .isSelected : [])
      }
    }
    .adeKitSegmentTrack()
  }

  @ViewBuilder
  private var deleteTab: some View {
    if let cloudDelete {
      cloudDeleteCard(cloudDelete)
    } else if restsOnCloud {
      ADESettingsNotice(message: "\(Brand.name) can't find this lane's computer on your account right now. Pull down on Lanes to refresh, then try again.", tone: .warn)
    } else {
      hostDeleteTab
    }
  }

  /// A cloud lane's delete: the account deletes its computer, and the lane
  /// and its chats with it. Its computer's page is one tap away.
  private func cloudDeleteCard(_ target: CloudLaneDeleteTarget) -> some View {
    VStack(alignment: .leading, spacing: 12) {
      let base = restsOnCloud
        ? "This lane's computer is asleep. You can delete the lane or manage its computer without waking it."
        : "This lane has its own \(Brand.cloudName) computer. Deleting the lane deletes the computer and the lane's chats too."
      if let borrowedWarning = cloudBorrowedDeleteSentence(borrowedComputers, subject: .lane) {
        ADESettingsNotice(message: borrowedWarning, tone: .warn)
      }
      Text(base)
        .font(.system(size: 12.5))
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
      if let cloudComputerId {
        Button {
          CloudLaneActions.shared.manageComputer(instanceId: cloudComputerId)
        } label: {
          Label("Manage computer", systemImage: "slider.horizontal.3")
        }
        .buttonStyle(ADEKitButtonStyle(wide: true))
        .disabled(busyAction != nil)
      }
      Button {
        CloudLaneActions.shared.delete(target)
      } label: {
        Label("Delete lane", systemImage: "trash")
      }
      .buttonStyle(ADEKitButtonStyle(tone: .crit, wide: true))
      .disabled(busyAction != nil)
    }
    .adeKitCard(padding: 14)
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
          disabled: busyAction != nil,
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
        disabled: !canRunLiveActions || busyAction != nil,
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
    return VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .firstTextBaseline, spacing: 6) {
        Label("Chats in this lane (\(visibleChats.count))", systemImage: "bubble.left")
          .font(.footnote.weight(.semibold))
          .foregroundStyle(ADEColor.textSecondary)
        Spacer(minLength: 4)
        Text("Recoverable in Deleted & Archived")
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
        Text(deleteRiskLoading ? "Checking this lane…" : deleteSummaryLine)
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(2)
      }
      Button {
        if !borrowedComputers.isEmpty {
          confirmBorrowedDelete = true
        } else {
          Task { await performDelete() }
        }
      } label: {
        Label(deleteRiskLoading ? "Checking…" : "Delete lane", systemImage: "trash")
      }
      .buttonStyle(ADEKitButtonStyle(tone: .crit, wide: true))
      .disabled(!canConfirmDelete)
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
  private func loadDeleteRisk() async {
    #if DEBUG
    if isPreviewFixture { return }
    #endif
    guard !isPrimary, cloudDelete == nil, !restsOnCloud, canRunLiveActions else { return }
    guard let resolvedPlace = try? place.get() else { return }
    deleteRiskLoading = true
    deleteRiskFailed = false
    defer { deleteRiskLoading = false }
    if let fetched = await syncService.laneDeleteRisk(for: snapshot.lane.id, at: resolvedPlace) {
      deleteRisk = fetched
      if fetched.remoteBranchBlocked != nil {
        deleteSelection.remoteBranch = false
      }
      if !extraBranchesSeeded {
        extraBranches = LaneDeleteExtraBranches.initial(
          for: fetched.effectiveBranches(fallbackBranch: normalizedPrBranchName(fetched.branchRef ?? snapshot.lane.branchRef)),
          branchMismatch: fetched.branchMismatch == true
        )
        extraBranchesSeeded = true
      }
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
          Text("Files stay on disk until you delete them.")
            .font(.system(size: 12.5))
            .foregroundStyle(ADEColor.textSecondary)
        }
      }

      if snapshot.lane.archivedAt == nil {
        ADEKitActionButton(title: "Archive lane", symbol: "archivebox", tint: ADEColor.warning) {
          perform("archive lane", laneArchiveChange(snapshot.lane.id, archived: true, at: place, sync: syncService))
        }
        .disabled(!canRunLiveActions || !canArchive)
      } else {
        ADEKitActionButton(title: "Restore lane", symbol: "tray.and.arrow.up") {
          perform("restore lane", laneArchiveChange(snapshot.lane.id, archived: false, at: place, sync: syncService))
        }
        .disabled(!canRunLiveActions)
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
    // Preflight right before deletion so a newly discovered nested repo blocks cleanly.
    if let fresh = await syncService.laneDeleteRisk(for: snapshot.lane.id, at: resolvedPlace) {
      deleteRisk = fresh
      let freshAssessment = LaneDeleteRowAssessment.local(
        laneName: displayedName,
        branchName: normalizedPrBranchName(fresh.branchRef ?? snapshot.lane.branchRef),
        risk: fresh,
        checkFailed: false,
        deleteLocalBranch: deleteSelection.localBranch,
        deleteRemoteBranch: deleteSelection.remoteBranch && fresh.remoteBranchBlocked == nil,
        extraRemoteBranches: selectedExtraRemoteBranches
      )
      if freshAssessment.isHardBlocked {
        ADEHaptics.warning()
        errorMessage = freshAssessment.hardBlockers.first?.title
          ?? "This lane can’t be deleted right now."
        return
      }
    }
    let takesRemote = deleteSelection.remoteBranch && remoteBranchBlocked == nil && !effectiveDeleteRisk.resolvedRemoteHostKind.isLocalOnly
    guard syncService.beginLaneDeletion(
      snapshot.lane.id,
      at: resolvedPlace,
      deleteBranch: deleteSelection.localBranch,
      deleteRemoteBranch: takesRemote,
      force: deleteAssessment.hasUnsavedOrUnknown,
      allowBranchMismatch: deleteAssessment.hasBranchMismatch,
      extraLocalBranches: selectedExtraLocalBranches,
      extraRemoteBranches: selectedExtraRemoteBranches
    ) else {
      return
    }

    dismiss()
    if let onDeleted {
      await onDeleted()
    } else {
      await onComplete()
    }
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

  private func perform(_ label: String, _ change: LaneChange) {
    if let onChange {
      dismiss()
      onChange(change)
      return
    }
    Task {
      guard await runLiveAction(label, operation: change.send) else { return }
      dismiss()
      await onComplete()
    }
  }

  @MainActor
  private func runLiveAction(_ label: String, operation: () async throws -> Void) async -> Bool {
    guard canRunLiveActions else {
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
      errorMessage = error.localizedDescription
      busyAction = nil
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
