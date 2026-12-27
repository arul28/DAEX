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
  private static let failureAnchor = "failure"
  private static let stopAnchor = "stop"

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
            if let stopped = model.stopped {
              ADESettingsNotice(message: stopped, tone: .warn).id(Self.stopAnchor)
            }
            if !model.failures.isEmpty { failureNotice.id(Self.failureAnchor) }
            group("Lead’s lane", model.rows.filter(\.own))
            group("Its agents’ lanes", model.rows.filter { !$0.own })
            footnotes
          }
          .padding(16)
          .frame(maxWidth: 640)
          .frame(maxWidth: .infinity)
        }
        .onChange(of: model.stopped) { _, stopped in
          if stopped != nil { withAnimation(.smooth) { proxy.scrollTo(Self.stopAnchor, anchor: .top) } }
        }
        .onChange(of: model.failures.isEmpty) { _, isEmpty in
          if !isEmpty { withAnimation(.smooth) { proxy.scrollTo(Self.failureAnchor, anchor: .top) } }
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

  private var failureNotice: some View {
    VStack(alignment: .leading, spacing: 8) {
      Label(model.failureTitle, systemImage: "exclamationmark.octagon.fill")
        .font(.subheadline.weight(.semibold))
        .foregroundStyle(ADEColor.danger)
      ForEach(model.failures) { failure in
        Text(model.text(of: failure))
          .font(.footnote)
          .foregroundStyle(ADEColor.textPrimary)
      }
      Text(model.stuck.isEmpty
        ? "Retry takes only the ticked lanes. Untick a lane to keep it."
        : "Open Manage lane for that lane, or untick it to keep it.")
        .font(.footnote)
        .foregroundStyle(ADEColor.textSecondary)
      if model.stuck.isEmpty {
        Button("Retry", action: confirm)
          .buttonStyle(ADEKitButtonStyle(adaptive: true))
          .disabled(model.isRunning || model.isChecking)
      }
    }
    .fixedSize(horizontal: false, vertical: true)
    .frame(maxWidth: .infinity, alignment: .leading)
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
      VStack(alignment: .leading, spacing: 8) {
        Text(title)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ADEColor.textSecondary)
          .padding(.horizontal, 4)
          .accessibilityAddTraits(.isHeader)
        VStack(spacing: 0) {
          if rows[0].own == false, model.subagentRows.count > 1 {
            allRow
            rule
          }
          ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
            if index > 0 { rule }
            laneRow(row)
          }
        }
        .adeKitCard(padding: nil)
      }
      .padding(.top, 4)
    }
  }

  private var rule: some View {
    Rectangle().fill(ADEKit.rule).frame(height: 0.75)
  }

  private var allRow: some View {
    let going = model.subagentLanesGoing
    let locals = going.filter { $0.kind == .lane }
    let total = model.subagentRows.count
    return VStack(alignment: .leading, spacing: 0) {
      rowHead(
        name: "Select all",
        label: "all lanes of its agents",
        tick: model.subagentTick,
        locked: !model.canChangeSubagents,
        side: model.subagentTick == true ? "\(total)" : "\(model.subagentRows.filter(model.goes).count) of \(total)",
        openKey: going.isEmpty || model.isRunning ? nil : WorkLeadDeleteModel.allKey,
        onTick: model.toggleSubagents
      )
      if model.opened.contains(WorkLeadDeleteModel.allKey), !going.isEmpty, !model.isRunning {
        VStack(alignment: .leading, spacing: 8) {
          LaneDeleteChecklist(
            worktree: true,
            localBranch: shared(locals, \.localBranch),
            remoteBranch: shared(locals, \.remoteBranch),
            many: true,
            worktreeLocked: true,
            cloud: locals.isEmpty,
            remoteBlocked: sharedBlock(locals),
            onToggle: { part, on in model.setSubagentDepth { $0.set(part, on) } }
          )
          if !locals.isEmpty, going.contains(where: { $0.kind == .cloud }) {
            Text("Cloud lanes go with their computers. Their remote branches stay.")
              .font(.caption)
              .foregroundStyle(ADEColor.textMuted)
          }
        }
        .padding(.leading, 44)
        .padding(.trailing, 12)
        .padding(.bottom, 12)
      }
    }
  }

  private func shared(_ rows: [WorkLeadDeleteRow], _ part: KeyPath<WorkLeadDeleteDepth, Bool>) -> Bool? {
    let values = Set(rows.map { model.depth($0)[keyPath: part] })
    return values.count == 1 ? values.first : nil
  }

  private func sharedBlock(_ rows: [WorkLeadDeleteRow]) -> String? {
    let blocked = rows.compactMap(model.remoteBlocked)
    return !blocked.isEmpty && blocked.count == rows.count ? blocked.first : nil
  }

  private func laneRow(_ row: WorkLeadDeleteRow) -> some View {
    let state = model.states[row.id]
    let going = model.goes(row)
    let ends = state == .done
    let hasDepth = going && (row.kind == .lane || row.kind == .cloud) && !model.isRunning && state != .done
    return VStack(alignment: .leading, spacing: 0) {
      rowHead(
        name: row.name,
        label: "\(row.name), \(row.machine == nil ? "on \(row.computer)" : "\(Brand.cloudName) lane")",
        lane: row,
        tick: model.tick(row),
        locked: model.isLocked(row),
        side: side(row, state: state, going: going),
        dims: !going && row.kind != .chats,
        openKey: hasDepth ? row.id : nil,
        onTick: { model.toggle(row, $0) }
      )
      VStack(alignment: .leading, spacing: 10) {
        if !ends {
          facts(row, going: going)
          chatList(row)
        }
        if hasDepth, model.opened.contains(row.id) {
          LaneDeleteChecklist(
            worktree: true,
            localBranch: model.depth(row).localBranch,
            remoteBranch: model.depth(row).remoteBranch,
            branchLabel: model.branch(row),
            worktreeLocked: true,
            cloud: row.kind == .cloud,
            remoteBlocked: model.remoteBlocked(row),
            onToggle: { part, on in model.setDepth(row) { $0.set(part, on) } }
          )
          .padding(.trailing, 12)
        }
      }
      .padding(.leading, 44)
      .padding(.bottom, ends ? 0 : 14)
    }
  }

  /// The short state at the right of a lane's name.
  private func side(_ row: WorkLeadDeleteRow, state: WorkLeadDeleteModel.RowState?, going: Bool) -> String? {
    switch state {
    case .deleting: return "Deleting…"
    case .done: return "Deleted"
    case .failed: return "Not deleted"
    case nil: break
    }
    if row.off { return "Stays" }
    if row.kind == .chats || row.kind == .unknown { return nil }
    if model.isCheckingWork(row) { return "Checking…" }
    if !going { return model.isNew(row) ? "New, stays" : "Stays" }
    return row.isMerged ? "Merged" : nil
  }

  private func rowHead(
    name: String,
    label: String,
    lane: WorkLeadDeleteRow? = nil,
    tick: Bool?,
    locked: Bool,
    side: String?,
    dims: Bool = false,
    openKey: String?,
    onTick: @escaping (Bool) -> Void
  ) -> some View {
    let isOpen = openKey.map(model.opened.contains) == true
    return HStack(alignment: .firstTextBaseline, spacing: 0) {
      Button { onTick(tick != true) } label: {
        HStack(alignment: .firstTextBaseline, spacing: 0) {
          LaneDeleteTick(on: tick)
            .opacity(locked ? 0.45 : 1)
            .frame(width: 44)
          if let lane {
            WorkLaneLogoMark(color: LaneColorPalette.displayColor(forHex: lane.color), laneIcon: lane.icon, emoji: lane.emoji, size: markSize)
              .frame(width: markWidth, alignment: .leading)
              .opacity(dims ? 0.5 : 1)
          }
          Text(name)
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(dims ? ADEColor.textSecondary : ADEColor.textPrimary)
            .lineLimit(2)
            .multilineTextAlignment(.leading)
          Spacer(minLength: 8)
        }
        .frame(minHeight: 44)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .disabled(locked)
      .accessibilityElement(children: .ignore)
      .accessibilityLabel(["Delete \(label)", side].compactMap { $0 }.joined(separator: ", "))
      .accessibilityValue(tick == nil ? "Mixed" : (tick == true ? "On" : "Off"))
      .accessibilityAddTraits(tick == true ? [.isButton, .isSelected] : .isButton)
      if let side {
        Text(side)
          .font(.footnote)
          .foregroundStyle(side == "Not deleted" ? ADEColor.danger : ADEColor.textMuted)
          .fixedSize()
          .padding(.trailing, openKey == nil ? 14 : 0)
          .accessibilityHidden(true)
      }
      if let openKey {
        Button {
          withAnimation(.smooth(duration: 0.22)) {
            if model.opened.remove(openKey) == nil { model.opened.insert(openKey) }
          }
        } label: {
          Image(systemName: "chevron.down")
            .font(.caption.weight(.semibold))
            .foregroundStyle(ADEColor.textMuted)
            .rotationEffect(.degrees(isOpen ? 180 : 0))
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("What goes with \(label)")
        .accessibilityValue(isOpen ? "Expanded" : "Collapsed")
      }
    }
  }

  /// The lane's computer and branch, then what is worth knowing before it goes.
  private func facts(_ row: WorkLeadDeleteRow, going: Bool) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      home(row)
      ForEach(model.facts(row)) { fact in
        Text(fact.text)
          .font(.footnote)
          .foregroundStyle(fact.warns ? ADEColor.warningText : ADEColor.textMuted)
      }
      if going, model.isUncheckable(row), !model.isRunning {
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
      }
    }
    .fixedSize(horizontal: false, vertical: true)
    .padding(.leading, markWidth)
    .padding(.trailing, 14)
    .padding(.top, -8)
  }

  private func home(_ row: WorkLeadDeleteRow) -> some View {
    let machine = row.machine.map { machine in
      [Brand.cloudName, machine.isMac ? "Mac" : "Linux", machine.kind, machine.size].compactMap { $0 }
    }
    let branch = row.kind == .lane && !row.off ? model.branch(row).flatMap { $0 == row.name ? nil : $0 } : nil
    return HStack(alignment: .firstTextBaseline, spacing: 5) {
      Group {
        if let machine = row.machine {
          CloudKindLogo(mac: machine.isMac, size: 11 * min(textScale, 1.5)).alignmentGuide(.firstTextBaseline) { $0[.bottom] - 1.5 }
        } else {
          Image(systemName: machineSymbol(machineKey: row.place.machineKey, name: row.computer)).font(.caption2)
        }
      }
      .accessibilityHidden(true)
      Text(((machine ?? [row.computer]) + [row.off ? "Off" : nil, branch].compactMap { $0 }).joined(separator: " · "))
        .lineLimit(dynamicTypeSize.isAccessibilitySize ? 3 : 1)
        .truncationMode(.middle)
    }
    .font(.caption)
    .foregroundStyle(ADEColor.textMuted)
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
      VStack(alignment: .leading, spacing: row.kind == .chats ? 0 : 8) {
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
              .padding(.leading, markWidth)
              .frame(maxWidth: .infinity, minHeight: 32, alignment: .leading)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityHint("The chats in \(row.name)")
        }
      }
      .padding(.trailing, 14)
      .accessibilityElement(children: .contain)
      .accessibilityLabel("Chats in \(row.name)")
    }
  }

  @ViewBuilder
  private func chatLine(_ chat: WorkLeadDeleteChat, in row: WorkLeadDeleteRow) -> some View {
    let going = model.goes(chat, in: row)
    let name = chat.role == .lead ? "\(chat.name), this Lead" : chat.name
    let word = model.word(chat, in: row)
    if row.kind == .chats {
      let locked = model.isLocked(chat, in: row)
      Button { model.toggle(chat, in: row, !going) } label: {
        HStack(alignment: .firstTextBaseline, spacing: 0) {
          LaneDeleteTick(on: going)
            .opacity(locked ? 0.45 : 1)
            .frame(width: 32 * min(textScale, 1.6), alignment: .leading)
          logo(chat, going: going)
          chatWords(name, word: word, going: going)
        }
        .frame(minHeight: 40)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .disabled(locked)
      .accessibilityElement(children: .ignore)
      .accessibilityLabel(["Delete \(name)", word?.text].compactMap { $0 }.joined(separator: ", "))
      .accessibilityValue(going ? "On" : "Off")
      .accessibilityAddTraits(going ? [.isButton, .isSelected] : .isButton)
    } else {
      HStack(alignment: .firstTextBaseline, spacing: 0) {
        logo(chat, going: going)
        chatWords(name, word: word, going: going)
      }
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
    VStack(alignment: .leading, spacing: 8) {
      if !model.reading.isEmpty {
        Text("Checking for more chats…")
          .font(.footnote)
          .foregroundStyle(ADEColor.textMuted)
      }
      if let more = model.moreChatsLine {
        Text(more)
          .font(.footnote)
          .foregroundStyle(ADEColor.warningText)
      }
      ForEach(model.offComputers, id: \.self) { computer in
        Text("\(computer) is off. Its chats stay there as normal chats.")
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
      }
      if let ignored = model.ignoredFilesLine {
        Text(ignored)
          .font(.footnote)
          .foregroundStyle(ADEColor.warningText)
      }
      if model.lanesGoing.contains(where: { $0.kind == .lane }) {
        Button {
          let sync = syncPublishes.service
          dismiss()
          sync.presentDeletedArchived(.recentlyDeleted)
        } label: {
          (Text("\(Brand.name) keeps deleted work for 30 days in ").foregroundStyle(ADEColor.textSecondary)
            + Text("Settings › Deleted & Archived").foregroundStyle(ADEColor.textPrimary).underline()
            + Text(".").foregroundStyle(ADEColor.textSecondary))
            .font(.footnote)
            .multilineTextAlignment(.leading)
            .frame(minHeight: 32, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(model.isRunning)
      }
      if model.lanesGoing.contains(where: { $0.kind == .cloud }) {
        Text("Cloud lanes go with their computers.")
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
      }
    }
    .fixedSize(horizontal: false, vertical: true)
    .padding(.horizontal, 4)
  }

  private var confirmBar: some View {
    Button(action: confirm) {
      HStack(spacing: 8) {
        if model.isRunning || model.isChecking { ProgressView().controlSize(.small) }
        Text(!model.reading.isEmpty ? "Checking…" : model.isRunning ? "Deleting…" : model.isChecking ? "Checking…" : model.confirmLabel)
      }
    }
    .buttonStyle(ADEKitButtonStyle(tone: .crit, wide: true, adaptive: true))
    .disabled(model.isRunning || model.isChecking || !model.stuck.isEmpty || model.leadComputerOff != nil)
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

private extension WorkLeadDeleteDepth {
  mutating func set(_ part: LaneDeleteChecklist.Part, _ on: Bool) {
    switch part {
    case .worktree: break
    case .localBranch: localBranch = on
    case .remoteBranch: remoteBranch = on
    }
  }
}
