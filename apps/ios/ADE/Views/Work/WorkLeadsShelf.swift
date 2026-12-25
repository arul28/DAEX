import SwiftUI

/// Grok-style horizontal shelf of active Leads at the top of the Work list
/// (both iPhone list and Duo split/board).
///
/// Renders Leads only and collapses to nothing when there are 0 active Leads.
struct WorkLeadsShelf: View {
  let leads: [TerminalSessionSummary]
  let chatSummaries: [String: AgentChatSessionSummary]
  let subagentMarkByParentId: [String: WorkNestedSubagentMark]
  let selectedSessionId: String?
  var duoCompact: Bool = false
  let onOpen: (TerminalSessionSummary) -> Void
  /// The Lead's list row, for its menu: an active Lead has no row of its own,
  /// so its tile offers everything the row would.
  let menuRow: (TerminalSessionSummary) -> WorkSessionListRow

  var body: some View {
    if !leads.isEmpty {
      VStack(alignment: .leading, spacing: 8) {
        HStack(spacing: 6) {
          Text("Leads")
            .font(.caption.weight(.semibold))
            .foregroundStyle(ADEColor.textMuted)
            .textCase(.uppercase)
            .tracking(0.4)
          Text("\(leads.count)")
            .font(.caption2.monospacedDigit().weight(.semibold))
            .foregroundStyle(ADEColor.textMuted)
          Spacer(minLength: 0)
        }
        .padding(.horizontal, duoCompact ? 12 : 16)

        ScrollView(.horizontal, showsIndicators: false) {
          HStack(alignment: .top, spacing: 6) {
            ForEach(leads) { lead in
              WorkLeadShelfTile(
                session: lead,
                chatSummary: chatSummaries[lead.id],
                subagentMark: subagentMarkByParentId[lead.id],
                isSelected: selectedSessionId == lead.id,
                onOpen: { onOpen(lead) },
                menuRow: { menuRow(lead) }
              )
            }
          }
          .padding(.horizontal, duoCompact ? 12 : 16)
          .padding(.vertical, 2)
        }
      }
      .padding(.top, 6)
      .padding(.bottom, 8)
      .accessibilityIdentifier("Work.LeadsShelf")
    }
  }
}

private struct WorkLeadShelfTile: View {
  let session: TerminalSessionSummary
  let chatSummary: AgentChatSessionSummary?
  let subagentMark: WorkNestedSubagentMark?
  let isSelected: Bool
  let onOpen: () -> Void
  let menuRow: () -> WorkSessionListRow

  private var title: String {
    let raw = (chatSummary?.title ?? session.title).trimmingCharacters(in: .whitespacesAndNewlines)
    return raw.isEmpty ? "Untitled Lead" : raw
  }

  private var appearance: LeadAvatarAppearance {
    leadAvatarAppearance(session: session, summary: chatSummary, crew: subagentMark)
  }

  private var workingCrewCount: Int {
    subagentMark?.status == .running ? (subagentMark?.statusCount ?? 0) : 0
  }

  var body: some View {
    // One clock per pass, so the face, the badge and the label agree.
    let appearance = appearance
    return Button {
      ADEHaptics.light()
      onOpen()
    } label: {
      VStack(spacing: 4) {
        LeadAvatarView(
          lead: session.lead,
          seed: leadAvatarSeed(title: chatSummary?.title ?? session.title, sessionId: session.id),
          appearance: appearance,
          size: 54
        )
        .overlay(alignment: .bottomTrailing) { badge(appearance) }

        Text(title)
          .font(.caption.weight(isSelected ? .semibold : .medium))
          .foregroundStyle(isSelected ? ADEColor.textPrimary : ADEColor.textSecondary)
          .lineLimit(1)
          .truncationMode(.tail)
          .padding(.horizontal, 8)
          .padding(.vertical, 2)
          .background {
            if isSelected {
              Capsule().fill(ADEColor.textPrimary.opacity(0.10))
            }
          }
      }
      .frame(width: 92)
      .padding(.vertical, 4)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .contentShape(.contextMenuPreview, RoundedRectangle(cornerRadius: 14, style: .continuous))
    .adeContextMenu {
      WorkSessionActionsMenuContent(row: menuRow(), includesSelect: false)
    }
    .accessibilityElement(children: .combine)
    .accessibilityLabel(accessibilityLabel)
    .accessibilityAddTraits(isSelected ? .isSelected : [])
  }

  /// The working crew's size, or a dot when the Lead needs a look.
  @ViewBuilder
  private func badge(_ appearance: LeadAvatarAppearance) -> some View {
    if appearance.state == .blocked {
      Circle()
        .fill(hasFailed ? ADEColor.danger : ADEColor.warning)
        .frame(width: 10, height: 10)
        .overlay(Circle().stroke(ADEColor.pageBackground, lineWidth: 2))
    } else if workingCrewCount > 0 {
      Text("\(workingCrewCount)")
        .font(.system(size: 10, weight: .semibold).monospacedDigit())
        .foregroundStyle(ADEColor.textPrimary)
        .padding(.horizontal, 4)
        .frame(minWidth: 17, minHeight: 17)
        .background(ADEColor.raisedBackground, in: Capsule())
        .overlay(Capsule().stroke(ADEColor.pageBackground, lineWidth: 2))
        .offset(x: 3)
    }
  }

  private var hasFailed: Bool {
    subagentMark?.status == .failed
      || workCanonicalSessionState(session: session, summary: chatSummary).phase == .failed
  }

  private var accessibilityLabel: String {
    let appearance = appearance
    let status: String
    switch appearance.state {
    case .blocked: status = hasFailed ? "Failed" : "Needs you"
    case .working: status = "Working"
    case .waiting: status = "Waiting"
    case .idle: status = appearance.mood == .happy ? "Done" : "Idle"
    }
    var parts = ["Lead \(title)", status]
    if let mark = subagentMark, mark.count > 0 {
      parts.append(mark.accessibilityLabel)
    }
    return parts.joined(separator: ", ")
  }
}

/// One person's edits to a Lead's avatar. Saving lays only what they touched
/// over the Lead's newest config, so an avatar the machine made meanwhile, and
/// every setting this editor does not show, survives.
struct LeadAvatarDraft: Equatable {
  private(set) var spec: LeadAvatarSpec
  private(set) var colorHex: String
  private(set) var material: LeadAvatarMaterial
  var prompt: String

  private var base: SessionLeadConfig
  private let seed: String
  private var pickedSpec = false
  private var pickedColor = false
  private var pickedMaterial = false

  init(lead: SessionLeadConfig?, seed: String) {
    let base = lead ?? createDefaultLeadConfig(seed: seed)
    self.base = base
    self.seed = seed
    spec = resolveLeadAvatarSpec(base, seed: seed)
    colorHex = base.avatar.color
    material = base.avatar.material
    prompt = base.avatar.prompt ?? ""
  }

  private var trimmedPrompt: String {
    prompt.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  var hasEdits: Bool {
    hasPicks || trimmedPrompt != (base.avatar.prompt ?? "")
  }

  mutating func pick(spec: LeadAvatarSpec) {
    self.spec = spec
    pickedSpec = true
  }

  mutating func pick(colorHex: String) {
    self.colorHex = normalizeLeadHexColor(colorHex)
    pickedColor = true
  }

  mutating func pick(material: LeadAvatarMaterial) {
    guard material != self.material else { return }
    self.material = material
    pickedMaterial = true
  }

  /// The config to save, on top of the Lead's newest one.
  func config(over latest: SessionLeadConfig? = nil) -> SessionLeadConfig {
    var lead = latest ?? base
    let avatar = lead.avatar
    lead.avatar = LeadAvatarConfig(
      definition: pickedSpec ? spec : avatar.definition,
      color: pickedColor ? colorHex : avatar.color,
      eyeColor: pickedColor
        ? leadAvatarColorPalette.first(where: { $0.hex == colorHex })?.eyeColor
        : avatar.eyeColor,
      material: pickedMaterial ? material : avatar.material,
      prompt: trimmedPrompt == (base.avatar.prompt ?? "") ? avatar.prompt : trimmedPrompt,
      // The machine owns this flag; a stale `true` from here would never clear.
      generating: nil,
      autoUpgradedAt: avatar.autoUpgradedAt,
      manuallyCustomized: avatar.manuallyCustomized == true || pickedSpec || pickedColor || pickedMaterial
    )
    return lead
  }

  /// What to ask the machine for. An empty prompt means "from the conversation".
  /// Never a color: one sent here is locked, and the model picks the color that
  /// fits what it draws. A finish goes along only when the person just picked it.
  var generationRequest: LeadAvatarGenerationRequest {
    LeadAvatarGenerationRequest(
      prompt: trimmedPrompt,
      color: nil,
      material: pickedMaterial ? material : nil
    )
  }

  /// Takes the avatar the machine just made for `request`, the draft as it was
  /// then. Its color replaces an earlier pick, but not one made while it drew.
  mutating func adoptGenerated(_ lead: SessionLeadConfig, for request: LeadAvatarDraft) {
    base = lead
    spec = resolveLeadAvatarSpec(lead, seed: seed)
    pickedSpec = false
    if colorHex == request.colorHex {
      colorHex = lead.avatar.color
      pickedColor = false
    }
    if !pickedMaterial { material = lead.avatar.material }
    prompt = lead.avatar.prompt ?? ""
  }

  /// A shape, color or finish picked and not saved yet.
  var hasPicks: Bool { pickedSpec || pickedColor || pickedMaterial }

  /// Takes the Lead as the machine has it now. Picks not saved yet and words
  /// being typed stay.
  mutating func follow(_ lead: SessionLeadConfig) {
    let typing = trimmedPrompt != (base.avatar.prompt ?? "")
    base = lead
    if !pickedSpec { spec = resolveLeadAvatarSpec(lead, seed: seed) }
    if !pickedColor { colorHex = lead.avatar.color }
    if !pickedMaterial { material = lead.avatar.material }
    if !typing { prompt = lead.avatar.prompt ?? "" }
  }

  /// `edits`, this draft as it was then, is saved. Later picks are not.
  mutating func markSaved(_ edits: LeadAvatarDraft) {
    if spec == edits.spec { pickedSpec = false }
    if colorHex == edits.colorHex { pickedColor = false }
    if material == edits.material { pickedMaterial = false }
  }

  func preview(generating: Bool) -> SessionLeadConfig {
    var lead = config()
    lead.avatar.definition = spec
    lead.avatar.generating = generating ? true : nil
    return lead
  }
}

struct LeadAvatarGenerationRequest: Equatable, Sendable {
  let prompt: String
  let color: String?
  let material: LeadAvatarMaterial?
}

/// The avatar editor of `WorkLeadCustomizeSheet`.
struct WorkLeadEditorFields: View {
  let seed: String
  @Binding var draft: LeadAvatarDraft
  var isGenerating: Bool = false
  /// A shape, color or finish was just picked.
  let onPick: () -> Void
  /// Nil when the machine cannot make avatars.
  var onRegenerate: (() -> Void)? = nil

  @State private var category: LeadAvatarCategory?
  @State private var search = ""

  private var hasPrompt: Bool {
    !draft.prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  private var isSearching: Bool {
    !search.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      LeadAvatarView(
        lead: draft.preview(generating: isGenerating),
        seed: seed,
        size: 88,
        label: draft.spec.name
      )
      .frame(maxWidth: .infinity)
      .padding(.vertical, 4)

      field("Color") {
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 8), count: 5), spacing: 10) {
          ForEach(leadAvatarColorPalette) { swatch in
            colorButton(swatch)
          }
        }
      }

      field("Finish") {
        Picker("Finish", selection: Binding(
          get: { draft.material },
          set: { finish in
            draft.pick(material: finish)
            onPick()
          }
        )) {
          ForEach(LeadAvatarMaterial.allCases) { material in
            Text(material.displayLabel).tag(material)
          }
        }
        .pickerStyle(.segmented)
      }

      field("Shape") { shapePicker }

      if let onRegenerate {
        field("Custom avatar") {
          VStack(alignment: .leading, spacing: 10) {
            TextField(
              "Describe an avatar, or leave this empty to base it on the conversation",
              text: $draft.prompt,
              axis: .vertical
            )
            .lineLimit(3...6)
            .adePromptInputTraits()
            .frame(maxWidth: .infinity, alignment: .topLeading)
            .adeInsetField(cornerRadius: 14, padding: 14)

            Button {
              ADEHaptics.light()
              onRegenerate()
            } label: {
              Label(
                isGenerating ? "Making avatar…" : hasPrompt ? "Generate" : "Generate from conversation",
                systemImage: "sparkles"
              )
              .font(.subheadline.weight(.semibold))
              .frame(maxWidth: .infinity)
              .padding(.vertical, 6)
            }
            .buttonStyle(.borderedProminent)
            .tint(ADEColor.accent)
            .disabled(isGenerating)

            if isGenerating {
              Text("Drawing in background… You can close this.")
                .font(.caption)
                .foregroundStyle(ADEColor.textSecondary)
                .frame(maxWidth: .infinity)
            }
          }
        }
      }
    }
  }

  private var shapePicker: some View {
    let shapes = leadAvatarShapes(category: category, query: search)
    return VStack(alignment: .leading, spacing: 10) {
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 6) {
          categoryPill(nil, title: "All")
          ForEach(LeadAvatarCategory.allCases) { categoryPill($0, title: $0.title) }
        }
      }

      HStack(spacing: 8) {
        Image(systemName: "magnifyingglass")
          .foregroundStyle(ADEColor.textMuted)
          .accessibilityHidden(true)
        TextField("Search shapes", text: $search)
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled()
        if isSearching {
          Button("Clear search", systemImage: "xmark.circle.fill") { search = "" }
            .labelStyle(.iconOnly)
            .foregroundStyle(ADEColor.textMuted)
        }
      }
      .font(.subheadline)
      .adeInsetField(cornerRadius: 12, padding: 9)

      if shapes.isEmpty {
        Text(onRegenerate == nil ? "No shape matches." : "No shape matches. Describe one below.")
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .frame(maxWidth: .infinity, minHeight: 72)
      } else {
        // Three rows and the top of a fourth, which shows that there is more.
        ScrollViewReader { proxy in
          ScrollView {
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 62), spacing: 4)], spacing: 4) {
              ForEach(shapes) { shapeButton($0.spec) }
            }
          }
          .frame(height: shapes.count > 15 ? 220 : nil)
          .onAppear { proxy.scrollTo(draft.spec.id, anchor: .center) }
        }
      }
    }
  }

  private func categoryPill(_ value: LeadAvatarCategory?, title: String) -> some View {
    // A search looks everywhere, so All is what it shows.
    let isPicked = isSearching ? value == nil : category == value
    return Button {
      category = value
      search = ""
    } label: {
      Text(title)
        .font(.caption.weight(isPicked ? .semibold : .medium))
        .foregroundStyle(isPicked ? ADEColor.textPrimary : ADEColor.textSecondary)
        .padding(.horizontal, 12)
        .frame(minHeight: 30)
        .background(ADEColor.textPrimary.opacity(isPicked ? 0.12 : 0.05), in: Capsule(style: .continuous))
        .contentShape(Capsule(style: .continuous))
    }
    .buttonStyle(.plain)
    .accessibilityAddTraits(isPicked ? .isSelected : [])
  }

  private func field(_ title: String, @ViewBuilder content: () -> some View) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(title)
        .font(.caption.weight(.semibold))
        .foregroundStyle(ADEColor.textSecondary)
      content()
    }
  }

  private func shapeButton(_ spec: LeadAvatarSpec) -> some View {
    let isPicked = spec == draft.spec
    return Button {
      ADEHaptics.light()
      draft.pick(spec: spec)
      onPick()
    } label: {
      VStack(spacing: 3) {
        LeadAvatarView(
          lead: SessionLeadConfig(
            promotedAt: "",
            avatar: LeadAvatarConfig(definition: spec, color: draft.colorHex, material: draft.material)
          ),
          size: 36,
          animated: false
        )
        Text(spec.name)
          .font(.caption2.weight(isPicked ? .semibold : .regular))
          .foregroundStyle(isPicked ? ADEColor.textPrimary : ADEColor.textSecondary)
          .lineLimit(1)
      }
      .frame(maxWidth: .infinity)
      .frame(height: 62)
      .background {
        if isPicked {
          RoundedRectangle(cornerRadius: 12, style: .continuous)
            .fill(ADEColor.textPrimary.opacity(0.10))
        }
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityAddTraits(isPicked ? .isSelected : [])
  }

  private func colorButton(_ swatch: LeadColorPreset) -> some View {
    let isPicked = draft.colorHex == swatch.hex
    return Button {
      ADEHaptics.light()
      draft.pick(colorHex: swatch.hex)
      onPick()
    } label: {
      Circle()
        .fill(leadSwiftUIColor(hex: swatch.hex))
        .frame(width: 30, height: 30)
        .overlay {
          if isPicked {
            Circle()
              .strokeBorder(Color.white, lineWidth: 2.5)
              .padding(2)
          }
        }
        .overlay(
          Circle()
            .stroke(isPicked ? ADEColor.accent : ADEColor.glassBorder, lineWidth: isPicked ? 2 : 0.8)
        )
    }
    .buttonStyle(.plain)
    .accessibilityLabel(swatch.label)
    .accessibilityAddTraits(isPicked ? .isSelected : [])
  }
}

/// Customizes (or demotes) a Lead. Every pick is saved as it is made, as on
/// desktop, so there is nothing to confirm on the way out.
struct WorkLeadCustomizeSheet: View {
  @Environment(\.dismiss) private var dismiss
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  let session: TerminalSessionSummary
  /// Something about the Lead changed: the caller's list reads it again.
  let onChanged: @MainActor () async -> Void

  @State private var draft: LeadAvatarDraft
  @State private var saving = false
  @State private var demoting = false
  @State private var requesting = false
  @State private var errorMessage: String?

  init(session: TerminalSessionSummary, onChanged: @escaping @MainActor () async -> Void) {
    self.session = session
    self.onChanged = onChanged
    _draft = State(initialValue: LeadAvatarDraft(lead: session.lead, seed: leadAvatarSeed(title: session.title, sessionId: session.id)))
  }

  /// The Lead as it is now, which the machine may have changed since the sheet opened.
  private var lead: SessionLeadConfig? {
    syncService.currentLead(sessionId: session.id) ?? session.lead
  }

  private func save() {
    guard !saving else { return }
    saving = true
    Task {
      // One save at a time, so quick taps land in order and the last one wins.
      while draft.hasPicks {
        let edits = draft
        let config = edits.config(over: lead)
        do {
          try await syncService.setSessionLead(sessionId: session.id, lead: config)
          draft.markSaved(edits)
          draft.follow(config)
          errorMessage = nil
        } catch {
          ADEHaptics.error()
          errorMessage = error.localizedDescription
          // Back to what the machine has.
          let words = draft.prompt
          draft = LeadAvatarDraft(lead: lead, seed: leadAvatarSeed(title: session.title, sessionId: session.id))
          draft.prompt = words
        }
      }
      saving = false
      await onChanged()
    }
  }

  private func regenerate() {
    guard !requesting else { return }
    requesting = true
    errorMessage = nil
    let requested = draft
    // Not tied to the view: closing the sheet leaves the machine drawing.
    Task {
      do {
        if let made = try await syncService.generateLeadAvatar(sessionId: session.id, request: requested.generationRequest) {
          draft.adoptGenerated(made, for: requested)
        }
        ADEHaptics.success()
      } catch {
        ADEHaptics.error()
        errorMessage = error.localizedDescription
      }
      requesting = false
      await onChanged()
    }
  }

  private func demote() {
    demoting = true
    errorMessage = nil
    Task {
      do {
        try await syncService.setSessionLead(sessionId: session.id, lead: nil, clearLead: true)
        ADEHaptics.success()
        dismiss()
        await onChanged()
      } catch {
        ADEHaptics.error()
        errorMessage = error.localizedDescription
      }
      demoting = false
    }
  }

  var body: some View {
    let lead = lead
    let title = session.title.trimmingCharacters(in: .whitespacesAndNewlines)
    NavigationStack {
      ScrollView {
        VStack(spacing: 14) {
          ADEKitCard(title: title.isEmpty ? "\(Brand.name) Lead" : title) {
            WorkLeadEditorFields(
              seed: leadAvatarSeed(title: session.title, sessionId: session.id),
              draft: $draft,
              // Also while a drawing asked for before this sheet opened runs.
              isGenerating: requesting || lead?.avatar.generating == true,
              onPick: save,
              onRegenerate: syncService.supportsLeadAvatarGeneration(sessionId: session.id) ? regenerate : nil
            )
          }

          if let errorMessage {
            HStack(spacing: 8) {
              Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(ADEColor.danger)
              Text(errorMessage)
                .font(.caption)
                .foregroundStyle(ADEColor.danger)
              Spacer()
            }
            .padding(12)
            .background(ADEColor.danger.opacity(0.08), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
          }

          Button(role: .destructive, action: demote) {
            Label(demoting ? "Demoting…" : "Demote to chat", systemImage: "arrow.down.circle")
              .frame(maxWidth: .infinity)
              .padding(.vertical, 10)
          }
          .buttonStyle(.bordered)
          .tint(ADEColor.danger)
          .disabled(demoting)
        }
        .padding(16)
      }
      .adeScreenBackground()
      .adeNavigationGlass()
      .navigationTitle("Customize Lead")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .confirmationAction) {
          Button("Done") { dismiss() }
        }
      }
      .onChange(of: lead) { _, now in
        guard let now, !saving, !requesting else { return }
        draft.follow(now)
      }
    }
  }
}
