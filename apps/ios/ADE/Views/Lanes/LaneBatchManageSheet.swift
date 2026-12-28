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
  @State private var extraBranchesSeeded: Set<String> = []
  @State private var expandedIds: Set<String> = []
  @State private var riskByLaneId: [String: LaneDeleteRisk] = [:]
  @State private var riskFailedLaneIds: Set<String> = []
  @State private var cloudOpenedByLaneId: [String: CloudLaneDeleteOpenedRead] = [:]
  @State private var loadingRisks = false
  @State private var deletedIds: Set<String> = []
  @State private var rowErrors: [String: String] = [:]
  @State private var errorMessage: String?
  @State private var busy = false
  @State private var retry = false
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
    for snapshot in snapshots {
      if let risk = previewRisksByLaneId[snapshot.lane.id] {
        let fallback = normalizedPrBranchName(risk.branchRef ?? snapshot.lane.branchRef)
        seededExtra[snapshot.lane.id] = LaneDeleteExtraBranches.initial(
          for: risk.effectiveBranches(fallbackBranch: fallback),
          branchMismatch: risk.branchMismatch == true
        )
      }
    }
    _extraBranchesByLane = State(initialValue: seededExtra)
    _extraBranchesSeeded = State(initialValue: Set(previewRisksByLaneId.keys))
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
    snapshots.filter {
      $0.lane.laneType != "primary" && !deletedIds.contains($0.lane.id)
    }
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
      .filter { $0.archivedAt == nil && $0.laneType != "primary" && !deletedIds.contains($0.id) }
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
    guard selectedIds.contains(snapshot.lane.id), !deletedIds.contains(snapshot.lane.id) else { return .clean }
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
    let takesRemote = !checkFailed && d.remoteBranch && !protected && risk.remoteBranchBlocked == nil && !risk.resolvedRemoteHostKind.isLocalOnly
    return LaneDeleteRowAssessment.local(
      laneName: snapshot.lane.displayName,
      branchName: normalizedPrBranchName(risk.branchRef ?? snapshot.lane.branchRef),
      risk: checkFailed ? nil : risk,
      checkFailed: checkFailed,
      deleteLocalBranch: d.localBranch && !protected,
      deleteRemoteBranch: takesRemote,
      extraRemoteBranches: selectedExtraRemoteBranches(for: snapshot)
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
      } else if let err = rowErrors[snapshot.lane.id] {
        out.append(BatchBlocker(laneId: snapshot.lane.id, laneName: snapshot.lane.displayName, isHard: false, reason: err))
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
    if !deletedIds.isEmpty { parts.append("\(deletedIds.count) deleted") }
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
          Button(deletedIds.isEmpty ? "Cancel" : "Close") { dismiss() }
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
      if !deletedIds.isEmpty {
        HStack(spacing: 8) {
          Text("\(deletedIds.count) deleted")
            .font(.caption.weight(.semibold))
            .foregroundStyle(ADEColor.success)
          Text("·").foregroundStyle(ADEColor.textMuted)
          Text("\(selectableSnapshots.count) remaining")
            .font(.caption.weight(.semibold))
            .foregroundStyle(ADEColor.warningText)
          Spacer(minLength: 0)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(ADEColor.warning.opacity(0.08), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
      }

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
    let isDone = deletedIds.contains(lane.id)
    let isCloud = isCloudSnapshot(snapshot)
    let isKeptCloud = keptCloudLane(for: snapshot) != nil
    let isCloudAsleep = isCloud && !isKeptCloud && (cloudOpenedByLaneId[lane.id]?.asleep ?? laneRestsOnCloud(lane.id, sync: syncService))
    let isPrimary = lane.laneType == "primary"
    let locked = isPrimary || isDone
    let isSelected = !locked && selectedIds.contains(lane.id)
    let risk = effectiveRisk(for: snapshot)
    let fallbackBranch = normalizedPrBranchName(risk.branchRef ?? lane.branchRef)
    let branches = isCloud ? [] : risk.effectiveBranches(fallbackBranch: fallbackBranch)
    let canExpand = isSelected && !isCloud && !branches.isEmpty
    let isExpanded = canExpand && expandedIds.contains(lane.id)
    let assessed = assessment(for: snapshot)
    let rowError = rowErrors[lane.id]
    let emoji = lane.emoji?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let nameColor = isSelected
      ? (lane.color.map { LaneColorPalette.displayColor(forHex: $0, fallback: ADEColor.textPrimary) } ?? ADEColor.textPrimary)
      : ADEColor.textSecondary

    if isDone {
      HStack(spacing: 10) {
        Image(systemName: "checkmark.circle.fill")
          .font(.callout)
          .foregroundStyle(ADEColor.success)
        if !emoji.isEmpty {
          Text(emoji).font(.subheadline)
        }
        Text(lane.displayName)
          .font(.subheadline)
          .foregroundStyle(ADEColor.textMuted)
          .lineLimit(1)
        Spacer(minLength: 4)
        Text("Deleted")
          .font(.caption.weight(.medium))
          .foregroundStyle(ADEColor.success)
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 10)
    } else {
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
                  if rowError != nil {
                    ADEKitTag(text: "Failed", tone: .crit)
                  } else if isSelected && assessed.isHardBlocked {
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

        if rowError != nil || (isSelected && (assessed.isHardBlocked || !assessed.reasons.isEmpty)) {
          LaneDeleteRiskCallout(
            laneName: lane.displayName,
            assessment: assessed,
            style: .inline,
            inlineError: rowError,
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
              : retry ? "Retry remaining"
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
      rowErrors.removeValue(forKey: laneId)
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
      if !extraBranchesSeeded.contains(snapshot.lane.id) {
        let fallback = normalizedPrBranchName(fetched.branchRef ?? snapshot.lane.branchRef)
        extraBranchesByLane[snapshot.lane.id] = LaneDeleteExtraBranches.initial(
          for: fetched.effectiveBranches(fallbackBranch: fallback),
          branchMismatch: fetched.branchMismatch == true
        )
        extraBranchesSeeded.insert(snapshot.lane.id)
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
    busy = true
    errorMessage = nil
    rowErrors = [:]
    defer { busy = false }

    let targets = activeSelectedSnapshots
    let localTargets = targets.filter { !isCloudSnapshot($0) }
    let cloudTargets = targets.filter { isCloudSnapshot($0) }

    // Preflight all selected local lanes BEFORE deleting any lane so newly discovered
    // work, branch switches, or nested repos halt for review instead of being auto-approved.
    var preflightFailed = false
    for snapshot in localTargets {
      let priorAssessment = assessment(for: snapshot)
      if let resolvedPlace = try? place(snapshot.lane.id),
         let fresh = await syncService.laneDeleteRisk(for: snapshot.lane.id, at: resolvedPlace)
      {
        riskByLaneId[snapshot.lane.id] = fresh
        let freshAssessment = assessment(for: snapshot)
        if freshAssessment.hasUnseenRiskCompared(to: priorAssessment) {
          rowErrors[snapshot.lane.id] = freshAssessment.hardBlockers.first?.title
            ?? "This lane changed since it was checked. Review its warnings and try again."
          if freshAssessment.hasBranchMismatch && !priorAssessment.hasBranchMismatch {
            expandedIds.insert(snapshot.lane.id)
          }
          preflightFailed = true
        }
      } else if !priorAssessment.hasUnsavedOrUnknown {
        rowErrors[snapshot.lane.id] = "Couldn’t re-check this lane before deleting. Try again."
        preflightFailed = true
      }
    }
    if preflightFailed {
      retry = true
      ADEHaptics.warning()
      return
    }

    var newlyDeleted: [String] = []

    // 1. Delete local lanes with bounded concurrency.
    let localResults = await runLaneDeleteBatchWithConcurrency(laneIds: localTargets.map(\.lane.id)) { laneId in
      guard let snapshot = localTargets.first(where: { $0.lane.id == laneId }) else { return }
      let assessed = assessment(for: snapshot)
      let risk = effectiveRisk(for: snapshot)
      let protected = risk.isPrimaryBranchProtected
      let d = depth(for: laneId)
      let takesLocal = d.localBranch && !protected
      let takesRemote = d.remoteBranch && !protected && risk.remoteBranchBlocked == nil && !risk.resolvedRemoteHostKind.isLocalOnly
      try await syncService.deleteLane(
        laneId,
        at: place(laneId),
        deleteBranch: takesLocal,
        deleteRemoteBranch: takesRemote,
        force: assessed.hasUnsavedOrUnknown,
        allowBranchMismatch: assessed.hasBranchMismatch,
        extraLocalBranches: selectedExtraLocalBranches(for: snapshot),
        extraRemoteBranches: selectedExtraRemoteBranches(for: snapshot),
        expectedBranch: nonEmptyTrimmed(risk.branchRef) ?? normalizedPrBranchName(snapshot.lane.branchRef),
        expectedRemoteCommit: takesRemote ? risk.remoteBranchCommit : nil
      )
    }

    for result in localResults {
      switch result.result {
      case .success:
        deletedIds.insert(result.laneId)
        selectedIds.remove(result.laneId)
        expandedIds.remove(result.laneId)
        newlyDeleted.append(result.laneId)
      case .failure(let error):
        rowErrors[result.laneId] = SyncUserFacingError.message(for: error)
      }
    }

    // 2. Delete cloud lanes one at a time (each may ask "Delete without a copy").
    var touchedCloud = false
    for snapshot in cloudTargets {
      let laneId = snapshot.lane.id
      if let kept = keptCloudLane(for: snapshot) {
        touchedCloud = true
        if await KeptCloudLane.delete(kept, sync: syncService) {
          deletedIds.insert(laneId)
          selectedIds.remove(laneId)
          newlyDeleted.append(laneId)
        } else {
          rowErrors[laneId] = "Couldn’t delete \(snapshot.lane.displayName)."
        }
        continue
      }
      guard let target = cloudTarget(for: snapshot) else {
        rowErrors[laneId] = "\(Brand.name) couldn’t find this lane’s computer on your account."
        continue
      }
      touchedCloud = true
      guard let client = await syncService.cloudServerClient() else {
        rowErrors[laneId] = "Sign in to \(Brand.name), then try again."
        continue
      }
      if let why = await CloudLaneComputerDelete.notOnThisAccount(target.instanceId, client: client) {
        rowErrors[laneId] = why
        continue
      }
      let opened = cloudOpenedByLaneId[laneId]
      let outcome = await CloudLaneComputerDelete.run(
        client: client,
        instanceId: target.instanceId,
        accountMachineKey: target.accountMachineKey,
        laneId: target.laneId,
        name: target.laneName,
        onlyIfRestedAt: opened?.restedAt,
        sync: syncService
      )
      if outcome.keptByPerson {
        rowErrors[laneId] = "Kept."
        continue
      }
      if outcome.checkAgain {
        rowErrors[laneId] = outcome.failure ?? "This computer was used after \(Brand.name) checked its work. Check again, then delete."
        await refreshRisk(for: snapshot)
        continue
      }
      if let why = outcome.failure {
        rowErrors[laneId] = why
        continue
      }
      CloudLaneActions.shared.deleted(instanceId: target.instanceId)
      deletedIds.insert(laneId)
      selectedIds.remove(laneId)
      newlyDeleted.append(laneId)
    }

    if touchedCloud { await syncService.refreshCloudServerInstances() }
    if !newlyDeleted.isEmpty { await onComplete() }
    if rowErrors.isEmpty { dismiss(); return }
    retry = true
    ADEHaptics.error()
  }
}
