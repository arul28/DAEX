import SwiftUI

let laneDeleteBatchConcurrency = 2

struct LaneBatchOperationResult<Value> {
  let laneId: String
  let result: Result<Value, Error>
}

@MainActor
func runLaneDeleteBatchWithConcurrency<Value>(
  laneIds: [String],
  concurrency: Int = laneDeleteBatchConcurrency,
  operation: @escaping (String) async throws -> Value
) async -> [LaneBatchOperationResult<Value>] {
  guard !laneIds.isEmpty else { return [] }

  let normalizedConcurrency = max(1, min(laneIds.count, min(concurrency, laneDeleteBatchConcurrency)))
  var results: [LaneBatchOperationResult<Value>] = []
  results.reserveCapacity(laneIds.count)

  var index = 0
  while index < laneIds.count {
    let nextIndex = min(index + normalizedConcurrency, laneIds.count)
    let chunk = Array(laneIds[index..<nextIndex])

    if chunk.count == 1 {
      results.append(await runLaneDeleteOperation(laneId: chunk[0], operation: operation))
    } else {
      async let first = runLaneDeleteOperation(laneId: chunk[0], operation: operation)
      async let second = runLaneDeleteOperation(laneId: chunk[1], operation: operation)
      results.append(contentsOf: await [first, second])
    }

    index = nextIndex
  }

  return results
}

@MainActor
private func runLaneDeleteOperation<Value>(
  laneId: String,
  operation: (String) async throws -> Value
) async -> LaneBatchOperationResult<Value> {
  do {
    return LaneBatchOperationResult(laneId: laneId, result: .success(try await operation(laneId)))
  } catch {
    return LaneBatchOperationResult(laneId: laneId, result: .failure(error))
  }
}

struct LaneBatchManageSheet: View {
  private enum BatchTab: String, CaseIterable, Identifiable {
    case delete, archive
    var id: String { rawValue }
    var title: String { self == .delete ? "Delete" : "Archive" }
    var symbol: String { self == .delete ? "trash" : "archivebox" }
  }

  @Environment(\.dismiss) private var dismiss
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }

  let snapshots: [LaneListSnapshot]
  let onComplete: @MainActor () async -> Void

  @State private var activeTab: BatchTab = .delete
  @State private var selectedIds: Set<String>
  @State private var depthsByLane: [String: WorkLeadDeleteDepth] = [:]
  @State private var extraBranchesByLane: [String: LaneDeleteExtraBranches] = [:]
  @State private var seededBranchIdentityByLane: [String: String] = [:]
  @State private var expandedIds: Set<String> = []
  @State private var riskByLaneId: [String: LaneDeleteRisk] = [:]
  @State private var riskFailedLaneIds: Set<String> = []
  @State private var cloudOpenedByLaneId: [String: CloudLaneDeleteOpenedRead] = [:]
  @State private var loadingRisks = false
  @State private var errorMessage: String?
  @State private var busy = false
  /// Where each lane was as the sheet opened: the copies the person was shown.
  @State private var places: [String: Result<SyncPlace, Error>]
  #if DEBUG
  private let isPreviewFixture: Bool
  #endif

  init(snapshots: [LaneListSnapshot], onComplete: @escaping @MainActor () async -> Void) {
    self.snapshots = snapshots
    self.onComplete = onComplete
    let sync = SyncMenuSafePublisher.shared.service
    _places = State(initialValue: Dictionary(
      snapshots.map { snapshot in (snapshot.lane.id, Result { try sync.place(ofLane: snapshot.lane.id) }) },
      uniquingKeysWith: { first, _ in first }
    ))
    let initialSelectable = snapshots
      .map(\.lane)
      .filter { $0.laneType != "primary" }
      .map(\.id)
    _selectedIds = State(initialValue: Set(initialSelectable))
    #if DEBUG
    self.isPreviewFixture = false
    #endif
  }

  #if DEBUG
  init(
    previewSnapshots snapshots: [LaneListSnapshot],
    previewRisksByLaneId: [String: LaneDeleteRisk],
    previewExpandedIds: Set<String> = []
  ) {
    self.snapshots = snapshots
    self.onComplete = {}
    _places = State(initialValue: Dictionary(
      snapshots.map { ($0.lane.id, .success(SyncPlace(machineKey: nil, projectId: "preview", rootPath: nil))) },
      uniquingKeysWith: { first, _ in first }
    ))
    let initialSelectable = snapshots.map(\.lane).filter { $0.laneType != "primary" }.map(\.id)
    _selectedIds = State(initialValue: Set(initialSelectable))
    _riskByLaneId = State(initialValue: previewRisksByLaneId)
    var seededExtra: [String: LaneDeleteExtraBranches] = [:]
    var seededDepths: [String: WorkLeadDeleteDepth] = [:]
    var seededIdentities: [String: String] = [:]
    for snapshot in snapshots {
      if let risk = previewRisksByLaneId[snapshot.lane.id] {
        let fallback = normalizedPrBranchName(risk.branchRef ?? snapshot.lane.branchRef)
        seededExtra[snapshot.lane.id] = LaneDeleteExtraBranches.initial(
          for: risk.effectiveBranches(fallbackBranch: fallback),
          branchMismatch: risk.branchMismatch == true
        )
        seededIdentities[snapshot.lane.id] = "\(risk.branchMismatch == true)|\(risk.branchRef ?? "")|\(risk.checkedOutBranchRef ?? "")"
        if risk.branchMismatch == true {
          var depth = WorkLeadDeleteDepth()
          depth.localBranch = false
          seededDepths[snapshot.lane.id] = depth
        }
      }
    }
    _depthsByLane = State(initialValue: seededDepths)
    _extraBranchesByLane = State(initialValue: seededExtra)
    _seededBranchIdentityByLane = State(initialValue: seededIdentities)
    _expandedIds = State(initialValue: previewExpandedIds)
    self.isPreviewFixture = true
  }
  #endif

  private func cloudTarget(for snapshot: LaneListSnapshot) -> CloudLaneDeleteTarget? {
    cloudLaneDeleteTarget(laneId: snapshot.lane.id, laneName: snapshot.lane.name, sync: syncService)
  }

  private func keptCloudLane(for snapshot: LaneListSnapshot) -> CloudLaneWithoutComputer? {
    cloudTarget(for: snapshot) == nil ? syncService.keptCloudLane(snapshot.lane.id) : nil
  }

  private func isCloudSnapshot(_ snapshot: LaneListSnapshot) -> Bool {
    cloudTarget(for: snapshot) != nil
      || keptCloudLane(for: snapshot) != nil
      || laneRestsOnCloud(snapshot.lane.id, sync: syncService)
  }

  private var selectableSnapshots: [LaneListSnapshot] {
    snapshots.filter { $0.lane.laneType != "primary" }
  }

  private var activeSelectedSnapshots: [LaneListSnapshot] {
    selectableSnapshots.filter { selectedIds.contains($0.lane.id) }
  }

  private var borrowedComputers: [CloudServerInstance] {
    var seen = Set<String>()
    var out: [CloudServerInstance] = []
    for snapshot in activeSelectedSnapshots {
      let boxes: [CloudServerInstance]
      if let target = cloudTarget(for: snapshot) {
        boxes = syncService.cloudBorrowedInstances(onComputer: target.instanceId, laneId: target.laneId)
      } else if let kept = keptCloudLane(for: snapshot) {
        boxes = syncService.cloudBorrowedInstances(ofKeptLane: kept.laneId, chats: KeptCloudLane.savedChats(kept, sync: syncService))
      } else {
        boxes = syncService.cloudBorrowedInstances(forLaneId: snapshot.lane.id)
      }
      for box in boxes where seen.insert(box.id).inserted {
        out.append(box)
      }
    }
    return out
  }

  private var archivableLaneIds: [String] {
    snapshots
      .map(\.lane)
      .filter { $0.archivedAt == nil && $0.laneType != "primary" }
      .map(\.id)
  }

  private func depth(for laneId: String) -> WorkLeadDeleteDepth {
    depthsByLane[laneId] ?? WorkLeadDeleteDepth()
  }

  private func extraBranches(for laneId: String) -> LaneDeleteExtraBranches {
    extraBranchesByLane[laneId] ?? LaneDeleteExtraBranches()
  }

  private func effectiveRisk(for snapshot: LaneListSnapshot) -> LaneDeleteRisk {
    riskByLaneId[snapshot.lane.id] ?? LaneDeleteRisk(
      branchRef: snapshot.lane.branchRef,
      dirty: snapshot.lane.status.dirty,
      remoteBranchExists: true
    )
  }

  private func selectedExtraLocalBranches(for snapshot: LaneListSnapshot) -> [String] {
    let risk = effectiveRisk(for: snapshot)
    let fallback = normalizedPrBranchName(risk.branchRef ?? snapshot.lane.branchRef)
    let extra = extraBranches(for: snapshot.lane.id)
    return risk.effectiveBranches(fallbackBranch: fallback)
      .filter { $0.isLaneBranch != true && $0.isProtected != true && $0.existsLocal != false && extra.local.contains($0.name) }
      .map(\.name)
  }

  private func selectedExtraRemoteBranches(for snapshot: LaneListSnapshot) -> [String] {
    let risk = effectiveRisk(for: snapshot)
    guard !risk.resolvedRemoteHostKind.isLocalOnly else { return [] }
    let fallback = normalizedPrBranchName(risk.branchRef ?? snapshot.lane.branchRef)
    let extra = extraBranches(for: snapshot.lane.id)
    return risk.effectiveBranches(fallbackBranch: fallback)
      .filter { $0.isLaneBranch != true && $0.isProtected != true && $0.existsRemote == true && extra.remote.contains($0.name) }
      .map(\.name)
  }

  private func assessment(for snapshot: LaneListSnapshot) -> LaneDeleteRowAssessment {
    guard selectedIds.contains(snapshot.lane.id) else { return .clean }
    if let kept = keptCloudLane(for: snapshot) {
      let chatCount = KeptCloudLane.savedChats(kept, sync: syncService).count
      return LaneDeleteRowAssessment.goneChats(count: max(1, chatCount))
    }
    if let target = cloudTarget(for: snapshot) {
      let opened = cloudOpenedByLaneId[snapshot.lane.id]
      let asleep = opened?.asleep ?? laneRestsOnCloud(snapshot.lane.id, sync: syncService)
      return LaneDeleteRowAssessment.cloud(
        laneName: snapshot.lane.displayName,
        unpushed: opened?.unpushed ?? target.unpushed,
        asleep: asleep,
        copyKept: opened?.keepsCopy ?? false
      )
    }
    if laneRestsOnCloud(snapshot.lane.id, sync: syncService) {
      return LaneDeleteRowAssessment.cloud(laneName: snapshot.lane.displayName, unpushed: nil, asleep: true)
    }
    let checkFailed = riskFailedLaneIds.contains(snapshot.lane.id)
    let risk = effectiveRisk(for: snapshot)
    let protected = risk.isPrimaryBranchProtected
    let d = depth(for: snapshot.lane.id)
    let extraLocal = selectedExtraLocalBranches(for: snapshot)
    let takesRemote = !checkFailed && d.remoteBranch && !protected && risk.remoteBranchBlocked == nil && !risk.resolvedRemoteHostKind.isLocalOnly
    return LaneDeleteRowAssessment.local(
      laneName: snapshot.lane.displayName,
      branchName: normalizedPrBranchName(risk.branchRef ?? snapshot.lane.branchRef),
      risk: checkFailed ? nil : risk,
      checkFailed: checkFailed,
      deleteLocalBranch: (d.localBranch || !extraLocal.isEmpty) && !protected,
      deleteRemoteBranch: takesRemote,
      extraRemoteBranches: selectedExtraRemoteBranches(for: snapshot),
      deleteOriginalLocalBranch: d.localBranch && !protected,
      extraLocalBranches: extraLocal
    )
  }

  private struct BatchBlocker {
    let laneId: String
    let laneName: String
    let isHard: Bool
    let reason: String
  }

  private var blockers: [BatchBlocker] {
    var out: [BatchBlocker] = []
    for snapshot in activeSelectedSnapshots {
      let assessed = assessment(for: snapshot)
      if let hard = assessed.hardBlockers.first {
        out.append(BatchBlocker(laneId: snapshot.lane.id, laneName: snapshot.lane.displayName, isHard: true, reason: hard.title))
      }
    }
    return out
  }

  private var canConfirmDelete: Bool {
    !busy && !loadingRisks && !activeSelectedSnapshots.isEmpty && !blockers.contains(where: \.isHard)
  }

  private var liveCountsText: String {
    let count = activeSelectedSnapshots.count
    let stayed = max(0, selectableSnapshots.count - count)
    var parts: [String] = []
    if count > 0 { parts.append("Deletes \(count) lane\(count == 1 ? "" : "s")") }
    if stayed > 0 { parts.append("\(stayed) stay\(stayed == 1 ? "s" : "")") }
    return parts.isEmpty ? "Select a lane to delete" : parts.joined(separator: " · ")
  }

  var body: some View {
    NavigationStack {
      ScrollViewReader { proxy in
        ScrollView {
          VStack(alignment: .leading, spacing: 16) {
            tabBar

            if activeTab == .delete {
              deleteBody
            } else {
              archiveBody
            }

            if let errorMessage {
              ADESettingsNotice(message: errorMessage, tone: .crit)
            }
          }
          .padding(16)
          .frame(maxWidth: 640)
          .frame(maxWidth: .infinity)
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
          if activeTab == .delete {
            deleteFooterBar { laneId in
              withAnimation(.smooth) { proxy.scrollTo(laneId, anchor: .center) }
            }
          }
        }
      }
      .adeScreenBackground()
      .adeNavigationGlass()
      .navigationTitle("\(snapshots.count) lanes")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Cancel") { dismiss() }
            .disabled(busy)
        }
      }
      .task {
        await loadRisks()
      }
    }
  }

  private var tabBar: some View {
    HStack(spacing: 2) {
      ForEach(BatchTab.allCases) { tab in
        Button {
          withAnimation(.smooth(duration: 0.2)) { activeTab = tab }
        } label: {
          let selected = activeTab == tab
          HStack(spacing: 5) {
            Image(systemName: tab.symbol)
              .font(.system(size: 11, weight: .medium))
            Text(tab.title)
              .font(.system(size: 12.5, weight: selected ? .semibold : .medium))
          }
          .foregroundStyle(selected ? (tab == .delete ? ADEColor.danger : ADEColor.textPrimary) : ADEColor.textSecondary)
          .frame(maxWidth: .infinity, minHeight: 30)
          .background { if selected { ADEKitSegmentThumb() } }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
      }
    }
    .adeKitSegmentTrack()
  }

  private var deleteBody: some View {
    VStack(alignment: .leading, spacing: 14) {
      if let borrowedWarning = cloudBorrowedDeleteSentence(
        borrowedComputers,
        subject: activeSelectedSnapshots.count == 1 ? .lane : .lanes
      ) {
        ADESettingsNotice(message: borrowedWarning, tone: .warn)
      }

      VStack(alignment: .leading, spacing: 8) {
        HStack {
          HStack(spacing: 6) {
            Text("Lanes")
              .font(.footnote.weight(.semibold))
              .foregroundStyle(ADEColor.textSecondary)
            Text("\(activeSelectedSnapshots.count) of \(selectableSnapshots.count)")
              .font(.caption)
              .foregroundStyle(ADEColor.textMuted)
          }
          Spacer(minLength: 0)
          if selectableSnapshots.count > 1 {
            let allOn = selectableSnapshots.allSatisfy { selectedIds.contains($0.lane.id) }
            Button(allOn ? "Unselect all" : "Select all") {
              let next = !allOn
              for snapshot in selectableSnapshots {
                setSelected(snapshot.lane.id, next)
              }
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(ADEColor.accentText)
            .buttonStyle(.plain)
            .disabled(busy)
          }
        }
        .padding(.horizontal, 4)

        VStack(spacing: 0) {
          ForEach(Array(snapshots.enumerated()), id: \.element.lane.id) { index, snapshot in
            VStack(spacing: 0) {
              if index > 0 { Rectangle().fill(ADEKit.rule).frame(height: 0.75) }
              batchLaneRow(snapshot)
            }
            .id(snapshot.lane.id)
          }
        }
        .adeKitCard(padding: nil)
      }
    }
  }

  @ViewBuilder
  private func batchLaneRow(_ snapshot: LaneListSnapshot) -> some View {
    let lane = snapshot.lane
    let isCloud = isCloudSnapshot(snapshot)
    let isKeptCloud = keptCloudLane(for: snapshot) != nil
    let isCloudAsleep = isCloud && !isKeptCloud && (cloudOpenedByLaneId[lane.id]?.asleep ?? laneRestsOnCloud(lane.id, sync: syncService))
    let isPrimary = lane.laneType == "primary"
    let locked = isPrimary
    let isSelected = !locked && selectedIds.contains(lane.id)
    let risk = effectiveRisk(for: snapshot)
    let fallbackBranch = normalizedPrBranchName(risk.branchRef ?? lane.branchRef)
    let branches = isCloud ? [] : risk.effectiveBranches(fallbackBranch: fallbackBranch)
    let canExpand = isSelected && !isCloud && !branches.isEmpty
    let isExpanded = canExpand && expandedIds.contains(lane.id)
    let assessed = assessment(for: snapshot)
    let emoji = lane.emoji?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let nameColor = isSelected
      ? (lane.color.map { LaneColorPalette.displayColor(forHex: $0, fallback: ADEColor.textPrimary) } ?? ADEColor.textPrimary)
      : ADEColor.textSecondary

    VStack(alignment: .leading, spacing: 0) {
      HStack(alignment: .center, spacing: 8) {
        Button {
          setSelected(lane.id, !isSelected)
        } label: {
          HStack(alignment: .center, spacing: 10) {
            LaneDeleteTick(on: isSelected, quiet: true)
              .opacity(locked ? 0.35 : 1)
            VStack(alignment: .leading, spacing: 2) {
              HStack(alignment: .center, spacing: 5) {
                if !emoji.isEmpty {
                  Text(emoji).font(.subheadline)
                }
                Text(lane.displayName)
                  .font(.subheadline.weight(.semibold))
                  .foregroundStyle(nameColor)
                  .lineLimit(1)
                  .truncationMode(.tail)
                if isCloud {
                  Image(systemName: ADECloudMachine.symbol)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(ADEColor.textMuted)
                    .accessibilityLabel(Brand.cloudName)
                }
                if isSelected && assessed.isHardBlocked {
                  ADEKitTag(text: "Blocked", tone: .crit)
                } else if isKeptCloud {
                  ADEKitTag(text: "Computer deleted", tone: .neutral)
                } else if isCloudAsleep {
                  ADEKitTag(text: "Asleep", tone: .neutral)
                }
              }
              Text(isPrimary ? "Main checkout stays" : (isSelected ? (fallbackBranch.isEmpty ? (isCloud ? Brand.cloudName : "Lane") : fallbackBranch) : "Lane stays"))
                .font(isPrimary || !isSelected || fallbackBranch.isEmpty ? .caption : .caption2.monospaced())
                .foregroundStyle(ADEColor.textMuted)
                .lineLimit(1)
                .truncationMode(.middle)
            }
            Spacer(minLength: 0)
          }
          .padding(.leading, 12)
          .padding(.vertical, 10)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(locked || busy)

        if canExpand {
          let expandLabel = branches.count == 1 ? "Branch" : "\(branches.count) branches"
          LaneDeleteExpandButton(
            label: expandLabel,
            isExpanded: isExpanded,
            accessibilityTitle: "branches for \(lane.displayName)"
          ) {
            withAnimation(.smooth(duration: 0.2)) {
              if expandedIds.remove(lane.id) == nil { expandedIds.insert(lane.id) }
            }
          }
          .padding(.trailing, 12)
        }
      }

      if isSelected && (assessed.isHardBlocked || !assessed.reasons.isEmpty) {
        LaneDeleteRiskCallout(
          laneName: lane.displayName,
          assessment: assessed,
          style: .inline,
          inlineError: nil,
          disabled: busy,
          onUnselect: !locked ? { setSelected(lane.id, false) } : nil,
          onCheckAgain: !locked ? { Task { await refreshRisk(for: snapshot) } } : nil
        )
        .padding(.leading, 40)
        .padding(.trailing, 12)
        .padding(.bottom, isExpanded ? 8 : 10)
      }

      if isExpanded {
        LaneDeleteBranchPickerRows(
          risk: risk,
          fallbackBranch: fallbackBranch,
          deleteLocalBranch: depth(for: lane.id).localBranch,
          deleteRemoteBranch: depth(for: lane.id).remoteBranch,
          extraBranches: extraBranches(for: lane.id),
          disabled: busy,
          onSetLocalBranch: { on in
            var next = depth(for: lane.id)
            next.localBranch = on
            depthsByLane[lane.id] = next
          },
          onSetRemoteBranch: { on in
            var next = depth(for: lane.id)
            next.remoteBranch = on
            depthsByLane[lane.id] = next
          },
          onSetExtraBranch: { branchName, scope, on in
            var next = extraBranches(for: lane.id)
            next.set(branchName, scope: scope, on: on)
            extraBranchesByLane[lane.id] = next
          }
        )
        .padding(.leading, 40)
        .padding(.trailing, 12)
        .padding(.top, 2)
        .padding(.bottom, 12)
      }
    }
  }

  private var archiveBody: some View {
    let hasCloud = snapshots.contains { isCloudSnapshot($0) && $0.lane.archivedAt == nil }
    return VStack(alignment: .leading, spacing: 12) {
      Text(hasCloud
        ? "Hides \(archivableLaneIds.count) active lane\(archivableLaneIds.count == 1 ? "" : "s") from active work. Their work and chats stay."
        : "Hides \(archivableLaneIds.count) active lane\(archivableLaneIds.count == 1 ? "" : "s") from active work. Files and branches stay on disk.")
        .font(.footnote)
        .foregroundStyle(ADEColor.textSecondary)
      Button {
        Task { await archiveSelected() }
      } label: {
        Label("Archive \(archivableLaneIds.count) lane\(archivableLaneIds.count == 1 ? "" : "s")", systemImage: "archivebox")
      }
      .buttonStyle(ADEKitButtonStyle(tone: .warn, wide: true))
      .disabled(busy || archivableLaneIds.isEmpty)
    }
    .adeKitCard(padding: 14)
  }

  private func deleteFooterBar(onJump: @escaping (String) -> Void) -> some View {
    let firstBlocker = blockers.first
    return VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        Text(loadingRisks ? "Checking selected lanes…" : liveCountsText)
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
        Spacer(minLength: 4)
        if let blocker = firstBlocker, !busy, !loadingRisks {
          Button {
            onJump(blocker.laneId)
          } label: {
            HStack(spacing: 4) {
              Text(blockers.count > 1 ? "\(blockers.count) need review" : blocker.laneName)
                .lineLimit(1)
              Image(systemName: "arrow.up.circle")
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(blocker.isHard ? ADEColor.danger : ADEColor.warningText)
          }
          .buttonStyle(.plain)
        }
      }

      Button(role: .destructive) {
        Task { await deleteSelected() }
      } label: {
        HStack(spacing: 8) {
          if busy || loadingRisks { ProgressView().controlSize(.small) }
          Text(
            busy ? "Deleting…"
              : activeSelectedSnapshots.count == 1 ? "Delete 1 lane"
              : "Delete \(activeSelectedSnapshots.count) lanes"
          )
        }
      }
      .buttonStyle(ADEKitButtonStyle(tone: .crit, wide: true))
      .disabled(!canConfirmDelete)
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 10)
    .frame(maxWidth: 640)
    .frame(maxWidth: .infinity)
    .background(.bar)
    .overlay(alignment: .top) { Rectangle().fill(ADEKit.rule).frame(height: 0.75) }
  }

  private func setSelected(_ laneId: String, _ on: Bool) {
    if on {
      selectedIds.insert(laneId)
    } else {
      selectedIds.remove(laneId)
      expandedIds.remove(laneId)
    }
  }

  private func place(_ laneId: String) throws -> SyncPlace {
    guard let place = places[laneId] else { throw syncPlaceChangedError }
    return try place.get()
  }

  @MainActor
  private func loadRisks() async {
    #if DEBUG
    if isPreviewFixture { return }
    #endif
    let targets = selectableSnapshots
    guard !targets.isEmpty else { return }
    loadingRisks = true
    defer { loadingRisks = false }
    let cloudTargets = targets.filter { cloudTarget(for: $0) != nil }
    let keepsCopy: Bool
    if !cloudTargets.isEmpty, let client = await syncService.cloudServerClient() {
      keepsCopy = await client.keepsDeletedLanes()
    } else {
      keepsCopy = false
    }
    for snapshot in targets {
      await refreshRisk(for: snapshot, cloudKeepsCopy: keepsCopy)
    }
  }

  @MainActor
  private func refreshRisk(for snapshot: LaneListSnapshot, cloudKeepsCopy: Bool? = nil) async {
    #if DEBUG
    if isPreviewFixture { return }
    #endif
    if let target = cloudTarget(for: snapshot) {
      guard let client = await syncService.cloudServerClient() else { return }
      let keeps: Bool
      if let cloudKeepsCopy { keeps = cloudKeepsCopy } else { keeps = await client.keepsDeletedLanes() }
      let instance = try? await client.instance(target.instanceId)
      cloudOpenedByLaneId[snapshot.lane.id] = CloudLaneDeleteOpenedRead(
        unpushed: instance?.laneWork?.unpushed ?? target.unpushed,
        restedAt: instance?.savedRestStamp,
        asleep: instance?.isResting ?? laneRestsOnCloud(snapshot.lane.id, sync: syncService),
        keepsCopy: keeps
      )
      return
    }
    if keptCloudLane(for: snapshot) != nil || laneRestsOnCloud(snapshot.lane.id, sync: syncService) {
      return
    }
    guard let resolvedPlace = try? place(snapshot.lane.id) else {
      riskFailedLaneIds.insert(snapshot.lane.id)
      return
    }
    if let fetched = await syncService.laneDeleteRisk(for: snapshot.lane.id, at: resolvedPlace) {
      riskByLaneId[snapshot.lane.id] = fetched
      riskFailedLaneIds.remove(snapshot.lane.id)
      let branchIdentity = "\(fetched.branchMismatch == true)|\(fetched.branchRef ?? "")|\(fetched.checkedOutBranchRef ?? "")"
      if seededBranchIdentityByLane[snapshot.lane.id] != branchIdentity {
        if fetched.branchMismatch == true {
          // Delete the branch the worktree is on now; the lane's recorded branch is opt-in.
          var depth = depthsByLane[snapshot.lane.id] ?? WorkLeadDeleteDepth()
          depth.localBranch = false
          depth.remoteBranch = false
          depthsByLane[snapshot.lane.id] = depth
        } else if seededBranchIdentityByLane[snapshot.lane.id] != nil {
          var depth = depthsByLane[snapshot.lane.id] ?? WorkLeadDeleteDepth()
          depth.localBranch = true
          depthsByLane[snapshot.lane.id] = depth
        }
        let fallback = normalizedPrBranchName(fetched.branchRef ?? snapshot.lane.branchRef)
        extraBranchesByLane[snapshot.lane.id] = LaneDeleteExtraBranches.initial(
          for: fetched.effectiveBranches(fallbackBranch: fallback),
          branchMismatch: fetched.branchMismatch == true
        )
        seededBranchIdentityByLane[snapshot.lane.id] = branchIdentity
      }
    } else {
      riskFailedLaneIds.insert(snapshot.lane.id)
    }
  }

  @MainActor
  private func archiveSelected() async {
    busy = true
    errorMessage = nil
    defer { busy = false }

    var archivedLaneIds: [String] = []
    var failures: [String] = []

    for laneId in archivableLaneIds {
      do {
        try await syncService.setLaneArchived(laneId, archived: true, at: places[laneId] ?? .failure(syncPlaceChangedError))
        archivedLaneIds.append(laneId)
      } catch {
        failures.append("\(laneId) (\(error.localizedDescription))")
      }
    }

    if !archivedLaneIds.isEmpty { await onComplete() }
    if failures.isEmpty { dismiss(); return }
    errorMessage = "Archived \(archivedLaneIds.count)/\(archivableLaneIds.count) lanes. Failed: \(failures.joined(separator: "; "))"
  }

  @MainActor
  private func deleteSelected() async {
    guard canConfirmDelete else { return }
    let targets = activeSelectedSnapshots
    let localTargets = targets.filter { !isCloudSnapshot($0) }
    let cloudTargets = targets.filter { isCloudSnapshot($0) }

    // Capture every lane's confirmed options before dismissing so the person can
    // walk away immediately while SyncService and cloud actions delete in the background.
    struct LocalDeleteSpec {
      let laneId: String
      let displayName: String
      let fallbackBranch: String?
      let placeResult: Result<SyncPlace, Error>
      let priorAssessment: LaneDeleteRowAssessment
      let priorRisk: LaneDeleteRisk
      let priorRiskFailed: Bool
      let deleteBranch: Bool
      let deleteRemoteBranch: Bool
      let force: Bool
      let allowBranchMismatch: Bool
      let extraLocalBranches: [String]
      let extraRemoteBranches: [String]
      let expectedBranch: String?
      let expectedRemoteCommit: String?
    }
    struct CloudDeleteSpec {
      let laneId: String
      let displayName: String
      let kept: CloudLaneWithoutComputer?
      let target: CloudLaneDeleteTarget?
      let restedAt: Double?
    }

    let localSpecs: [LocalDeleteSpec] = localTargets.map { snapshot in
      let laneId = snapshot.lane.id
      let assessed = assessment(for: snapshot)
      let risk = effectiveRisk(for: snapshot)
      let protected = risk.isPrimaryBranchProtected
      let d = depth(for: laneId)
      let takesLocal = d.localBranch && !protected
      let takesRemote = d.remoteBranch && !protected && risk.remoteBranchBlocked == nil && !risk.resolvedRemoteHostKind.isLocalOnly
      let extraLocal = selectedExtraLocalBranches(for: snapshot)
      let extraRemote = risk.resolvedRemoteHostKind.isLocalOnly ? [] : selectedExtraRemoteBranches(for: snapshot)
      return LocalDeleteSpec(
        laneId: laneId,
        displayName: snapshot.lane.displayName,
        fallbackBranch: snapshot.lane.branchRef,
        placeResult: places[laneId] ?? .failure(syncPlaceChangedError),
        priorAssessment: assessed,
        priorRisk: risk,
        priorRiskFailed: riskFailedLaneIds.contains(laneId),
        deleteBranch: takesLocal,
        deleteRemoteBranch: takesRemote,
        force: assessed.hasUnsavedOrUnknown,
        allowBranchMismatch: assessed.hasBranchMismatch,
        extraLocalBranches: extraLocal,
        extraRemoteBranches: extraRemote,
        expectedBranch: nonEmptyTrimmed(risk.branchRef) ?? normalizedPrBranchName(snapshot.lane.branchRef),
        expectedRemoteCommit: takesRemote ? risk.remoteBranchCommit : nil
      )
    }

    let cloudSpecs: [CloudDeleteSpec] = cloudTargets.map { snapshot in
      CloudDeleteSpec(
        laneId: snapshot.lane.id,
        displayName: snapshot.lane.displayName,
        kept: keptCloudLane(for: snapshot),
        target: cloudTarget(for: snapshot),
        restedAt: cloudOpenedByLaneId[snapshot.lane.id]?.restedAt
      )
    }

    let sync = syncService
    let complete = onComplete
    dismiss()

    Task { @MainActor in
      @MainActor func checkLocalSpec(_ spec: LocalDeleteSpec, at resolvedPlace: SyncPlace) async -> String? {
        guard let fresh = await sync.laneDeleteRisk(for: spec.laneId, at: resolvedPlace) else {
          if spec.priorRiskFailed { return nil }
          return "Couldn’t re-check \(spec.displayName) before deleting. Check your connection and try again."
        }
        if !spec.priorRiskFailed, WorkLeadDeleteModel.checkoutIdentityChanged(prior: spec.priorRisk, fresh: fresh) {
          return "\(spec.displayName) switched branches since it was checked. Open Delete again to review its branches."
        }
        let freshProtected = fresh.isPrimaryBranchProtected
        let freshRemoteAllowed = !freshProtected && fresh.remoteBranchBlocked == nil && !fresh.resolvedRemoteHostKind.isLocalOnly
        let freshExtraRemoteAllowed = fresh.resolvedRemoteHostKind.isLocalOnly ? [] : spec.extraRemoteBranches
        let freshAssessment = LaneDeleteRowAssessment.local(
          laneName: spec.displayName,
          branchName: normalizedPrBranchName(fresh.branchRef ?? spec.fallbackBranch),
          risk: fresh,
          checkFailed: false,
          deleteLocalBranch: (spec.deleteBranch || !spec.extraLocalBranches.isEmpty) && !freshProtected,
          deleteRemoteBranch: spec.deleteRemoteBranch && freshRemoteAllowed,
          extraRemoteBranches: freshExtraRemoteAllowed,
          deleteOriginalLocalBranch: spec.deleteBranch && !freshProtected,
          extraLocalBranches: spec.extraLocalBranches
        )
        if freshAssessment.hasUnseenRiskCompared(to: spec.priorAssessment) {
          return freshAssessment.hardBlockers.first?.title
            ?? "\(spec.displayName) changed since it was checked. Open Delete again to review its warnings."
        }
        return nil
      }

      // 0. Preflight ALL selected local lanes BEFORE deleting ANY local or cloud lane.
      var preflightFailures: [String] = []
      var resolvedPlaces: [String: SyncPlace] = [:]
      for spec in localSpecs {
        do {
          let resolvedPlace = try spec.placeResult.get()
          resolvedPlaces[spec.laneId] = resolvedPlace
          if let why = await checkLocalSpec(spec, at: resolvedPlace) {
            preflightFailures.append(why)
          }
        } catch {
          preflightFailures.append("\(spec.displayName): \(SyncUserFacingError.message(for: error))")
        }
      }
      if !preflightFailures.isEmpty {
        ADEHaptics.warning()
        CloudLaneActions.shared.toast = ADEToastMessage(
          text: preflightFailures.count == 1 ? "Couldn’t delete lane" : "Couldn’t delete \(preflightFailures.count) lanes",
          kind: .failure,
          detail: preflightFailures.joined(separator: " ")
        )
        return
      }

      var failures: [String] = []
      var notes: [String] = []
      var deletedAny = false

      // 1. Delete local lanes with bounded concurrency, per-lane spinners, and execution-time re-check.
      let localResults = await runLaneDeleteBatchWithConcurrency(laneIds: localSpecs.map(\.laneId)) { laneId in
        guard let spec = localSpecs.first(where: { $0.laneId == laneId }),
              let resolvedPlace = resolvedPlaces[laneId] else { return }
        if let why = await sync.runBackgroundLaneDeletion(
          spec.laneId,
          at: resolvedPlace,
          deleteBranch: spec.deleteBranch,
          deleteRemoteBranch: spec.deleteRemoteBranch,
          force: spec.force,
          allowBranchMismatch: spec.allowBranchMismatch,
          extraLocalBranches: spec.extraLocalBranches,
          extraRemoteBranches: spec.extraRemoteBranches,
          expectedBranch: spec.expectedBranch,
          expectedRemoteCommit: spec.expectedRemoteCommit,
          preflightCheck: { await checkLocalSpec(spec, at: resolvedPlace) }
        ) {
          throw NSError(domain: "ADE", code: 50, userInfo: [NSLocalizedDescriptionKey: why])
        }
      }

      for result in localResults {
        let name = localSpecs.first(where: { $0.laneId == result.laneId })?.displayName ?? result.laneId
        switch result.result {
        case .success:
          deletedAny = true
        case .failure(let error):
          failures.append("\(name): \(SyncUserFacingError.message(for: error))")
        }
      }

      // 2. Delete cloud lanes one at a time.
      for spec in cloudSpecs {
        if let kept = spec.kept {
          if await KeptCloudLane.delete(kept, sync: sync) {
            deletedAny = true
          } else {
            failures.append("Couldn’t delete \(spec.displayName).")
          }
          continue
        }
        guard let target = spec.target else {
          failures.append("\(Brand.name) couldn’t find \(spec.displayName)’s computer on your account.")
          continue
        }
        guard let client = await sync.cloudServerClient() else {
          failures.append("Sign in to \(Brand.name), then try again.")
          continue
        }
        if let why = await CloudLaneComputerDelete.notOnThisAccount(target.instanceId, client: client) {
          failures.append("\(spec.displayName): \(why)")
          continue
        }
        let outcome = await CloudLaneComputerDelete.run(
          client: client,
          instanceId: target.instanceId,
          accountMachineKey: target.accountMachineKey,
          laneId: target.laneId,
          name: target.laneName,
          onlyIfRestedAt: spec.restedAt,
          sync: sync
        )
        if outcome.keptByPerson { continue }
        if outcome.checkAgain {
          failures.append("\(spec.displayName): \(outcome.failure ?? "This computer was used after \(Brand.name) checked its work. Check again, then delete.")")
          continue
        }
        if let why = outcome.failure {
          failures.append("\(spec.displayName): \(why)")
          continue
        }
        CloudLaneActions.shared.deleted(instanceId: target.instanceId)
        deletedAny = true
        if outcome.chatsLeft {
          notes.append("\(spec.displayName): \(Brand.name) couldn’t delete all its chats; remove the rest in Work.")
        }
      }

      if !cloudSpecs.isEmpty { await sync.refreshCloudServerInstances() }
      if deletedAny { await complete() }
      if !failures.isEmpty {
        ADEHaptics.error()
        CloudLaneActions.shared.toast = ADEToastMessage(
          text: failures.count == 1 ? "Couldn’t delete lane" : "Couldn’t delete \(failures.count) lanes",
          kind: .failure,
          detail: failures.joined(separator: " ")
        )
      } else if !notes.isEmpty {
        CloudLaneActions.shared.toast = ADEToastMessage(
          text: "Deleted lanes",
          kind: .info,
          detail: notes.joined(separator: " ")
        )
      }
    }
  }
}
