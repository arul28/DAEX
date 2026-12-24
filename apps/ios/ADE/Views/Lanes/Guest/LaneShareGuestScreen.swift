import SwiftUI

extension LaneShareGuestStore {
  var visibleOwnerName: String { StreamerMode.participant(activeOwnerName) }
}

// A shared lane, open on the guest's phone (`4A`). Mirrors desktop
// `LaneShareGuestPage.tsx`: the owner's chat with the composer the guest's
// rights allow (read-only, drafts for the owner, or turns with the owner's
// allowed models), comments on replies, pending approvals, and the tools
// drawer (chats, git, files, CLI, move). Every call goes over the guest
// connection in `LaneShareGuestStore`, never through the guest's own computer.

struct LaneShareGuestScreen: View {
  let grantId: String
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var sheet: GuestSheet?
  @State private var queuedSheet: GuestSheet?
  @State private var toast: ADEToastMessage?
  @State private var confirmLeave = false

  private var store: LaneShareGuestStore { .shared }
  private var presenter: LaneShareGuestPresenter { .shared }

  fileprivate enum GuestSheet: Identifiable {
    case info
    case tools
    case move
    case drafts
    case comments(sessionId: String, message: LaneShareGuestTranscriptItem)

    var id: String {
      switch self {
      case .info: return "info"
      case .tools: return "tools"
      case .move: return "move"
      case .drafts: return "drafts"
      case .comments(let sessionId, let item): return "comments:\(sessionId):\(item.id)"
      }
    }
  }

  var body: some View {
    NavigationStack {
      content
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ADEColor.pageBackground)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { toolbar }
        .safeAreaInset(edge: .bottom, spacing: 0) {
          if store.connectionPhase == .live {
            LaneShareGuestComposer(
              onOpenInfo: { sheet = .info },
              onOpenTools: { sheet = .tools },
              onOpenDrafts: { sheet = .drafts },
              toast: $toast
            )
          }
        }
    }
    .adeToast($toast)
    .task(id: grantId) {
      if store.activeGrantId != grantId || store.connectionPhase == .idle {
        await store.openGuestLane(grantId: grantId)
      }
    }
    .onChange(of: store.chatSessions.map(\.sessionId), initial: true) { _, ids in
      guard store.activeChatSessionId == nil || !ids.contains(store.activeChatSessionId ?? "") else { return }
      if let first = ids.first {
        store.selectChatSession(first)
      } else if store.activeChatSessionId != nil {
        store.selectChatSession(nil)
      }
    }
    .onChange(of: store.activeMove?.moveId) { _, moveId in
      // An owner's move offer comes up on its own.
      if moveId != nil, store.activeMove?.direction == .toGuest, store.activeMove?.stage == .offered, sheet == nil {
        sheet = .move
      }
    }
    .sheet(item: $sheet, onDismiss: {
      if let next = queuedSheet {
        queuedSheet = nil
        sheet = next
      }
    }) { item in
      switch item {
      case .info:
        LaneShareGuestInfoSheet(
          onSwitchChat: { switchSheet(to: .tools) },
          onMove: { switchSheet(to: .move) },
          onLeave: { sheet = nil; confirmLeave = true }
        )
      case .tools:
        LaneShareGuestToolsDrawer(onMove: { switchSheet(to: .move) })
      case .move:
        LaneShareGuestMoveSheet()
      case .drafts:
        LaneShareGuestDraftsSheet()
      case .comments(let sessionId, let message):
        LaneShareGuestCommentsSheet(sessionId: sessionId, message: message)
      }
    }
    .alert("Leave \(store.activeLaneName)?", isPresented: $confirmLeave) {
      Button("Leave", role: .destructive) { Task { await leave() } }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text("You'll lose access until \(store.visibleOwnerName) shares it again.")
    }
  }

  private func switchSheet(to next: GuestSheet) {
    if sheet == nil {
      sheet = next
    } else {
      queuedSheet = next
      sheet = nil
    }
  }

  private func close() {
    store.closeGuestLane()
    presenter.dismissGuest()
  }

  private func leave() async {
    do {
      try await store.leaveActiveShare()
      ADEHaptics.success()
      close()
    } catch {
      ADEHaptics.error()
      toast = ADEToastMessage(text: "Couldn't leave lane", kind: .failure, detail: laneShareGuestProblemFromError(error).message)
    }
  }

  // MARK: Toolbar

  @ToolbarContentBuilder
  private var toolbar: some ToolbarContent {
    ToolbarItem(placement: .topBarLeading) {
      Button {
        close()
      } label: {
        Image(systemName: "chevron.left")
          .font(.system(size: 16, weight: .semibold))
      }
      .accessibilityLabel("Back")
    }
    ToolbarItem(placement: .principal) {
      VStack(spacing: 3) {
        Text(store.activeLaneName)
          .font(.system(size: 15, weight: .semibold))
          .tracking(-0.2)
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
        ownerPill
      }
    }
    .sharedBackgroundVisibility(.hidden)
    if store.connectionPhase == .live {
      ToolbarItem(placement: .topBarTrailing) {
        Button {
          sheet = .tools
        } label: {
          Image(systemName: "square.grid.2x2")
        }
        .accessibilityLabel("Lane tools")
      }
    }
  }

  /// "● Harris  Feedback ▾" on glass: the owner with a live glow while they
  /// are here, the role in its hue. Opens what this person can do here.
  private var ownerPill: some View {
    let live = store.connectionPhase == .live
    let ownerHere = live && store.ownerPresence
    let tone: ADEKitTone = live ? .neutral : .warn
    let role = store.role
    let roleInk = role.map { $0 == .view ? ADEColor.textSecondary : $0.ink } ?? ADEColor.textSecondary
    return Button {
      ADEHaptics.light()
      sheet = .info
    } label: {
      HStack(spacing: 6) {
        LaneSharePresenceDot(live: ownerHere, tone: ownerHere ? nil : tone, size: 6)
        Text(store.visibleOwnerName)
          .font(.system(size: 11.5, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
        Text(role?.title ?? store.activeEntry?.accessTitle ?? "Shared")
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(roleInk)
        Image(systemName: "chevron.down")
          .font(.system(size: 7.5, weight: .bold))
          .foregroundStyle(ADEColor.textMuted)
      }
      .lineLimit(1)
      .padding(.horizontal, 10)
      .padding(.vertical, 3.5)
      .glassEffect(.regular.interactive(), in: Capsule())
      .contentShape(Capsule())
    }
    .buttonStyle(.plain)
    .accessibilityLabel("\(store.visibleOwnerName), \(role?.title ?? "shared access"). \(live ? (store.ownerPresence ? "Owner here" : "Connected") : "Not connected")")
    .accessibilityHint("Shows your access")
  }

  // MARK: Content

  @ViewBuilder
  private var content: some View {
    switch store.connectionPhase {
    case .live:
      LaneShareGuestTranscriptView(
        onComment: { item in
          if let sessionId = store.activeChatSessionId {
            sheet = .comments(sessionId: sessionId, message: item)
          }
        },
        toast: $toast
      )
    case .idle:
      if let entry = store.activeEntry, entry.isPending {
        LaneShareGuestStateCard(
          symbol: "envelope.open",
          tint: ADEColor.accent,
          title: "\(StreamerMode.participant(entry.ownerDisplayName)) invited you",
          message: "Accept to open \(entry.laneDisplayName)."
        ) {
          Button("Accept & open") {
            Task {
              do {
                try await store.acceptInvite(grantId: entry.grantId)
                await store.openGuestLane(grantId: entry.grantId)
              } catch {
                toast = ADEToastMessage(text: "Couldn't accept invite", kind: .failure, detail: laneShareGuestProblemFromError(error).message)
              }
            }
          }
          .buttonStyle(LaneShareTactileButtonStyle(prominent: true, wide: true))
          Button("Close") { close() }
            .buttonStyle(LaneShareTactileButtonStyle(wide: true))
        }
      } else {
        connecting
      }
    case .connecting:
      connecting
    case .hostAsleep:
      LaneShareGuestWakeCard(toast: $toast)
    case .paused:
      LaneShareGuestStateCard(
        symbol: "pause.circle.fill",
        tint: ADEColor.warning,
        title: "Paused by \(store.visibleOwnerName)",
        message: "You'll reconnect when they resume sharing."
      ) {
        Button("Reconnect") { store.reconnectActiveLane() }
          .buttonStyle(LaneShareTactileButtonStyle(prominent: true, wide: true))
        Button("Close") { close() }
          .buttonStyle(LaneShareTactileButtonStyle(wide: true))
      }
    case .revoked:
      LaneShareGuestStateCard(
        symbol: "hand.raised.fill",
        tint: ADEColor.textMuted,
        title: "Share ended",
        message: problemMessage ?? "\(store.visibleOwnerName) stopped sharing \(store.activeLaneName)."
      ) {
        Button("Close") { close() }
          .buttonStyle(LaneShareTactileButtonStyle(prominent: true, wide: true))
      }
    case .error(let message):
      LaneShareGuestStateCard(
        symbol: "exclamationmark.triangle.fill",
        tint: ADEColor.warning,
        title: "Can't reach the lane",
        message: message
      ) {
        Button("Reconnect") { store.reconnectActiveLane() }
          .buttonStyle(LaneShareTactileButtonStyle(prominent: true, wide: true))
        Button("Close") { close() }
          .buttonStyle(LaneShareTactileButtonStyle(wide: true))
      }
    }
  }

  private var problemMessage: String? {
    if case .stopped(_, let message) = store.connectionState, !message.isEmpty { return message }
    return nil
  }

  private var connecting: some View {
    VStack(spacing: 14) {
      Image(systemName: "antenna.radiowaves.left.and.right")
        .font(.system(size: 20, weight: .semibold))
        .foregroundStyle(ADEColor.accent)
        .symbolEffect(.variableColor.iterative, options: .repeating, isActive: !reduceMotion)
        .frame(width: 56, height: 56)
        .background(Circle().fill(ADEColor.accent.opacity(0.11)))
        .accessibilityHidden(true)
      Text("Connecting to \(store.visibleOwnerName)'s computer…")
        .font(.system(size: 15, weight: .medium))
        .foregroundStyle(ADEColor.textPrimary)
        .multilineTextAlignment(.center)
      if case .retrying(_, _, let message) = store.connectionState {
        Text(StreamerMode.notice(message))
          .font(.system(size: 13))
          .foregroundStyle(ADEColor.textSecondary)
          .multilineTextAlignment(.center)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .padding(28)
    .frame(maxWidth: 420)
    .frame(maxWidth: .infinity, maxHeight: .infinity)
  }
}

// MARK: - State cards

/// A calm, centred state: a glyph in a soft halo of its hue, a title, one
/// line on what happens next, and the actions.
private struct LaneShareGuestStateCard<Actions: View>: View {
  let symbol: String
  let tint: Color
  let title: String
  let message: String
  var breathes = false
  @ViewBuilder var actions: () -> Actions
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    VStack(spacing: 14) {
      Image(systemName: symbol)
        .font(.system(size: 22, weight: .semibold))
        .foregroundStyle(tint)
        .symbolEffect(.breathe, options: .repeating, isActive: breathes && !reduceMotion)
        .frame(width: 60, height: 60)
        .background(Circle().fill(tint.opacity(0.12)))
        .background(Circle().fill(tint.opacity(0.05)).padding(-9))
        .padding(.bottom, 4)
        .accessibilityHidden(true)
      VStack(spacing: 6) {
        Text(title)
          .font(.system(size: 19, weight: .semibold))
          .tracking(-0.3)
          .foregroundStyle(ADEColor.textPrimary)
          .multilineTextAlignment(.center)
        Text(StreamerMode.notice(message))
          .font(.system(size: 14))
          .foregroundStyle(ADEColor.textSecondary)
          .multilineTextAlignment(.center)
          .fixedSize(horizontal: false, vertical: true)
      }
      VStack(spacing: 8) { actions() }
        .padding(.top, 8)
    }
    .padding(28)
    .frame(maxWidth: 420)
    .frame(maxWidth: .infinity, maxHeight: .infinity)
  }
}

/// The owner's computer is asleep: one tap asks to wake it (a cloud computer
/// the guest may wake wakes at once; otherwise the owner is asked).
private struct LaneShareGuestWakeCard: View {
  @Binding var toast: ADEToastMessage?
  @State private var busy = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var store: LaneShareGuestStore { .shared }

  var body: some View {
    let asked = store.wakeResponse?.outcome == .asked
    LaneShareGuestStateCard(
      symbol: "moon.zzz.fill",
      tint: ADEColor.purpleAccent,
      title: "\(store.visibleOwnerName)'s computer is asleep",
      message: store.wakeResponse?.message ?? hostMessage ?? "You'll connect once it wakes up.",
      breathes: true
    ) {
      Button {
        Task { await wake() }
      } label: {
        HStack(spacing: 8) {
          Image(systemName: asked ? "checkmark" : "sunrise.fill")
            .font(.system(size: 14, weight: .semibold))
            .symbolEffect(.pulse, options: .repeating, isActive: busy && !reduceMotion)
            .contentTransition(.symbolEffect(.replace))
          Text(busy ? "Requesting…" : (asked ? "Wake requested" : "Ask to wake"))
            .contentTransition(.interpolate)
        }
      }
      .buttonStyle(LaneShareTactileButtonStyle(prominent: !asked, wide: true))
      .disabled(busy || asked)
      .animation(LaneShareMotion.select, value: busy)
      .animation(LaneShareMotion.select, value: asked)
      Button("Try again") { store.reconnectActiveLane() }
        .buttonStyle(LaneShareTactileButtonStyle(wide: true))
    }
  }

  private var hostMessage: String? {
    if case .hostOffline(_, let message) = store.connectionState, !message.isEmpty { return message }
    return nil
  }

  private func wake() async {
    busy = true
    defer { busy = false }
    do {
      let response = try await store.requestWake()
      switch response.outcome {
      case .woken, .awake:
        ADEHaptics.success()
      case .asked:
        ADEHaptics.success()
        toast = ADEToastMessage(text: "Asked \(store.visibleOwnerName) to wake computer", kind: .info)
      case .notCloud, .refused:
        ADEHaptics.warning()
      }
    } catch {
      ADEHaptics.error()
      toast = ADEToastMessage(text: "Couldn't wake computer", kind: .failure, detail: laneShareGuestProblemFromError(error).message)
    }
  }
}
