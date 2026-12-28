import os
import SwiftUI

private let laneShareMoveSheetLog = Logger(subsystem: "com.ade.ios", category: "laneShareMove")

// Moving a chat across a share, both ways, from the phone. Mirrors the move
// pane of desktop `LaneShareGuestPage.tsx`:
// - The owner offers a chat: pick which of your computers takes it (and what
//   the owner keeps back, on the spring role selector), then Accept, or Decline.
// - You send one of your own chats to the owner: pick the computer and chat.
// The phone only relays: your computer packs or lands the work, the owner's
// computer does the other side, with progress and Cancel here.

struct LaneShareGuestMoveSheet: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @Environment(\.dismiss) private var dismiss
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var destinationId: String?
  /// What the owner keeps of the new lane: by default exactly the rights the
  /// owner offered (Comment and custom ones too), like the desktop.
  @State private var shareBack: ShareBackChoice = .offered
  @State private var shareBackEnd: LaneShareQuickEnd = .noEnd
  @State private var chats: [TerminalSessionSummary] = []
  @State private var lanes: [LaneSummary] = []
  @State private var chatId: String?
  @State private var work: Task<Void, Never>?
  @State private var cancelling = false
  @State private var localErrorMessage: String?
  @State private var confirmDecline = false

  private var store: LaneShareGuestStore { .shared }
  private var syncService: SyncService { syncPublishes.service }

  private var ownerName: String { store.visibleOwnerName }

  private var offer: LaneShareMoveView? {
    guard let move = store.activeMove, move.direction == .toGuest, move.stage == .offered else { return nil }
    return move
  }

  private var destinations: [LaneShareGuestMoveDestination] {
    store.availableMoveDestinations(sync: syncService)
  }

  private var receiving: [LaneShareGuestMoveDestination] { destinations.filter(\.supportsMoveReceive) }
  private var packing: [LaneShareGuestMoveDestination] { destinations.filter(\.supportsMovePack) }
  private var loadChatsTaskId: String {
    let packKey = packing
      .map { "\($0.id):\($0.machine.usesProjectLink ? "1" : "0")" }
      .joined(separator: ",")
    return "\(destinationId ?? "")|\(packKey)"
  }

  private var running: Bool { work != nil || cancelling || store.moveProgress != nil }

  private var reveal: Animation {
    reduceMotion ? .easeInOut(duration: 0.15) : LaneShareMotion.reveal
  }

  var body: some View {
    NavigationStack {
      List {
        if let progress = store.moveProgress {
          progressSection(progress)
        } else if let offer {
          offerSections(offer)
        } else if store.guestState?.mayMove == true {
          sendSections
        } else {
          Section {
            HStack(spacing: 12) {
              Image(systemName: LaneShareRole.collaborate.symbol)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(LaneShareRole.collaborate.tint)
                .frame(width: 32, height: 32)
                .background(Circle().fill(LaneShareRole.collaborate.tint.opacity(0.12)))
                .accessibilityHidden(true)
              Text("Collaborate access is required to move chats.")
                .font(.system(size: 14))
                .foregroundStyle(ADEColor.textSecondary)
            }
            .adeSettingsListRow()
          }
        }
        if let outcome = store.moveOutcomeMessage {
          Section {
            Label(StreamerMode.notice(outcome), systemImage: "checkmark.circle.fill")
              .font(.system(size: 14, weight: .medium))
              .foregroundStyle(ADEColor.successText)
              .adeSettingsListRow()
          }
        }
        if let warning = store.moveWarningMessage {
          Section {
            Label(StreamerMode.notice(warning), systemImage: "exclamationmark.triangle.fill")
              .font(.system(size: 14, weight: .medium))
              .foregroundStyle(ADEColor.warningText)
              .fixedSize(horizontal: false, vertical: true)
              .adeSettingsListRow()
          }
        }
        if let error = store.moveErrorMessage ?? localErrorMessage {
          Section {
            Label(StreamerMode.notice(error), systemImage: "exclamationmark.triangle.fill")
              .font(.system(size: 14))
              .foregroundStyle(ADEColor.warningText)
              .fixedSize(horizontal: false, vertical: true)
              .adeSettingsListRow()
          }
        }
      }
      .adeSettingsList()
      .navigationTitle("Move chat")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(role: .close) { dismiss() }
            .disabled(running)
        }
      }
    }
    .presentationDetents([.medium, .large])
    .presentationDragIndicator(.visible)
    .interactiveDismissDisabled(running)
    .task { await store.refreshMoveStatus() }
    .task(id: loadChatsTaskId) { await loadChats() }
    .onChange(of: selected(in: packing)?.id) { _, _ in
      chatId = nil
    }
    .onChange(of: offer?.moveId, initial: true) { _, _ in
      guard let offer else { return }
      // Sync share-back selection when an incoming offer arrives: keep offered rights,
      // or fall back to Feedback for an older host that omitted rights in the offer.
      shareBack = offer.rights == nil ? .role(.feedback) : .offered
    }
    .alert("Decline move?", isPresented: $confirmDecline) {
      Button("Decline", role: .destructive) { start { try await store.declineMove() } }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text("The chat stays on \(ownerName)'s computer.")
    }
  }

  // MARK: Progress

  private func progressSection(_ progress: LaneShareGuestMoveProgress) -> some View {
    Section {
      VStack(alignment: .leading, spacing: 12) {
        HStack(spacing: 10) {
          Image(systemName: "arrow.left.arrow.right")
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(ADEColor.accent)
            .symbolEffect(.pulse, options: .repeating, isActive: !reduceMotion)
            .accessibilityHidden(true)
          Text(StreamerMode.notice(progress.label))
            .font(.system(size: 15, weight: .semibold))
            .foregroundStyle(ADEColor.textPrimary)
        }
        if let done = progress.done, let total = progress.total, total > 0 {
          ProgressView(value: Double(min(done, total)), total: Double(total))
            .tint(ADEColor.accent)
            .animation(reveal, value: done)
          Text("\(done) of \(total)")
            .font(.system(size: 12, weight: .medium))
            .monospacedDigit()
            .foregroundStyle(ADEColor.textMuted)
            .contentTransition(.numericText())
        } else {
          ProgressView()
            .frame(maxWidth: .infinity, alignment: .leading)
        }
      }
      .padding(.vertical, 4)
      .adeSettingsListRow()
      Button(role: .destructive) {
        guard !cancelling else { return }
        cancelling = true
        work?.cancel()
        store.cancelActiveMove()
      } label: {
        Text(cancelling ? "Cancelling…" : "Cancel move")
          .font(.system(size: 15, weight: .medium))
          .foregroundStyle(ADEColor.danger)
      }
      .disabled(cancelling)
      .adeSettingsListRow()
    } footer: {
      Text("Keep \(Brand.name) open until the move finishes.")
    }
  }

  // MARK: Owner's offer

  @ViewBuilder
  private func offerSections(_ offer: LaneShareMoveView) -> some View {
    let sender = StreamerMode.participant(offer.starterName ?? store.activeOwnerName)
    Section {
      HStack(alignment: .top, spacing: 12) {
        LaneShareMonogramView(
          name: sender,
          seed: sender.lowercased(),
          size: 36,
          ringed: true
        )
        VStack(alignment: .leading, spacing: 3) {
          Text("\(sender) wants to move a chat to you")
            .font(.system(size: 15, weight: .semibold))
            .foregroundStyle(ADEColor.textPrimary)
            .fixedSize(horizontal: false, vertical: true)
          if let title = offer.chatTitle {
            Text("“\(title)”")
              .font(.system(size: 13.5))
              .foregroundStyle(ADEColor.textSecondary)
              .lineLimit(2)
          }
          if let branch = offer.branchName {
            Label(branch, systemImage: "arrow.triangle.branch")
              .font(.system(size: 12, design: .monospaced))
              .foregroundStyle(ADEColor.textMuted)
              .lineLimit(1)
          }
        }
      }
      .adeSettingsListRow(insets: EdgeInsets(top: 13, leading: ADEKit.inset, bottom: 13, trailing: ADEKit.inset))
    }
    Section {
      destinationPicker(receiving, empty: "Open this project in \(Brand.name) on your computer to receive the chat.")
    } header: {
      ADESettingsHeader("Destination")
    }
    if offer.shareBackEmail != nil {
      Section {
        ADESettingsToggleRow(
          title: "Share back",
          hint: shareBack == .off ? "Not shared back. You can share it later." : nil,
          isOn: Binding(
            get: { shareBack != .off },
            set: { on in
              withAnimation(reveal) {
                shareBack = on ? (offer.rights == nil ? .role(.feedback) : .offered) : .off
              }
            }
          )
        )
        .adeSettingsListRow()
        if shareBack != .off {
          VStack(alignment: .leading, spacing: 10) {
            LaneShareRolePicker(selection: shareBackRole(offer))
            Text(shareBackHint(offer))
              .font(.system(size: 12.5))
              .foregroundStyle(ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
              .contentTransition(.opacity)
            if let offered = offer.rights, offered.matchingPreset.flatMap({ LaneShareRole(preset: $0.rawValue) }) == nil, shareBack != .offered {
              Button {
                LaneShareMotion.selectionHaptic()
                shareBack = .offered
              } label: {
                Text("Restore offered access")
                  .font(.system(size: 13, weight: .semibold))
                  .foregroundStyle(ADEColor.accentText)
              }
              .buttonStyle(.plain)
            }
          }
          .animation(reveal, value: shareBack)
          .adeSettingsListRow(insets: EdgeInsets(top: 12, leading: ADEKit.inset, bottom: 12, trailing: ADEKit.inset))
          endsRow
            .adeSettingsListRow()
        }
      } header: {
        ADESettingsHeader("\(ownerName) keeps")
      }
    }
    Section {
      HStack(spacing: 10) {
        Button("Decline") { confirmDecline = true }
          .buttonStyle(LaneShareTactileButtonStyle(wide: true))
        Button {
          accept(offer)
        } label: {
          HStack(spacing: 7) {
            if work != nil {
              ProgressView().controlSize(.small).tint(.white)
            }
            Text("Accept")
          }
        }
        .buttonStyle(LaneShareTactileButtonStyle(prominent: true, wide: true))
        .disabled(selected(in: receiving) == nil)
      }
      .listRowBackground(Color.clear)
      .listRowInsets(EdgeInsets())
    }
  }

  /// The share-back on the role selector. "As offered" shows as the offered
  /// role (no thumb when the offer is custom); picking that role again keeps
  /// the exact offered rights.
  private func shareBackRole(_ offer: LaneShareMoveView) -> Binding<LaneShareRole?> {
    let offeredRole = offer.rights?.matchingPreset.flatMap { LaneShareRole(preset: $0.rawValue) }
    return Binding(
      get: {
        switch shareBack {
        case .offered: return offeredRole
        case .role(let role): return role
        case .off: return nil
        }
      },
      set: { next in
        guard let next else { return }
        shareBack = (offer.rights != nil && next == offeredRole) ? .offered : .role(next)
      }
    )
  }

  /// When the share-back ends, as a quiet menu.
  private var endsRow: some View {
    HStack {
      Text("Ends")
        .font(.system(size: 15))
        .foregroundStyle(ADEColor.textPrimary)
      Spacer(minLength: 8)
      ADEMenu {
        ForEach(LaneShareQuickEnd.allCases) { end in
          Button {
            LaneShareMotion.selectionHaptic()
            shareBackEnd = end
          } label: {
            if end == shareBackEnd {
              Label(end.title, systemImage: "checkmark")
            } else {
              Text(end.title)
            }
          }
        }
      } label: {
        HStack(spacing: 5) {
          Text(shareBackEnd.title)
          Image(systemName: "chevron.up.chevron.down")
            .font(.system(size: 9, weight: .bold))
            .opacity(0.7)
        }
        .font(.system(size: 14, weight: .medium))
        .foregroundStyle(ADEColor.textSecondary)
        .padding(.horizontal, 12)
        .frame(minHeight: 32)
        .background(Capsule().fill(ADEColor.textPrimary.opacity(0.06)))
        .contentShape(Capsule())
      }
      .accessibilityLabel("Ends: \(shareBackEnd.title)")
    }
  }

  private func shareBackHint(_ offer: LaneShareMoveView) -> String {
    switch shareBack {
    case .offered:
      let title = offer.rights?.matchingPreset?.title ?? "Custom"
      return "\(title) access, as requested by \(ownerName)."
    case .role(let role): return role.hint
    case .off: return "Not shared back. You can share it later."
    }
  }

  /// The share-back rights the guest picked; nil when the lane is not shared back.
  private func shareBackRights(_ offer: LaneShareMoveView) -> LaneShareRights? {
    guard offer.shareBackEmail != nil else { return nil }
    switch shareBack {
    case .offered: return offer.rights ?? LaneShareRights().withPreset(LaneShareRole.feedback.preset)
    case .role(let role): return LaneShareRights().withPreset(role.preset)
    case .off: return nil
    }
  }

  private func accept(_ offer: LaneShareMoveView) {
    guard let destination = selected(in: receiving) else { return }
    let rights = shareBackRights(offer)
    let sender = (offer.starterName ?? store.activeEntry?.giverLabel ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    if rights != nil, let email = offer.shareBackEmail,
       StreamerMode.hidesAddress(sender.isEmpty ? email : sender) {
      store.moveErrorMessage = nil
      localErrorMessage = "Turn off Share back, or stop sharing your screen and turn off Streamer mode to verify the owner."
      return
    }
    // The end is relative to the tap, like the desktop's.
    let endsAt = rights == nil ? nil : shareBackEnd.endsAt()
    start {
      try await store.acceptMove(
        destination: destination,
        shareBackRights: rights,
        shareBack: rights != nil,
        endsAt: endsAt,
        confirmHighRisk: rights?.risk.level == .high,
        sync: syncService
      )
      if store.moveWarningMessage != nil {
        ADEHaptics.warning()
      } else {
        ADEHaptics.success()
      }
    }
  }

  // MARK: Send to the owner

  @ViewBuilder
  private var sendSections: some View {
    Section {
      Text("Send a chat with its branch and history to \(ownerName). They approve before it moves.")
        .font(.system(size: 14))
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
        .adeSettingsListRow()
    }
    Section {
      destinationPicker(packing, empty: "No computers with this project support moving chats yet. Update \(Brand.name) there.")
    } header: {
      ADESettingsHeader("From")
    }
    if let destination = selected(in: packing) {
      Section {
        if destination.machine.usesProjectLink {
          if chats.isEmpty {
            Text("No chats on \(destination.name).")
              .font(.system(size: 14))
              .foregroundStyle(ADEColor.textSecondary)
              .adeSettingsListRow()
          }
          ForEach(chats.prefix(30), id: \.id) { chat in
            let picked = chatId == chat.id
            Button {
              LaneShareMotion.selectionHaptic()
              withAnimation(LaneShareMotion.select) { chatId = chat.id }
            } label: {
              HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                  Text(chat.title.isEmpty ? "Chat" : chat.title)
                    .font(.system(size: 15, weight: picked ? .semibold : .regular))
                    .foregroundStyle(ADEColor.textPrimary)
                    .lineLimit(1)
                  Text(laneShareDisplayLaneName(workSessionLaneDisplayName(chat, lanes: lanes)))
                    .font(.system(size: 12))
                    .foregroundStyle(ADEColor.textSecondary)
                }
                Spacer()
                selectionMark(picked)
              }
              .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .adeSettingsListRow()
          }
        } else {
          Text("Connect to \(destination.name) to pick a chat.")
            .font(.system(size: 13.5))
            .foregroundStyle(ADEColor.textSecondary)
            .adeSettingsListRow()
        }
      } header: {
        ADESettingsHeader("Chat")
      }
    }
    Section {
      Button {
        send()
      } label: {
        HStack(spacing: 8) {
          if work != nil {
            ProgressView().controlSize(.small).tint(.white)
          } else {
            Image(systemName: "paperplane.fill")
              .font(.system(size: 13, weight: .semibold))
          }
          Text("Send to \(ownerName)")
        }
      }
      .buttonStyle(LaneShareTactileButtonStyle(prominent: true, wide: true))
      .disabled(!canSendToOwner)
      .listRowBackground(Color.clear)
      .listRowInsets(EdgeInsets())
    }
  }

  private var canSendToOwner: Bool {
    guard let destination = selected(in: packing),
          destination.machine.usesProjectLink,
          let chatId else {
      return false
    }
    return chats.contains(where: { $0.id == chatId })
  }

  private func send() {
    guard let destination = selected(in: packing),
          destination.machine.usesProjectLink,
          let chatId,
          chats.contains(where: { $0.id == chatId }) else { return }
    guard !StreamerMode.hidesAddress(store.activeOwnerName) else {
      store.moveErrorMessage = nil
      localErrorMessage = "Stop sharing your screen and turn off Streamer mode to verify the owner."
      return
    }
    start {
      try await store.startMoveToOwner(destination: destination, sessionId: chatId, sync: syncService)
      ADEHaptics.success()
    }
  }

  private func loadChats() async {
    guard let destination = selected(in: packing), destination.machine.usesProjectLink else {
      chats = []
      lanes = []
      chatId = nil
      return
    }
    let sessions: [TerminalSessionSummary]
    do {
      sessions = try await syncService.fetchSessions()
    } catch {
      laneShareMoveSheetLog.warning("move sheet fetchSessions failed: \(error.localizedDescription, privacy: .public)")
      sessions = []
    }
    do {
      lanes = try await syncService.fetchLanes(includeArchived: true)
    } catch {
      laneShareMoveSheetLog.warning("move sheet fetchLanes failed: \(error.localizedDescription, privacy: .public)")
      lanes = []
    }
    chats = sessions
      .filter { isWorkChatToolType($0.toolType) && $0.archivedAt == nil }
      .sorted { ($0.lastActivityAt ?? $0.startedAt) > ($1.lastActivityAt ?? $1.startedAt) }
    if let chatId, !chats.contains(where: { $0.id == chatId }) { self.chatId = nil }
  }

  // MARK: Shared

  private func selected(in list: [LaneShareGuestMoveDestination]) -> LaneShareGuestMoveDestination? {
    if let destinationId, let match = list.first(where: { $0.id == destinationId }) { return match }
    return list.count == 1 ? list.first : nil
  }

  /// A filled accent check when picked, a quiet ring when not.
  private func selectionMark(_ picked: Bool) -> some View {
    Image(systemName: picked ? "checkmark.circle.fill" : "circle")
      .font(.system(size: 19, weight: .regular))
      .foregroundStyle(picked ? ADEColor.accent : ADEColor.textMuted.opacity(0.6))
      .contentTransition(.symbolEffect(.replace))
      .accessibilityHidden(true)
  }

  @ViewBuilder
  private func destinationPicker(_ list: [LaneShareGuestMoveDestination], empty: String) -> some View {
    if list.isEmpty {
      Text(empty)
        .font(.system(size: 13.5))
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
        .adeSettingsListRow()
    } else {
      ForEach(list) { destination in
        let picked = selected(in: list)?.id == destination.id
        Button {
          LaneShareMotion.selectionHaptic()
          withAnimation(LaneShareMotion.select) { destinationId = destination.id }
        } label: {
          HStack(spacing: 12) {
            Image(systemName: "desktopcomputer")
              .font(.system(size: 13, weight: .semibold))
              .foregroundStyle(picked ? ADEColor.accent : ADEColor.textSecondary)
              .frame(width: 32, height: 32)
              .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill((picked ? ADEColor.accent : ADEColor.textPrimary).opacity(picked ? 0.12 : 0.05)))
            VStack(alignment: .leading, spacing: 2) {
              Text(destination.name)
                .font(.system(size: 15, weight: picked ? .semibold : .regular))
                .foregroundStyle(ADEColor.textPrimary)
              Text(destination.projectName)
                .font(.system(size: 12))
                .foregroundStyle(ADEColor.textSecondary)
            }
            Spacer()
            selectionMark(picked)
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(picked ? [.isSelected] : [])
        .adeSettingsListRow()
      }
    }
  }

  /// Runs a move step; its Task is what Cancel stops. Keeps `running` active until
  /// cancellation cleanup finishes and surfaces errors thrown before the store starts tracking.
  private func start(_ step: @escaping () async throws -> Void) {
    guard work == nil else { return }
    localErrorMessage = nil
    work = Task { @MainActor in
      defer {
        work = nil
        cancelling = false
      }
      do {
        try await step()
      } catch {
        if !Task.isCancelled && !(error is CancellationError) {
          if store.moveErrorMessage == nil {
            localErrorMessage = laneShareGuestProblemFromError(error).message
          }
          ADEHaptics.error()
        }
      }
    }
  }
}

/// What the owner keeps of a lane moved to the guest.
private enum ShareBackChoice: Hashable {
  /// Exactly the rights the owner offered.
  case offered
  case role(LaneShareRole)
  /// The new lane is not shared back.
  case off
}
