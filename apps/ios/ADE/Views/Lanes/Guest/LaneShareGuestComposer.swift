import SwiftUI

// MARK: - Composer

/// Adapts to the guest's rights, and moves between them smoothly: a calm
/// read-only pill with Ask for more (View), a draft composer with a warm
/// "drafts go to the owner" line (Feedback), or the full turn composer with
/// the owner's allowed model, reasoning and mode, and one send button that
/// morphs into Stop while a turn runs (Collaborate).
struct LaneShareGuestComposer: View {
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
  private var canDraft: Bool { rights?.speak.drafts == true }
  private var draftsOnly: Bool { !canSend && !canSteer && canDraft }
  private var viewOnly: Bool { !canSend && !canSteer && !canDraft }
  private var canInterrupt: Bool { rights?.speak.interruptAnyTurn == true || canSend }

  private enum ComposerAction {
    case send
    case steer
    case draft
    case none
  }

  /// Exact action for the current turn state and guest speak rights.
  private var submitAction: ComposerAction {
    if turnActive {
      if canSteer { return .steer }
      if draftsOnly { return .draft }
      return .none
    } else {
      if canSend { return .send }
      if canDraft { return .draft }
      return .none
    }
  }

  /// Which composer shows, so the change between them animates.
  private var mode: Int { viewOnly ? 0 : (draftsOnly ? 1 : 2) }

  var body: some View {
    VStack(spacing: 8) {
      if let sessionId {
        LaneShareGuestPendingInputs(sessionId: sessionId, toast: $toast)
          .id(sessionId)
          .id(store.activeGrantId)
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
      .accessibilityLabel("Ask \(store.visibleOwnerName) for more access")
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
      Text("Drafts wait for \(store.visibleOwnerName)")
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
    switch submitAction {
    case .draft: return "Draft for \(store.visibleOwnerName)…"
    case .steer: return "Steer this turn…"
    case .send: return "Message \(store.activeLaneName)…"
    case .none:
      return turnActive ? "Wait for this turn to finish…" : "Wait for an active turn to steer…"
    }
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
    let isDraftAction = submitAction == .draft
    let live = stop || canSubmit
    let fill: Color = stop ? ADEColor.danger : (canSubmit ? (isDraftAction ? ADEColor.warning : ADEColor.accent) : ADEColor.textMuted.opacity(0.35))
    let symbol = stop ? "stop.fill" : (isDraftAction ? "tray.and.arrow.down.fill" : "arrow.up")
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
    .accessibilityLabel(stop ? "Interrupt" : (isDraftAction ? "Save draft for \(store.visibleOwnerName)" : (submitAction == .steer ? "Steer" : "Send")))
  }

  private var canSubmit: Bool {
    !sending && !trimmed.isEmpty && submitAction != .none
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
    let action = submitAction
    guard let sessionId, canSubmit, action != .none else { return }
    let message = text
    sending = true
    defer { sending = false }
    do {
      let drafted: Bool
      switch action {
      case .steer:
        drafted = try await store.steerMessage(sessionId: sessionId, text: message)
      case .send:
        drafted = try await store.sendMessage(sessionId: sessionId, text: message)
      case .draft:
        try await store.createDraft(originSessionId: sessionId, text: message.trimmingCharacters(in: .whitespacesAndNewlines))
        drafted = true
      case .none:
        return
      }
      // Preserve any new text the user typed while this message was sending.
      if text == message {
        text = ""
      }
      ADEHaptics.success()
      if drafted {
        toast = ADEToastMessage(text: "Draft saved for \(store.visibleOwnerName)", kind: .success)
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
  @State private var selectedOptions: [String: [String: [String]]] = [:]
  @State private var customAnswers: [String: [String: String]] = [:]
  @State private var busyIds: Set<String> = []

  private var store: LaneShareGuestStore { .shared }

  var body: some View {
    let inputs = store.pendingInputsBySession[sessionId] ?? []
    if !inputs.isEmpty {
      VStack(spacing: 8) {
        ForEach(inputs) { input in
          card(input)
        }
      }
      .onChange(of: inputs) { _, updated in
        for input in updated where input.isQuestion {
          var picks: [String: [String]] = [:]
          var notes: [String: String] = [:]
          for question in input.questions {
            picks[question.id] = validPicks(inputId: input.id, question: question)
            if input.acceptsText(for: question) {
              notes[question.id] = customAnswers[input.id]?[question.id]
            }
          }
          selectedOptions[input.id] = picks
          customAnswers[input.id] = notes
          if !input.questions.isEmpty || !input.allowsFreeform { answers[input.id] = nil }
        }
      }
    }
  }

  private func mayAnswer(_ input: LaneShareGuestPendingInput) -> Bool {
    guard !input.ownerOnly, let rights = store.rights else { return false }
    if input.isApproval { return rights.decide.approvals }
    guard input.isQuestion, input.allowsFreeform || !input.questions.isEmpty else { return false }
    return rights.decide.questions
  }

  private func card(_ input: LaneShareGuestPendingInput) -> some View {
    let allowed = mayAnswer(input)
    let isApproval = input.isApproval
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
        Text(StreamerMode.notice(message))
          .font(.system(size: 13))
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(5)
      }
      if !allowed {
        Text("Waiting for \(store.visibleOwnerName).")
          .font(.system(size: 12))
          .foregroundStyle(ADEColor.textMuted)
      } else if isApproval {
        ForEach(input.oneTimeChoices, id: \.value) { choice in
          Button(choice.label) {
            run(input) {
              try await store.respondToPendingInput(
                sessionId: sessionId, itemId: input.id, decision: "accept",
                answers: [input.choiceQuestionId: [choice.value]]
              )
            }
          }
          .buttonStyle(ADEKitButtonStyle(wide: true, adaptive: true))
        }
        if input.needsOwnerToApprove {
          Text("Only the owner can approve this request.")
            .font(.system(size: 12))
            .foregroundStyle(ADEColor.textMuted)
        }
        // No Dismiss here: the host lets a guest dismiss only with the
        // questions right, and an approval asks for approvals alone.
        HStack(spacing: 8) {
          Spacer(minLength: 0)
          Button("Deny") { run(input) { try await store.approvePendingInput(sessionId: sessionId, itemId: input.id, decision: "decline") } }
            .buttonStyle(ADEKitButtonStyle())
          if input.allowsGenericApprove {
            Button("Approve") { run(input) { try await store.approvePendingInput(sessionId: sessionId, itemId: input.id, decision: "accept") } }
              .buttonStyle(ADEKitButtonStyle(prominent: true))
          }
        }
      } else if input.isQuestion, !input.questions.isEmpty {
        structuredQuestionsBody(input)
      } else if input.isQuestion, input.allowsFreeform {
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
            guard input.isQuestion, !answer.isEmpty else { return }
            run(input) {
              try await store.respondToPendingInput(sessionId: sessionId, itemId: input.id, decision: "accept", responseText: answer)
            }
          }
          .buttonStyle(ADEKitButtonStyle(prominent: true))
          .disabled((answers[input.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
          dismissButton(input)
        }
      }
    }
    .padding(12)
    .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(ADEColor.warning.opacity(0.08)))
    .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(ADEColor.warning.opacity(0.25), lineWidth: 0.75))
    .disabled(busyIds.contains(input.id))
    .opacity(busyIds.contains(input.id) ? 0.6 : 1)
  }

  private func structuredQuestionsBody(_ input: LaneShareGuestPendingInput) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      ForEach(input.questions) { question in
        VStack(alignment: .leading, spacing: 6) {
          if let header = question.header, !header.isEmpty {
            Text(header)
              .font(.system(size: 11.5, weight: .semibold))
              .foregroundStyle(ADEColor.textSecondary)
          }
          if !question.prompt.isEmpty {
            Text(question.prompt)
              .font(.system(size: 13.5, weight: .medium))
              .foregroundStyle(ADEColor.textPrimary)
              .fixedSize(horizontal: false, vertical: true)
          }
          if !question.options.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
              let picks = Set(validPicks(inputId: input.id, question: question))
              ForEach(question.options) { option in
                let isSelected = picks.contains(option.value)
                Button {
                  LaneShareMotion.selectionHaptic()
                  toggleOption(option.value, inputId: input.id, question: question)
                } label: {
                  HStack(alignment: .top, spacing: 8) {
                    Image(systemName: optionSymbol(selected: isSelected, multiSelect: question.multiSelect))
                      .font(.system(size: 13, weight: .semibold))
                      .foregroundStyle(isSelected ? ADEColor.accent : ADEColor.textMuted)
                      .padding(.top, 1)
                    VStack(alignment: .leading, spacing: 2) {
                      Text(option.label)
                        .font(.system(size: 13, weight: isSelected ? .semibold : .medium))
                        .foregroundStyle(ADEColor.textPrimary)
                      if let desc = option.description, !desc.isEmpty {
                        Text(desc)
                          .font(.system(size: 11.5))
                          .foregroundStyle(ADEColor.textSecondary)
                          .fixedSize(horizontal: false, vertical: true)
                      }
                    }
                    Spacer(minLength: 0)
                  }
                  .padding(.horizontal, 10)
                  .padding(.vertical, 8)
                  .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                      .fill(isSelected ? ADEColor.accent.opacity(0.14) : ADEColor.textPrimary.opacity(0.05))
                  )
                  .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                      .strokeBorder(isSelected ? ADEColor.accent.opacity(0.55) : ADEKit.edge, lineWidth: isSelected ? 1 : 0.5)
                  )
                  .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(isSelected ? [.isSelected] : [])
              }
            }
          }
          if input.acceptsText(for: question) {
            TextField(
              question.options.isEmpty ? "Your answer" : "Other / add a note (optional)",
              text: Binding(
                get: { customAnswers[input.id]?[question.id] ?? "" },
                set: { next in
                  var map = customAnswers[input.id] ?? [:]
                  map[question.id] = next
                  customAnswers[input.id] = map
                }
              )
            )
            .font(.system(size: 13.5))
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(ADEColor.textPrimary.opacity(0.05)))
          }
        }
      }
      HStack(spacing: 8) {
        Spacer(minLength: 0)
        Button("Respond") {
          guard let payload = structuredAnswersPayload(for: input) else { return }
          run(input) {
            try await store.respondToPendingInput(sessionId: sessionId, itemId: input.id, decision: "accept", answers: payload)
          }
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true))
        .disabled(structuredAnswersPayload(for: input) == nil)
        dismissButton(input)
      }
    }
  }

  private func dismissButton(_ input: LaneShareGuestPendingInput) -> some View {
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

  private func optionSymbol(selected: Bool, multiSelect: Bool) -> String {
    if multiSelect {
      return selected ? "checkmark.square.fill" : "square"
    }
    return selected ? "checkmark.circle.fill" : "circle"
  }

  private func toggleOption(_ value: String, inputId: String, question: LaneShareGuestPendingInput.Question) {
    var byQuestion = selectedOptions[inputId] ?? [:]
    var current = validPicks(inputId: inputId, question: question)
    if question.multiSelect {
      if let idx = current.firstIndex(of: value) {
        current.remove(at: idx)
      } else {
        current.append(value)
      }
    } else {
      current = (current == [value]) ? [] : [value]
    }
    byQuestion[question.id] = current
    selectedOptions[inputId] = byQuestion
  }

  private func validPicks(inputId: String, question: LaneShareGuestPendingInput.Question) -> [String] {
    let selected = selectedOptions[inputId]?[question.id] ?? []
    let valid = selected.filter { value in
      !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && question.options.contains { $0.value == value }
    }
    return question.multiSelect || valid.count <= 1 ? valid : []
  }

  private func structuredAnswersPayload(for input: LaneShareGuestPendingInput) -> [String: Any]? {
    guard input.isQuestion, !input.questions.isEmpty else { return nil }
    var out: [String: Any] = [:]
    for question in input.questions {
      guard !question.id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, out[question.id] == nil else { return nil }
      var parts = validPicks(inputId: input.id, question: question)
      if input.acceptsText(for: question) {
        let text = (customAnswers[input.id]?[question.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !text.isEmpty { parts.append(text) }
      }
      guard let first = parts.first else { return nil }
      if parts.count == 1 {
        out[question.id] = first
      } else {
        out[question.id] = parts
      }
    }
    return out
  }

  private func run(_ input: LaneShareGuestPendingInput, _ work: @escaping () async throws -> Void) {
    guard !busyIds.contains(input.id) else { return }
    busyIds.insert(input.id)
    let grant = store.activeGrantId
    let epoch = store.accountEpoch
    Task { @MainActor in
      defer { busyIds.remove(input.id) }
      // A refresh or rights change can land between the tap and this task.
      guard store.activeGrantId == grant, store.accountEpoch == epoch,
            store.activeChatSessionId == sessionId, mayAnswer(input),
            store.pendingInputsBySession[sessionId]?.first(where: { $0.id == input.id }) == input else { return }
      do {
        try await work()
        answers[input.id] = nil
        selectedOptions[input.id] = nil
        customAnswers[input.id] = nil
        ADEHaptics.success()
      } catch {
        ADEHaptics.error()
        toast = ADEToastMessage(text: "Couldn't submit response", kind: .failure, detail: laneShareGuestProblemFromError(error).message)
      }
    }
  }
}
