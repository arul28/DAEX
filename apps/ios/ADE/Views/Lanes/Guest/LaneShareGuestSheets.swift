import SwiftUI

// MARK: - Comments

struct LaneShareGuestCommentsSheet: View {
  let sessionId: String
  let message: LaneShareGuestTranscriptItem
  @Environment(\.dismiss) private var dismiss
  @State private var note = ""
  @State private var editing: ChatThreadComment?
  @State private var saving = false
  @State private var errorText: String?
  @FocusState private var noteFocused: Bool

  private var store: LaneShareGuestStore { .shared }

  private var comments: [ChatThreadComment] {
    guard let key = message.commentKey else { return [] }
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
                // The host has no such comment until its create answers.
                if !comment.isLocalPending {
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
      await store.refreshComments(sessionId: sessionId)
    }
  }

  private func save() async {
    guard let key = message.commentKey else { return }
    let submittedNote = note
    let body = submittedNote.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !body.isEmpty else { return }
    let targetEditing = editing
    saving = true
    errorText = nil
    // Optimistically clear input right away so commenting feels instant on slow links.
    note = ""
    editing = nil
    ADEHaptics.success()
    defer { saving = false }
    do {
      if let targetEditing {
        try await store.updateComment(sessionId: sessionId, commentId: targetEditing.id, body: body)
      } else {
        try await store.createComment(
          sessionId: sessionId,
          messageKey: key,
          messageExcerpt: String(message.text.prefix(160)),
          quote: String(message.text.prefix(200)),
          body: body
        )
      }
    } catch {
      ADEHaptics.error()
      if note.isEmpty {
        note = submittedNote
        editing = targetEditing
      } else {
        // Another note is being typed: the failed one goes ahead of it.
        note = submittedNote + "\n\n" + note
      }
      errorText = laneShareGuestProblemFromError(error).message
    }
  }

  private func delete(_ comment: ChatThreadComment) async {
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

struct LaneShareGuestDraftsSheet: View {
  @Environment(\.dismiss) private var dismiss
  @State private var editingId: String?
  @State private var editText = ""
  @State private var errorText: String?

  private var store: LaneShareGuestStore { .shared }

  var body: some View {
    NavigationStack {
      List {
        Section {
          Text("\(store.visibleOwnerName) can edit, send, or dismiss your drafts.")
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
      .navigationTitle("Drafts for \(store.visibleOwnerName)")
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
    let submittedText = editText
    let trimmed = submittedText.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    do {
      try await store.updateDraft(draftId: draft.id, text: trimmed)
      if editingId == draft.id, editText == submittedText {
        editingId = nil
        editText = ""
      }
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
struct LaneShareGuestInfoSheet: View {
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
          messageMeter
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
                Text("Requested \(LaneShareRole(preset: pending.wantedPreset)?.title ?? "more access"). Waiting for \(store.visibleOwnerName).")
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
                  .onChange(of: askNote) { _, next in
                    let capped = LaneShareValidation.truncateUTF16(next)
                    if capped != next { askNote = capped }
                  }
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
          Text(StreamerMode.notice(message))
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
  @ViewBuilder
  private var messageMeter: some View {
    let today = store.remainingMessagesToday
    let total = store.remainingMessagesTotal
    if let left = today, let perDay = store.guestState?.limits.messagesPerDay, perDay > 0 {
      let shown = min(max(left, 0), perDay)
      let tint = left == 0 ? ADEColor.warning : ADEColor.accent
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
      .adeSettingsListRow()
    } else if let words = Self.messageLimitWords(today: today, total: total) {
      Label(words, systemImage: "gauge.with.dots.needle.33percent")
        .font(.system(size: 13.5))
        .foregroundStyle(ADEColor.textSecondary)
        .adeSettingsListRow()
    }
  }

  private static func messageLimitWords(today: Int?, total: Int?) -> String? {
    switch (today, total) {
    case let (day?, all?): return "\(day) left today · \(all) total"
    case let (day?, nil): return "\(day) messages left today"
    case let (nil, all?): return "\(all) messages left"
    default: return nil
    }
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
    if let name = person.name, !name.isEmpty { return StreamerMode.participant(name) }
    return person.kind == "owner" ? store.visibleOwnerName : "Guest"
  }

  private var rightsLines: [String] {
    guard let rights = store.rights else { return [] }
    var lines: [String] = []
    if rights.see.chats { lines.append("View chats") }
    if rights.see.cliSessions || rights.see.shells { lines.append("View terminals") }
    if rights.speak.comment { lines.append("Comment on replies") }
    if rights.speak.drafts && !rights.speak.send { lines.append("Draft messages for \(store.visibleOwnerName)") }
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
    let submittedNote = askNote
    asking = true
    defer { asking = false }
    do {
      let note = LaneShareValidation.truncateUTF16(
        submittedNote.trimmingCharacters(in: .whitespacesAndNewlines)
      ).trimmingCharacters(in: .whitespacesAndNewlines)
      try await store.requestUpgrade(role: askRole, note: note.isEmpty ? nil : note)
      ADEHaptics.success()
      if askNote == submittedNote {
        askNote = ""
      }
      message = "Request sent to \(store.visibleOwnerName)."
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
    } catch {
      message = laneShareGuestProblemFromError(error).message
    }
  }
}
