import SwiftUI
import UIKit

// A shared lane, open on the guest's phone (`4A`). Mirrors desktop
// `LaneShareGuestPage.tsx`: the owner's chat with the composer the guest's
// rights allow (read-only, drafts for the owner, or turns with the owner's
// allowed models), comments on replies, pending approvals, and the tools
// drawer (chats, git, files, CLI, move). Every call goes over the guest
// connection in `LaneShareGuestStore`, never through the guest's own computer.

struct LaneShareGuestScreen: View {
  let grantId: String
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var sheet: GuestSheet?
  @State private var toast: ADEToastMessage?
  @State private var confirmLeave = false

  private var store: LaneShareGuestStore { .shared }
  private var presenter: LaneShareGuestPresenter { .shared }

  fileprivate enum GuestSheet: Identifiable {
    case info
    case tools
    case move
    case drafts
    case comments(LaneShareGuestTranscriptItem)

    var id: String {
      switch self {
      case .info: return "info"
      case .tools: return "tools"
      case .move: return "move"
      case .drafts: return "drafts"
      case .comments(let item): return "comments:\(item.id)"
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
      if let first = ids.first { store.selectChatSession(first) }
    }
    .onChange(of: store.activeMove?.moveId) { _, moveId in
      // An owner's move offer comes up on its own.
      if moveId != nil, store.activeMove?.direction == .toGuest, store.activeMove?.stage == .offered, sheet == nil {
        sheet = .move
      }
    }
    .sheet(item: $sheet) { item in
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
      case .comments(let message):
        LaneShareGuestCommentsSheet(message: message)
      }
    }
    .alert("Leave \(store.activeLaneName)?", isPresented: $confirmLeave) {
      Button("Leave", role: .destructive) { Task { await leave() } }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text("You'll lose access until \(store.activeOwnerName) shares it again.")
    }
  }

  private func switchSheet(to next: GuestSheet) {
    sheet = nil
    Task { @MainActor in
      try? await Task.sleep(for: .milliseconds(420))
      sheet = next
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
        Text(store.activeOwnerName)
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
    .accessibilityLabel("\(store.activeOwnerName), \(role?.title ?? "shared access"). \(live ? (store.ownerPresence ? "Owner here" : "Connected") : "Not connected")")
    .accessibilityHint("Shows your access")
  }

  // MARK: Content

  @ViewBuilder
  private var content: some View {
    switch store.connectionPhase {
    case .live:
      LaneShareGuestTranscriptView(onComment: { sheet = .comments($0) }, toast: $toast)
    case .idle:
      if let entry = store.activeEntry, entry.isPending {
        LaneShareGuestStateCard(
          symbol: "envelope.open",
          tint: ADEColor.accent,
          title: "\(entry.ownerDisplayName) invited you",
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
        title: "Paused by \(store.activeOwnerName)",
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
        message: problemMessage ?? "\(store.activeOwnerName) stopped sharing \(store.activeLaneName)."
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
      Text("Connecting to \(store.activeOwnerName)'s computer…")
        .font(.system(size: 15, weight: .medium))
        .foregroundStyle(ADEColor.textPrimary)
        .multilineTextAlignment(.center)
      if case .retrying(_, _, let message) = store.connectionState {
        Text(message)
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
        Text(message)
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
      title: "\(store.activeOwnerName)'s computer is asleep",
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
        store.reconnectActiveLane()
      case .asked:
        ADEHaptics.success()
        toast = ADEToastMessage(text: "Asked \(store.activeOwnerName) to wake computer", kind: .info)
      case .notCloud, .refused:
        ADEHaptics.warning()
      }
    } catch {
      ADEHaptics.error()
      toast = ADEToastMessage(text: "Couldn't wake computer", kind: .failure, detail: laneShareGuestProblemFromError(error).message)
    }
  }
}

// MARK: - Transcript

/// One row of the guest's transcript.
struct LaneShareGuestTranscriptItem: Identifiable, Equatable {
  enum Kind: Equatable {
    case user
    case assistant
    case tool
    case command
    case fileChange
    case note
    case error
  }

  let id: String
  var kind: Kind
  var text: String
  var detail: String? = nil
  var status: String? = nil
  /// The key desktop hangs thread comments off; nil where the phone can't comment.
  var commentKey: String? = nil
}

/// Folds chat events into rows: streamed text joins its message, a tool call
/// and its result are one row, a command's updates replace it.
func laneShareGuestTranscript(_ events: [AgentChatEventEnvelope]) -> [LaneShareGuestTranscriptItem] {
  var items: [LaneShareGuestTranscriptItem] = []
  var index: [String: Int] = [:]

  func upsert(_ key: String, make: () -> LaneShareGuestTranscriptItem, update: (inout LaneShareGuestTranscriptItem) -> Void) {
    if let position = index[key] {
      update(&items[position])
    } else {
      index[key] = items.count
      items.append(make())
    }
  }

  for envelope in events {
    switch envelope.event {
    case .userMessage(let text, _, _, _, _, _):
      let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty else { continue }
      items.append(LaneShareGuestTranscriptItem(id: "u:\(envelope.id)", kind: .user, text: trimmed))
    case .text(let text, let messageId, let turnId, let itemId, _, _):
      let key = "a:\(messageId ?? itemId ?? turnId ?? "\(envelope.id)")"
      let commentKey = workThreadCommentMessageKey(messageId: messageId, turnId: turnId, itemId: itemId)
      upsert(key, make: {
        LaneShareGuestTranscriptItem(id: key, kind: .assistant, text: text, commentKey: commentKey)
      }, update: { $0.text += text })
    case .toolCall(let tool, _, let itemId, _, _, _):
      let key = "t:\(itemId)"
      upsert(key, make: {
        LaneShareGuestTranscriptItem(id: key, kind: .tool, text: tool, status: "running")
      }, update: { $0.text = tool })
    case .toolResult(let tool, _, let itemId, _, _, _, let status, _, _):
      let key = "t:\(itemId)"
      upsert(key, make: {
        LaneShareGuestTranscriptItem(id: key, kind: .tool, text: tool, status: status ?? "completed")
      }, update: { $0.status = status ?? "completed" })
    case .command(let command, _, let output, let itemId, _, _, _, _, let status):
      let key = "c:\(itemId)"
      let tail = output.split(separator: "\n", omittingEmptySubsequences: true).suffix(4).joined(separator: "\n")
      upsert(key, make: {
        LaneShareGuestTranscriptItem(id: key, kind: .command, text: command, detail: tail.isEmpty ? nil : tail, status: status)
      }, update: {
        $0.text = command
        $0.detail = tail.isEmpty ? $0.detail : tail
        $0.status = status
      })
    case .fileChange(let path, _, let kind, let itemId, _, _, let status):
      let key = "f:\(itemId)"
      let verb: String
      switch kind {
      case .create: verb = "Created"
      case .delete: verb = "Deleted"
      default: verb = "Edited"
      }
      upsert(key, make: {
        LaneShareGuestTranscriptItem(id: key, kind: .fileChange, text: path, detail: verb, status: status)
      }, update: { $0.status = status })
    case .toolUseSummary(let summary, _, _):
      let trimmed = summary.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty else { continue }
      items.append(LaneShareGuestTranscriptItem(id: "s:\(envelope.id)", kind: .note, text: trimmed))
    case .error(let message, _, _, _, _):
      items.append(LaneShareGuestTranscriptItem(id: "e:\(envelope.id)", kind: .error, text: message))
    default:
      continue
    }
  }
  return items.filter { $0.kind != .assistant || !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
}

private struct LaneShareGuestTranscriptView: View {
  let onComment: (LaneShareGuestTranscriptItem) -> Void
  @Binding var toast: ADEToastMessage?

  private var store: LaneShareGuestStore { .shared }

  var body: some View {
    let sessionId = store.activeChatSessionId
    let events = sessionId.flatMap { store.chatEventsBySession[$0] } ?? []
    let items = laneShareGuestTranscript(events)
    let turnActive = sessionId.flatMap { store.chatTurnActiveBySession[$0] } == true
    let comments = sessionId.flatMap { store.commentsBySession[$0] } ?? []
    let canComment = store.rights?.speak.comment == true
    let streamingId = turnActive ? items.last(where: { $0.kind == .assistant })?.id : nil

    ScrollViewReader { proxy in
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 14) {
          if let notice = store.activeNotice {
            ADESettingsNotice(message: notice.message, tone: .warn, dismiss: { store.dismissActiveNotice() })
          }
          if sessionId == nil {
            emptyChats
          } else {
            if let sessionId, store.chatTruncatedBySession[sessionId] == true {
              Button("Load earlier messages") { store.loadChatHistory(sessionId: sessionId) }
                .font(.footnote.weight(.medium))
                .frame(maxWidth: .infinity)
            }
            if items.isEmpty {
              Text(turnActive ? "Working…" : "No messages yet.")
                .font(.subheadline)
                .foregroundStyle(ADEColor.textMuted)
                .frame(maxWidth: .infinity)
                .padding(.top, 40)
            }
            ForEach(items) { item in
              LaneShareGuestMessageRow(
                item: item,
                streaming: item.id == streamingId,
                commentCount: item.commentKey.map { key in comments.filter { $0.messageKey == key }.count } ?? 0,
                canComment: canComment && item.commentKey != nil,
                onComment: { onComment(item) }
              )
              .id(item.id)
            }
            if turnActive {
              HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text("Working…")
                  .font(.footnote)
                  .foregroundStyle(ADEColor.textSecondary)
              }
              .accessibilityElement(children: .combine)
            }
            Color.clear.frame(height: 1).id("guest-transcript-bottom")
          }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
      }
      .scrollDismissesKeyboard(.interactively)
      .defaultScrollAnchor(.bottom)
      .onChange(of: items.last?.text.count) { _, _ in
        proxy.scrollTo("guest-transcript-bottom", anchor: .bottom)
      }
      .refreshable {
        await store.refreshGuestState(withSessions: true)
        if let sessionId {
          await store.refreshComments(sessionId: sessionId)
          await store.refreshPendingInputs(sessionId: sessionId)
        }
      }
    }
  }

  private var emptyChats: some View {
    VStack(spacing: 10) {
      Image(systemName: "bubble.left.and.bubble.right")
        .font(.system(size: 26))
        .foregroundStyle(ADEColor.textMuted)
      Text(store.chatSessions.isEmpty ? "No chats yet" : "Pick a chat")
        .font(.headline)
        .foregroundStyle(ADEColor.textPrimary)
      if store.rights?.run.startChats == true {
        Button("New chat") {
          Task {
            do {
              try await store.startNewChat(
                modelId: store.allowedModels.first,
                reasoningEffort: store.allowedReasoningLevels.first,
                permissionMode: store.allowedPermissionModes.first
              )
            } catch {
              toast = ADEToastMessage(text: "Couldn't start chat", kind: .failure, detail: laneShareGuestProblemFromError(error).message)
            }
          }
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true))
      }
    }
    .frame(maxWidth: .infinity)
    .padding(.top, 80)
  }
}

private struct LaneShareGuestMessageRow: View {
  let item: LaneShareGuestTranscriptItem
  let streaming: Bool
  let commentCount: Int
  let canComment: Bool
  let onComment: () -> Void

  var body: some View {
    switch item.kind {
    case .user:
      HStack {
        Spacer(minLength: 48)
        Text(item.text)
          .font(.system(size: 15))
          .foregroundStyle(ADEColor.textPrimary)
          .textSelection(.enabled)
          .padding(.horizontal, 13)
          .padding(.vertical, 9)
          .background(RoundedRectangle(cornerRadius: 18, style: .continuous).fill(ADEColor.accent.opacity(0.16)))
      }
    case .assistant:
      VStack(alignment: .leading, spacing: 6) {
        WorkMarkdownRenderer(markdown: item.text, streamingCacheKey: streaming ? "guest:\(item.id)" : nil)
        if (canComment || commentCount > 0) && !streaming {
          Button(action: onComment) {
            Label(commentCount > 0 ? "\(commentCount)" : "Comment", systemImage: commentCount > 0 ? "text.bubble.fill" : "text.bubble")
              .font(.system(size: 12, weight: .medium))
              .foregroundStyle(commentCount > 0 ? ADEColor.accent : ADEColor.textMuted)
              .padding(.vertical, 6)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityLabel(commentCount > 0 ? "\(commentCount) comments" : "Comment on this reply")
        }
      }
      .adeContextMenu {
        Button {
          UIPasteboard.general.string = item.text
        } label: {
          Label("Copy", systemImage: "doc.on.doc")
        }
        if canComment {
          Button(action: onComment) { Label("Comment", systemImage: "text.bubble") }
        }
      }
    case .tool, .command, .fileChange:
      toolRow
    case .note:
      Text(item.text)
        .font(.system(size: 13))
        .foregroundStyle(ADEColor.textSecondary)
        .italic()
    case .error:
      Label(item.text, systemImage: "exclamationmark.triangle.fill")
        .font(.system(size: 13))
        .foregroundStyle(ADEColor.danger)
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  private var toolRow: some View {
    let failed = item.status == "failed" || item.status == "error"
    let running = item.status == "running" || item.status == "started" || item.status == nil && item.kind == .tool
    return VStack(alignment: .leading, spacing: 4) {
      HStack(spacing: 8) {
        Image(systemName: symbol)
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(failed ? ADEColor.danger : ADEColor.textMuted)
          .frame(width: 16)
        if item.kind == .fileChange, let verb = item.detail {
          Text(verb)
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(ADEColor.textSecondary)
        }
        Text(item.text)
          .font(.system(size: 12.5, design: .monospaced))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(2)
          .truncationMode(.middle)
        Spacer(minLength: 0)
        if running {
          ProgressView().controlSize(.mini)
        }
      }
      if item.kind == .command, let detail = item.detail {
        Text(detail)
          .font(.system(size: 11.5, design: .monospaced))
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(4)
          .padding(.leading, 24)
      }
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 8)
    .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(ADEColor.textPrimary.opacity(0.04)))
    .accessibilityElement(children: .combine)
  }

  private var symbol: String {
    switch item.kind {
    case .command: return "terminal"
    case .fileChange: return "doc.text"
    default: return "wrench.and.screwdriver"
    }
  }
}

// MARK: - Composer

/// Adapts to the guest's rights, and moves between them smoothly: a calm
/// read-only pill with Ask for more (View), a draft composer with a warm
/// "drafts go to the owner" line (Feedback), or the full turn composer with
/// the owner's allowed model, reasoning and mode, and one send button that
/// morphs into Stop while a turn runs (Collaborate).
private struct LaneShareGuestComposer: View {
  let onOpenInfo: () -> Void
  let onOpenTools: () -> Void
  let onOpenDrafts: () -> Void
  @Binding var toast: ADEToastMessage?
  @State private var text = ""
  @State private var sending = false
  @FocusState private var focused: Bool
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var store: LaneShareGuestStore { .shared }
  private var rights: LaneShareRights? { store.rights }
  private var sessionId: String? { store.activeChatSessionId }
  private var turnActive: Bool { sessionId.flatMap { store.chatTurnActiveBySession[$0] } == true }
  private var canSend: Bool { rights?.speak.send == true }
  private var canSteer: Bool { rights?.speak.steer == true }
  private var draftsOnly: Bool { !canSend && !canSteer && rights?.speak.drafts == true }
  private var viewOnly: Bool { !canSend && !canSteer && rights?.speak.drafts != true }
  private var canInterrupt: Bool { rights?.speak.interruptAnyTurn == true || canSend }

  /// Which composer shows, so the change between them animates.
  private var mode: Int { viewOnly ? 0 : (draftsOnly ? 1 : 2) }

  var body: some View {
    VStack(spacing: 8) {
      if let sessionId {
        LaneShareGuestPendingInputs(sessionId: sessionId, toast: $toast)
      }
      if viewOnly {
        viewOnlyFooter
          .transition(.opacity.combined(with: .move(edge: .bottom)))
      } else if sessionId != nil {
        Group {
          if draftsOnly {
            draftLine
          } else {
            settingsRow
          }
          field
          budgetLine
        }
        .transition(.opacity.combined(with: .move(edge: .bottom)))
      }
    }
    .padding(.horizontal, 12)
    .padding(.top, 8)
    .padding(.bottom, 8)
    .background(.bar)
    .animation(reduceMotion ? .easeInOut(duration: 0.15) : LaneShareMotion.reveal, value: mode)
  }

  /// View: a calm glass pill that says so, with Ask for more inline.
  private var viewOnlyFooter: some View {
    HStack(spacing: 10) {
      Image(systemName: LaneShareRole.view.symbol)
        .font(.system(size: 12.5, weight: .semibold))
        .foregroundStyle(ADEColor.textSecondary)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 1) {
        Text("View only")
          .font(.system(size: 13.5, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
        Text("Read-only access.")
          .font(.system(size: 11.5))
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(1)
      }
      Spacer(minLength: 6)
      Button {
        ADEHaptics.light()
        onOpenInfo()
      } label: {
        Text("Ask for more")
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(ADEColor.accentText)
          .padding(.horizontal, 12)
          .frame(minHeight: 32)
          .background(Capsule().fill(ADEColor.accent.opacity(0.12)))
          .contentShape(Capsule())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Ask \(store.activeOwnerName) for more access")
    }
    .padding(.leading, 16)
    .padding(.trailing, 7)
    .frame(minHeight: 50)
    .glassEffect(.regular, in: Capsule())
  }

  /// Feedback: drafts wait for the owner, said once above the field with a warm dot.
  private var draftLine: some View {
    HStack(spacing: 7) {
      Circle()
        .fill(ADEColor.warning)
        .frame(width: 6, height: 6)
        .accessibilityHidden(true)
      Text("Drafts wait for \(store.activeOwnerName)")
        .font(.system(size: 12, weight: .medium))
        .foregroundStyle(ADEColor.textSecondary)
        .lineLimit(1)
      Spacer(minLength: 4)
      if rights?.speak.drafts == true {
        Button(action: onOpenDrafts) {
          Text(store.drafts.isEmpty ? "Drafts" : "Drafts \(store.drafts.count)")
            .font(.system(size: 12, weight: .semibold))
            .monospacedDigit()
            .foregroundStyle(ADEColor.textSecondary)
            .padding(.horizontal, 10)
            .frame(minHeight: 28)
            .background(Capsule().fill(ADEColor.textPrimary.opacity(0.06)))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(store.drafts.isEmpty ? "Your drafts" : "\(store.drafts.count) drafts")
      }
    }
    .padding(.horizontal, 6)
  }

  private var placeholder: String {
    if draftsOnly { return "Draft for \(store.activeOwnerName)…" }
    if turnActive && canSteer { return "Steer this turn…" }
    return "Message \(store.activeLaneName)…"
  }

  private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

  /// Stop shows in the send button's place while a turn runs and nothing is typed.
  private var showsStop: Bool { turnActive && canInterrupt && trimmed.isEmpty }

  private var field: some View {
    HStack(alignment: .bottom, spacing: 6) {
      Button(action: onOpenTools) {
        Image(systemName: "plus")
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(ADEColor.textSecondary)
          .frame(width: 34, height: 34)
          .background(Circle().fill(ADEColor.textPrimary.opacity(0.06)))
          .contentShape(Circle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Lane tools")
      TextField(placeholder, text: $text, axis: .vertical)
        .lineLimit(1...6)
        .font(.system(size: 15))
        .focused($focused)
        .padding(.horizontal, 6)
        .padding(.vertical, 7)
      sendButton
    }
    .padding(4)
    .background(RoundedRectangle(cornerRadius: 22, style: .continuous).fill(ADEColor.composerBackground))
    .overlay(
      RoundedRectangle(cornerRadius: 22, style: .continuous)
        .strokeBorder(focused ? ADEColor.accent.opacity(0.45) : ADEKit.edge, lineWidth: focused ? 1 : 0.75)
    )
    .animation(.easeOut(duration: 0.15), value: focused)
  }

  /// One round button: send (or save a draft), morphing into Stop while a turn runs.
  private var sendButton: some View {
    let stop = showsStop
    let live = stop || canSubmit
    let fill: Color = stop ? ADEColor.danger : (canSubmit ? (draftsOnly ? ADEColor.warning : ADEColor.accent) : ADEColor.textMuted.opacity(0.35))
    let symbol = stop ? "stop.fill" : (draftsOnly ? "tray.and.arrow.down.fill" : "arrow.up")
    return Button {
      if stop {
        Task { await interrupt() }
      } else {
        Task { await send() }
      }
    } label: {
      ZStack {
        Circle().fill(fill)
        if sending {
          ProgressView().controlSize(.small).tint(.white)
        } else {
          Image(systemName: symbol)
            .font(.system(size: stop ? 12 : 14, weight: .bold))
            .foregroundStyle(.white)
            .contentTransition(.symbolEffect(.replace))
        }
      }
      .frame(width: 34, height: 34)
      .scaleEffect(live || reduceMotion ? 1 : 0.9)
      .contentShape(Circle())
    }
    .buttonStyle(.plain)
    .disabled(!live)
    .animation(LaneShareMotion.select, value: stop)
    .animation(LaneShareMotion.select, value: canSubmit)
    .accessibilityLabel(stop ? "Interrupt" : (draftsOnly ? "Save draft for \(store.activeOwnerName)" : (turnActive && canSteer ? "Steer" : "Send")))
  }

  private var canSubmit: Bool {
    !sending && !trimmed.isEmpty && (!turnActive || canSteer || draftsOnly)
  }

  /// Model, reasoning and mode pickers limited to what the owner allowed, plus
  /// drafts and a new chat.
  private var settingsRow: some View {
    let summary = store.activeChatSummary
    return ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 6) {
        if store.allowedModels.count > 0 {
          chipMenu(
            title: workKnownModelDisplayName(summary?.modelId) ?? summary?.modelId ?? "Model",
            symbol: "cpu",
            options: store.allowedModels.map { ($0, workKnownModelDisplayName($0) ?? $0) },
            selected: summary?.modelId
          ) { value in update(modelId: value) }
        }
        if store.allowedReasoningLevels.count > 1 {
          chipMenu(
            title: summary?.reasoningEffort.flatMap { laneShareReasoningTitles[$0] } ?? "Reasoning",
            symbol: "brain",
            options: store.allowedReasoningLevels.map { ($0, laneShareReasoningTitles[$0] ?? $0) },
            selected: summary?.reasoningEffort
          ) { value in update(reasoningEffort: value) }
        }
        if store.allowedPermissionModes.count > 1 {
          chipMenu(
            title: summary?.permissionMode.flatMap { laneShareModeTitles[$0] } ?? "Mode",
            symbol: "lock.shield",
            options: store.allowedPermissionModes.map { ($0, laneShareModeTitles[$0] ?? $0) },
            selected: summary?.permissionMode
          ) { value in update(permissionMode: value) }
        }
        if rights?.speak.drafts == true {
          chip(title: store.drafts.isEmpty ? "Drafts" : "Drafts \(store.drafts.count)", symbol: "tray", action: onOpenDrafts)
        }
        if rights?.run.startChats == true {
          chip(title: "New chat", symbol: "plus.bubble") {
            Task { await newChat() }
          }
        }
      }
      .padding(.horizontal, 2)
    }
    .scrollClipDisabled()
  }

  private func chip(title: String, symbol: String, action: @escaping () -> Void) -> some View {
    Button {
      ADEHaptics.light()
      action()
    } label: {
      chipLabel(title: title, symbol: symbol, menu: false)
    }
    .buttonStyle(.plain)
  }

  private func chipMenu(
    title: String,
    symbol: String,
    options: [(String, String)],
    selected: String?,
    pick: @escaping (String) -> Void
  ) -> some View {
    ADEMenu {
      ForEach(options, id: \.0) { option in
        Button {
          LaneShareMotion.selectionHaptic()
          pick(option.0)
        } label: {
          if option.0 == selected {
            Label(option.1, systemImage: "checkmark")
          } else {
            Text(option.1)
          }
        }
      }
    } label: {
      chipLabel(title: title, symbol: symbol, menu: true)
    }
    .disabled(turnActive)
  }

  private func chipLabel(title: String, symbol: String, menu: Bool) -> some View {
    HStack(spacing: 5) {
      Image(systemName: symbol)
        .font(.system(size: 10.5, weight: .semibold))
      Text(title)
        .font(.system(size: 12, weight: .medium))
        .lineLimit(1)
        .contentTransition(.interpolate)
      if menu {
        Image(systemName: "chevron.up.chevron.down")
          .font(.system(size: 7.5, weight: .bold))
          .opacity(0.7)
      }
    }
    .foregroundStyle(ADEColor.textSecondary)
    .padding(.horizontal, 10)
    .frame(minHeight: 28)
    .background(Capsule().fill(ADEColor.textPrimary.opacity(0.06)))
    .overlay(Capsule().strokeBorder(ADEKit.edge, lineWidth: 0.5))
    .contentShape(Capsule())
  }

  @ViewBuilder
  private var budgetLine: some View {
    if let left = store.remainingMessagesToday, left <= 10 {
      Text(left == 0 ? "No messages left today" : "\(left) message\(left == 1 ? "" : "s") left today")
        .font(.system(size: 11.5, weight: .medium))
        .monospacedDigit()
        .foregroundStyle(left == 0 ? ADEColor.warningText : ADEColor.textMuted)
        .contentTransition(.numericText())
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.leading, 46)
    }
  }

  private func update(modelId: String? = nil, reasoningEffort: String? = nil, permissionMode: String? = nil) {
    guard let sessionId else { return }
    Task {
      do {
        try await store.updateChatSettings(sessionId: sessionId, modelId: modelId, reasoningEffort: reasoningEffort, permissionMode: permissionMode)
      } catch {
        toast = ADEToastMessage(text: "Couldn't update settings", kind: .failure, detail: laneShareGuestProblemFromError(error).message)
      }
    }
  }

  private func send() async {
    guard let sessionId, canSubmit else { return }
    let message = text
    sending = true
    defer { sending = false }
    do {
      let drafted = turnActive && canSteer
        ? try await store.steerMessage(sessionId: sessionId, text: message)
        : try await store.sendMessage(sessionId: sessionId, text: message)
      text = ""
      ADEHaptics.success()
      if drafted {
        toast = ADEToastMessage(text: "Draft saved for \(store.activeOwnerName)", kind: .success)
      }
    } catch {
      ADEHaptics.error()
      toast = ADEToastMessage(text: "Couldn't send message", kind: .failure, detail: laneShareGuestProblemFromError(error).message)
    }
  }

  private func interrupt() async {
    guard let sessionId else { return }
    do {
      try await store.interruptTurn(sessionId: sessionId)
      ADEHaptics.light()
    } catch {
      toast = ADEToastMessage(text: "Couldn't stop turn", kind: .failure, detail: laneShareGuestProblemFromError(error).message)
    }
  }

  private func newChat() async {
    let summary = store.activeChatSummary
    do {
      try await store.startNewChat(
        modelId: summary?.modelId ?? store.allowedModels.first,
        reasoningEffort: summary?.reasoningEffort ?? store.allowedReasoningLevels.first,
        permissionMode: summary?.permissionMode ?? store.allowedPermissionModes.first
      )
      ADEHaptics.success()
    } catch {
      toast = ADEToastMessage(text: "Couldn't start chat", kind: .failure, detail: laneShareGuestProblemFromError(error).message)
    }
  }
}

// MARK: - Pending approvals and questions

private struct LaneShareGuestPendingInputs: View {
  let sessionId: String
  @Binding var toast: ADEToastMessage?
  @State private var answers: [String: String] = [:]
  @State private var busyId: String?

  private var store: LaneShareGuestStore { .shared }

  var body: some View {
    let inputs = store.pendingInputsBySession[sessionId] ?? []
    if !inputs.isEmpty {
      VStack(spacing: 8) {
        ForEach(inputs) { input in
          card(input)
        }
      }
    }
  }

  private func mayAnswer(_ input: LaneShareGuestPendingInput) -> Bool {
    guard !input.ownerOnly, let rights = store.rights else { return false }
    return input.kind == "approval" ? rights.decide.approvals : rights.decide.questions
  }

  private func card(_ input: LaneShareGuestPendingInput) -> some View {
    let allowed = mayAnswer(input)
    let isApproval = input.kind == "approval"
    return VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        Image(systemName: isApproval ? "checkmark.shield" : "questionmark.bubble")
          .foregroundStyle(ADEColor.warning)
        Text(input.title ?? (isApproval ? "Approval needed" : "Question"))
          .font(.system(size: 13.5, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(2)
        Spacer(minLength: 0)
        if let tool = input.toolName {
          Text(tool)
            .font(.system(size: 11, design: .monospaced))
            .foregroundStyle(ADEColor.textMuted)
            .lineLimit(1)
        }
      }
      if let message = input.message {
        Text(message)
          .font(.system(size: 13))
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(5)
      }
      if !allowed {
        Text("Waiting for \(store.activeOwnerName).")
          .font(.system(size: 12))
          .foregroundStyle(ADEColor.textMuted)
      } else if isApproval {
        // No Dismiss here: the host lets a guest dismiss only with the
        // questions right, and an approval asks for approvals alone.
        HStack(spacing: 8) {
          Spacer(minLength: 0)
          Button("Deny") { run(input) { try await store.approvePendingInput(sessionId: sessionId, itemId: input.id, decision: "decline") } }
            .buttonStyle(ADEKitButtonStyle())
          Button("Approve") { run(input) { try await store.approvePendingInput(sessionId: sessionId, itemId: input.id, decision: "accept") } }
            .buttonStyle(ADEKitButtonStyle(prominent: true))
        }
      } else {
        HStack(spacing: 8) {
          TextField("Your answer", text: Binding(
            get: { answers[input.id] ?? "" },
            set: { answers[input.id] = $0 }
          ))
          .font(.system(size: 14))
          .padding(.horizontal, 10)
          .padding(.vertical, 7)
          .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(ADEColor.textPrimary.opacity(0.05)))
          Button("Respond") {
            let answer = (answers[input.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            run(input) { try await store.respondToPendingInput(sessionId: sessionId, itemId: input.id, responseText: answer) }
          }
          .buttonStyle(ADEKitButtonStyle(prominent: true))
          .disabled((answers[input.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
          Button {
            run(input) { try await store.dismissPendingInput(sessionId: sessionId, itemId: input.id) }
          } label: {
            Image(systemName: "xmark")
              .font(.system(size: 11, weight: .semibold))
              .foregroundStyle(ADEColor.textMuted)
              .frame(width: 30, height: 30)
          }
          .buttonStyle(.plain)
          .accessibilityLabel("Dismiss")
        }
      }
    }
    .padding(12)
    .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(ADEColor.warning.opacity(0.08)))
    .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(ADEColor.warning.opacity(0.25), lineWidth: 0.75))
    .disabled(busyId == input.id)
    .opacity(busyId == input.id ? 0.6 : 1)
  }

  private func run(_ input: LaneShareGuestPendingInput, _ work: @escaping () async throws -> Void) {
    busyId = input.id
    Task {
      defer { busyId = nil }
      do {
        try await work()
        answers[input.id] = nil
        ADEHaptics.success()
      } catch {
        ADEHaptics.error()
        toast = ADEToastMessage(text: "Couldn't submit response", kind: .failure, detail: laneShareGuestProblemFromError(error).message)
      }
    }
  }
}

// MARK: - Comments

private struct LaneShareGuestCommentsSheet: View {
  let message: LaneShareGuestTranscriptItem
  @Environment(\.dismiss) private var dismiss
  @State private var note = ""
  @State private var editing: ChatThreadComment?
  @State private var saving = false
  @State private var errorText: String?
  @FocusState private var noteFocused: Bool

  private var store: LaneShareGuestStore { .shared }
  private var sessionId: String? { store.activeChatSessionId }

  private var comments: [ChatThreadComment] {
    guard let sessionId, let key = message.commentKey else { return [] }
    return (store.commentsBySession[sessionId] ?? []).filter { $0.messageKey == key }
  }

  var body: some View {
    NavigationStack {
      List {
        Section {
          Text(String(message.text.prefix(280)) + (message.text.count > 280 ? "…" : ""))
            .font(.system(size: 13))
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(6)
        }
        if !comments.isEmpty {
          Section("Comments") {
            ForEach(comments) { comment in
              VStack(alignment: .leading, spacing: 4) {
                Text(comment.body)
                  .font(.system(size: 14.5))
                  .foregroundStyle(ADEColor.textPrimary)
                if !comment.includeInNextSend {
                  Text("Held")
                    .font(.system(size: 11))
                    .foregroundStyle(ADEColor.textMuted)
                }
              }
              .swipeActions {
                Button(role: .destructive) {
                  Task { await delete(comment) }
                } label: {
                  Label("Delete", systemImage: "trash")
                }
                Button {
                  editing = comment
                  note = comment.body
                  noteFocused = true
                } label: {
                  Label("Edit", systemImage: "pencil")
                }
              }
            }
          }
        }
        if store.rights?.speak.comment == true {
          Section(editing == nil ? "Add a comment" : "Edit comment") {
            TextField("Add a comment", text: $note, axis: .vertical)
              .lineLimit(2...6)
              .focused($noteFocused)
            if let errorText {
              Text(errorText)
                .font(.footnote)
                .foregroundStyle(ADEColor.warningText)
            }
          }
        }
      }
      .adeSettingsList()
      .navigationTitle("Comments")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(role: .close) { dismiss() }
        }
        if store.rights?.speak.comment == true {
          ToolbarItem(placement: .confirmationAction) {
            Button(editing == nil ? "Add" : "Save") { Task { await save() } }
              .disabled(saving || note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
          }
        }
      }
    }
    .presentationDetents([.medium, .large])
    .task {
      if let sessionId { await store.refreshComments(sessionId: sessionId) }
    }
  }

  private func save() async {
    guard let sessionId, let key = message.commentKey else { return }
    let body = note.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !body.isEmpty else { return }
    saving = true
    errorText = nil
    defer { saving = false }
    do {
      if let editing {
        try await store.updateComment(sessionId: sessionId, commentId: editing.id, body: body)
      } else {
        try await store.createComment(
          sessionId: sessionId,
          messageKey: key,
          messageExcerpt: String(message.text.prefix(160)),
          quote: String(message.text.prefix(200)),
          body: body
        )
      }
      ADEHaptics.success()
      note = ""
      editing = nil
    } catch {
      ADEHaptics.error()
      errorText = laneShareGuestProblemFromError(error).message
    }
  }

  private func delete(_ comment: ChatThreadComment) async {
    guard let sessionId else { return }
    do {
      try await store.deleteComment(sessionId: sessionId, commentId: comment.id)
      if editing?.id == comment.id {
        editing = nil
        note = ""
      }
    } catch {
      errorText = laneShareGuestProblemFromError(error).message
    }
  }
}

// MARK: - Drafts

private struct LaneShareGuestDraftsSheet: View {
  @Environment(\.dismiss) private var dismiss
  @State private var editingId: String?
  @State private var editText = ""
  @State private var errorText: String?

  private var store: LaneShareGuestStore { .shared }

  var body: some View {
    NavigationStack {
      List {
        Section {
          Text("\(store.activeOwnerName) can edit, send, or dismiss your drafts.")
            .font(.system(size: 13))
            .foregroundStyle(ADEColor.textSecondary)
        }
        if store.drafts.isEmpty {
          Text("No drafts yet.")
            .foregroundStyle(ADEColor.textMuted)
        } else {
          Section("Your drafts") {
            ForEach(store.drafts) { draft in
              if editingId == draft.id {
                VStack(alignment: .trailing, spacing: 8) {
                  TextField("Draft", text: $editText, axis: .vertical)
                    .lineLimit(2...8)
                  HStack {
                    Button("Cancel") { editingId = nil }
                      .buttonStyle(ADEKitButtonStyle())
                    Button("Save") { Task { await save(draft) } }
                      .buttonStyle(ADEKitButtonStyle(prominent: true))
                      .disabled(editText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                  }
                }
              } else {
                Text(draft.text)
                  .font(.system(size: 14.5))
                  .foregroundStyle(ADEColor.textPrimary)
                  .lineLimit(6)
                  .swipeActions {
                    Button(role: .destructive) {
                      Task { await delete(draft) }
                    } label: {
                      Label("Delete", systemImage: "trash")
                    }
                    Button {
                      editingId = draft.id
                      editText = draft.text
                    } label: {
                      Label("Edit", systemImage: "pencil")
                    }
                  }
              }
            }
          }
        }
        if let errorText {
          Text(errorText)
            .font(.footnote)
            .foregroundStyle(ADEColor.warningText)
        }
      }
      .adeSettingsList()
      .navigationTitle("Drafts for \(store.activeOwnerName)")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(role: .close) { dismiss() }
        }
      }
      .refreshable { await store.refreshDrafts() }
    }
    .presentationDetents([.medium, .large])
    .task { await store.refreshDrafts() }
  }

  private func save(_ draft: DraftEntry) async {
    do {
      try await store.updateDraft(draftId: draft.id, text: editText.trimmingCharacters(in: .whitespacesAndNewlines))
      editingId = nil
      errorText = nil
    } catch {
      errorText = laneShareGuestProblemFromError(error).message
    }
  }

  private func delete(_ draft: DraftEntry) async {
    do {
      try await store.deleteDraft(draftId: draft.id)
      errorText = nil
    } catch {
      errorText = laneShareGuestProblemFromError(error).message
    }
  }
}

// MARK: - Access and info

/// Opened from the header pill: what this person can do (their role, a
/// message meter, each right), who's here, and the lane's actions (switch
/// chat, ask for more on the spring selector, move, wake, leave).
private struct LaneShareGuestInfoSheet: View {
  let onSwitchChat: () -> Void
  let onMove: () -> Void
  let onLeave: () -> Void
  @Environment(\.dismiss) private var dismiss
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var askRole: LaneShareRole = .collaborate
  @State private var askNote = ""
  @State private var asking = false
  @State private var waking = false
  @State private var message: String?

  private var store: LaneShareGuestStore { .shared }

  var body: some View {
    NavigationStack {
      List {
        Section {
          LaneShareAccessStrip(role: store.role, fallbackTitle: store.activeEntry?.accessTitle ?? "Custom access")
            .adeSettingsListRow(insets: EdgeInsets(top: 13, leading: ADEKit.inset, bottom: 13, trailing: ADEKit.inset))
          if let meter = messageMeter {
            meter
              .adeSettingsListRow()
          }
          if !rightsLines.isEmpty {
            VStack(alignment: .leading, spacing: 9) {
              ForEach(rightsLines, id: \.self) { line in
                HStack(spacing: 9) {
                  Image(systemName: "checkmark.circle.fill")
                    .font(.system(size: 13))
                    .foregroundStyle(ADEColor.success)
                    .accessibilityHidden(true)
                  Text(line)
                    .font(.system(size: 14))
                    .foregroundStyle(ADEColor.textPrimary)
                }
              }
            }
            .accessibilityElement(children: .combine)
            .adeSettingsListRow()
          }
          if let endsAt = store.guestState?.endsAt {
            Label(laneShareEndText(endsAt), systemImage: "clock")
              .font(.system(size: 13.5))
              .foregroundStyle(ADEColor.textSecondary)
              .adeSettingsListRow()
          }
        } header: {
          ADESettingsHeader("Your access")
        }

        if !store.presentPeople.isEmpty {
          Section {
            ForEach(store.presentPeople) { person in
              HStack(spacing: 11) {
                LaneShareMonogramView(name: personName(person), seed: personName(person).lowercased(), size: 30, here: true, ringed: true)
                Text(personName(person))
                  .font(.system(size: 15, weight: .medium))
                  .foregroundStyle(ADEColor.textPrimary)
                Spacer()
                if person.kind == "owner" {
                  LaneShareRoleBadge(title: "Owner")
                }
              }
              .adeSettingsListRow()
            }
          } header: {
            ADESettingsHeader("Here now")
          }
        }

        Section {
          actionRow("Switch chat", symbol: "bubble.left.and.bubble.right") {
            dismiss()
            onSwitchChat()
          }
          if store.guestState?.mayMove == true || store.activeMove != nil {
            actionRow("Move chat", symbol: "arrow.left.arrow.right") {
              dismiss()
              onMove()
            }
          }
          if store.connectionPhase == .hostAsleep {
            Button {
              Task { await wake() }
            } label: {
              HStack(spacing: 12) {
                Image(systemName: "sunrise.fill")
                  .font(.system(size: 14, weight: .semibold))
                  .foregroundStyle(ADEColor.purpleAccent)
                  .symbolEffect(.pulse, options: .repeating, isActive: waking && !reduceMotion)
                  .frame(width: 30)
                Text(waking ? "Requesting…" : "Ask to wake")
                  .font(.system(size: 15))
                  .foregroundStyle(ADEColor.textPrimary)
                Spacer()
              }
              .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(waking)
            .adeSettingsListRow()
          }
        }

        if store.role != .collaborate {
          Section {
            if let pending = store.pendingUpgradeRequest {
              HStack(spacing: 10) {
                Image(systemName: "hourglass")
                  .font(.system(size: 13, weight: .semibold))
                  .foregroundStyle(ADEColor.textMuted)
                  .accessibilityHidden(true)
                Text("Requested \(LaneShareRole(preset: pending.wantedPreset)?.title ?? "more access"). Waiting for \(store.activeOwnerName).")
                  .font(.system(size: 13.5))
                  .foregroundStyle(ADEColor.textSecondary)
                  .fixedSize(horizontal: false, vertical: true)
              }
              .adeSettingsListRow()
            } else {
              VStack(alignment: .leading, spacing: 12) {
                LaneShareRolePicker(
                  selection: Binding(
                    get: { askRole },
                    set: { next in if let next { askRole = next } }
                  ),
                  roles: upgradeRoles
                )
                Text(askRole.hint)
                  .font(.system(size: 12.5))
                  .foregroundStyle(ADEColor.textSecondary)
                  .fixedSize(horizontal: false, vertical: true)
                  .contentTransition(.opacity)
                TextField("Add a note (optional)", text: $askNote, axis: .vertical)
                  .lineLimit(1...3)
                  .font(.system(size: 15))
                  .padding(.horizontal, 12)
                  .padding(.vertical, 10)
                  .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(ADEColor.textPrimary.opacity(0.05)))
                Button {
                  Task { await askForMore() }
                } label: {
                  HStack(spacing: 8) {
                    if asking {
                      ProgressView().controlSize(.small).tint(.white)
                    } else {
                      Image(systemName: askRole.symbol)
                        .font(.system(size: 13, weight: .semibold))
                        .contentTransition(.symbolEffect(.replace))
                    }
                    Text("Request \(askRole.title)")
                      .contentTransition(.interpolate)
                  }
                }
                .buttonStyle(LaneShareTactileButtonStyle(prominent: true, wide: true))
                .disabled(asking)
              }
              .animation(reduceMotion ? .easeInOut(duration: 0.15) : LaneShareMotion.reveal, value: askRole)
              .adeSettingsListRow(insets: EdgeInsets(top: 12, leading: ADEKit.inset, bottom: 12, trailing: ADEKit.inset))
            }
          } header: {
            ADESettingsHeader("Ask for more access")
          }
        }

        if let message {
          Text(message)
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
            .listRowBackground(Color.clear)
        }

        Section {
          Button(role: .destructive) {
            dismiss()
            onLeave()
          } label: {
            Label("Leave shared lane", systemImage: "rectangle.portrait.and.arrow.right")
              .font(.system(size: 15))
              .foregroundStyle(ADEColor.danger)
          }
          .adeSettingsListRow()
        }
      }
      .adeSettingsList()
      .navigationTitle(store.activeLaneName)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(role: .close) { dismiss() }
        }
      }
      .onAppear {
        if let first = upgradeRoles.first, !upgradeRoles.contains(askRole) { askRole = first }
      }
    }
    .presentationDetents([.medium, .large])
    .presentationDragIndicator(.visible)
  }

  private func actionRow(_ title: String, symbol: String, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      HStack(spacing: 12) {
        Image(systemName: symbol)
          .font(.system(size: 14, weight: .semibold))
          .foregroundStyle(ADEColor.accent)
          .frame(width: 30)
        Text(title)
          .font(.system(size: 15))
          .foregroundStyle(ADEColor.textPrimary)
        Spacer()
        Image(systemName: "chevron.right")
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(ADEColor.textMuted)
          .accessibilityHidden(true)
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .adeSettingsListRow()
  }

  /// Messages left today as a meter, when the owner set a daily limit; else
  /// what is left in words.
  private var messageMeter: AnyView? {
    let today = store.remainingMessagesToday
    let total = store.remainingMessagesTotal
    if let left = today, let perDay = store.guestState?.limits.messagesPerDay, perDay > 0 {
      let shown = min(max(left, 0), perDay)
      let tint = left == 0 ? ADEColor.warning : ADEColor.accent
      return AnyView(
        VStack(alignment: .leading, spacing: 8) {
          HStack(alignment: .firstTextBaseline) {
            Text("Messages today")
              .font(.system(size: 13.5))
              .foregroundStyle(ADEColor.textSecondary)
            Spacer(minLength: 8)
            Text("\(shown) of \(perDay) left")
              .font(.system(size: 13.5, weight: .semibold))
              .monospacedDigit()
              .foregroundStyle(left == 0 ? ADEColor.warningText : ADEColor.textPrimary)
          }
          GeometryReader { proxy in
            ZStack(alignment: .leading) {
              Capsule().fill(ADEKit.track)
              Capsule()
                .fill(tint)
                .frame(width: max(6, proxy.size.width * CGFloat(shown) / CGFloat(perDay)))
            }
          }
          .frame(height: 6)
          if let total {
            Text("\(total) left in total")
              .font(.system(size: 12))
              .foregroundStyle(ADEColor.textMuted)
          }
        }
        .accessibilityElement(children: .combine)
      )
    }
    let words: String?
    switch (today, total) {
    case let (day?, all?): words = "\(day) left today · \(all) total"
    case let (day?, nil): words = "\(day) messages left today"
    case let (nil, all?): words = "\(all) messages left"
    default: words = nil
    }
    guard let words else { return nil }
    return AnyView(
      Label(words, systemImage: "gauge.with.dots.needle.33percent")
        .font(.system(size: 13.5))
        .foregroundStyle(ADEColor.textSecondary)
    )
  }

  private var upgradeRoles: [LaneShareRole] {
    switch store.role {
    case .view: return [.feedback, .collaborate]
    case .feedback: return [.collaborate]
    default: return [.feedback, .collaborate]
    }
  }

  private func personName(_ person: LaneShareGuestPresence) -> String {
    if person.isSelf { return "You" }
    if let name = person.name, !name.isEmpty { return name }
    return person.kind == "owner" ? store.activeOwnerName : "Guest"
  }

  private var rightsLines: [String] {
    guard let rights = store.rights else { return [] }
    var lines: [String] = []
    if rights.see.chats { lines.append("View chats") }
    if rights.see.cliSessions || rights.see.shells { lines.append("View terminals") }
    if rights.speak.comment { lines.append("Comment on replies") }
    if rights.speak.drafts && !rights.speak.send { lines.append("Draft messages for \(store.activeOwnerName)") }
    if rights.speak.send { lines.append("Send messages") }
    if rights.speak.steer { lines.append("Steer running turns") }
    if rights.run.startChats { lines.append("Start new chats") }
    if rights.run.startCliSessions { lines.append("Start CLI sessions") }
    if rights.decide.approvals { lines.append("Approve agent actions") }
    if rights.tool("file") { lines.append("Browse files") }
    if rights.tool("git") { lines.append("View git changes") }
    return lines
  }

  private func askForMore() async {
    asking = true
    defer { asking = false }
    do {
      let note = askNote.trimmingCharacters(in: .whitespacesAndNewlines)
      try await store.requestUpgrade(role: askRole, note: note.isEmpty ? nil : note)
      ADEHaptics.success()
      askNote = ""
      message = "Request sent to \(store.activeOwnerName)."
    } catch {
      ADEHaptics.error()
      message = laneShareGuestProblemFromError(error).message
    }
  }

  private func wake() async {
    waking = true
    defer { waking = false }
    do {
      let response = try await store.requestWake()
      message = response.message
      if response.outcome == .woken || response.outcome == .awake { store.reconnectActiveLane() }
    } catch {
      message = laneShareGuestProblemFromError(error).message
    }
  }
}
