import SwiftUI

/// Delete a Lead: one continuous scrolling body, fixed header and bottom action bar,
/// compact expandable lane rows with bigger right-side dropdown controls, open indented
/// per-row warnings and branch selectors (zero nested boxes, zero icon boxes, no Discard checkbox).
struct WorkLeadDeleteSheet: View {
  @Environment(\.dismiss) private var dismiss
  @StateObject private var model: WorkLeadDeleteModel
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @State private var managing: ManagedLane?
  @State private var openingManage: String?

  private struct ManagedLane: Identifiable {
    let row: WorkLeadDeleteRow
    let snapshots: [LaneListSnapshot]
    let target: LaneListSnapshot
    var id: String { row.id }
  }

  @ScaledMetric(relativeTo: .footnote) private var textScale: CGFloat = 1
  private var markSize: CGFloat { 14 * min(textScale, 1.5) }
  private var markWidth: CGFloat { markSize + 10 }
  private static let edge: CGFloat = 40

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
            partialProgressBar
            leadProblemsBanner
            notices
            group("Lead’s lane", model.rows.filter(\.own))
            group("Its agents’ lanes", model.rows.filter { !$0.own })
            footnotes
          }
          .padding(16)
          .frame(maxWidth: 640)
          .frame(maxWidth: .infinity)
        }
        .onChange(of: model.newChats) { _, new in
          if let rowId = model.rows.first(where: { (model.chats[$0.id] ?? []).contains { new.contains($0.id) } })?.id {
            model.opened.insert(rowId)
            withAnimation(.smooth) { proxy.scrollTo(rowId, anchor: .center) }
          }
        }
        .onChange(of: model.failures.first?.id) { _, id in
          if let id { withAnimation(.smooth) { proxy.scrollTo(id, anchor: .center) } }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
          confirmBar { rowId in
            withAnimation(.smooth) { proxy.scrollTo(rowId, anchor: .center) }
          }
        }
      }
      .adeScreenBackground()
      .adeNavigationGlass()
      .navigationTitle("Delete Lead")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(model.isRunning ? "Hide" : "Cancel") { dismiss() }
        }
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
    HStack(spacing: 12) {
      LeadAvatarView(lead: model.lead.lead, seed: leadAvatarSeed(title: model.lead.title, sessionId: model.lead.id), size: 36, animated: false)
        .frame(width: 48, height: 48)
        .background { TextingSky() }
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 3) {
        Text("Delete “\(model.title)”?")
          .font(.headline)
          .foregroundStyle(ADEColor.textPrimary)
        Text(model.line)
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
      }
      .fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 0)
    }
    .accessibilityElement(children: .combine)
    .accessibilityAddTraits(.isHeader)
  }

  @ViewBuilder
  private var partialProgressBar: some View {
    if let progress = model.partialProgress {
      HStack(spacing: 8) {
        Text("\(progress.deleted) deleted")
          .font(.caption.weight(.semibold))
          .foregroundStyle(ADEColor.successText)
        Text("·")
          .foregroundStyle(ADEColor.textMuted)
        Text("\(progress.remaining) remaining")
          .font(.caption.weight(.semibold))
          .foregroundStyle(ADEColor.warningText)
        Spacer(minLength: 0)
        Text("Retry acts only on remaining")
          .font(.caption2)
          .foregroundStyle(ADEColor.textMuted)
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 8)
      .background(ADEColor.warning.opacity(0.08), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }
  }

  @ViewBuilder
  private var leadProblemsBanner: some View {
    let leadProblems = model.leadLevelProblems
    if !leadProblems.isEmpty, !model.isRunning {
      VStack(alignment: .leading, spacing: 4) {
        Text("Lead wasn’t deleted")
          .font(.footnote.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
        ForEach(leadProblems, id: \.self) { text in
          Text(text)
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
        }
      }
      .padding(12)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(ADEColor.danger.opacity(0.07), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
      .overlay {
        RoundedRectangle(cornerRadius: 10, style: .continuous)
          .strokeBorder(ADEColor.danger.opacity(0.28), lineWidth: 1)
      }
    }
  }

  @ViewBuilder
  private var notices: some View {
    if let computer = model.leadComputerOff {
      ADESettingsNotice(message: "\(computer) is off. Turn it on to delete this Lead.", tone: .warn)
    }
    if let borrowed = cloudBorrowedDeleteSentence(model.borrowed, subject: .chats) {
      ADESettingsNotice(message: borrowed, tone: .warn)
    }
    if model.wakesLead {
      ADESettingsNotice(message: "This wakes the Lead’s \(Brand.cloudName) computer.", tone: .neutral)
    }
  }

  // MARK: Lanes

  @ViewBuilder
  private func group(_ title: String, _ rows: [WorkLeadDeleteRow]) -> some View {
    if !rows.isEmpty {
      VStack(alignment: .leading, spacing: 6) {
        if rows[0].own || model.subagentLanes.count < 2 {
          HStack {
            heading(title)
            Spacer(minLength: 0)
            if rows[0].own && rows[0].kind == .chats {
              Text("Lane stays")
                .font(.caption)
                .foregroundStyle(ADEColor.textMuted)
            }
          }
          .padding(.horizontal, 4)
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
            .id(row.id)
          }
        }
        .adeKitCard(padding: nil)
      }
    }
  }

  private func heading(_ title: String) -> some View {
    Text(title)
      .font(.footnote.weight(.semibold))
      .foregroundStyle(ADEColor.textSecondary)
      .multilineTextAlignment(.leading)
  }

  private var rule: some View {
    Rectangle().fill(ADEKit.rule).frame(height: 0.75)
  }

  /// Section header for agent lanes: live selected count + clean Select all / Unselect all.
  /// Per-lane branch options live inside each lane's own dropdown (no shared bottom/top bar).
  private func agentsHeading(_ title: String) -> some View {
    let selectedCount = model.subagentLanesGoing.count
    let totalCount = model.subagentLanes.filter { model.states[$0.id] != .done }.count
    let allOn = model.subagentTick == true

    return HStack(alignment: .center, spacing: 6) {
      heading(title)
      if totalCount > 0 {
        Text("\(selectedCount) of \(totalCount)")
          .font(.caption)
          .foregroundStyle(ADEColor.textMuted)
      }
      Spacer(minLength: 0)
      if model.canChangeSubagents {
        Button(allOn ? "Unselect all" : "Select all") {
          model.toggleSubagents(!allOn)
        }
        .font(.caption.weight(.semibold))
        .foregroundStyle(ADEColor.accentText)
        .buttonStyle(.plain)
      }
    }
    .padding(.horizontal, 4)
    .accessibilityAddTraits(.isHeader)
  }

  private func open(_ key: String) {
    withAnimation(.smooth(duration: 0.2)) {
      if model.opened.remove(key) == nil { model.opened.insert(key) }
    }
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

  @ViewBuilder
  private func laneRow(_ row: WorkLeadDeleteRow) -> some View {
    // Completed rows from partial retry collapse cleanly into a compact 1-line "Deleted" row (no icon boxes).
    if model.states[row.id] == .done {
      let emoji = row.emoji?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      HStack(spacing: 8) {
        Image(systemName: "checkmark.circle.fill")
          .font(.callout)
          .foregroundStyle(ADEColor.success)
          .frame(width: Self.edge)
        if !emoji.isEmpty {
          Text(emoji).font(.subheadline).opacity(0.6)
        }
        Text(row.name)
          .font(.subheadline)
          .foregroundStyle(ADEColor.textMuted)
          .lineLimit(1)
        Spacer(minLength: 4)
        Text("Deleted")
          .font(.caption.weight(.medium))
          .foregroundStyle(ADEColor.successText)
      }
      .padding(.trailing, 12)
      .padding(.vertical, 10)
    } else {
      activeLaneRow(row)
    }
  }

  private func activeLaneRow(_ row: WorkLeadDeleteRow) -> some View {
    let onlyChats = row.kind == .chats
    let dims = !onlyChats && !row.own && !model.goes(row)
    let chats = model.chats[row.id] ?? []
    let hasNew = chats.contains { model.newChats.contains($0.id) }
    let branches = model.branches(for: row)
    let showBranchesInBody = row.kind == .lane && model.goes(row) && !branches.isEmpty && !model.isRunning
    let canExpand = !chats.isEmpty || showBranchesInBody
    let isExpanded = canExpand && (model.opened.contains(row.id) || hasNew)
    let assessed = model.assessment(for: row)
    let failure = model.rowFailure(row)
    let summaryLine = rowSummary(row, chats: chats)
    let statusTag = rowStatusTag(row, assessed: assessed, failure: failure)
    let expandLabel = rowExpandLabel(chatsCount: chats.count, branchCount: showBranchesInBody ? branches.count : 0)

    return VStack(alignment: .leading, spacing: 0) {
      HStack(alignment: .center, spacing: 6) {
        if onlyChats {
          laneHeader(row, summary: summaryLine, statusTag: statusTag, dims: false)
            .padding(.leading, Self.edge)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        } else {
          tickButton("\(row.name), \(summaryLine)", on: model.goes(row), locked: model.isLocked(row), onTick: { model.toggle(row, $0) }) {
            laneHeader(row, summary: summaryLine, statusTag: statusTag, dims: dims)
          }
        }

        if canExpand {
          LaneDeleteExpandButton(
            label: expandLabel,
            isExpanded: isExpanded,
            accessibilityTitle: "details for \(row.name)"
          ) {
            open(row.id)
          }
          .padding(.trailing, 12)
        }
      }

      // Open-flow indented warnings, hard blockers, inline errors, and View files —
      // ZERO nested card boxes, ALWAYS visible even when collapsed.
      if failure != nil || assessed.isHardBlocked || !assessed.reasons.isEmpty {
        LaneDeleteRiskCallout(
          laneName: row.name,
          assessment: assessed,
          style: .inline,
          inlineError: failure.map { $0.needsForce ? model.text(of: $0) : $0.reason },
          disabled: model.isRunning,
          onUnselect: !onlyChats && !model.isLocked(row) ? { model.toggle(row, false) } : nil,
          onCheckAgain: row.kind == .lane && !row.off ? { model.recheckWork(row) } : nil,
          onOpenDeletedSettings: {
            let sync = syncPublishes.service
            dismiss()
            sync.presentDeletedArchived(.recentlyDeleted)
          }
        )
        .padding(.leading, Self.edge)
        .padding(.trailing, 12)
        .padding(.bottom, isExpanded ? 8 : 10)
      }

      if model.goes(row), model.isUncheckable(row), !model.isRunning {
        manageButton(row)
      }

      // Expanded open-flow body: per-lane branches + chats (NO nested box!).
      if isExpanded {
        VStack(alignment: .leading, spacing: 10) {
          if showBranchesInBody {
            LaneDeleteBranchPickerRows(
              risk: model.laneRisk(row),
              fallbackBranch: model.branch(row),
              deleteLocalBranch: model.depth(row).localBranch,
              deleteRemoteBranch: model.depth(row).remoteBranch,
              extraBranches: model.extraBranches(for: row),
              disabled: model.isRunning,
              onSetLocalBranch: { on in model.setDepth(row) { $0.localBranch = on } },
              onSetRemoteBranch: { on in model.setDepth(row) { $0.remoteBranch = on } },
              onSetExtraBranch: { name, scope, on in model.setExtraBranch(row, branch: name, scope: scope, on: on) }
            )
            .padding(.leading, Self.edge)
            .padding(.trailing, 12)
          }
          if !chats.isEmpty {
            chatList(row, showHeading: showBranchesInBody)
          }
        }
        .padding(.top, 2)
        .padding(.bottom, 12)
      }
    }
    .padding(.vertical, 2)
  }

  private func laneHeader(
    _ row: WorkLeadDeleteRow,
    summary: String,
    statusTag: (text: String, tone: ADEKitTone)?,
    dims: Bool
  ) -> some View {
    let emoji = row.emoji?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let nameColor = dims
      ? ADEColor.textSecondary
      : (row.color.map { LaneColorPalette.displayColor(forHex: $0, fallback: ADEColor.textPrimary) } ?? ADEColor.textPrimary)

    return VStack(alignment: .leading, spacing: 2) {
      HStack(alignment: .center, spacing: 5) {
        if !emoji.isEmpty {
          Text(emoji)
            .font(.subheadline)
            .opacity(dims ? 0.55 : 1)
        }
        Text(row.name)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(nameColor)
          .lineLimit(1)
          .truncationMode(.tail)
        if let statusTag {
          ADEKitTag(text: statusTag.text, tone: statusTag.tone)
        } else {
          Text((row.machine == nil ? row.computer : Brand.cloudName) + (row.off ? ", off" : ""))
            .font(.caption)
            .foregroundStyle(ADEColor.textMuted)
            .lineLimit(1)
        }
      }
      Text(summary)
        .font(.caption)
        .foregroundStyle(ADEColor.textMuted)
        .lineLimit(2)
    }
    .padding(.vertical, 9)
  }

  private func rowExpandLabel(chatsCount: Int, branchCount: Int) -> String {
    if branchCount > 1 && chatsCount > 0 {
      return "\(branchCount) branches · \(chatsCount) \(chatsCount == 1 ? "chat" : "chats")"
    }
    if chatsCount > 0 {
      return "\(chatsCount) \(chatsCount == 1 ? "chat" : "chats")"
    }
    if branchCount > 0 {
      return branchCount == 1 ? "Branch" : "\(branchCount) branches"
    }
    return "Details"
  }

  private func rowSummary(_ row: WorkLeadDeleteRow, chats: [WorkLeadDeleteChat]) -> String {
    let active = chats.filter { !model.isDeleted($0, in: row) }
    let leadHere = active.contains { $0.role == .lead }
    let helpers = active.filter { $0.role != .lead }
    let going = helpers.filter { model.goes($0, in: row) }
    let strangers = going.filter { $0.role == .outsider }.count

    var parts: [String] = []
    if leadHere {
      parts.append(helpers.isEmpty ? "Lead chat" : "Lead + \(helpers.count) chat\(helpers.count == 1 ? "" : "s")")
    } else if !helpers.isEmpty {
      parts.append("\(helpers.count) chat\(helpers.count == 1 ? "" : "s")")
    }
    if strangers > 0 { parts.append("\(strangers) other chat\(strangers == 1 ? "" : "s")") }

    if row.off {
      parts.append("Computer off · stays")
    } else if row.kind == .unknown {
      parts.append("Unreachable · stays")
    } else if row.kind == .chats {
      if going.isEmpty {
        parts.append(leadHere ? "Lane stays · Lead deletes" : "Lane stays · chats stay")
      } else {
        parts.append("Lane stays · \(going.count) of \(helpers.count) delete")
      }
    } else if !model.goes(row) {
      if row.own {
        parts.append(going.isEmpty ? "Lane stays · Lead deletes" : "Lane stays · \(going.count) helper\(going.count == 1 ? "" : "s") + Lead delete")
      } else {
        parts.append("Lane stays · chats move to Work")
      }
    } else {
      parts.append(going.isEmpty ? "Deletes lane" : "Deletes lane & \(going.count) chat\(going.count == 1 ? "" : "s")")
    }
    return parts.joined(separator: " · ")
  }

  private func rowStatusTag(
    _ row: WorkLeadDeleteRow,
    assessed: LaneDeleteRowAssessment,
    failure: WorkLeadDeleteFailure?
  ) -> (text: String, tone: ADEKitTone)? {
    if failure != nil { return ("Failed", .crit) }
    if model.states[row.id] == .deleting { return ("Deleting…", .neutral) }
    if row.kind != .chats && !model.goes(row) { return nil }
    if row.kind != .chats && (model.work[row.id] == nil || model.work[row.id] == .checking) { return ("Checking…", .neutral) }
    if assessed.isHardBlocked { return ("Blocked", .crit) }
    return nil
  }

  private func manageButton(_ row: WorkLeadDeleteRow) -> some View {
    Button { openManage(row) } label: {
      HStack(spacing: 6) {
        Text("Open Manage lane to delete it")
        if openingManage == row.id { ProgressView().controlSize(.mini) }
      }
      .font(.footnote.weight(.medium))
      .foregroundStyle(ADEColor.accentText)
      .frame(minHeight: 36)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(openingManage != nil)
    .padding(.leading, Self.edge)
    .padding(.bottom, 6)
  }

  // MARK: Chats

  private static let chatsShown = 6

  @ViewBuilder
  private func chatList(_ row: WorkLeadDeleteRow, showHeading: Bool) -> some View {
    let chats = model.chats[row.id] ?? []
    let all = model.unfolded.contains(row.id) || chats.contains { model.newChats.contains($0.id) }
    let shown = chats.count <= Self.chatsShown + 1 ? chats : Array(chats.prefix(Self.chatsShown))
    let folded = Array(chats.dropFirst(shown.count))
    let perChatSelect = model.allowsPerChatSelection(row)
    let selectable = perChatSelect
      ? chats.filter { $0.role != .lead && !model.isLocked($0, in: row) }
      : []
    let allSelected = !selectable.isEmpty && selectable.allSatisfy { model.goes($0, in: row) }

    if !chats.isEmpty {
      VStack(alignment: .leading, spacing: 2) {
        if showHeading || selectable.count > 1 {
          HStack {
            Text(
              selectable.count > 1
                ? "\(selectable.filter { model.goes($0, in: row) }.count) of \(selectable.count) helper chats selected"
                : "Chats (\(chats.count))"
            )
            .font(.caption.weight(.semibold))
            .foregroundStyle(ADEColor.textMuted)
            Spacer(minLength: 0)
            if selectable.count > 1 {
              Button(allSelected ? "Unselect all" : "Select all") {
                let next = !allSelected
                for chat in selectable where model.goes(chat, in: row) != next {
                  model.toggle(chat, in: row, next)
                }
              }
              .font(.caption.weight(.semibold))
              .foregroundStyle(ADEColor.accentText)
              .buttonStyle(.plain)
            }
          }
          .padding(.leading, Self.edge)
          .padding(.trailing, 12)
          .padding(.bottom, 2)
        }

        ForEach(all ? chats : shown) { chat in chatLine(chat, in: row) }

        if !folded.isEmpty {
          let strangers = folded.filter { $0.role == .outsider && model.goes($0, in: row) }.count
          Button {
            withAnimation(.smooth(duration: 0.2)) {
              if model.unfolded.remove(row.id) == nil { model.unfolded.insert(row.id) }
            }
          } label: {
            (Text(all ? "Show fewer" : "Show \(folded.count) more").foregroundStyle(ADEColor.textSecondary)
              + Text(!all && strangers > 0 ? ", \(strangers) other chat\(strangers == 1 ? "" : "s")" : "").foregroundStyle(ADEColor.warningText))
              .font(.footnote.weight(.medium))
              .multilineTextAlignment(.leading)
              .padding(.leading, Self.edge + markWidth)
              .frame(maxWidth: .infinity, minHeight: 36, alignment: .leading)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityHint("The chats in \(row.name)")
        }
      }
      .padding(.trailing, 12)
      .accessibilityElement(children: .contain)
      .accessibilityLabel("Chats in \(row.name)")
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
    if model.allowsPerChatSelection(row) && chat.role != .outsider {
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

  private func chatWords(_ name: String, word: WorkLeadDeleteModel.Fact?, going: Bool) -> some View {
    let title = Text(name)
      .font(.footnote)
      .foregroundStyle(ADEColor.textPrimary.opacity(going ? 0.88 : 0.45))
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
    VStack(alignment: .leading, spacing: 6) {
      if let unchecked = model.uncheckedChatsLine {
        Text(unchecked)
          .font(.caption)
          .foregroundStyle(ADEColor.warningText)
      }
      if let ignored = model.ignoredFilesLine {
        Text(ignored)
          .font(.caption)
          .foregroundStyle(ADEColor.warningText)
      }
    }
    .fixedSize(horizontal: false, vertical: true)
    .padding(.horizontal, 4)
  }

  private func confirmBar(onJump: @escaping (String) -> Void) -> some View {
    let firstBlocker = model.blockers.first
    let blockingCount = model.blockers.filter { $0.kind == .hard }.count

    return VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .center, spacing: 8) {
        Text(model.isChecking ? "Checking selected lanes…" : model.liveCountsLine)
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(2)
        Spacer(minLength: 4)
        if let blocker = firstBlocker, !model.isRunning && !model.isChecking {
          Button {
            onJump(blocker.rowId)
          } label: {
            HStack(spacing: 4) {
              Text(blockingCount > 1 ? "\(blockingCount) blocked" : blocker.laneName)
                .lineLimit(1)
              Image(systemName: "arrow.up.circle")
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(ADEColor.danger)
          }
          .buttonStyle(.plain)
          .accessibilityLabel("Jump to \(blocker.laneName): \(blocker.reason)")
        }
      }

      Button {
        model.confirm()
      } label: {
        HStack(spacing: 8) {
          if model.isRunning || model.isChecking { ProgressView().controlSize(.small) }
          Text(model.isRunning ? "Deleting…" : model.isChecking ? "Checking…" : model.confirmLabel)
        }
      }
      .buttonStyle(ADEKitButtonStyle(tone: .crit, wide: true, adaptive: true))
      .disabled(!model.canConfirm)
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 10)
    .frame(maxWidth: 640)
    .frame(maxWidth: .infinity)
    .background(.bar)
    .overlay(alignment: .top) { rule }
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
