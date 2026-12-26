import SwiftUI
import UIKit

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

struct LaneShareGuestTranscriptView: View {
  let onComment: (LaneShareGuestTranscriptItem) -> Void
  @Binding var toast: ADEToastMessage?
  @State private var isAtBottom = true
  @State private var isUserScrolling = false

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
            ADESettingsNotice(message: StreamerMode.notice(notice.message), tone: .warn, dismiss: { store.dismissActiveNotice() })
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
            Color.clear
              .frame(height: 1)
              .id("guest-transcript-bottom")
              .onAppear { isAtBottom = true }
              .onDisappear {
                if isUserScrolling { isAtBottom = false }
              }
          }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
      }
      .scrollDismissesKeyboard(.interactively)
      .defaultScrollAnchor(.bottom)
      .onScrollPhaseChange { _, phase in
        isUserScrolling = (phase == .interacting || phase == .decelerating)
      }
      .onScrollGeometryChange(for: Bool.self) { geometry in
        geometry.contentOffset.y + geometry.containerSize.height >= geometry.contentSize.height - 80
      } action: { _, nearBottom in
        if nearBottom {
          isAtBottom = true
        } else if isUserScrolling {
          isAtBottom = false
        }
      }
      .onChange(of: sessionId) { _, _ in
        isAtBottom = true
      }
      .onChange(of: "\(items.last?.id ?? ""):\(items.last?.text.count ?? 0)") { _, _ in
        guard isAtBottom else { return }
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
