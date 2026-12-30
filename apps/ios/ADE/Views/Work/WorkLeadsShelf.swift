import Combine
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

  @State private var visibleLeadIds: Set<String> = []

  var body: some View {
    if !leads.isEmpty {
      // Single clock & status pass shared by the off-screen pill, every tile
      // avatar/badge, and VoiceOver labels.
      let now = Date()
      let statusByLeadId = Dictionary(leads.map { lead in
        (
          lead.id,
          workLeadStatus(
            session: lead,
            summary: chatSummaries[lead.id],
            crew: subagentMarkByParentId[lead.id],
            now: now
          )
        )
      }, uniquingKeysWith: { first, _ in first })
      // Wait for real scroll visibility before showing an off-screen urgent
      // pill so the first frame never flashes a guessed pill.
      let firstVisibleIndex = leads.firstIndex(where: { visibleLeadIds.contains($0.id) })
      let offscreenUrgent: [(index: Int, lead: TerminalSessionSummary, urgency: WorkLeadUrgency)] =
        firstVisibleIndex == nil
          ? []
          : leads.enumerated().compactMap { index, lead in
            guard !visibleLeadIds.contains(lead.id) else { return nil }
            let urgency = statusByLeadId[lead.id]?.urgency ?? .none
            return urgency == .none ? nil : (index, lead, urgency)
          }
      let offscreenNeedsYou = offscreenUrgent.filter { $0.urgency == .needsYou }
      let offscreenFailed = offscreenUrgent.filter { $0.urgency == .failed }
      let jumpEntry = offscreenNeedsYou.first ?? offscreenFailed.first

      ScrollViewReader { scrollProxy in
        VStack(alignment: .leading, spacing: 0) {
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
            if let jumpEntry, let firstVisibleIndex {
              let showsNeedsYou = !offscreenNeedsYou.isEmpty
              let tint = showsNeedsYou ? ADEColor.warning : ADEColor.danger
              let count = showsNeedsYou ? offscreenNeedsYou.count : offscreenFailed.count
              let label = showsNeedsYou
                ? "\(count) \(count == 1 ? "needs you" : "need you")"
                : "\(count) failed"
              let pointsLeft = jumpEntry.index < firstVisibleIndex
              Button {
                ADEHaptics.light()
                withAnimation(.snappy) {
                  scrollProxy.scrollTo(jumpEntry.lead.id, anchor: .center)
                }
              } label: {
                HStack(spacing: 5) {
                  if pointsLeft {
                    Image(systemName: "chevron.left")
                      .font(.system(size: 9, weight: .semibold))
                      .foregroundStyle(tint.opacity(0.8))
                  }
                  Circle()
                    .fill(tint)
                    .frame(width: 6, height: 6)
                  Text(label)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(tint)
                  if !pointsLeft {
                    Image(systemName: "chevron.right")
                      .font(.system(size: 9, weight: .semibold))
                      .foregroundStyle(tint.opacity(0.8))
                  }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(
                  tint.opacity(0.12),
                  in: Capsule(style: .continuous)
                )
                .frame(minWidth: 44, minHeight: 44, alignment: .trailing)
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
              .accessibilityLabel("\(label) off screen, scroll to Lead")
              .accessibilityIdentifier("Work.LeadsShelf.OffscreenUrgent")
            }
          }
          .frame(minHeight: 44)
          .padding(.horizontal, duoCompact ? 12 : 16)

          ScrollView(.horizontal, showsIndicators: false) {
            HStack(alignment: .top, spacing: 6) {
              ForEach(leads) { lead in
                WorkLeadShelfTile(
                  session: lead,
                  chatSummary: chatSummaries[lead.id],
                  subagentMark: subagentMarkByParentId[lead.id],
                  leadStatus: statusByLeadId[lead.id] ?? .resting,
                  isSelected: selectedSessionId == lead.id,
                  onOpen: { onOpen(lead) },
                  menuRow: { menuRow(lead) }
                )
                .id(lead.id)
              }
            }
            .scrollTargetLayout()
            .padding(.horizontal, duoCompact ? 12 : 16)
            .padding(.vertical, 2)
          }
          .onScrollTargetVisibilityChange(idType: String.self) { visibleIds in
            visibleLeadIds = Set(visibleIds)
          }
        }
      }
      .padding(.bottom, 8)
      .accessibilityIdentifier("Work.LeadsShelf")
    }
  }
}

private struct WorkLeadShelfTile: View {
  let session: TerminalSessionSummary
  let chatSummary: AgentChatSessionSummary?
  let subagentMark: WorkNestedSubagentMark?
  let leadStatus: WorkLeadStatus
  let isSelected: Bool
  let onOpen: () -> Void
  let menuRow: () -> WorkSessionListRow

  private var title: String {
    let raw = (chatSummary?.title ?? session.title).trimmingCharacters(in: .whitespacesAndNewlines)
    return raw.isEmpty ? "Untitled Lead" : raw
  }

  private var workingCrewCount: Int {
    subagentMark?.runningCount ?? 0
  }

  var body: some View {
    ADEMenu {
      WorkSessionActionsMenuContent(row: menuRow(), includesSelect: false)
    } label: {
      VStack(spacing: 4) {
        LeadAvatarView(
          lead: session.lead,
          seed: leadAvatarSeed(title: chatSummary?.title ?? session.title, sessionId: session.id),
          appearance: leadStatus.appearance,
          size: 54
        )
        .overlay(alignment: .bottomTrailing) {
          WorkLeadShelfBadge(status: leadStatus, crewCount: workingCrewCount)
        }

        Text(title)
          .font(.caption.weight(.medium))
          .foregroundStyle(isSelected ? ADEColor.textPrimary : ADEColor.textSecondary)
          .lineLimit(2)
          .multilineTextAlignment(.center)
          .truncationMode(.tail)
          .fixedSize(horizontal: false, vertical: true)
          .padding(.horizontal, 6)
          .padding(.vertical, 2)
          .background {
            if isSelected {
              RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(ADEColor.textPrimary.opacity(0.10))
            }
          }
      }
      .frame(width: 92)
      .padding(.vertical, 4)
      .contentShape(Rectangle())
    } primaryAction: {
      ADEHaptics.light()
      onOpen()
    }
    .menuStyle(.button)
    .buttonStyle(.plain)
    .accessibilityElement(children: .combine)
    .accessibilityLabel(accessibilityLabel)
    .accessibilityAddTraits(isSelected ? .isSelected : [])
  }

  private var accessibilityLabel: String {
    let appearance = leadStatus.appearance
    let urgency = leadStatus.urgency
    let status: String
    switch appearance.state {
    case .blocked: status = urgency == .failed ? "Failed" : "Needs you"
    case .working: status = leadStatus.hasUnresolvedFailure ? "Working, unresolved failure" : "Working"
    case .waiting: status = "Waiting"
    case .idle: status = appearance.mood == .happy ? "Done" : "Idle"
    }
    var parts = ["Lead \(title)", status]
    if let mark = subagentMark, mark.count > 0 {
      parts.append(mark.accessibilityLabel)
    }
    if let line = workLeadRowLine(session: session, summary: chatSummary) { parts.append(line) }
    return parts.joined(separator: ", ")
  }
}

/// What a Lead or its crew does, in the Work rows' own status marks. A solid
/// disc of the page's color cuts each mark out of the avatar and draws no edge;
/// a resting Lead has no mark. Mirrors desktop `LeadShelfBadge`.
private struct WorkLeadShelfBadge: View {
  let status: WorkLeadStatus
  let crewCount: Int

  private static let markSize: CGFloat = 16
  private static let cutout: CGFloat = 2

  var body: some View {
    switch status.appearance.state {
    case .blocked where status.urgency == .failed:
      symbol("xmark.circle.fill", tint: ADEColor.danger)
    case .blocked:
      Circle()
        .fill(ADEColor.activityText(for: .amber))
        .frame(width: 10, height: 10)
        .padding(Self.cutout)
        .background(ADEColor.pageBackground, in: Circle())
    case .working where crewCount > 0:
      crewRing
    case .working:
      symbol("circle.dashed", tint: status.hasUnresolvedFailure ? ADEColor.danger : ADEColor.workingText)
    case .waiting:
      symbol("alarm", tint: ADEColor.textMuted)
    case .idle where status.appearance.mood == .happy:
      symbol("checkmark.circle.fill", tint: ADEColor.activityText(for: .emerald))
    case .idle:
      EmptyView()
    }
  }

  private func symbol(_ name: String, tint: Color) -> some View {
    Image(systemName: name)
      .resizable()
      .scaledToFit()
      .fontWeight(.bold)
      .foregroundStyle(tint)
      .frame(width: Self.markSize, height: Self.markSize)
      .padding(Self.cutout)
      .background(ADEColor.pageBackground, in: Circle())
      .offset(x: 3, y: 3)
  }

  /// The working mark drawn larger, with the number of crew at work inside.
  private var crewRing: some View {
    let text = crewCount > 99 ? "99+" : "\(crewCount)"
    let diameter: CGFloat = 18
    let dash = diameter * .pi / 8
    let workingTint = status.hasUnresolvedFailure ? ADEColor.danger : ADEColor.workingText
    return Circle()
      .stroke(
        workingTint,
        style: StrokeStyle(lineWidth: 1.7, lineCap: .round, dash: [dash * 0.44, dash * 0.56], dashPhase: dash * 0.22)
      )
      .frame(width: diameter, height: diameter)
      .overlay {
        Text(text)
          .font(.system(size: text.count == 1 ? 11 : text.count == 2 ? 9 : 7, weight: .bold).monospacedDigit())
          .foregroundStyle(workingTint)
          .fixedSize()
      }
      .padding(Self.cutout + 0.85)
      .background(ADEColor.pageBackground, in: Circle())
      .offset(x: 4, y: 4)
  }
}

/// One person's edits to a Lead's avatar. Saving lays only what they touched
/// over the Lead's newest config, so an avatar the machine made meanwhile, and
/// every setting this editor does not show, survives.
struct LeadAvatarDraft: Equatable {
  private(set) var spec: LeadAvatarSpec
  private(set) var colorHex: String
  private(set) var eyeColorHex: String?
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
    eyeColorHex = base.avatar.eyeColor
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

  mutating func pick(color: LeadColorPreset) {
    self.colorHex = normalizeLeadHexColor(color.hex)
    self.eyeColorHex = color.eyeColor.map { normalizeLeadHexColor($0, fallback: defaultLeadAvatarEyeColor) }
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
      eyeColor: pickedColor ? eyeColorHex : avatar.eyeColor,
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
    if colorHex == request.colorHex && eyeColorHex == request.eyeColorHex {
      colorHex = lead.avatar.color
      eyeColorHex = lead.avatar.eyeColor
      pickedColor = false
    }
    if material == request.material || !pickedMaterial {
      material = lead.avatar.material
      pickedMaterial = false
    }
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
    if !pickedColor {
      colorHex = lead.avatar.color
      eyeColorHex = lead.avatar.eyeColor
    }
    if !pickedMaterial { material = lead.avatar.material }
    if !typing { prompt = lead.avatar.prompt ?? "" }
  }

  /// `edits`, this draft as it was then, is saved as `saved`. Advances the
  /// authoritative baseline so subsequent picks never clobber prior edits or
  /// generated avatars, while preserving any newer picks tapped during the save.
  mutating func markSaved(_ edits: LeadAvatarDraft, saved: SessionLeadConfig) {
    base = saved
    if !pickedSpec || spec == edits.spec {
      pickedSpec = false
      spec = resolveLeadAvatarSpec(saved, seed: seed)
    }
    if !pickedColor || (colorHex == edits.colorHex && eyeColorHex == edits.eyeColorHex) {
      pickedColor = false
      colorHex = saved.avatar.color
      eyeColorHex = saved.avatar.eyeColor
    }
    if !pickedMaterial || material == edits.material {
      pickedMaterial = false
      material = saved.avatar.material
    }
    if trimmedPrompt == edits.trimmedPrompt {
      prompt = saved.avatar.prompt ?? ""
    }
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
  /// False while a save or demote is in flight so Regenerate cannot race it.
  var canRegenerate: Bool = true
  /// A shape, color or finish was just picked.
  let onPick: () -> Void
  /// Nil when the machine cannot make avatars.
  var onRegenerate: (() -> Void)? = nil

  @State private var category: LeadAvatarCategory?
  @State private var search = ""
  /// Preserves an AI-drawn custom swatch (body hex + eyeColor) not in
  /// `leadAvatarColorPalette` for the lifetime of the customize sheet so
  /// tapping another swatch does not lose it or its matching eye color.
  @State private var customColorPreset: LeadColorPreset?

  init(
    seed: String,
    draft: Binding<LeadAvatarDraft>,
    isGenerating: Bool = false,
    canRegenerate: Bool = true,
    onPick: @escaping () -> Void,
    onRegenerate: (() -> Void)? = nil
  ) {
    self.seed = seed
    self._draft = draft
    self.isGenerating = isGenerating
    self.canRegenerate = canRegenerate
    self.onPick = onPick
    self.onRegenerate = onRegenerate
    let initialHex = normalizeLeadHexColor(draft.wrappedValue.colorHex)
    let isPreset = leadAvatarColorPalette.contains(where: { $0.hex == initialHex })
    _customColorPreset = State(
      initialValue: isPreset
        ? nil
        : LeadColorPreset(
          id: "custom",
          label: "Custom",
          hex: initialHex,
          eyeColor: draft.wrappedValue.eyeColorHex
        )
    )
  }

  private var hasPrompt: Bool {
    !draft.prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  private var isSearching: Bool {
    !search.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  private var displayedColorSwatches: [LeadColorPreset] {
    guard let customColorPreset else { return leadAvatarColorPalette }
    return [customColorPreset] + leadAvatarColorPalette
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

      VStack(alignment: .leading, spacing: 4) {
        Text("Color")
          .font(.caption.weight(.semibold))
          .foregroundStyle(ADEColor.textSecondary)
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 4), count: 5), spacing: 4) {
          ForEach(displayedColorSwatches) { swatch in
            colorButton(swatch, isCustom: swatch.id == "custom")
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
            .disabled(isGenerating || !canRegenerate)

            if isGenerating {
              Text("Drawing in the background…")
                .font(.caption)
                .foregroundStyle(ADEColor.textSecondary)
                .frame(maxWidth: .infinity)
            }
          }
        }
      }
    }
    .onChange(of: draft.colorHex) { _, newHex in
      let normalized = normalizeLeadHexColor(newHex)
      if !leadAvatarColorPalette.contains(where: { $0.hex == normalized }) {
        customColorPreset = LeadColorPreset(
          id: "custom",
          label: "Custom",
          hex: normalized,
          eyeColor: draft.eyeColorHex
        )
      }
    }
    .onChange(of: draft.eyeColorHex) { _, newEyeColor in
      let normalized = normalizeLeadHexColor(draft.colorHex)
      if !leadAvatarColorPalette.contains(where: { $0.hex == normalized }),
         customColorPreset?.hex == normalized {
        customColorPreset = LeadColorPreset(
          id: "custom",
          label: "Custom",
          hex: normalized,
          eyeColor: newEyeColor
        )
      }
    }
  }

  private var shapePicker: some View {
    let shapes = leadAvatarShapes(category: category, query: search)
    return VStack(alignment: .leading, spacing: 8) {
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 4) {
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
          Button {
            search = ""
          } label: {
            Image(systemName: "xmark.circle.fill")
              .foregroundStyle(ADEColor.textMuted)
              .frame(minWidth: 44, minHeight: 44)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityLabel("Clear search")
        }
      }
      .font(.subheadline)
      .frame(minHeight: 44)
      .padding(.leading, 12)
      .padding(.trailing, isSearching ? 2 : 12)
      .background(
        RoundedRectangle(cornerRadius: 12, style: .continuous)
          .fill(ADEColor.surfaceBackground.opacity(0.68))
      )
      .overlay(
        RoundedRectangle(cornerRadius: 12, style: .continuous)
          .stroke(ADEColor.glassBorder.opacity(0.8), lineWidth: 0.7)
      )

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
        .frame(minWidth: 44, minHeight: 44)
        .contentShape(Rectangle())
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
            avatar: LeadAvatarConfig(
              definition: spec,
              color: draft.colorHex,
              eyeColor: draft.eyeColorHex,
              material: draft.material
            )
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

  private func colorButton(_ swatch: LeadColorPreset, isCustom: Bool = false) -> some View {
    let isPicked = draft.colorHex == swatch.hex
    return Button {
      ADEHaptics.light()
      draft.pick(color: swatch)
      onPick()
    } label: {
      Circle()
        .fill(leadSwiftUIColor(hex: swatch.hex))
        .frame(width: 30, height: 30)
        .overlay {
          if isCustom {
            Image(systemName: "sparkles")
              .font(.system(size: 11, weight: .bold))
              .foregroundStyle(Color.white.opacity(0.92))
              .shadow(color: .black.opacity(0.45), radius: 1.5, x: 0, y: 0.5)
          }
        }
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
        .frame(minWidth: 44, minHeight: 44)
        .contentShape(Rectangle())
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
  /// The Lead, and where it was as the sheet opened: every change goes there or nowhere.
  let target: WorkSessionTarget
  private var session: TerminalSessionSummary { target.session }
  /// Something about the Lead changed: the caller's list reads it again.
  let onChanged: @MainActor () async -> Void

  @State private var draft: LeadAvatarDraft
  /// Last authoritative config observed from the host (save/generate reply or
  /// live roster/DB change) so rapid follow-up picks never overlay stale state.
  @State private var lastSyncedLead: SessionLeadConfig?
  /// Last fleet roster lead snapshot observed from `machineFleet.$machines`.
  /// Stored as `@State` so `.unlisted <-> .listed(...)` transitions with unchanged
  /// config invalidate `body` deterministically even when `SyncService.objectWillChange`
  /// does not fire on roster-only updates.
  @State private var observedFleetSnapshot: WorkRemoteRosterLeadSnapshot?
  @State private var saving = false
  @State private var demoting = false
  @State private var requesting = false
  @State private var errorMessage: String?

  init(target: WorkSessionTarget, onChanged: @escaping @MainActor () async -> Void) {
    self.target = target
    self.onChanged = onChanged
    let session = target.session
    let service = SyncService.shared
    let initial: SessionLeadConfig?
    if let service {
      switch service.currentLeadSnapshot(sessionId: session.id) {
      case .listed(let lead):
        initial = lead
      case .unlisted:
        initial = session.lead
      }
    } else {
      initial = session.lead
    }
    _draft = State(initialValue: LeadAvatarDraft(lead: initial, seed: leadAvatarSeed(title: session.title, sessionId: session.id)))
    _lastSyncedLead = State(initialValue: initial)
  }

  /// The Lead as it is now in SyncService's local DB or live fleet/hub roster,
  /// distinguishing confirmed demotion (`.listed(nil)`) from `.unlisted`.
  private var liveLeadSnapshot: WorkRemoteRosterLeadSnapshot {
    // Read `observedFleetSnapshot` so SwiftUI invalidates `body` on every
    // `.unlisted <-> .listed(...)` fleet transition even when `SyncService.objectWillChange`
    // does not fire on roster-only updates.
    _ = observedFleetSnapshot
    return syncService.currentLeadSnapshot(sessionId: session.id)
  }

  private var liveLead: SessionLeadConfig? {
    if case .listed(let lead) = liveLeadSnapshot { return lead }
    return nil
  }

  private var isConfirmedDemoted: Bool {
    liveLeadSnapshot == .listed(nil)
  }

  @MainActor
  private func save(clearingError: Bool = true) {
    // Never race an in-flight `regenerate()` (which draws a fresh `definition`
    // on the host) or `demote()`: any picks made while `regenerate()` is
    // running stay in `draft` and flush cleanly once `adoptGenerated` lands.
    guard !saving, !requesting, !demoting else { return }
    guard liveLead != nil else {
      if isConfirmedDemoted { dismiss() }
      return
    }
    saving = true
    Task {
      var demotedDuringSave = false
      // One save at a time, so quick taps land in order and the last one wins.
      while draft.hasPicks && !requesting && !demoting {
        guard let live = liveLead else {
          demotedDuringSave = isConfirmedDemoted
          break
        }
        if live != lastSyncedLead {
          lastSyncedLead = live
          draft.follow(live)
        }
        let edits = draft
        let config = edits.config()
        do {
          let saved = try await syncService.setSessionLead(sessionId: session.id, lead: config, at: target.place) ?? config
          lastSyncedLead = saved
          draft.markSaved(edits, saved: saved)
          if clearingError {
            errorMessage = nil
          }
        } catch {
          ADEHaptics.error()
          errorMessage = error.localizedDescription
          // Back to what the machine has.
          let rollback = liveLead ?? lastSyncedLead ?? session.lead
          let words = draft.prompt
          draft = LeadAvatarDraft(lead: rollback, seed: leadAvatarSeed(title: session.title, sessionId: session.id))
          draft.prompt = words
        }
      }
      saving = false
      if demotedDuringSave && !demoting {
        dismiss()
      }
      await onChanged()
    }
  }

  @MainActor
  private func regenerate() {
    guard !requesting, !saving, !demoting else { return }
    guard liveLead != nil else {
      if isConfirmedDemoted { dismiss() }
      return
    }
    requesting = true
    errorMessage = nil
    let requested = draft
    let pendingPicks = requested.hasPicks
    let sessionId = session.id
    let place = target.place
    let service = syncService
    let refresh = onChanged
    // Close the sheet as the drawing starts: the machine keeps drawing, the
    // Lead's avatar carries the ring, and the person gets their chat back.
    dismiss()
    // Not tied to the view: the Task owns only captured values and services so
    // the closed sheet's @State is never touched again.
    Task { @MainActor in
      if pendingPicks {
        do {
          _ = try await service.setSessionLead(sessionId: sessionId, lead: requested.config(), at: place)
        } catch {
          ADEHaptics.error()
          CloudLaneActions.shared.toast = ADEToastMessage(
            text: "Couldn’t save the Lead avatar choices",
            kind: .failure,
            detail: error.localizedDescription
          )
          await refresh()
          return
        }
      }
      do {
        _ = try await service.generateLeadAvatar(
          sessionId: sessionId,
          request: requested.generationRequest,
          at: place
        )
        ADEHaptics.success()
      } catch {
        ADEHaptics.error()
        // The sheet closed as the drawing started; tell the person on the
        // surface they returned to when the host cannot draw the avatar.
        CloudLaneActions.shared.toast = ADEToastMessage(
          text: "Couldn’t draw the Lead avatar",
          kind: .failure,
          detail: error.localizedDescription
        )
      }
      await refresh()
    }
  }

  @MainActor
  private func demote() {
    guard !demoting, !saving, !requesting, !isConfirmedDemoted else { return }
    demoting = true
    errorMessage = nil
    Task {
      do {
        try await syncService.setSessionLead(sessionId: session.id, lead: nil, clearLead: true, at: target.place)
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
    let snapshot = liveLeadSnapshot
    let live: SessionLeadConfig? = if case .listed(let lead) = snapshot { lead } else { nil }
    let isDemoted = snapshot == .listed(nil)
    let effectiveLead = live ?? lastSyncedLead ?? session.lead
    let title = session.title.trimmingCharacters(in: .whitespacesAndNewlines)
    NavigationStack {
      ScrollView {
        VStack(spacing: 14) {
          ADEKitCard(title: title.isEmpty ? "\(Brand.name) Lead" : title) {
            WorkLeadEditorFields(
              seed: leadAvatarSeed(title: session.title, sessionId: session.id),
              draft: $draft,
              // Also while a drawing asked for before this sheet opened runs.
              isGenerating: requesting || effectiveLead?.avatar.generating == true,
              canRegenerate: live != nil && !saving && !demoting,
              onPick: { save() },
              onRegenerate: syncService.supportsLeadAvatarGeneration(sessionId: session.id) ? { regenerate() } : nil
            )
            .disabled(live == nil)
          }

          Button(role: .destructive, action: { demote() }) {
            Label(demoting ? "Demoting…" : "Demote to chat", systemImage: "arrow.down.circle")
              .frame(maxWidth: .infinity)
              .padding(.vertical, 10)
          }
          .buttonStyle(.bordered)
          .tint(ADEColor.danger)
          .disabled(isDemoted || demoting || saving || requesting)
        }
        .padding(16)
      }
      .safeAreaInset(edge: .bottom, spacing: 0) {
        if let errorMessage {
          HStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
              .foregroundStyle(ADEColor.danger)
              .accessibilityHidden(true)
            Text(errorMessage)
              .font(.caption)
              .foregroundStyle(ADEColor.danger)
              .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 4)
            Button {
              self.errorMessage = nil
            } label: {
              Image(systemName: "xmark")
                .font(.caption.weight(.semibold))
                .foregroundStyle(ADEColor.danger)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss error")
          }
          .padding(.leading, 12)
          .padding(.trailing, 4)
          .padding(.vertical, 4)
          .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
              .fill(ADEColor.pageBackground)
              .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                  .fill(ADEColor.danger.opacity(0.10))
              )
              .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                  .stroke(ADEColor.danger.opacity(0.28), lineWidth: 0.8)
              )
          )
          .padding(.horizontal, 16)
          .padding(.vertical, 8)
        }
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
      .onChange(of: snapshot, initial: true) { _, now in
        switch now {
        case .listed(let lead):
          guard let lead else {
            if !demoting { dismiss() }
            return
          }
          guard lead != lastSyncedLead, !saving, !requesting else { return }
          lastSyncedLead = lead
          draft.follow(lead)
        case .unlisted:
          break
        }
      }
      // Observe remote fleet updates via `.task(id:)` instead of constructing a
      // Combine publisher inside `init` so parent `.sheet` re-evaluations never
      // tear down and rebuild subscriptions or reset deduplication. Include
      // fleet attachment so watching starts if `machineFleet` attaches after open.
      .task(id: "\(session.id)|\(syncService.machineFleet == nil)") {
        guard let fleet = syncService.machineFleet else {
          observedFleetSnapshot = nil
          return
        }
        let sessionId = session.id
        for await machines in fleet.$machines.values {
          let observed = syncService.fleetLeadSnapshot(sessionId: sessionId, machines: machines)
          if observed == observedFleetSnapshot { continue }
          observedFleetSnapshot = observed
          if case .listed(let lead) = observed {
            guard let lead else {
              if !demoting { dismiss() }
              continue
            }
            if lead != lastSyncedLead && !saving && !requesting {
              lastSyncedLead = lead
              draft.follow(lead)
            }
          }
        }
      }
    }
  }
}
