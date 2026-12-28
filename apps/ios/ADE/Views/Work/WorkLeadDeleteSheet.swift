import SwiftUI

/// Delete a Lead: the Lead and every lane it works in, with every chat that
/// goes on screen under its lane, by its name. The words and their order are
/// the desktop's (`DeleteLeadDialog.tsx`).
struct WorkLeadDeleteSheet: View {
  @Environment(\.dismiss) private var dismiss
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  @StateObject private var model: WorkLeadDeleteModel
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @State private var asksWithoutCopy = false
  @State private var managing: ManagedLane?
  @State private var openingManage: String?
  @State private var problemsHeight: CGFloat = 0

  private struct ManagedLane: Identifiable {
    let row: WorkLeadDeleteRow
    let snapshots: [LaneListSnapshot]
    let target: LaneListSnapshot
    var id: String { row.id }
  }

  @ScaledMetric(relativeTo: .footnote) private var textScale: CGFloat = 1
  /// The lane's icon and the chats' logos stand in one column, the names in the next.
  private var markSize: CGFloat { 14 * min(textScale, 1.5) }
  private var markWidth: CGFloat { markSize + 10 }
  /// The ticks' column, and the arrows' at the other side.
  private static let edge: CGFloat = 44

  init(plan: WorkLeadDeletePlan, onDeleted: @escaping @MainActor (WorkLeadDeletePlan) async -> Void) {
    let sync = SyncMenuSafePublisher.shared.service
    _model = StateObject(wrappedValue: WorkLeadDeleteModel.model(for: plan, sync: sync, onDeleted: onDeleted))
  }

  init(model: WorkLeadDeleteModel) {
    _model = StateObject(wrappedValue: model)
  }

  var body: some View {
    NavigationStack {
      ScrollViewReader { proxy in
        ScrollView {
          VStack(alignment: .leading, spacing: 14) {
            header
            notices
            group("Lead’s lane", model.rows.filter(\.own))
            group("Its agents’ lanes", model.rows.filter { !$0.own })
            footnotes
          }
          .padding(16)
          .frame(maxWidth: 640)
          .frame(maxWidth: .infinity)
        }
        // What the card at the bottom is about comes into view.
        .onChange(of: model.newChats) { _, new in
          if let id = model.rows.lazy.flatMap({ model.chats[$0.id] ?? [] }).first(where: { new.contains($0.id) })?.id {
            withAnimation(.smooth) { proxy.scrollTo(id, anchor: .center) }
          }
        }
        .onChange(of: model.failures.first?.id) { _, id in
          if let id { withAnimation(.smooth) { proxy.scrollTo(id, anchor: .top) } }
        }
      }
      .adeScreenBackground()
      .safeAreaInset(edge: .bottom, spacing: 0) { confirmBar }
      .adeNavigationGlass()
      .navigationTitle("Delete Lead")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(model.isRunning ? "Hide" : "Cancel") { dismiss() }
        }
      }
      .alert("Delete without a copy?", isPresented: $asksWithoutCopy) {
        Button("Delete without a copy", role: .destructive) { model.confirm() }
        Button("Cancel", role: .cancel) {}
      } message: {
        Text(withoutCopyMessage)
      }
      .sheet(item: $managing) { lane in
        LaneManageSheet(
          snapshot: lane.target,
          allLaneSnapshots: lane.snapshots,
          onDeleted: {
            managing = nil
            model.deletedElsewhere(lane.row)
          },
          onComplete: { managing = nil }
        )
      }
    }
    .onAppear { model.start() }
    .onDisappear { model.hide() }
    .onChange(of: model.offNow) { model.computersChanged() }
    .onChange(of: model.isDone) { _, isDone in if isDone { dismiss() } }
  }

  // MARK: Top

  private var header: some View {
    HStack(spacing: 14) {
      LeadAvatarView(lead: model.lead.lead, seed: leadAvatarSeed(title: model.lead.title, sessionId: model.lead.id), size: 44, animated: false)
        .frame(width: 76, height: 76)
        .background { TextingSky() }
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 4) {
        Text("Delete Lead “\(model.title)”?")
          .font(.headline)
          .foregroundStyle(ADEColor.textPrimary)
        Text(model.line)
          .font(.subheadline)
          .foregroundStyle(ADEColor.textSecondary)
      }
      .fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 0)
    }
    .accessibilityElement(children: .combine)
    .accessibilityAddTraits(.isHeader)
  }

  @ViewBuilder
  private var notices: some View {
    if let computer = model.leadComputerOff {
      ADESettingsNotice(message: "\(computer) is off. Turn it on to delete this Lead.", tone: .warn)
    }
    if let borrowed = cloudBorrowedDeleteSentence(model.borrowed, subject: .chats) {
      ADESettingsNotice(message: borrowed, tone: .warn)
    }
    let last = model.lastCopiesGoing
    if last > 0 {
      ADESettingsNotice(
        message: last == 1
          ? "The computer of 1 chat was deleted. Its saved copy is the last one and can’t come back."
          : "The computer of \(last) chats was deleted. Their saved copies are the last ones and can’t come back.",
        tone: .warn
      )
    }
    if model.wakesLead {
      ADESettingsNotice(message: "This wakes the Lead’s \(Brand.cloudName) computer.", tone: .neutral)
    }
  }

  /// Why the last press did not delete the Lead, above the button that tries again.
  private var problemsCard: some View {
    HStack(alignment: .top, spacing: 10) {
      Image(systemName: "xmark.octagon.fill")
        .font(.subheadline)
        .foregroundStyle(ADEColor.danger)
        .accessibilityHidden(true)
      ScrollView {
        VStack(alignment: .leading, spacing: 4) {
          Text("Lead not deleted")
            .font(.subheadline.weight(.semibold))
          ForEach(model.problems, id: \.self) { problem in
            Text(problem).font(.footnote)
          }
        }
        .foregroundStyle(ADEColor.textPrimary)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: CGFloat.self) { $0.size.height.rounded(.up) } action: { problemsHeight = $0 }
      }
      .scrollBounceBehavior(.basedOnSize)
      .frame(height: min(problemsHeight, dynamicTypeSize.isAccessibilitySize ? 220 : 160))
      Button { withAnimation(.smooth(duration: 0.22)) { model.hideProblems() } } label: {
        Image(systemName: "xmark")
          .font(.footnote.weight(.semibold))
          .foregroundStyle(ADEColor.textMuted)
          .frame(width: 44, height: 44)
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Dismiss")
      .padding(.vertical, -12)
      .padding(.trailing, -12)
    }
    .padding(12)
    .background(ADEColor.danger.opacity(0.08), in: RoundedRectangle(cornerRadius: ADEKit.radius, style: .continuous))
    .overlay {
      RoundedRectangle(cornerRadius: ADEKit.radius, style: .continuous)
        .strokeBorder(ADEColor.danger.opacity(0.35), lineWidth: 1)
    }
  }

  // MARK: Lanes

  @ViewBuilder
  private func group(_ title: String, _ rows: [WorkLeadDeleteRow]) -> some View {
    if !rows.isEmpty {
      VStack(alignment: .leading, spacing: 4) {
        if rows[0].own || model.subagentLanes.count < 2 {
          heading(title)
            .padding(.horizontal, 14)
            .frame(minHeight: 32)
            .accessibilityAddTraits(.isHeader)
        } else {
          agentsHeading(title)
        }
        VStack(spacing: 0) {
          ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
            VStack(spacing: 0) {
              if index > 0 { rule }
              laneRow(row)
            }
          }
        }
        .adeKitCard(padding: nil)
      }
    }
  }

  private func heading(_ title: String) -> some View {
    Text(title)
      .font(.subheadline.weight(.semibold))
      .foregroundStyle(ADEColor.textPrimary)
      .multilineTextAlignment(.leading)
  }

  private var rule: some View {
    Rectangle().fill(ADEKit.rule).frame(height: 0.75)
  }

  /// One tick for all of them, and one place for the branches of all of them.
  private func agentsHeading(_ title: String) -> some View {
    let locals = model.subagentLanes(for: .localBranch)
    let remotes = model.subagentLanes(for: .remoteBranch)
    let canOpen = !locals.isEmpty && !model.isRunning
    let isOpen = canOpen && model.opened.contains(WorkLeadDeleteModel.allKey)
    return VStack(alignment: .leading, spacing: 4) {
      HStack(alignment: .firstTextBaseline, spacing: 0) {
        tickButton("all its agents’ lanes", on: model.subagentTick, locked: !model.canChangeSubagents, onTick: model.toggleSubagents) {
          heading(title)
        }
        if canOpen {
          Button { open(WorkLeadDeleteModel.allKey) } label: {
            HStack(alignment: .firstTextBaseline, spacing: 0) {
              Text("Branches").font(.footnote).foregroundStyle(ADEColor.textMuted)
              arrow(isOpen: isOpen)
            }
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityLabel("What goes with all its agents’ lanes")
          .accessibilityValue(isOpen ? "Expanded" : "Collapsed")
        }
      }
      if isOpen {
        LaneDeleteChecklist(
          worktree: true,
          localBranch: shared(locals, \.localBranch),
          remoteBranch: shared(remotes, \.remoteBranch),
          many: true,
          worktreeLocked: true,
          quiet: true,
          remoteBlocked: remotes.isEmpty ? locals.compactMap(model.remoteBlocked).first : nil,
          onToggle: model.setSubagentDepth
        )
        if model.subagentLanesGoing.contains(where: { $0.kind == .cloud }) {
          Text("Cloud lanes go with their computers. Their remote branches stay.")
            .font(.footnote)
            .foregroundStyle(ADEColor.textMuted)
            .padding(.horizontal, 14)
            .padding(.vertical, 4)
        }
      }
    }
  }

  private func open(_ key: String) {
    withAnimation(.smooth(duration: 0.22)) {
      if model.opened.remove(key) == nil { model.opened.insert(key) }
    }
  }

  private func arrow(isOpen: Bool) -> some View {
    Image(systemName: "chevron.down")
      .font(.caption.weight(.semibold))
      .foregroundStyle(ADEColor.textMuted)
      .rotationEffect(.degrees(isOpen ? 180 : 0))
      .frame(width: Self.edge, height: 44)
  }

  private func tickButton<Label: View>(
    _ label: String, on: Bool?, locked: Bool, onTick: @escaping (Bool) -> Void, @ViewBuilder content: () -> Label
  ) -> some View {
    Button { onTick(on != true) } label: {
      HStack(alignment: .firstTextBaseline, spacing: 0) {
        LaneDeleteTick(on: on, quiet: true)
          .opacity(locked ? 0.45 : 1)
          .frame(width: Self.edge)
        content().frame(maxWidth: .infinity, alignment: .leading)
      }
      .frame(minHeight: 44)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(locked)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("Delete \(label)")
    .accessibilityValue(on == nil ? "Mixed" : (on == true ? "On" : "Off"))
    .accessibilityAddTraits(on == true ? [.isButton, .isSelected] : .isButton)
  }

  private func shared(_ rows: [WorkLeadDeleteRow], _ part: KeyPath<WorkLeadDeleteDepth, Bool>) -> Bool? {
    let values = Set(rows.map { model.depth($0)[keyPath: part] })
    return values.count == 1 ? values.first : nil
  }

  private func laneRow(_ row: WorkLeadDeleteRow) -> some View {
    let onlyChats = row.kind == .chats
    let dims = model.states[row.id] == .done || (!onlyChats && !model.goes(row))
    let canOpen = model.hasDepth(row) && !model.isRunning
    let isOpen = canOpen && model.opened.contains(row.id)
    let facts = model.facts(row)
    let about = ([row.name, row.machine == nil ? "on \(row.computer)" : "\(Brand.cloudName) lane", row.off ? "off" : nil]
      + facts.filter { !$0.isBranch }.map(\.text)).compactMap { $0 }.joined(separator: ", ")
    return VStack(alignment: .leading, spacing: 0) {
      HStack(alignment: .firstTextBaseline, spacing: 0) {
        if onlyChats {
          // The lane always stays, so only its chats have ticks.
          laneName(row, dims: dims)
            .padding(.leading, Self.edge)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(about)
        } else {
          tickButton(about, on: model.goes(row), locked: model.isLocked(row), onTick: { model.toggle(row, $0) }) {
            laneName(row, dims: dims)
          }
        }
        if canOpen {
          Button { open(row.id) } label: { arrow(isOpen: isOpen).contentShape(Rectangle()) }
            .buttonStyle(.plain)
            .accessibilityLabel("What goes with \(row.name)")
            .accessibilityValue(isOpen ? "Expanded" : "Collapsed")
        } else {
          Color.clear.frame(width: Self.edge, height: 1)
        }
      }
      if !facts.isEmpty { factLines(facts) }
      if model.goes(row), model.isUncheckable(row), !model.isRunning { manageButton(row) }
      if isOpen {
        LaneDeleteChecklist(
          worktree: true,
          localBranch: model.depth(row).localBranch,
          remoteBranch: model.depth(row).remoteBranch,
          branchLabel: model.branch(row),
          worktreeLocked: true,
          cloud: row.kind == .cloud,
          quiet: true,
          remoteBlocked: model.remoteBlocked(row),
          onToggle: { part, on in model.setDepth(row) { $0.set(part, on) } }
        )
        .padding(.leading, Self.edge)
        .padding(.trailing, 14)
        .padding(.top, 8)
        .padding(.bottom, 4)
      }
      chatList(row)
        .padding(.top, facts.isEmpty && !isOpen ? -8 : 0)
    }
    .padding(.top, 2)
    .padding(.bottom, 12)
  }

  /// The lane's icon and name, and its computer at the right. A computer that
  /// does not fit beside the name goes under it.
  private func laneName(_ row: WorkLeadDeleteRow, dims: Bool) -> some View {
    let name = Text(row.name)
      .font(.subheadline.weight(.semibold))
      .foregroundStyle(dims ? ADEColor.textSecondary : ADEColor.textPrimary)
      .multilineTextAlignment(.leading)
    let computer = HStack(alignment: .firstTextBaseline, spacing: 5) {
      if row.machine != nil {
        CloudLogo(size: 11 * min(textScale, 1.5)).alignmentGuide(.firstTextBaseline) { $0[.bottom] - 1 }
      } else {
        Image(systemName: machineSymbol(machineKey: row.place.machineKey, name: row.computer)).font(.caption2)
      }
      Text((row.machine == nil ? row.computer : Brand.cloudName) + (row.off ? ", off" : ""))
        .multilineTextAlignment(.leading)
    }
    .font(.footnote)
    .foregroundStyle(ADEColor.textMuted)
    return HStack(alignment: .firstTextBaseline, spacing: 0) {
      WorkLaneLogoMark(color: LaneColorPalette.displayColor(forHex: row.color), laneIcon: row.icon, emoji: row.emoji, size: markSize)
        .frame(width: markWidth, alignment: .leading)
        .opacity(dims ? 0.5 : 1)
      ViewThatFits(in: .horizontal) {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
          name.lineLimit(1)
          Spacer(minLength: 0)
          computer.lineLimit(1)
        }
        VStack(alignment: .leading, spacing: 2) {
          name.lineLimit(3)
          computer.lineLimit(2)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
      }
      .padding(.vertical, 10)
    }
  }

  /// What is worth knowing of a lane before it goes. Its tick says it too, for VoiceOver.
  private func factLines(_ facts: [WorkLeadDeleteModel.Fact]) -> some View {
    VStack(alignment: .leading, spacing: 3) {
      ForEach(facts) { fact in
        HStack(alignment: .firstTextBaseline, spacing: 5) {
          if fact.isBranch { Image(systemName: "arrow.triangle.branch").font(.caption2).accessibilityLabel("Branch") }
          Text(fact.text)
            .lineLimit(fact.isBranch ? 2 : nil)
            .truncationMode(.middle)
        }
        .font(.footnote)
        .foregroundStyle(fact.warns ? ADEColor.warningText : ADEColor.textMuted)
        .accessibilityHidden(!fact.isBranch)
      }
    }
    .fixedSize(horizontal: false, vertical: true)
    .padding(.leading, Self.edge + markWidth)
    .padding(.trailing, 14)
    .padding(.top, -8)
    .padding(.bottom, 2)
  }

  private func manageButton(_ row: WorkLeadDeleteRow) -> some View {
    Button { openManage(row) } label: {
      HStack(spacing: 6) {
        Text("Open Manage lane to delete it")
        if openingManage == row.id { ProgressView().controlSize(.mini) }
      }
      .font(.footnote.weight(.medium))
      .foregroundStyle(ADEColor.accent)
      .frame(minHeight: 44)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(openingManage != nil)
    .padding(.leading, Self.edge + markWidth)
  }

  // MARK: Chats

  private static let chatsShown = 3

  /// The chats of one lane, by name. They go with their lane, so they are plain
  /// lines; only where no lane goes does each one have its own tick.
  @ViewBuilder
  private func chatList(_ row: WorkLeadDeleteRow) -> some View {
    let chats = model.chats[row.id] ?? []
    let all = model.unfolded.contains(row.id)
    // One more chat takes the same line as "Show 1 more".
    let shown = chats.count == Self.chatsShown + 1 ? chats : Array(chats.prefix(Self.chatsShown))
    let folded = Array(chats.dropFirst(shown.count))
    if !chats.isEmpty {
      VStack(alignment: .leading, spacing: 0) {
        ForEach(all ? chats : shown) { chat in chatLine(chat, in: row) }
        if !folded.isEmpty {
          let strangers = folded.filter { $0.role == .outsider && model.goes($0, in: row) }.count
          Button {
            withAnimation(.smooth(duration: 0.22)) {
              if model.unfolded.remove(row.id) == nil { model.unfolded.insert(row.id) }
            }
          } label: {
            (Text(all ? "Show fewer" : "Show \(folded.count) more").foregroundStyle(ADEColor.textSecondary)
              + Text(!all && strangers > 0 ? ", \(strangers) not from this Lead" : "").foregroundStyle(ADEColor.warningText))
              .font(.footnote.weight(.medium))
              .multilineTextAlignment(.leading)
              .padding(.leading, Self.edge + markWidth)
              .frame(maxWidth: .infinity, minHeight: 40, alignment: .leading)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityHint("The chats in \(row.name)")
        }
      }
      .padding(.trailing, 14)
      .accessibilityElement(children: .contain)
      .accessibilityLabel("Chats in \(row.name)\(chats.contains { model.goes($0, in: row) } ? "" : ", they stay")")
    }
  }

  @ViewBuilder
  private func chatLine(_ chat: WorkLeadDeleteChat, in row: WorkLeadDeleteRow) -> some View {
    let ticked = model.goes(chat, in: row)
    let bright = ticked && !model.isDeleted(chat, in: row)
    let word = model.word(chat, in: row)
    let words = HStack(alignment: .firstTextBaseline, spacing: 0) {
      logo(chat, going: bright)
      chatWords(chat.name, word: word, going: bright)
    }
    if row.kind == .chats {
      tickButton(
        [chat.name, word?.text].compactMap { $0 }.joined(separator: ", "),
        on: ticked, locked: model.isLocked(chat, in: row), onTick: { model.toggle(chat, in: row, $0) }
      ) { words }
    } else {
      words
        .padding(.leading, Self.edge)
        .padding(.vertical, 5)
        .accessibilityElement(children: .combine)
    }
  }

  private func logo(_ chat: WorkLeadDeleteChat, going: Bool) -> some View {
    let provider = chat.isTerminal ? nil : workChatProviderFamilyFromToolType(chat.session.toolType)
    return WorkProviderBareLogo(
      provider: provider, fallbackSymbol: sessionSymbol(chat.session, provider: provider), tint: providerTint(provider), size: markSize
    )
    .alignmentGuide(.firstTextBaseline) { $0[.bottom] - 2.5 }
    .frame(width: markWidth, alignment: .leading)
    .opacity(going ? 1 : 0.45)
    .accessibilityHidden(true)
  }

  /// The name keeps its room: a word that does not fit beside it goes under it.
  private func chatWords(_ name: String, word: WorkLeadDeleteModel.Fact?, going: Bool) -> some View {
    let title = Text(name)
      .font(.footnote)
      .foregroundStyle(ADEColor.textPrimary.opacity(going ? 0.86 : 0.45))
      .multilineTextAlignment(.leading)
    let state = word.map { word in
      Text(word.text)
        .font(.caption)
        .foregroundStyle(word.warns ? ADEColor.warningText : ADEColor.textMuted)
        .opacity(going ? 1 : 0.7)
    }
    return ViewThatFits(in: .horizontal) {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        title.lineLimit(1)
        Spacer(minLength: 0)
        state
      }
      VStack(alignment: .leading, spacing: 1) {
        title.lineLimit(3)
        state
      }
      .frame(maxWidth: .infinity, alignment: .leading)
    }
  }

  // MARK: Bottom

  @ViewBuilder
  private var footnotes: some View {
    let takesCloud = model.lanesGoing.contains { $0.kind == .cloud }
    VStack(alignment: .leading, spacing: 8) {
      if let unchecked = model.uncheckedChatsLine {
        Text(unchecked)
          .font(.footnote)
          .foregroundStyle(ADEColor.warningText)
      }
      if model.lanesGoing.contains(where: { $0.kind == .lane }) {
        Button {
          let sync = syncPublishes.service
          dismiss()
          sync.presentDeletedArchived(.recentlyDeleted)
        } label: {
          (Text("\(takesCloud ? "For lanes on your computers, " : "")\(Brand.name) keeps deleted work for 30 days in ").foregroundStyle(ADEColor.textSecondary)
            + Text("Settings › Deleted & Archived").foregroundStyle(ADEColor.textPrimary).underline()
            + Text(".").foregroundStyle(ADEColor.textSecondary)
            + Text(model.ignoredFilesLine.map { " \($0)" } ?? "").foregroundStyle(ADEColor.warningText))
            .font(.footnote)
            .multilineTextAlignment(.leading)
            .frame(minHeight: 32, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(model.isRunning)
      }
      if takesCloud {
        Text("Cloud lanes go with their computers.")
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
      }
    }
    .fixedSize(horizontal: false, vertical: true)
    .padding(.horizontal, 4)
  }

  private var confirmBar: some View {
    VStack(spacing: 10) {
      if !model.problems.isEmpty, !model.isRunning { problemsCard }
      Button(action: confirm) {
        HStack(spacing: 8) {
          if model.isRunning || model.isChecking { ProgressView().controlSize(.small) }
          Text(!model.reading.isEmpty ? "Checking…" : model.isRunning ? "Deleting…" : model.isChecking ? "Checking…" : model.confirmLabel)
        }
      }
      .buttonStyle(ADEKitButtonStyle(tone: .crit, wide: true, adaptive: true))
      .disabled(model.isRunning || model.isChecking || !model.stuck.isEmpty || model.leadComputerOff != nil)
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 10)
    .frame(maxWidth: 640)
    .frame(maxWidth: .infinity)
    .background(.bar)
    .overlay(alignment: .top) { rule }
  }

  private var withoutCopyMessage: String {
    let names = model.cloudLanesWithoutCopy.map(\.name)
    let shown = names.prefix(3).joined(separator: ", ") + (names.count > 3 ? " and \(names.count - 3) more" : "")
    return "Some work may not be on GitHub: \(shown). It goes with \(names.count == 1 ? "its computer" : "their computers") and can’t come back."
  }

  private func confirm() {
    if model.cloudLanesWithoutCopy.isEmpty { model.confirm() } else { asksWithoutCopy = true }
  }

  private func openManage(_ row: WorkLeadDeleteRow) {
    openingManage = row.id
    Task {
      defer { openingManage = nil }
      do {
        guard let found = try await syncPublishes.service.manageLaneSnapshots(of: row.listedLaneId) else {
          throw NSError(domain: "ADE", code: 50, userInfo: [NSLocalizedDescriptionKey: "That lane is no longer on this machine."])
        }
        managing = ManagedLane(row: row, snapshots: found.snapshots, target: found.target)
      } catch {
        ADEHaptics.error()
        CloudLaneActions.shared.toast = ADEToastMessage(
          text: "Couldn’t open Manage lane", kind: .failure, detail: SyncUserFacingError.message(for: error)
        )
      }
    }
  }
}
