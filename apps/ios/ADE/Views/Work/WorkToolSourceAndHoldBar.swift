import SwiftUI

// MARK: - Desktop-parity Source Switcher & Tool Hold Bar
//
// Native iOS mirror of Desktop's `WorkToolPanelBar.tsx` + `ToolHoldBar.tsx`.
// Used inside BOTH:
//   1. `WorkUnifiedToolsDrawer` / `DuoToolsPane` device tool tabs (`WorkDeviceSourceBar`)
//   2. `LiveStage` floating menus & top bar (`LiveStageSourceSwitcherRow` & `LiveStageHoldSection`)
//
// Semantics match Desktop 1:1:
// - When idle/free: picking a machine writes `chat.setDeviceSource` (or falls back
//   to view-only on older brains) and flips the active stream/panel in place.
// - When the agent is actively using the device: picking another machine asks
//   the agent cleanly on the chat's send path ("Please switch the … to …") rather
//   than yanking the device away mid-turn.
// - Unified Take over / Return to agent bar backed by `workTools.takeOver` &
//   `workTools.handBack`.

struct WorkDeviceSourceBar: View {
  let kind: WorkDeviceKind
  let sessionId: String
  let laneId: String
  /// Non-nil when an agent is currently driving this tool.
  var agentActivity: String? = nil
  /// Optional device model label (e.g. "iPhone 17 Pro") shown ahead of the machine name.
  var deviceLabel: String? = nil
  var remoteDevices: [WorkRemoteWorkDevice] = []
  /// Authoritative target resolved by `workDrawerResolveTarget`, so the pill
  /// reflects auto-routed remote/cloud streams and leaves selection empty when
  /// `.unsupportedLocal` (allowing the user to pick even a single Mac/Cloud option).
  var resolvedTarget: WorkDrawerTargetResolution? = nil
  var accentColor: Color = ADEColor.accent
  /// Called after an idle source switch succeeds (or view-only pick) so the tool/stage updates in place.
  var onSwitchSource: ((WorkToolMachineOption) -> Void)? = nil
  /// Called when the agent is driving and the person picks another source.
  var onAskAgent: ((String) -> Void)? = nil

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var sourcesStore = WorkChatDeviceSourcesStore.shared
  @ObservedObject private var holdsStore = WorkChatToolHoldsStore.shared
  @ObservedObject private var accountCloud = AccountCloudStore.shared
  @State private var handBackNote = ""
  @State private var switchError: String?

  private var syncService: SyncService { syncPublishes.service }
  private var sessionState: WorkChatDeviceSourcesStore.SessionState { sourcesStore.state(for: sessionId) }
  private var chosenChoice: WorkDeviceSourceChoice? { sessionState.sources[kind] }
  private var options: [WorkToolMachineOption] {
    syncService.workToolMachineOptions(
      for: kind,
      sessionId: sessionId,
      laneId: laneId,
      remoteDevices: remoteDevices,
      chosen: chosenChoice
    )
  }

  private var selectedOption: WorkToolMachineOption? {
    if let pending = sessionState.pendingKeyByKind[kind],
       let match = options.first(where: { $0.key.lowercased() == pending.lowercased() }) {
      return match
    }
    if let resolvedTarget {
      switch resolvedTarget {
      case .cloudIphone:
        return options.first(where: \.isCloudIphone)
      case .unsupportedLocal:
        return nil
      case .pendingRemote(let machineKey, let machineName):
        return options.first(where: { !$0.isChat && !$0.isCloudIphone && $0.key.caseInsensitiveCompare(machineKey) == .orderedSame })
          ?? options.first(where: { !$0.isChat && !$0.isCloudIphone && $0.name.caseInsensitiveCompare(machineName) == .orderedSame })
      case .lane(let targetLane, let machineName, let isRemote):
        if !isRemote {
          return options.first(where: \.isChat)
        }
        if let byLane = options.first(where: { $0.remoteLaneId == targetLane }) {
          return byLane
        }
        if let parsed = workParseRemoteLaneId(targetLane),
           let byKey = options.first(where: { !$0.isChat && !$0.isCloudIphone && $0.key.caseInsensitiveCompare(parsed.machineKey) == .orderedSame }) {
          return byKey
        }
        return options.first(where: { !$0.isChat && !$0.isCloudIphone && $0.name.caseInsensitiveCompare(machineName) == .orderedSame })
      }
    }
    if let chosen = chosenChoice,
       let match = options.first(where: { $0.key.lowercased() == chosen.machineKey.lowercased() }) {
      return match
    }
    return options.first(where: \.isChat) ?? options.first
  }

  private var activeHold: WorkToolHoldRecord? {
    guard let holdKind = kind.holdKind else { return nil }
    return holdsStore.hold(sessionId: sessionId, kind: holdKind)
  }

  private var isAgentActive: Bool {
    guard let activity = agentActivity?.trimmingCharacters(in: .whitespacesAndNewlines),
          !activity.isEmpty else { return false }
    return true
  }

  private var pendingKey: String? { sessionState.pendingKeyByKind[kind] }

  private var cloudIphoneRateShort: String? {
    guard let adWords = CloudAdPriceWords(accountCloud.account) else { return nil }
    if let live = adWords.pricing.phone {
      return adWords.compactPriceNow(CloudShownPrice(phone: live))
    }
    if let phone = accountCloud.account?.catalog?.phone {
      return adWords.rate(CloudRatePair(fullMilli: phone.milliPerMinute, adMilli: phone.adMilliPerMinute), unit: .minute)
    }
    return nil
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if let holdKind = kind.holdKind,
         activeHold != nil || isAgentActive || syncService.supportsWorkToolHolds(sessionId: sessionId) {
        holdBar(holdKind: holdKind)
      }
      if !options.isEmpty, activeHold?.isHeld != true {
        sourceRow
      }
      if let err = switchError ?? holdsStore.lastError {
        Text(err)
          .font(.caption)
          .foregroundStyle(ADEColor.warning)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .task(id: "\(sessionId)|\(kind.rawValue)") {
      await sourcesStore.loadIfNeeded(sessionId: sessionId, using: syncService)
      await holdsStore.refresh(sessionId: sessionId, laneId: laneId, using: syncService)
    }
  }

  private var sourceChipTitle: String {
    let machineName = selectedOption?.name ?? "Pick a computer"
    if let selected = selectedOption, selected.isCloudIphone {
      return selected.name
    }
    if let deviceLabel = nonEmptyTrimmed(deviceLabel) {
      return "\(deviceLabel) · \(machineName)"
    }
    return machineName
  }

  private var sourceRow: some View {
    HStack(spacing: 8) {
      ADEMenu {
        Section(isAgentActive ? "Ask the agent to use" : (sessionState.unsupported ? "Show the \(kind.noun) of" : "Run the \(kind.noun) on")) {
          ForEach(options) { option in
            let isSelected = option.key.lowercased() == selectedOption?.key.lowercased()
            Button {
              handlePick(option)
            } label: {
              HStack {
                Label(
                  option.isCloudIphone && cloudIphoneRateShort != nil
                    ? "\(option.name) (\(cloudIphoneRateShort!))"
                    : (option.online ? option.name : "\(option.name) · offline"),
                  systemImage: isSelected ? "checkmark" : option.symbolName
                )
              }
            }
            .disabled(pendingKey != nil && !isSelected)
          }
        }
        if sessionState.unsupported && !isAgentActive {
          Section {
            Text("Older \(Brand.name) on this machine: picking changes this view only.")
          }
        }
      } label: {
        HStack(spacing: 6) {
          if pendingKey != nil {
            ProgressView()
              .controlSize(.mini)
          } else {
            Image(systemName: selectedOption?.symbolName ?? "desktopcomputer")
              .font(.system(size: 12, weight: .semibold))
              .foregroundStyle(selectedOption?.isCloudIphone == true ? ADEColor.accent : ADEColor.textSecondary)
          }
          Text(sourceChipTitle)
            .font(.footnote.weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
            .truncationMode(.middle)
          if let selected = selectedOption, !selected.online {
            Text("offline")
              .font(.caption2)
              .foregroundStyle(ADEColor.textMuted)
          }
          Image(systemName: "chevron.down")
            .font(.system(size: 10, weight: .bold))
            .foregroundStyle(ADEColor.textMuted)
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 7)
        .background(ADEColor.surfaceBackground, in: Capsule(style: .continuous))
        .overlay(Capsule(style: .continuous).stroke(ADEColor.border.opacity(0.55), lineWidth: 1))
      }
      .accessibilityLabel("\(kind.noun) source: \(sourceChipTitle)")
      .accessibilityIdentifier("WorkTool.SourceSwitcher.\(kind.rawValue)")

      Spacer(minLength: 0)
    }
  }

  @ViewBuilder
  private func holdBar(holdKind: String) -> some View {
    let busy = holdsStore.isBusy(sessionId: sessionId, kind: holdKind)
    let canHold = syncService.supportsWorkToolHolds(sessionId: sessionId)

    if let hold = activeHold, hold.isHeld {
      VStack(alignment: .leading, spacing: 8) {
        HStack(spacing: 8) {
          HStack(spacing: 5) {
            Circle()
              .fill(accentColor)
              .frame(width: 7, height: 7)
            Text("You have it")
              .font(.caption.weight(.semibold))
              .foregroundStyle(ADEColor.textPrimary)
          }
          .padding(.horizontal, 8)
          .padding(.vertical, 3)
          .background(accentColor.opacity(0.2), in: Capsule())

          if let since = hold.takenAt ?? hold.startedAt, let start = workActivityTimestamp(since) {
            TimelineView(.periodic(from: .now, by: 1)) { ctx in
              Text(formatHoldElapsed(from: start, to: ctx.date))
                .font(.caption.monospacedDigit())
                .foregroundStyle(ADEColor.textSecondary)
            }
          }
          Spacer(minLength: 0)
          Button {
            ADEHaptics.light()
            Task {
              let ok = await holdsStore.handBack(sessionId: sessionId, kind: holdKind, laneId: laneId, note: handBackNote, using: syncService)
              if ok { handBackNote = "" }
            }
          } label: {
            Text(busy ? "Returning…" : "Return to agent")
              .font(.caption.weight(.semibold))
              .foregroundStyle(.white)
              .padding(.horizontal, 10)
              .padding(.vertical, 6)
              .background(accentColor, in: Capsule())
          }
          .buttonStyle(.plain)
          .disabled(busy)
          .accessibilityIdentifier("WorkTool.ReturnToAgent.\(holdKind)")
        }
        TextField("Optional note for the agent…", text: $handBackNote)
          .font(.caption)
          .textFieldStyle(.roundedBorder)
          .submitLabel(.done)
          .onSubmit {
            Task {
              let ok = await holdsStore.handBack(sessionId: sessionId, kind: holdKind, laneId: laneId, note: handBackNote, using: syncService)
              if ok { handBackNote = "" }
            }
          }
      }
      .padding(10)
      .background(accentColor.opacity(0.11), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(accentColor.opacity(0.45), lineWidth: 1))
    } else if let hold = activeHold, hold.isWaiting {
      HStack(spacing: 8) {
        Image(systemName: "hand.wave.fill")
          .font(.subheadline)
          .foregroundStyle(ADEColor.warning)
        VStack(alignment: .leading, spacing: 1) {
          Text("Agent needs you")
            .font(.caption.weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
          if let reason = hold.reason {
            Text(reason)
              .font(.caption2)
              .foregroundStyle(ADEColor.textSecondary)
              .lineLimit(2)
          }
        }
        Spacer(minLength: 4)
        if canHold {
          Button {
            ADEHaptics.light()
            Task { _ = await holdsStore.takeOver(sessionId: sessionId, kind: holdKind, laneId: laneId, using: syncService) }
          } label: {
            Text(busy ? "Taking…" : "Take over")
              .font(.caption.weight(.semibold))
              .foregroundStyle(.black)
              .padding(.horizontal, 10)
              .padding(.vertical, 6)
              .background(ADEColor.warning, in: Capsule())
          }
          .buttonStyle(.plain)
          .disabled(busy)
          .accessibilityIdentifier("WorkTool.TakeOver.\(holdKind)")
        }
      }
      .padding(10)
      .background(ADEColor.warning.opacity(0.1), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(ADEColor.warning.opacity(0.4), lineWidth: 1))
    } else if isAgentActive {
      HStack(spacing: 8) {
        Circle()
          .fill(accentColor)
          .frame(width: 7, height: 7)
        Text("Agent: \(agentActivity ?? "")")
          .font(.caption.weight(.medium))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
        Spacer(minLength: 4)
        if canHold {
          Button {
            ADEHaptics.light()
            Task { _ = await holdsStore.takeOver(sessionId: sessionId, kind: holdKind, laneId: laneId, using: syncService) }
          } label: {
            Label(busy ? "Taking…" : "Take over", systemImage: "hand.raised.fill")
              .font(.caption.weight(.semibold))
              .foregroundStyle(ADEColor.textPrimary)
              .padding(.horizontal, 10)
              .padding(.vertical, 5)
              .background(ADEColor.surfaceBackground, in: Capsule())
              .overlay(Capsule().stroke(ADEColor.border.opacity(0.6), lineWidth: 1))
          }
          .buttonStyle(.plain)
          .disabled(busy)
          .accessibilityIdentifier("WorkTool.TakeOver.\(holdKind)")
        }
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 8)
      .background(ADEColor.surfaceBackground.opacity(0.7), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
    }
  }

  private func handlePick(_ option: WorkToolMachineOption) {
    guard option.key.lowercased() != selectedOption?.key.lowercased() else { return }
    ADEHaptics.light()
    switchError = nil
    if isAgentActive {
      onAskAgent?(option.askAgentSentence(for: kind))
      return
    }
    Task {
      let result = await sourcesStore.setSource(sessionId: sessionId, kind: kind, option: option, using: syncService)
      if result.ok {
        onSwitchSource?(option)
      } else if let err = result.error {
        switchError = err
      }
    }
  }
}

// MARK: - LiveStage Source Switcher & Hold Controls (Dark Glass)

/// Compact dark-glass source switcher row inside `LiveStageMenuPanel` (and top
/// bar pill in `LiveStage`), letting the user flip between local Mac simulators,
/// remote Mac simulators, and DAEX Cloud iPhone in place.
struct LiveStageSourceSwitcherRow: View {
  let kind: WorkDeviceKind
  let sessionId: String?
  let laneId: String
  var currentLabel: String? = nil
  var isAgentActive: Bool = false
  /// Renders as a cohesive rounded Slot-5 row inside `LiveStageOrbMenu` and
  /// omits itself when only one source exists (already shown in the header).
  var orbStyle: Bool = false
  var onMenuDismiss: () -> Void = {}

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var sourcesStore = WorkChatDeviceSourcesStore.shared
  @ObservedObject private var stage = LiveStage.shared
  @Environment(\.liveStageEmbeddedInDrawer) private var embeddedInDrawer
  @State private var switching = false

  private var syncService: SyncService { syncPublishes.service }
  private var remoteDevices: [WorkRemoteWorkDevice] { stage.session?.sourceContext?.remoteDevices ?? [] }

  private var chosenChoice: WorkDeviceSourceChoice? {
    guard let sessionId else { return nil }
    return sourcesStore.choice(for: kind, sessionId: sessionId)
  }

  private var options: [WorkToolMachineOption] {
    guard let sessionId, !sessionId.isEmpty else { return [] }
    return syncService.workToolMachineOptions(
      for: kind,
      sessionId: sessionId,
      laneId: laneId,
      remoteDevices: remoteDevices,
      chosen: chosenChoice
    )
  }

  private var activeOption: WorkToolMachineOption? {
    if stage.session?.kind == .cloudIphone {
      return options.first(where: \.isCloudIphone)
    }
    // Match the ACTUAL active viewer laneId first (so a remote Mac Studio
    // simulator shows Mac Studio checked even before an explicit preference is saved).
    if !laneId.isEmpty,
       let byLane = options.first(where: { $0.remoteLaneId == laneId }) {
      return byLane
    }
    if let parsed = workParseRemoteLaneId(laneId),
       let byMachine = options.first(where: { $0.key.lowercased() == parsed.machineKey.lowercased() }) {
      return byMachine
    }
    if let chatLaneId = stage.session?.sourceContext?.chatLaneId, laneId == chatLaneId,
       let chatOpt = options.first(where: \.isChat) {
      return chatOpt
    }
    if let chosen = chosenChoice,
       let match = options.first(where: { $0.key.lowercased() == chosen.machineKey.lowercased() }) {
      return match
    }
    return options.first(where: \.isChat) ?? options.first
  }

  var body: some View {
    if !embeddedInDrawer, let sessionId, !options.isEmpty {
      if options.count > 1 {
        ADEMenu {
          Section(isAgentActive ? "Ask the agent to use" : "Switch \(kind.noun) source") {
            ForEach(options) { option in
              let selected = option.key.lowercased() == activeOption?.key.lowercased()
              Button {
                pick(option, sessionId: sessionId)
              } label: {
                Label(
                  option.online ? option.name : "\(option.name) · offline",
                  systemImage: selected ? "checkmark" : option.symbolName
                )
              }
              .disabled(switching && !selected)
            }
          }
        } label: {
          if orbStyle {
            LiveStageOrbRowLabel(
              title: "Source",
              systemImage: activeOption?.symbolName ?? "arrow.triangle.2.circlepath",
              detail: currentLabel ?? activeOption?.name ?? "Switch",
              tint: activeOption?.isCloudIphone == true ? ADEColor.accent : .white
            )
          } else {
            LiveStageMenuRowLabel(
              title: "Source",
              systemImage: activeOption?.symbolName ?? "arrow.triangle.2.circlepath",
              detail: currentLabel ?? activeOption?.name ?? "Switch",
              tint: activeOption?.isCloudIphone == true ? ADEColor.accent : .white
            )
          }
        }
        .menuOrder(.fixed)
        .accessibilityIdentifier("LiveStage.SourceSwitcher")
        .task(id: sessionId) {
          await sourcesStore.loadIfNeeded(sessionId: sessionId, using: syncService)
        }
      } else if !orbStyle, let sole = activeOption {
        LiveStageMenuRowLabel(
          title: "Source",
          systemImage: sole.symbolName,
          detail: currentLabel ?? sole.name,
          tint: .white.opacity(0.8)
        )
        .accessibilityIdentifier("LiveStage.SourceInfo")
      }
    }
  }

  private func pick(_ option: WorkToolMachineOption, sessionId: String) {
    guard option.key.lowercased() != activeOption?.key.lowercased() else { return }
    ADEHaptics.light()
    onMenuDismiss()
    if isAgentActive {
      stage.session?.sourceContext?.onAskAgent?(option.askAgentSentence(for: kind))
      return
    }
    let expectedSessionId = stage.session?.id
    let defaultLaneId = stage.session?.sourceContext?.chatLaneId ?? laneId
    switching = true
    Task {
      defer { switching = false }
      let result = await sourcesStore.setSource(sessionId: sessionId, kind: kind, option: option, using: syncService)
      if result.ok {
        stage.switchDeviceSource(
          kind: kind,
          to: option,
          defaultLaneId: defaultLaneId,
          chatSessionId: sessionId,
          expectedSessionId: expectedSessionId
        )
      }
    }
  }
}

/// Top-edge thumb-friendly Source Switcher glass pill inside `LiveStage`
/// (visible when the menu is open or as a quick pill on Cloud iPhone / devices
/// with multiple sources).
struct LiveStageTopSourcePill: View {
  let kind: WorkDeviceKind
  let sessionId: String?
  let laneId: String
  let title: String
  var isAgentActive: Bool = false
  var onBeforePick: () -> Void = {}

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var sourcesStore = WorkChatDeviceSourcesStore.shared
  @ObservedObject private var stage = LiveStage.shared
  @Environment(\.liveStageEmbeddedInDrawer) private var embeddedInDrawer

  private var syncService: SyncService { syncPublishes.service }
  private var remoteDevices: [WorkRemoteWorkDevice] { stage.session?.sourceContext?.remoteDevices ?? [] }

  private var options: [WorkToolMachineOption] {
    guard let sessionId, !sessionId.isEmpty else { return [] }
    return syncService.workToolMachineOptions(
      for: kind,
      sessionId: sessionId,
      laneId: laneId,
      remoteDevices: remoteDevices,
      chosen: sourcesStore.choice(for: kind, sessionId: sessionId)
    )
  }

  private var activeOption: WorkToolMachineOption? {
    if stage.session?.kind == .cloudIphone {
      return options.first(where: \.isCloudIphone)
    }
    if let sessionId, let chosen = sourcesStore.choice(for: kind, sessionId: sessionId),
       let match = options.first(where: { $0.key.lowercased() == chosen.machineKey.lowercased() }) {
      return match
    }
    return options.first(where: \.isChat) ?? options.first
  }

  var body: some View {
    if !embeddedInDrawer, options.count > 1, let sessionId {
      ADEMenu {
        Section(isAgentActive ? "Ask the agent to use" : "Switch \(kind.noun) source") {
          ForEach(options) { option in
            let selected = option.key.lowercased() == activeOption?.key.lowercased()
            Button {
              ADEHaptics.light()
              onBeforePick()
              if isAgentActive {
                stage.session?.sourceContext?.onAskAgent?(option.askAgentSentence(for: kind))
                return
              }
              Task {
                let result = await sourcesStore.setSource(sessionId: sessionId, kind: kind, option: option, using: syncService)
                if result.ok {
                  stage.switchDeviceSource(kind: kind, to: option, defaultLaneId: stage.session?.sourceContext?.chatLaneId ?? laneId, chatSessionId: sessionId)
                }
              }
            } label: {
              Label(
                option.online ? option.name : "\(option.name) · offline",
                systemImage: selected ? "checkmark" : option.symbolName
              )
            }
          }
        }
      } label: {
        HStack(spacing: 6) {
          Image(systemName: activeOption?.symbolName ?? "iphone")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(activeOption?.isCloudIphone == true ? ADEColor.accent : .white.opacity(0.9))
          Text(title)
            .font(.caption.weight(.semibold))
            .foregroundStyle(.white)
            .lineLimit(1)
            .truncationMode(.middle)
          Image(systemName: "chevron.down")
            .font(.system(size: 9, weight: .bold))
            .foregroundStyle(.white.opacity(0.65))
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background(Color.black.opacity(0.45), in: Capsule())
        .glassEffect(.regular.interactive(), in: Capsule())
        .overlay(Capsule().strokeBorder(Color.white.opacity(0.18), lineWidth: 1))
      }
      .accessibilityIdentifier("LiveStage.TopSourcePill")
    }
  }
}

/// Releases an active server-side `workTools` hold for `sessionId`/`kind` when
/// the viewer's own "Return to agent" control exits, keeping local control and
/// server hold state unified.
@MainActor
func releaseServerToolHoldIfHeld(
  sessionId: String?,
  kind: String,
  laneId: String,
  using syncService: SyncService
) {
  guard let sessionId, !sessionId.isEmpty,
        WorkChatToolHoldsStore.shared.hold(sessionId: sessionId, kind: kind)?.isHeld == true else { return }
  Task {
    _ = await WorkChatToolHoldsStore.shared.handBack(
      sessionId: sessionId,
      kind: kind,
      laneId: laneId,
      using: syncService
    )
  }
}

/// Dark-glass Take over / Return to agent row inside `LiveStageMenuPanel` backed
/// by `workTools.takeOver` / `workTools.handBack`.
struct LiveStageHoldMenuRow: View {
  let holdKind: String
  let sessionId: String?
  let laneId: String
  var onHandBack: (() -> Void)? = nil
  var onActionDone: () -> Void = {}

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var holdsStore = WorkChatToolHoldsStore.shared

  private var syncService: SyncService { syncPublishes.service }

  var body: some View {
    if let sessionId, !sessionId.isEmpty, syncService.supportsWorkToolHolds(sessionId: sessionId) {
      let hold = holdsStore.hold(sessionId: sessionId, kind: holdKind)
      let busy = holdsStore.isBusy(sessionId: sessionId, kind: holdKind)
      Group {
        if let hold, hold.isHeld {
          LiveStageMenuRow(
            title: busy ? "Returning…" : "Return to agent",
            systemImage: "arrow.uturn.backward",
            detail: "You have it",
            tint: ADEColor.accent,
            disabled: busy
          ) {
            onHandBack?()
            Task {
              _ = await holdsStore.handBack(sessionId: sessionId, kind: holdKind, laneId: laneId, using: syncService)
              onActionDone()
            }
          }
          .accessibilityIdentifier("LiveStage.HoldReturnToAgent")
        } else if let hold, hold.isWaiting {
          LiveStageMenuRow(
            title: busy ? "Taking over…" : "Take over (agent waiting)",
            systemImage: "hand.wave.fill",
            detail: hold.reason,
            tint: ADEColor.warning,
            disabled: busy
          ) {
            Task {
              _ = await holdsStore.takeOver(sessionId: sessionId, kind: holdKind, laneId: laneId, using: syncService)
              onActionDone()
            }
          }
          .accessibilityIdentifier("LiveStage.HoldTakeOver")
        }
      }
      .task(id: "\(sessionId)|\(holdKind)") {
        await holdsStore.refresh(sessionId: sessionId, laneId: laneId, using: syncService)
      }
    }
  }
}

private func formatHoldElapsed(from start: Date, to now: Date) -> String {
  let total = max(0, Int(now.timeIntervalSince(start)))
  let hours = total / 3600
  let minutes = (total % 3600) / 60
  let seconds = total % 60
  return hours > 0
    ? String(format: "%d:%02d:%02d", hours, minutes, seconds)
    : String(format: "%d:%02d", minutes, seconds)
}
